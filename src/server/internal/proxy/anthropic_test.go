package proxy

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

func TestAnthropicNonStream(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"msg_1","type":"message","role":"assistant","model":"claude-test",
		 "content":[{"type":"thinking","thinking":"hidden"},{"type":"text","text":"Hello"},{"type":"text","text":" there"}],
		 "stop_reason":"max_tokens","stop_sequence":null,
		 "usage":{"input_tokens":20,"output_tokens":7,"cache_read_input_tokens":100,"cache_creation_input_tokens":50,
		  "cache_creation":{"ephemeral_5m_input_tokens":30,"ephemeral_1h_input_tokens":20},
		  "server_tool_use":{"web_search_requests":2},"service_tier":"standard","inference_geo":"global"}}`))
	})
	body := `{"model":"share/claude-test","max_tokens":9000,"temperature":0.5,"stop":"END","seed":7,
	 "messages":[{"role":"system","content":"Be brief."},{"role":"developer","content":[{"type":"text","text":"No lists."}]},
	  {"role":"user","content":"Hi"},{"role":"user","content":[{"type":"text","text":"again"}]},{"role":"assistant","content":"Hey"},{"role":"user","content":"Bye"}]}`
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindAnthropic, srv.URL+"/v1").do(context.Background(), rec, chatRequest(t, body, "claude-test", 300))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}

	up := <-seen
	if up.path != "/v1/messages" {
		t.Errorf("path = %q", up.path)
	}
	if up.header.Get("x-api-key") != fakeCredential || up.header.Get("anthropic-version") != "2023-06-01" || up.header.Get("Authorization") != "" {
		t.Errorf("auth headers wrong: x-api-key set=%v version=%q", up.header.Get("x-api-key") != "", up.header.Get("anthropic-version"))
	}
	wantBody := map[string]any{
		"model": "claude-test", "max_tokens": float64(300), "temperature": 0.5,
		"stop_sequences": []any{"END"},
		"system":         []any{textBlock("Be brief."), textBlock("No lists.")},
		"messages": []any{
			map[string]any{"role": "user", "content": []any{textBlock("Hi"), textBlock("again")}},
			map[string]any{"role": "assistant", "content": []any{textBlock("Hey")}},
			map[string]any{"role": "user", "content": []any{textBlock("Bye")}},
		},
	}
	if !reflect.DeepEqual(up.body, wantBody) {
		t.Errorf("upstream body = %v\nwant %v", up.body, wantBody)
	}

	wantUsage := &accounting.TokenUsage{Input: 20, Output: 7, CacheRead: 100, CacheWrite: 30,
		Other: map[string]int64{accounting.OtherCacheWrite1h: 20, accounting.OtherWebSearchRequests: 2}}
	if !reflect.DeepEqual(res.Usage, wantUsage) || res.UnmodelledPricing || res.Outcome != outcomeCompleted || !res.WroteResponse {
		t.Errorf("result = %+v usage %+v, want usage %+v", res, res.Usage, wantUsage)
	}

	got := decode(t, rec.Body.String())
	choice := got["choices"].([]any)[0].(map[string]any)
	msg := choice["message"].(map[string]any)
	if got["object"] != "chat.completion" || got["model"] != "share/claude-test" || msg["content"] != "Hello there" || choice["finish_reason"] != "length" {
		t.Errorf("client response = %v", got)
	}
	usage := got["usage"].(map[string]any)
	if usage["prompt_tokens"] != float64(170) || usage["completion_tokens"] != float64(7) || usage["total_tokens"] != float64(177) {
		t.Errorf("client usage = %v", usage)
	}
}

func textBlock(s string) map[string]any { return map[string]any{"type": "text", "text": s} }

func TestAnthropicCacheWriteWithoutBreakdownIsFiveMinute(t *testing.T) {
	in, out, creation := int64(1), int64(2), int64(40)
	got, inconsistent := (&anthropicUsage{InputTokens: &in, OutputTokens: &out, CacheCreationInputTokens: &creation}).tokenUsage()
	want := &accounting.TokenUsage{Input: 1, Output: 2, CacheWrite: 40}
	if !reflect.DeepEqual(got, want) || inconsistent {
		t.Fatalf("got %+v inconsistent=%v, want %+v", got, inconsistent, want)
	}
}

func TestAnthropicMissingUsageIsNil(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"msg_1","content":[{"type":"text","text":"Hi"}],"stop_reason":"end_turn"}`))
	})
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindAnthropic, srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 16))
	if err != nil || res.Usage != nil || res.Outcome != outcomeCompleted {
		t.Fatalf("err %v, result %+v", err, res)
	}
	if _, ok := decode(t, rec.Body.String())["usage"]; ok {
		t.Fatalf("client got a usage object for an upstream without usage")
	}
}

func TestAnthropicFinishReasons(t *testing.T) {
	for stop, want := range map[string]string{
		"end_turn": "stop", "stop_sequence": "stop", "max_tokens": "length", "tool_use": "tool_calls",
		"refusal": "content_filter", "pause_turn": "stop", "": "stop",
	} {
		if got := finishReason(stop); got != want {
			t.Errorf("finishReason(%q) = %q, want %q", stop, got, want)
		}
	}
}

func TestAnthropicStream(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSE(w, "message_start", `{"type":"message_start","message":{"id":"msg_9","type":"message","role":"assistant","content":[],"model":"claude-test","stop_reason":null,
		 "usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":5,"cache_creation_input_tokens":5,
		  "cache_creation":{"ephemeral_5m_input_tokens":3,"ephemeral_1h_input_tokens":2},"service_tier":"standard"}}}`)
		writeSSE(w, "ping", `{"type":"ping"}`)
		writeSSE(w, "content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`)
		writeSSE(w, "content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}`)
		writeSSE(w, "content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}`)
		writeSSE(w, "content_block_stop", `{"type":"content_block_stop","index":0}`)
		writeSSE(w, "message_delta", `{"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":42,"server_tool_use":{"web_search_requests":1}}}`)
		writeSSE(w, "message_stop", `{"type":"message_stop"}`)
	})
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindAnthropic, srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"share/claude-test","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "claude-test", 64))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	if up := <-seen; up.body["stream"] != true {
		t.Errorf("upstream stream = %v", up.body["stream"])
	}

	events := clientEvents(t, rec.Body.String())
	if len(events) != 6 || events[5] != "[DONE]" {
		t.Fatalf("client events = %q", events)
	}
	var text string
	for i, ev := range events[:4] {
		m := decode(t, ev)
		if m["object"] != "chat.completion.chunk" || m["model"] != "share/claude-test" || m["id"] != "msg_9" {
			t.Errorf("event %d = %v", i, m)
		}
		choice := m["choices"].([]any)[0].(map[string]any)
		if c, ok := choice["delta"].(map[string]any)["content"].(string); ok {
			text += c
		}
		if i == 3 && choice["finish_reason"] != "stop" {
			t.Errorf("final finish_reason = %v", choice["finish_reason"])
		}
	}
	if text != "Hello" {
		t.Errorf("streamed text = %q", text)
	}
	usage := decode(t, events[4])["usage"].(map[string]any)
	if usage["prompt_tokens"] != float64(20) || usage["completion_tokens"] != float64(42) {
		t.Errorf("client usage = %v", usage)
	}

	want := &accounting.TokenUsage{Input: 10, Output: 42, CacheRead: 5, CacheWrite: 3,
		Other: map[string]int64{accounting.OtherCacheWrite1h: 2, accounting.OtherWebSearchRequests: 1}}
	if !reflect.DeepEqual(res.Usage, want) || res.Outcome != outcomeCompleted || res.UnmodelledPricing {
		t.Errorf("result = %+v usage %+v, want %+v", res, res.Usage, want)
	}
}

func TestAnthropicStreamErrorEvent(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeSSE(w, "message_start", `{"type":"message_start","message":{"id":"msg_9","usage":{"input_tokens":10,"output_tokens":1}}}`)
		writeSSE(w, "error", `{"type":"error","error":{"type":"overloaded_error","message":"internal detail"}}`)
	})
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindAnthropic, srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "m", 16))
	if !errors.Is(err, errUpstream) || res.Outcome != outcomeUpstreamError || !res.WroteResponse {
		t.Fatalf("err %v, result %+v", err, res)
	}
	if res.Usage != nil {
		t.Errorf("usage = %+v, want nil: counts before the error are partial", res.Usage)
	}
	assertGenericErrorEnd(t, rec.Body.String(), "upstream_error")
}

func TestAnthropicStreamCancelledDropsPartialUsage(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeSSE(w, "message_start", `{"type":"message_start","message":{"id":"msg_9","usage":{"input_tokens":10,"output_tokens":1}}}`)
		<-r.Context().Done()
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindAnthropic, srv.URL).do(ctx, cancelOnWrite{rec, cancel},
		chatRequest(t, `{"model":"s/m","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "m", 16))
	if !errors.Is(err, context.Canceled) || res.Outcome != outcomeCancelled {
		t.Fatalf("err %v, result %+v", err, res)
	}
	if res.Usage != nil {
		t.Errorf("usage = %+v, want nil: message_start counts are partial", res.Usage)
	}
	assertGenericErrorEnd(t, rec.Body.String(), "request_cancelled")
}

func TestAnthropicCancelledBeforeResponse(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) { <-r.Context().Done() })
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindAnthropic, srv.URL).do(ctx, rec,
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 16))
	if !errors.Is(err, context.Canceled) || res.Outcome != outcomeCancelled || res.WroteResponse || res.Usage != nil {
		t.Fatalf("err %v, result %+v", err, res)
	}
}

func TestAnthropicUnmodelledPricing(t *testing.T) {
	for usage, want := range map[string]bool{
		`"service_tier":"standard","inference_geo":"not_available"`: false,
		`"service_tier":"priority"`:                                 true,
		`"service_tier":"batch"`:                                    true,
		`"inference_geo":"us"`:                                      true,
		`"speed":"fast"`:                                            true,
		`"speed":"standard"`:                                        false,
	} {
		t.Run(usage, func(t *testing.T) {
			srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"id":"m","content":[],"stop_reason":"end_turn","usage":{"input_tokens":1,"output_tokens":1,` + usage + `}}`))
			})
			res, err := testUpstream(kindAnthropic, srv.URL).do(context.Background(), httptest.NewRecorder(),
				chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 16))
			if err != nil || res.UnmodelledPricing != want || res.Usage == nil {
				t.Fatalf("err %v, unmodelled %v (want %v), usage %+v", err, res.UnmodelledPricing, want, res.Usage)
			}
		})
	}
}

func TestAnthropicRejectsUnsupportedContent(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {})
	for name, body := range map[string]string{
		"remote image URL":       `{"model":"s/m","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://example.invalid/a.png"}}]}]}`,
		"svg data URL":           `{"model":"s/m","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"data:image/svg+xml;base64,PHN2Zz4="}}]}]}`,
		"image in system":        `{"model":"s/m","messages":[{"role":"system","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBO"}}]},{"role":"user","content":"hi"}]}`,
		"tool call without name": `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"assistant","content":null,"tool_calls":[{"id":"c","type":"function"}]}]}`,
		"tool call bad JSON":     `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"assistant","tool_calls":[{"id":"c","type":"function","function":{"name":"f","arguments":"{not json"}}]}]}`,
		"tool call array args":   `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"assistant","tool_calls":[{"id":"c","type":"function","function":{"name":"f","arguments":"[1]"}}]}]}`,
		"tool without call id":   `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"tool","content":"42"}]}`,
		"tool_choice no tools":   `{"model":"s/m","tool_choice":"required","messages":[{"role":"user","content":"hi"}]}`,
		"required, empty tools":  `{"model":"s/m","tools":[],"tool_choice":"required","messages":[{"role":"user","content":"hi"}]}`,
		"named, empty tools":     `{"model":"s/m","tools":[],"tool_choice":{"type":"function","function":{"name":"f"}},"messages":[{"role":"user","content":"hi"}]}`,
		"non-array tools":        `{"model":"s/m","tools":{"type":"function"},"messages":[{"role":"user","content":"hi"}]}`,
		"non-function tool":      `{"model":"s/m","tools":[{"type":"web_search"}],"messages":[{"role":"user","content":"hi"}]}`,
		"legacy functions":       `{"model":"s/m","functions":[{"name":"f"}],"messages":[{"role":"user","content":"hi"}]}`,
		"empty assistant":        `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"assistant","content":""}]}`,
		"empty content":          `{"model":"s/m","messages":[{"role":"user","content":""}]}`,
		"only system":            `{"model":"s/m","messages":[{"role":"system","content":"x"}]}`,
		"temperature 2":          `{"model":"s/m","temperature":2,"messages":[{"role":"user","content":"hi"}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			res, err := testUpstream(kindAnthropic, srv.URL).do(context.Background(), rec, chatRequest(t, body, "m", 16))
			var ve *validationError
			if !errors.As(err, &ve) || res.WroteResponse || rec.Body.Len() != 0 {
				t.Fatalf("err = %v, wrote %q; want *ValidationError and nothing written", err, rec.Body.String())
			}
		})
	}
	select {
	case <-seen:
		t.Fatal("upstream was contacted for an invalid request")
	default:
	}
}
