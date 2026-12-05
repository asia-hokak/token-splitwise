package proxy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

func responsesUpstream(baseURL string) upstream {
	u := testUpstream(kindOpenAI, baseURL)
	u.ResponsesAPI = true
	return u
}

const responsesCompleted = `{"id":"resp_1","object":"response","status":"completed","incomplete_details":null,"service_tier":"default",
 "output":[
  {"id":"rs_1","type":"reasoning","summary":[]},
  {"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[
    {"type":"output_text","text":"Hello","annotations":[]},{"type":"output_text","text":" there","annotations":[]}]}],
 "usage":{"input_tokens":100,"input_tokens_details":{"cached_tokens":30,"cache_write_tokens":0},
  "output_tokens":50,"output_tokens_details":{"reasoning_tokens":20},"total_tokens":150}}`

func TestResponsesRequestTranslation(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(responsesCompleted))
	})
	body := `{"model":"share/gpt-test","max_tokens":9000,"temperature":0.5,"top_p":0.9,"service_tier":"default","n":1,
	 "parallel_tool_calls":false,
	 "tool_choice":{"type":"function","function":{"name":"get_weather"}},
	 "tools":[{"type":"function","function":{"name":"get_weather","description":"Look up weather","strict":true,
	           "parameters":{"type":"object","properties":{"city":{"type":"string"}}}}},
	          {"type":"function","function":{"name":"now"}}],
	 "messages":[
	  {"role":"system","content":"Be brief."},
	  {"role":"developer","content":[{"type":"text","text":"No lists."}]},
	  {"role":"user","content":[{"type":"text","text":"Weather?"},{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0KGgo=","detail":"low"}}]},
	  {"role":"assistant","content":[{"type":"text","text":"Check"},{"type":"text","text":"ing."}],"tool_calls":[
	    {"id":"call_a","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Taipei\"}"}},
	    {"id":"call_b","type":"function","function":{"name":"now","arguments":"{}"}}]},
	  {"role":"tool","tool_call_id":"call_a","content":"sunny"},
	  {"role":"tool","tool_call_id":"call_b","content":[{"type":"text","text":"noon"}]},
	  {"role":"user","content":"Thanks"}]}`
	_, err := responsesUpstream(srv.URL+"/v1").do(context.Background(), httptest.NewRecorder(), chatRequest(t, body, "gpt-test", 300))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}

	up := <-seen
	if up.path != "/v1/responses" {
		t.Errorf("path = %q", up.path)
	}
	if got := up.header.Get("Authorization"); got != "Bearer "+fakeCredential {
		t.Errorf("Authorization = %q", got)
	}
	msg := func(role string, content any) map[string]any {
		return map[string]any{"type": "message", "role": role, "content": content}
	}
	inputText := func(s string) map[string]any { return map[string]any{"type": "input_text", "text": s} }
	want := map[string]any{
		"model": "gpt-test", "max_output_tokens": float64(300), "store": false,
		"temperature": 0.5, "top_p": 0.9, "service_tier": "default", "parallel_tool_calls": false,
		"tool_choice": map[string]any{"type": "function", "name": "get_weather"},
		"tools": []any{
			map[string]any{"type": "function", "name": "get_weather", "description": "Look up weather", "strict": true,
				"parameters": map[string]any{"type": "object", "properties": map[string]any{"city": map[string]any{"type": "string"}}}},
			map[string]any{"type": "function", "name": "now", "strict": false,
				"parameters": map[string]any{"type": "object", "properties": map[string]any{}}},
		},
		"input": []any{
			msg("system", "Be brief."),
			msg("developer", []any{inputText("No lists.")}),
			msg("user", []any{inputText("Weather?"),
				map[string]any{"type": "input_image", "image_url": "data:image/png;base64,iVBORw0KGgo=", "detail": "low"}}),
			msg("assistant", "Checking."),
			map[string]any{"type": "function_call", "call_id": "call_a", "name": "get_weather", "arguments": `{"city":"Taipei"}`},
			map[string]any{"type": "function_call", "call_id": "call_b", "name": "now", "arguments": "{}"},
			map[string]any{"type": "function_call_output", "call_id": "call_a", "output": "sunny"},
			map[string]any{"type": "function_call_output", "call_id": "call_b", "output": []any{inputText("noon")}},
			msg("user", "Thanks"),
		},
	}
	if !reflect.DeepEqual(up.body, want) {
		got, _ := json.MarshalIndent(up.body, "", " ")
		t.Errorf("upstream body = %s", got)
	}
}

func TestResponsesStreamRequestAndDefaults(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {})
	_, _ = responsesUpstream(srv.URL).do(context.Background(), httptest.NewRecorder(),
		chatRequest(t, `{"model":"s/m","stream":true,"stream_options":{"include_usage":false},"tool_choice":"required",
		 "tools":[{"type":"function","function":{"name":"f"}}],
		 "messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://example.invalid/a.png"}}]}]}`, "m", 64))
	up := <-seen
	if up.body["stream"] != true || up.body["store"] != false || up.body["tool_choice"] != "required" {
		t.Errorf("upstream body = %v", up.body)
	}
	if _, ok := up.body["stream_options"]; ok {
		t.Errorf("chat stream_options forwarded: %v", up.body["stream_options"])
	}
	wantInput := []any{map[string]any{"type": "message", "role": "user", "content": []any{
		map[string]any{"type": "input_image", "image_url": "https://example.invalid/a.png", "detail": "auto"}}}}
	if !reflect.DeepEqual(up.body["input"], wantInput) {
		t.Errorf("input = %v", up.body["input"])
	}
}

// OpenCode sends tools: [] once a conversation has tool history but no tools are active
// (openai-chat.ts:899-903, v2.4.1), as on a compaction request.
func TestResponsesEmptyToolsCountAsAbsent(t *testing.T) {
	const history = `"messages":[{"role":"user","content":"hi"},
		{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]},
		{"role":"tool","tool_call_id":"c1","content":"ok"}]`
	for name, extra := range map[string]string{
		"no tool_choice":   ``,
		"tool_choice auto": `"tool_choice":"auto",`,
		"tool_choice none": `"tool_choice":"none",`,
	} {
		t.Run(name, func(t *testing.T) {
			srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(responsesCompleted)) })
			_, err := responsesUpstream(srv.URL).do(context.Background(), httptest.NewRecorder(),
				chatRequest(t, `{"model":"s/m","tools":[],`+extra+history+`}`, "m", 64))
			if err != nil {
				t.Fatal(err)
			}
			up := <-seen
			for _, field := range []string{"tools", "tool_choice"} {
				if v, ok := up.body[field]; ok {
					t.Errorf("%s sent upstream: %v", field, v)
				}
			}
		})
	}
}

func TestResponsesNonStream(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(responsesCompleted))
	})
	rec := httptest.NewRecorder()
	res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"share/gpt-test","messages":[{"role":"user","content":"hi"}]}`, "gpt-test", 64))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	want := &accounting.TokenUsage{Input: 70, CacheRead: 30, Output: 30, Reasoning: 20}
	if !reflect.DeepEqual(res.Usage, want) || res.UsageInconsistent || res.UnmodelledPricing || res.Outcome != outcomeCompleted || !res.WroteResponse {
		t.Errorf("result = %+v usage %+v, want usage %+v", res, res.Usage, want)
	}

	got := decode(t, rec.Body.String())
	choice := got["choices"].([]any)[0].(map[string]any)
	msg := choice["message"].(map[string]any)
	if got["object"] != "chat.completion" || got["id"] != "resp_1" || got["model"] != "share/gpt-test" ||
		msg["role"] != "assistant" || msg["content"] != "Hello there" || choice["finish_reason"] != "stop" {
		t.Errorf("client response = %v", got)
	}
	wantUsage := map[string]any{"prompt_tokens": float64(100), "completion_tokens": float64(50), "total_tokens": float64(150),
		"prompt_tokens_details":     map[string]any{"cached_tokens": float64(30)},
		"completion_tokens_details": map[string]any{"reasoning_tokens": float64(20)}}
	if !reflect.DeepEqual(got["usage"], wantUsage) {
		t.Errorf("client usage = %v", got["usage"])
	}
}

func TestResponsesNonStreamToolCallsAndRefusal(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"resp_t","status":"completed","output":[
		 {"type":"function_call","id":"fc_1","call_id":"call_1","name":"get_weather","arguments":"{\"city\":\"Taipei\"}","status":"completed"},
		 {"type":"function_call","id":"fc_2","call_id":"call_2","name":"now","arguments":"{}","status":"completed"}],
		 "usage":{"input_tokens":5,"output_tokens":9}}`))
	})
	rec := httptest.NewRecorder()
	res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","tools":[{"type":"function","function":{"name":"get_weather"}}],"messages":[{"role":"user","content":"hi"}]}`, "m", 64))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	choice := decode(t, rec.Body.String())["choices"].([]any)[0].(map[string]any)
	msg := choice["message"].(map[string]any)
	wantCalls := []any{
		map[string]any{"id": "call_1", "type": "function", "function": map[string]any{"name": "get_weather", "arguments": `{"city":"Taipei"}`}},
		map[string]any{"id": "call_2", "type": "function", "function": map[string]any{"name": "now", "arguments": "{}"}},
	}
	if choice["finish_reason"] != "tool_calls" || msg["content"] != nil || !reflect.DeepEqual(msg["tool_calls"], wantCalls) {
		t.Errorf("client choice = %v", choice)
	}
	if !reflect.DeepEqual(res.Usage, &accounting.TokenUsage{Input: 5, Output: 9}) {
		t.Errorf("usage = %+v", res.Usage)
	}

	srv, _ = mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"resp_r","status":"completed","output":[{"type":"message","role":"assistant",
		 "content":[{"type":"refusal","refusal":"I can't help with that."}]}],"usage":{"input_tokens":5,"output_tokens":6}}`))
	})
	rec = httptest.NewRecorder()
	if _, err := responsesUpstream(srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64)); err != nil {
		t.Fatalf("Do: %v", err)
	}
	choice = decode(t, rec.Body.String())["choices"].([]any)[0].(map[string]any)
	msg = choice["message"].(map[string]any)
	if msg["refusal"] != "I can't help with that." || msg["content"] != nil || choice["finish_reason"] != "stop" {
		t.Errorf("client choice = %v", choice)
	}
}

func TestResponsesFinishReasons(t *testing.T) {
	for _, tc := range []struct {
		status, reason string
		toolCalls      bool
		want           string
	}{
		{"completed", "", false, "stop"},
		{"completed", "", true, "tool_calls"},
		{"incomplete", "max_output_tokens", false, "length"},
		{"incomplete", "max_output_tokens", true, "length"},
		{"incomplete", "content_filter", false, "content_filter"},
	} {
		r := responsesResponse{Status: tc.status}
		if tc.reason != "" {
			r.IncompleteDetails = &struct {
				Reason string `json:"reason"`
			}{tc.reason}
		}
		if got := r.finishReason(tc.toolCalls); got != tc.want {
			t.Errorf("%+v: finish_reason %q, want %q", tc, got, tc.want)
		}
	}
}

func TestResponsesNonStreamNotFinishedIsUpstreamError(t *testing.T) {
	for _, status := range []string{"failed", "in_progress", "cancelled", ""} {
		t.Run(status, func(t *testing.T) {
			srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"id":"resp_f","status":"` + status + `","error":{"code":"server_error","message":"internal detail"},
				 "output":[],"usage":{"input_tokens":5,"output_tokens":1}}`))
			})
			rec := httptest.NewRecorder()
			res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
				chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64))
			if !errors.Is(err, errUpstream) || strings.Contains(err.Error(), "internal detail") ||
				res.Outcome != outcomeUpstreamError || res.WroteResponse || res.Usage != nil || rec.Body.Len() != 0 {
				t.Fatalf("err %v, result %+v, wrote %q", err, res, rec.Body.String())
			}
		})
	}
}

func TestResponsesNonStreamIncompleteIsBilledAsLength(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"resp_i","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},
		 "output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Partial"}]}],
		 "usage":{"input_tokens":5,"output_tokens":64}}`))
	})
	rec := httptest.NewRecorder()
	res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64))
	if err != nil || res.Outcome != outcomeCompleted || res.Usage == nil || res.Usage.Output != 64 {
		t.Fatalf("err %v, result %+v", err, res)
	}
	choice := decode(t, rec.Body.String())["choices"].([]any)[0].(map[string]any)
	if choice["finish_reason"] != "length" || choice["message"].(map[string]any)["content"] != "Partial" {
		t.Errorf("client choice = %v", choice)
	}
}

func TestResponsesMissingUsageIsNil(t *testing.T) {
	for name, usage := range map[string]string{"absent": ``, "null": `,"usage":null`} {
		t.Run(name, func(t *testing.T) {
			srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"id":"resp_1","status":"completed","output":[]` + usage + `}`))
			})
			rec := httptest.NewRecorder()
			res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
				chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64))
			if err != nil || res.Usage != nil || res.Outcome != outcomeCompleted {
				t.Fatalf("err %v, result %+v", err, res)
			}
			if _, ok := decode(t, rec.Body.String())["usage"]; ok {
				t.Fatalf("client got a usage object for an upstream without usage")
			}
		})
	}
}

func TestResponsesUsageMapping(t *testing.T) {
	tests := []struct {
		name         string
		raw          string
		want         *accounting.TokenUsage
		inconsistent bool
	}{
		{"no output total", `{"input_tokens":5}`, nil, false},
		{"no input total", `{"output_tokens":5}`, nil, false},
		{"no details", `{"input_tokens":5,"output_tokens":7}`, &accounting.TokenUsage{Input: 5, Output: 7}, false},
		{"null details", `{"input_tokens":5,"output_tokens":7,"input_tokens_details":null,"output_tokens_details":null}`,
			&accounting.TokenUsage{Input: 5, Output: 7}, false},
		{"cached and reasoning", `{"input_tokens":100,"input_tokens_details":{"cached_tokens":40},"output_tokens":30,"output_tokens_details":{"reasoning_tokens":25}}`,
			&accounting.TokenUsage{Input: 60, CacheRead: 40, Output: 5, Reasoning: 25}, false},
		{"cached above input", `{"input_tokens":5,"input_tokens_details":{"cached_tokens":9},"output_tokens":7}`,
			&accounting.TokenUsage{Input: 0, CacheRead: 5, Output: 7}, true},
		{"reasoning above output", `{"input_tokens":5,"output_tokens":7,"output_tokens_details":{"reasoning_tokens":8}}`,
			&accounting.TokenUsage{Input: 5, Output: 0, Reasoning: 7}, true},
		{"negative input", `{"input_tokens":-1,"output_tokens":7}`, &accounting.TokenUsage{Output: 7}, true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			var u *responsesUsage
			if err := json.Unmarshal([]byte(tc.raw), &u); err != nil {
				t.Fatal(err)
			}
			got, inconsistent := u.tokenUsage()
			if !reflect.DeepEqual(got, tc.want) || inconsistent != tc.inconsistent {
				t.Fatalf("got %+v inconsistent=%v, want %+v inconsistent=%v", got, inconsistent, tc.want, tc.inconsistent)
			}
		})
	}
}

func TestResponsesUnmodelledServiceTier(t *testing.T) {
	for tier, want := range map[string]bool{`"default"`: false, `"auto"`: false, `null`: false, `"flex"`: true, `"priority"`: true, `"scale"`: true} {
		t.Run(tier, func(t *testing.T) {
			srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"id":"r","status":"completed","output":[],"service_tier":` + tier + `,"usage":{"input_tokens":1,"output_tokens":1}}`))
			})
			res, err := responsesUpstream(srv.URL).do(context.Background(), httptest.NewRecorder(),
				chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64))
			if err != nil || res.UnmodelledPricing != want || res.Usage == nil {
				t.Fatalf("err %v, unmodelled %v (want %v), usage %+v", err, res.UnmodelledPricing, want, res.Usage)
			}
		})
	}
}

func writeResponsesEvent(w http.ResponseWriter, data string) {
	var ev struct {
		Type string `json:"type"`
	}
	_ = json.Unmarshal([]byte(data), &ev)
	writeSSE(w, ev.Type, data)
}

// streamResponse sends a response object as a streaming upstream would: each output item in
// its own output_item.done event, then the terminal event, whose response carries the output
// only when inline.
func streamResponse(t *testing.T, w http.ResponseWriter, response string, inline bool) {
	t.Helper()
	var r map[string]json.RawMessage
	if err := json.Unmarshal([]byte(response), &r); err != nil {
		t.Fatal(err)
	}
	var output []json.RawMessage
	_ = json.Unmarshal(r["output"], &output)
	writeResponsesEvent(w, `{"type":"response.created","response":{"id":`+string(r["id"])+`,"status":"in_progress","output":[]}}`)
	for i, item := range output {
		writeResponsesEvent(w, fmt.Sprintf(`{"type":"response.output_item.done","output_index":%d,"item":%s}`, i, item))
	}
	if !inline {
		r["output"] = json.RawMessage(`[]`)
	}
	terminal := "response.completed"
	if string(r["status"]) == `"incomplete"` {
		terminal = "response.incomplete"
	}
	writeResponsesEvent(w, fmt.Sprintf(`{"type":%q,"response":%s}`, terminal, mustJSON(r)))
}

func TestResponsesStream(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		writeResponsesEvent(w, `{"type":"response.created","sequence_number":0,"response":{"id":"resp_9","status":"in_progress","output":[],"usage":null}}`)
		writeResponsesEvent(w, `{"type":"response.in_progress","sequence_number":1,"response":{"id":"resp_9","status":"in_progress"}}`)
		writeResponsesEvent(w, `{"type":"response.output_item.added","sequence_number":2,"output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[]}}`)
		writeResponsesEvent(w, `{"type":"response.output_item.done","sequence_number":3,"output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[]}}`)
		writeResponsesEvent(w, `{"type":"response.output_item.added","sequence_number":4,"output_index":1,"item":{"id":"msg_1","type":"message","role":"assistant","status":"in_progress","content":[]}}`)
		writeResponsesEvent(w, `{"type":"response.content_part.added","sequence_number":5,"output_index":1,"content_index":0,"item_id":"msg_1","part":{"type":"output_text","text":""}}`)
		writeResponsesEvent(w, `{"type":"response.output_text.delta","sequence_number":6,"output_index":1,"content_index":0,"item_id":"msg_1","delta":"Hel","logprobs":[]}`)
		writeResponsesEvent(w, `{"type":"response.output_text.delta","sequence_number":7,"output_index":1,"content_index":0,"item_id":"msg_1","delta":"lo","logprobs":[]}`)
		writeResponsesEvent(w, `{"type":"response.output_text.done","sequence_number":8,"output_index":1,"content_index":0,"item_id":"msg_1","text":"Hello"}`)
		writeResponsesEvent(w, `{"type":"response.output_item.done","sequence_number":9,"output_index":1,"item":{"id":"msg_1","type":"message","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Hello"}]}}`)
		writeResponsesEvent(w, `{"type":"response.completed","sequence_number":10,"response":{"id":"resp_9","status":"completed","service_tier":"default",
		 "output":[{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"output_text","text":"Hello"}]}],
		 "usage":{"input_tokens":12,"input_tokens_details":{"cached_tokens":2},"output_tokens":40,"output_tokens_details":{"reasoning_tokens":25},"total_tokens":52}}}`)
	})
	rec := httptest.NewRecorder()
	res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"share/gpt-test","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "gpt-test", 64))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	if rec.Header().Get("Content-Type") != "text/event-stream" {
		t.Errorf("Content-Type = %q", rec.Header().Get("Content-Type"))
	}

	events := clientEvents(t, rec.Body.String())
	if len(events) != 6 || events[5] != "[DONE]" {
		t.Fatalf("client events = %q", events)
	}
	var text string
	for i, ev := range events[:4] {
		m := decode(t, ev)
		if m["object"] != "chat.completion.chunk" || m["model"] != "share/gpt-test" || m["id"] != "resp_9" {
			t.Errorf("event %d = %v", i, m)
		}
		choice := m["choices"].([]any)[0].(map[string]any)
		delta := choice["delta"].(map[string]any)
		if i == 0 && delta["role"] != "assistant" {
			t.Errorf("first delta = %v", delta)
		}
		if c, ok := delta["content"].(string); ok {
			text += c
		}
		if want := map[bool]any{true: "stop"}[i == 3]; choice["finish_reason"] != want {
			t.Errorf("event %d finish_reason = %v, want %v", i, choice["finish_reason"], want)
		}
	}
	if text != "Hello" {
		t.Errorf("streamed text = %q", text)
	}
	final := decode(t, events[4])
	usage := final["usage"].(map[string]any)
	if len(final["choices"].([]any)) != 0 || usage["prompt_tokens"] != float64(12) || usage["completion_tokens"] != float64(40) || usage["total_tokens"] != float64(52) {
		t.Errorf("usage chunk = %v", final)
	}

	want := &accounting.TokenUsage{Input: 10, CacheRead: 2, Output: 15, Reasoning: 25}
	if !reflect.DeepEqual(res.Usage, want) || res.Outcome != outcomeCompleted || !res.WroteResponse || res.UnmodelledPricing {
		t.Errorf("result = %+v usage %+v, want %+v", res, res.Usage, want)
	}
}

func TestResponsesStreamedToolCalls(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeResponsesEvent(w, `{"type":"response.created","response":{"id":"resp_s","status":"in_progress"}}`)
		writeResponsesEvent(w, `{"type":"response.output_item.added","output_index":0,"item":{"id":"msg_1","type":"message","role":"assistant","content":[]}}`)
		writeResponsesEvent(w, `{"type":"response.output_text.delta","output_index":0,"content_index":0,"item_id":"msg_1","delta":"Checking."}`)
		writeResponsesEvent(w, `{"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_a","name":"get_weather","arguments":""}}`)
		writeResponsesEvent(w, `{"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_1","delta":""}`)
		writeResponsesEvent(w, `{"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_1","delta":"{\"city\": \"Tai"}`)
		writeResponsesEvent(w, `{"type":"response.function_call_arguments.delta","output_index":1,"item_id":"fc_1","delta":"pei\"}"}`)
		writeResponsesEvent(w, `{"type":"response.function_call_arguments.done","output_index":1,"item_id":"fc_1","arguments":"{\"city\": \"Taipei\"}"}`)
		writeResponsesEvent(w, `{"type":"response.output_item.done","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_a","name":"get_weather","arguments":"{\"city\": \"Taipei\"}"}}`)
		writeResponsesEvent(w, `{"type":"response.output_item.added","output_index":2,"item":{"id":"fc_2","type":"function_call","call_id":"call_b","name":"now","arguments":""}}`)
		writeResponsesEvent(w, `{"type":"response.output_item.done","output_index":2,"item":{"id":"fc_2","type":"function_call","call_id":"call_b","name":"now","arguments":"{}"}}`)
		writeResponsesEvent(w, `{"type":"response.completed","response":{"id":"resp_s","status":"completed","usage":{"input_tokens":10,"output_tokens":30}}}`)
	})
	rec := httptest.NewRecorder()
	res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","stream":true,"tools":[{"type":"function","function":{"name":"get_weather"}},{"type":"function","function":{"name":"now"}}],
		 "messages":[{"role":"user","content":"hi"}]}`, "m", 64))
	if err != nil || res.Outcome != outcomeCompleted {
		t.Fatalf("err %v, result %+v", err, res)
	}
	calls, text, finish := reassembleStream(t, rec.Body.String())
	want := []streamedToolCall{
		{ID: "call_a", Type: "function", Name: "get_weather", Arguments: `{"city": "Taipei"}`},
		{ID: "call_b", Type: "function", Name: "now", Arguments: `{}`},
	}
	if !reflect.DeepEqual(calls, want) || text != "Checking." || finish != "tool_calls" {
		t.Fatalf("reassembled calls %+v text %q finish %q; want %+v", calls, text, finish, want)
	}
	if res.Usage == nil || res.Usage.Output != 30 {
		t.Errorf("usage = %+v", res.Usage)
	}
}

type streamedToolCall struct{ ID, Type, Name, Arguments string }

func reassembleStream(t *testing.T, body string) (calls []streamedToolCall, text, finish string) {
	t.Helper()
	events := clientEvents(t, body)
	if events[len(events)-1] != "[DONE]" {
		t.Fatalf("stream did not end with [DONE]: %q", events)
	}
	for _, ev := range events[:len(events)-1] {
		var c struct {
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    *int   `json:"index"`
						ID       string `json:"id"`
						Type     string `json:"type"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
				FinishReason *string `json:"finish_reason"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(ev), &c); err != nil {
			t.Fatalf("decode %q: %v", ev, err)
		}
		for _, ch := range c.Choices {
			text += ch.Delta.Content
			if ch.FinishReason != nil {
				finish = *ch.FinishReason
			}
			for _, tc := range ch.Delta.ToolCalls {
				if tc.Index == nil {
					t.Fatalf("tool call delta without index: %s", ev)
				}
				for len(calls) <= *tc.Index {
					calls = append(calls, streamedToolCall{})
				}
				call := &calls[*tc.Index]
				if tc.ID != "" {
					call.ID, call.Type, call.Name = tc.ID, tc.Type, tc.Function.Name
				}
				call.Arguments += tc.Function.Arguments
			}
		}
	}
	return calls, text, finish
}

func TestResponsesStreamIncomplete(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeResponsesEvent(w, `{"type":"response.created","response":{"id":"resp_i","status":"in_progress"}}`)
		writeResponsesEvent(w, `{"type":"response.output_text.delta","output_index":0,"content_index":0,"item_id":"m","delta":"Partial"}`)
		writeResponsesEvent(w, `{"type":"response.incomplete","response":{"id":"resp_i","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},
		 "usage":{"input_tokens":3,"output_tokens":64}}}`)
	})
	rec := httptest.NewRecorder()
	res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "m", 64))
	if err != nil || res.Outcome != outcomeCompleted || !reflect.DeepEqual(res.Usage, &accounting.TokenUsage{Input: 3, Output: 64}) {
		t.Fatalf("err %v, result %+v usage %+v", err, res, res.Usage)
	}
	if _, text, finish := reassembleStream(t, rec.Body.String()); text != "Partial" || finish != "length" {
		t.Errorf("text %q finish %q", text, finish)
	}
}

func TestResponsesStreamWithoutUsageSendsNoUsageChunk(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeResponsesEvent(w, `{"type":"response.created","response":{"id":"resp_n"}}`)
		writeResponsesEvent(w, `{"type":"response.completed","response":{"id":"resp_n","status":"completed","usage":null}}`)
	})
	rec := httptest.NewRecorder()
	res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "m", 64))
	if err != nil || res.Outcome != outcomeCompleted || res.Usage != nil {
		t.Fatalf("err %v, result %+v", err, res)
	}
	if strings.Contains(rec.Body.String(), `"usage"`) {
		t.Errorf("client got usage: %s", rec.Body.String())
	}
}

func TestResponsesStreamFailures(t *testing.T) {
	created := `{"type":"response.created","response":{"id":"resp_f","status":"in_progress"}}`
	for name, last := range map[string]string{
		"response.failed": `{"type":"response.failed","response":{"id":"resp_f","status":"failed","error":{"code":"server_error","message":"internal detail"},
		  "usage":{"input_tokens":10,"output_tokens":3}}}`,
		"error":            `{"type":"error","code":"server_error","message":"internal detail","param":null}`,
		"no terminal":      `{"type":"response.output_text.delta","output_index":0,"content_index":0,"item_id":"m","delta":"Hi"}`,
		"orphan arguments": `{"type":"response.function_call_arguments.delta","output_index":4,"item_id":"fc","delta":"{}"}`,
	} {
		t.Run(name, func(t *testing.T) {
			srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				writeResponsesEvent(w, created)
				writeResponsesEvent(w, last)
			})
			rec := httptest.NewRecorder()
			res, err := responsesUpstream(srv.URL).do(context.Background(), rec,
				chatRequest(t, `{"model":"s/m","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "m", 16))
			if !errors.Is(err, errUpstream) || res.Outcome != outcomeUpstreamError || !res.WroteResponse || res.Usage != nil {
				t.Fatalf("err %v, result %+v", err, res)
			}
			if strings.Contains(rec.Body.String(), "internal detail") {
				t.Fatalf("upstream error detail reached the client: %s", rec.Body.String())
			}
			assertGenericErrorEnd(t, rec.Body.String(), "upstream_error")
		})
	}
}

func TestResponsesStreamCancelledDropsUsage(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeResponsesEvent(w, `{"type":"response.created","response":{"id":"resp_c","status":"in_progress"}}`)
		<-r.Context().Done()
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec := httptest.NewRecorder()
	res, err := responsesUpstream(srv.URL).do(ctx, cancelOnWrite{rec, cancel},
		chatRequest(t, `{"model":"s/m","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "m", 16))
	if !errors.Is(err, context.Canceled) || res.Outcome != outcomeCancelled || res.Usage != nil {
		t.Fatalf("err %v, result %+v", err, res)
	}
	assertGenericErrorEnd(t, rec.Body.String(), "request_cancelled")
}

func TestResponsesRejectsUntranslatable(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {})
	const hi = `"messages":[{"role":"user","content":"hi"}]`
	for name, body := range map[string]string{
		"stop":                   `{"model":"s/m","stop":"END",` + hi + `}`,
		"seed":                   `{"model":"s/m","seed":7,` + hi + `}`,
		"presence_penalty":       `{"model":"s/m","presence_penalty":0.5,` + hi + `}`,
		"response_format":        `{"model":"s/m","response_format":{"type":"json_object"},` + hi + `}`,
		"logprobs":               `{"model":"s/m","logprobs":true,` + hi + `}`,
		"user":                   `{"model":"s/m","user":"u",` + hi + `}`,
		"store":                  `{"model":"s/m","store":true,` + hi + `}`,
		"legacy functions":       `{"model":"s/m","functions":[{"name":"f"}],` + hi + `}`,
		"function role":          `{"model":"s/m","messages":[{"role":"function","name":"f","content":"x"}]}`,
		"legacy function_call":   `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"assistant","function_call":{"name":"f","arguments":"{}"}}]}`,
		"file part":              `{"model":"s/m","messages":[{"role":"user","content":[{"type":"file","file":{"file_id":"f"}}]}]}`,
		"image in system":        `{"model":"s/m","messages":[{"role":"system","content":[{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBO"}}]},{"role":"user","content":"hi"}]}`,
		"refusal part":           `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"assistant","content":[{"type":"refusal","refusal":"no"}]}]}`,
		"empty content":          `{"model":"s/m","messages":[{"role":"user","content":""}]}`,
		"empty assistant":        `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"assistant","content":""}]}`,
		"tool call without name": `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"assistant","tool_calls":[{"id":"c","type":"function"}]}]}`,
		"tool without call id":   `{"model":"s/m","messages":[{"role":"user","content":"hi"},{"role":"tool","content":"42"}]}`,
		"non-function tool":      `{"model":"s/m","tools":[{"type":"web_search"}],` + hi + `}`,
		"bad tool_choice":        `{"model":"s/m","tools":[{"type":"function","function":{"name":"f"}}],"tool_choice":"any",` + hi + `}`,
		"tools not an array":     `{"model":"s/m","tools":{},` + hi + `}`,
		"required without tools": `{"model":"s/m","tools":[],"tool_choice":"required",` + hi + `}`,
		"named without tools":    `{"model":"s/m","tool_choice":{"type":"function","function":{"name":"f"}},` + hi + `}`,
		"temperature 3":          `{"model":"s/m","temperature":3,` + hi + `}`,
		"top_p 2":                `{"model":"s/m","top_p":2,` + hi + `}`,
	} {
		t.Run(name, func(t *testing.T) {
			rec := httptest.NewRecorder()
			res, err := responsesUpstream(srv.URL).do(context.Background(), rec, chatRequest(t, body, "m", 64))
			var ve *validationError
			if !errors.As(err, &ve) || res.WroteResponse || rec.Body.Len() != 0 {
				t.Fatalf("err = %v, wrote %q; want *validationError and nothing written", err, rec.Body.String())
			}
		})
	}
	t.Run("max output below the documented minimum", func(t *testing.T) {
		_, err := responsesUpstream(srv.URL).do(context.Background(), httptest.NewRecorder(),
			chatRequest(t, `{"model":"s/m","max_tokens":8,`+hi+`}`, "m", 8))
		var ve *validationError
		if !errors.As(err, &ve) {
			t.Fatalf("err = %v, want *validationError", err)
		}
	})
	select {
	case <-seen:
		t.Fatal("upstream was contacted for an invalid request")
	default:
	}
}
