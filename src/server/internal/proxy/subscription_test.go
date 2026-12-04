package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/klauspost/compress/zstd"
)

const fakeAccountID = "test-account"

// wireMock answers each wire API in its own shape, whatever the path prefix.
func wireMock(t *testing.T) (*httptest.Server, <-chan captured) {
	return mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		switch {
		case strings.HasSuffix(r.URL.Path, "/chat/completions"):
			_, _ = w.Write([]byte(`{"id":"c1","object":"chat.completion","choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],
				"usage":{"prompt_tokens":10,"completion_tokens":5}}`))
		case strings.HasSuffix(r.URL.Path, "/responses"):
			var body struct {
				Stream bool `json:"stream"`
			}
			_ = json.NewDecoder(r.Body).Decode(&body)
			if body.Stream {
				streamResponse(t, w, responsesCompleted, false)
				return
			}
			_, _ = w.Write([]byte(responsesCompleted))
		case strings.HasSuffix(r.URL.Path, "/messages"):
			_, _ = w.Write([]byte(`{"id":"msg_1","type":"message","role":"assistant","content":[{"type":"text","text":"hi"}],
				"stop_reason":"end_turn","usage":{"input_tokens":10,"output_tokens":5}}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	})
}

func subscriptionUpstream(kind, wire, baseURL string) upstream {
	u := testUpstream(kind, baseURL)
	u.WireAPI = wire
	if kind == kindChatGPTCodex {
		u.AccountID = []byte(fakeAccountID)
	}
	return u
}

func TestSubscriptionKindsPathsAndHeaders(t *testing.T) {
	bearer := map[string]string{"Authorization": "Bearer " + fakeCredential}
	copilot := func(more map[string]string) map[string]string {
		h := map[string]string{"Authorization": "Bearer " + fakeCredential, "Openai-Intent": "conversation-edits",
			"X-GitHub-Api-Version": "2026-08-01", "x-initiator": "user", "User-Agent": "token-splitwise"}
		maps.Copy(h, more)
		return h
	}
	for _, tc := range []struct {
		name, kind, wire, path string
		headers                map[string]string
		absent                 []string
	}{
		{"github_copilot chat_completions", kindGitHubCopilot, wireChatCompletions, "/chat/completions", copilot(nil),
			[]string{"x-api-key", "anthropic-version", "chatgpt-account-id", "originator"}},
		{"github_copilot responses", kindGitHubCopilot, wireResponses, "/responses", copilot(nil),
			[]string{"x-api-key", "anthropic-version", "chatgpt-account-id", "originator"}},
		{"github_copilot anthropic_messages", kindGitHubCopilot, wireAnthropicMessages, "/v1/messages",
			copilot(map[string]string{"anthropic-version": anthropicVersion}), []string{"x-api-key", "chatgpt-account-id", "originator"}},
		{"chatgpt_codex", kindChatGPTCodex, "", "/responses", map[string]string{
			"Authorization": "Bearer " + fakeCredential, "chatgpt-account-id": fakeAccountID,
			"originator": "opencode", "x-codex-beta-features": "remote_compaction_v2",
		}, []string{"x-api-key", "Openai-Intent", "X-GitHub-Api-Version", "x-initiator"}},
		{"opencode_go chat_completions", kindOpenCodeGo, wireChatCompletions, "/openai/v1/chat/completions", bearer,
			[]string{"x-api-key", "Openai-Intent", "chatgpt-account-id", "originator"}},
		{"opencode_go responses", kindOpenCodeGo, wireResponses, "/openai/v1/responses", bearer,
			[]string{"x-api-key", "Openai-Intent", "chatgpt-account-id", "originator"}},
		{"opencode_go anthropic_messages", kindOpenCodeGo, wireAnthropicMessages, "/anthropic/v1/messages",
			map[string]string{"x-api-key": fakeCredential, "anthropic-version": anthropicVersion},
			[]string{"Authorization", "Openai-Intent", "chatgpt-account-id", "originator"}},
		{"openai_compatible keeps its headers", kindOpenAICompatible, "", "/chat/completions", bearer,
			[]string{"x-api-key", "Openai-Intent", "X-GitHub-Api-Version", "x-initiator", "chatgpt-account-id", "originator", "x-codex-beta-features"}},
		{"anthropic keeps its headers", kindAnthropic, "", "/messages",
			map[string]string{"x-api-key": fakeCredential, "anthropic-version": anthropicVersion},
			[]string{"Authorization", "Openai-Intent", "chatgpt-account-id", "originator"}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, seen := wireMock(t)
			rec := httptest.NewRecorder()
			res, err := subscriptionUpstream(tc.kind, tc.wire, srv.URL).do(context.Background(), rec,
				chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 300))
			if err != nil || res.Outcome != outcomeCompleted || res.Usage == nil {
				t.Fatalf("err %v, result %+v", err, res)
			}
			up := <-seen
			if up.path != tc.path {
				t.Errorf("path = %q, want %q", up.path, tc.path)
			}
			for name, want := range tc.headers {
				if got := up.header.Get(name); got != want {
					t.Errorf("%s = %q, want %q", name, got, want)
				}
			}
			for _, name := range tc.absent {
				if got := up.header.Values(name); len(got) != 0 {
					t.Errorf("%s = %q, want none", name, got)
				}
			}
			if strings.Contains(rec.Body.String(), fakeCredential) || strings.Contains(rec.Body.String(), fakeAccountID) {
				t.Errorf("client body carries a secret: %s", rec.Body.String())
			}
		})
	}
}

func TestSubscriptionOutputCapField(t *testing.T) {
	for _, tc := range []struct {
		name, kind, wire string
		want             map[string]any // nil value: the field must be absent
	}{
		{"github_copilot chat sends max_tokens", kindGitHubCopilot, wireChatCompletions, map[string]any{"max_tokens": float64(300), "max_completion_tokens": nil}},
		{"github_copilot responses sends max_output_tokens", kindGitHubCopilot, wireResponses, map[string]any{"max_output_tokens": float64(300)}},
		{"github_copilot messages sends max_tokens", kindGitHubCopilot, wireAnthropicMessages, map[string]any{"max_tokens": float64(300)}},
		{"opencode_go chat sends max_tokens", kindOpenCodeGo, wireChatCompletions, map[string]any{"max_tokens": float64(300), "max_completion_tokens": nil}},
		{"opencode_go responses sends max_output_tokens", kindOpenCodeGo, wireResponses, map[string]any{"max_output_tokens": float64(300)}},
		{"opencode_go messages sends max_tokens", kindOpenCodeGo, wireAnthropicMessages, map[string]any{"max_tokens": float64(300)}},
		{"chatgpt_codex sends no output limit", kindChatGPTCodex, "", map[string]any{
			"max_output_tokens": nil, "max_tokens": nil, "max_completion_tokens": nil, "store": false}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, seen := wireMock(t)
			_, err := subscriptionUpstream(tc.kind, tc.wire, srv.URL).do(context.Background(), httptest.NewRecorder(),
				chatRequest(t, `{"model":"s/m","max_tokens":9000,"max_completion_tokens":8000,"messages":[{"role":"user","content":"hi"}]}`, "m", 300))
			if err != nil {
				t.Fatal(err)
			}
			body := (<-seen).body
			for field, want := range tc.want {
				got, ok := body[field]
				if want == nil && ok || want != nil && got != want {
					t.Errorf("%s = %v (present %v), want %v", field, got, ok, want)
				}
			}
		})
	}
}

// The Responses minimum of 16 output tokens guards a field Codex never receives.
func TestCodexAcceptsASmallClientCap(t *testing.T) {
	srv, seen := wireMock(t)
	_, err := subscriptionUpstream(kindChatGPTCodex, "", srv.URL).do(context.Background(), httptest.NewRecorder(),
		chatRequest(t, `{"model":"s/m","max_tokens":5,"messages":[{"role":"user","content":"hi"}]}`, "m", 5))
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := (<-seen).body["max_output_tokens"]; ok {
		t.Fatal("max_output_tokens sent to Codex")
	}
}

func TestCodexTranslatesAStream(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeSSE(w, "response.created", `{"type":"response.created","response":{"id":"resp_1","status":"in_progress"}}`)
		writeSSE(w, "response.output_text.delta", `{"type":"response.output_text.delta","output_index":0,"delta":"Hi"}`)
		writeSSE(w, "response.completed", `{"type":"response.completed","response":{"id":"resp_1","status":"completed",
			"usage":{"input_tokens":10,"output_tokens":5}}}`)
	})
	rec := httptest.NewRecorder()
	res, err := subscriptionUpstream(kindChatGPTCodex, "", srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","stream":true,"messages":[{"role":"user","content":"hi"}]}`, "m", 300))
	if err != nil || res.Outcome != outcomeCompleted || res.Usage == nil || res.Usage.Input != 10 || res.Usage.Output != 5 {
		t.Fatalf("err %v, result %+v", err, res)
	}
	up := <-seen
	if up.path != "/responses" || up.body["stream"] != true || up.header.Get("chatgpt-account-id") != fakeAccountID {
		t.Fatalf("upstream got %s %v account %q", up.path, up.body, up.header.Get("chatgpt-account-id"))
	}
	events := clientEvents(t, rec.Body.String())
	if events[len(events)-1] != "[DONE]" || !strings.Contains(rec.Body.String(), `"content":"Hi"`) {
		t.Fatalf("client stream %s", rec.Body.String())
	}
}

const responsesToolCalls = `{"id":"resp_t","status":"completed","output":[
 {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Checking."}]},
 {"type":"function_call","id":"fc_1","call_id":"call_1","name":"get_weather","arguments":"{\"city\":\"Taipei\"}","status":"completed"},
 {"type":"function_call","id":"fc_2","call_id":"call_2","name":"now","arguments":"{}","status":"completed"}],
 "usage":{"input_tokens":5,"output_tokens":9}}`

// Codex is always asked to stream; a non-stream client must get what the non-stream path returns.
func TestCodexNonStreamClientGetsTheNonStreamCompletion(t *testing.T) {
	for _, tc := range []struct {
		name, response, finish string
	}{
		{"text, reasoning and cached usage", responsesCompleted, "stop"},
		{"tool calls", responsesToolCalls, "tool_calls"},
		{"refusal", `{"id":"resp_r","status":"completed","output":[{"type":"message","role":"assistant",
		 "content":[{"type":"refusal","refusal":"I can't help with that."}]}],"usage":{"input_tokens":5,"output_tokens":6}}`, "stop"},
		{"incomplete", `{"id":"resp_i","status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},
		 "output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"Partial"}]}],
		 "usage":{"input_tokens":5,"output_tokens":64}}`, "length"},
		{"no usage", `{"id":"resp_n","status":"completed","output":[]}`, "stop"},
		{"priority tier", `{"id":"resp_p","status":"completed","service_tier":"priority","output":[],"usage":{"input_tokens":1,"output_tokens":1}}`, "stop"},
	} {
		for _, inline := range []bool{false, true} {
			t.Run(fmt.Sprintf("%s, output inline %v", tc.name, inline), func(t *testing.T) {
				const body = `{"model":"share/gpt-test","messages":[{"role":"user","content":"hi"}]}`
				plain, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) { _, _ = w.Write([]byte(tc.response)) })
				wantRec := httptest.NewRecorder()
				want, err := responsesUpstream(plain.URL).do(context.Background(), wantRec, chatRequest(t, body, "gpt-test", 64))
				if err != nil {
					t.Fatalf("non-stream path: %v", err)
				}

				codex, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) { streamResponse(t, w, tc.response, inline) })
				rec := httptest.NewRecorder()
				got, err := subscriptionUpstream(kindChatGPTCodex, "", codex.URL).do(context.Background(), rec, chatRequest(t, body, "gpt-test", 64))
				if err != nil {
					t.Fatalf("codex: %v", err)
				}
				if up := <-seen; up.body["stream"] != true {
					t.Fatalf("codex upstream body = %v, want stream true", up.body)
				}
				if !reflect.DeepEqual(got, want) {
					t.Errorf("result = %+v usage %+v, want %+v usage %+v", got, got.Usage, want, want.Usage)
				}
				if ct := rec.Header().Get("Content-Type"); ct != "application/json" {
					t.Errorf("Content-Type = %q", ct)
				}
				gotBody, wantBody := decode(t, rec.Body.String()), decode(t, wantRec.Body.String())
				delete(gotBody, "created")
				delete(wantBody, "created")
				if !reflect.DeepEqual(gotBody, wantBody) {
					t.Errorf("client body = %s\nwant %s", rec.Body.String(), wantRec.Body.String())
				}
				if finish := gotBody["choices"].([]any)[0].(map[string]any)["finish_reason"]; finish != tc.finish {
					t.Errorf("finish_reason = %v, want %s", finish, tc.finish)
				}
			})
		}
	}
}

func TestCodexNonStreamClientToolCallsAndUsage(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) { streamResponse(t, w, responsesToolCalls, false) })
	rec := httptest.NewRecorder()
	res, err := subscriptionUpstream(kindChatGPTCodex, "", srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64))
	if err != nil || !reflect.DeepEqual(res.Usage, &accounting.TokenUsage{Input: 5, Output: 9}) || res.Outcome != outcomeCompleted {
		t.Fatalf("err %v, result %+v", err, res)
	}
	got := decode(t, rec.Body.String())
	want := map[string]any{
		"id": "resp_t", "object": "chat.completion", "created": got["created"], "model": "s/m",
		"choices": []any{map[string]any{"index": float64(0), "finish_reason": "tool_calls", "message": map[string]any{
			"role": "assistant", "content": "Checking.", "tool_calls": []any{
				map[string]any{"id": "call_1", "type": "function", "function": map[string]any{"name": "get_weather", "arguments": `{"city":"Taipei"}`}},
				map[string]any{"id": "call_2", "type": "function", "function": map[string]any{"name": "now", "arguments": "{}"}},
			}}}},
		"usage": map[string]any{"prompt_tokens": float64(5), "completion_tokens": float64(9), "total_tokens": float64(14),
			"prompt_tokens_details":     map[string]any{"cached_tokens": float64(0)},
			"completion_tokens_details": map[string]any{"reasoning_tokens": float64(0)}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("client body = %s", rec.Body.String())
	}
}

// A failed stream gives a non-stream client what a failed non-stream response gives it today:
// nothing written, so the gateway answers with its own JSON error.
func TestCodexNonStreamClientStreamFailures(t *testing.T) {
	plain, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"resp_f","status":"failed","error":{"code":"server_error","message":"internal detail"},"output":[]}`))
	})
	want, wantErr := responsesUpstream(plain.URL).do(context.Background(), httptest.NewRecorder(),
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64))
	if !errors.Is(wantErr, errUpstream) {
		t.Fatalf("non-stream path err = %v", wantErr)
	}

	created := `{"type":"response.created","response":{"id":"resp_f","status":"in_progress"}}`
	text := `{"type":"response.output_text.delta","output_index":0,"content_index":0,"item_id":"m","delta":"Hi"}`
	for name, events := range map[string][]string{
		"response.failed": {created, text, `{"type":"response.failed","response":{"id":"resp_f","status":"failed",
			"error":{"code":"server_error","message":"internal detail"},"usage":{"input_tokens":10,"output_tokens":3}}}`},
		"error":                  {created, `{"type":"error","code":"server_error","message":"internal detail","param":null}`},
		"no terminal":            {created, text},
		"not JSON":               {created, `internal detail`},
		"terminal with no body":  {created, `{"type":"response.completed"}`},
		"terminal not finished":  {created, `{"type":"response.completed","response":{"id":"resp_f","status":"in_progress","usage":{"input_tokens":1,"output_tokens":1}}}`},
		"over the response size": append([]string{created}, outputItems(11, 1<<20-256)...),
	} {
		t.Run(name, func(t *testing.T) {
			srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				for _, ev := range events {
					writeSSE(w, "", ev)
				}
			})
			rec := httptest.NewRecorder()
			res, err := subscriptionUpstream(kindChatGPTCodex, "", srv.URL).do(context.Background(), rec,
				chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64))
			if !errors.Is(err, errUpstream) || strings.Contains(err.Error(), "internal detail") {
				t.Fatalf("err = %v", err)
			}
			if !reflect.DeepEqual(res, want) || rec.Body.Len() != 0 || len(rec.Header()) != 0 {
				t.Fatalf("result %+v, wrote %q; want %+v and nothing written", res, rec.Body.String(), want)
			}
		})
	}
}

// outputItems returns n output_item.done events, each holding text of the given length.
func outputItems(n, length int) []string {
	events := make([]string, n)
	for i := range events {
		events[i] = fmt.Sprintf(`{"type":"response.output_item.done","output_index":%d,"item":{"type":"message","content":[{"type":"output_text","text":"%s"}]}}`,
			i, strings.Repeat("x", length))
	}
	return events
}

func sseStream(events []string) (*sseReader, int) {
	var b strings.Builder
	size := 0
	for _, ev := range events {
		fmt.Fprintf(&b, "data: %s\n\n", ev)
		size += len(ev)
	}
	return newSSEReader(strings.NewReader(b.String())), size
}

// A long answer streams one small delta event per token, which together pass maxResponseBytes
// long before the text collectResponse keeps does.
func TestCodexCollectsALongAnswer(t *testing.T) {
	const tokens = 60_000
	events := []string{`{"type":"response.created","response":{"id":"resp_l","status":"in_progress","output":[]}}`}
	for i := range tokens {
		events = append(events, fmt.Sprintf(`{"type":"response.output_text.delta","sequence_number":%d,"item_id":"msg_0123456789abcdef0123456789abcdef",`+
			`"output_index":0,"content_index":0,"delta":" tok","logprobs":[],"obfuscation":"abcdefghijkl"}`, i+1))
	}
	text := strings.Repeat(" tok", tokens)
	events = append(events,
		fmt.Sprintf(`{"type":"response.output_item.done","output_index":0,"item":{"type":"message","content":[{"type":"output_text","text":%q}]}}`, text),
		fmt.Sprintf(`{"type":"response.completed","response":{"id":"resp_l","status":"completed","output":[],"usage":{"input_tokens":10,"output_tokens":%d}}}`, tokens))
	in, size := sseStream(events)
	if size <= maxResponseBytes {
		t.Fatalf("stream is %d bytes; the test needs more than %d", size, maxResponseBytes)
	}
	r, err := collectResponse(in)
	if err != nil {
		t.Fatalf("collectResponse: %v", err)
	}
	if message, _ := r.message(); message["content"] != text {
		t.Errorf("content has %d bytes, want %d", len(fmt.Sprint(message["content"])), len(text))
	}
	if u, _ := r.Usage.tokenUsage(); !reflect.DeepEqual(u, &accounting.TokenUsage{Input: 10, Output: tokens}) {
		t.Errorf("usage = %+v", u)
	}
}

func TestCodexCollectedResponseOverTheCap(t *testing.T) {
	completed := `{"type":"response.completed","response":{"id":"resp_b","status":"completed","output":[],"usage":{"input_tokens":1,"output_tokens":1}}}`
	items := outputItems(10, 1<<20-2048)
	_, itemBytes := sseStream(items)
	padded := `{"type":"response.completed","response":{"id":"resp_b","status":"completed","output":[{"type":"message","content":[{"type":"output_text","text":"` +
		strings.Repeat("x", maxResponseBytes-itemBytes+1) + `"}]}],"usage":{"input_tokens":1,"output_tokens":1}}}`
	for name, events := range map[string][]string{
		"items":                  append(outputItems(11, 1<<20-256), completed),
		"items and the response": append(items, padded),
	} {
		t.Run(name, func(t *testing.T) {
			in, _ := sseStream(events)
			if _, err := collectResponse(in); !errors.Is(err, errUpstream) || !strings.Contains(err.Error(), "response too large") {
				t.Fatalf("err = %v, want response too large", err)
			}
		})
	}
}

func TestCodexNonStreamClientCancelled(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeResponsesEvent(w, `{"type":"response.created","response":{"id":"resp_c","status":"in_progress"}}`)
		<-r.Context().Done()
	})
	ctx, cancel := context.WithCancel(context.Background())
	time.AfterFunc(50*time.Millisecond, cancel)
	rec := httptest.NewRecorder()
	res, err := subscriptionUpstream(kindChatGPTCodex, "", srv.URL).do(ctx, rec,
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64))
	if !errors.Is(err, context.Canceled) || res.Outcome != outcomeCancelled || res.WroteResponse || res.Usage != nil || rec.Body.Len() != 0 {
		t.Fatalf("err %v, result %+v, wrote %q", err, res, rec.Body.String())
	}
}

func TestOnlyCodexStreamsANonStreamRequest(t *testing.T) {
	for _, tc := range []struct{ name, kind, wire string }{
		{"github_copilot responses", kindGitHubCopilot, wireResponses},
		{"opencode_go responses", kindOpenCodeGo, wireResponses},
		{"openai responses", kindOpenAI, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, seen := wireMock(t)
			u := subscriptionUpstream(tc.kind, tc.wire, srv.URL)
			u.ResponsesAPI = tc.kind == kindOpenAI
			rec := httptest.NewRecorder()
			if _, err := u.do(context.Background(), rec, chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 64)); err != nil {
				t.Fatal(err)
			}
			if up := <-seen; !strings.HasSuffix(up.path, "/responses") || up.body["stream"] != nil {
				t.Fatalf("upstream got %s with stream %v", up.path, up.body["stream"])
			}
		})
	}
}

func chatWithContent(t *testing.T, n int) parsedRequest {
	t.Helper()
	return chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"`+strings.Repeat("a", n)+`"}]}`, "m", 64)
}

// OpenCode zstd-encodes every Codex request body, whatever its size.
func TestCodexZstdEncodesEveryBody(t *testing.T) {
	dec, err := zstd.NewReader(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer dec.Close()
	for _, tc := range []struct {
		name       string
		content    int
		storedBase bool
	}{
		{"minimal", 1, false},
		{"small", 200, false},
		{"1 MiB", 1 << 20, false},
		{"large", 3 << 20, false},
		{"to a stored base", 200, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) { streamResponse(t, w, responsesCompleted, false) })
			u := subscriptionUpstream(kindChatGPTCodex, "", "")
			if tc.storedBase {
				u.BaseURL = srv.URL
			} else {
				u.TestBaseURL = srv.URL
			}
			req := chatWithContent(t, tc.content)
			want, err := responsesRequestBody(req, true)
			if err != nil {
				t.Fatal(err)
			}
			rec := httptest.NewRecorder()
			if res, err := u.do(context.Background(), rec, req); err != nil || res.Outcome != outcomeCompleted {
				t.Fatalf("err %v, result %+v", err, res)
			}
			up := <-seen
			if enc := up.header.Values("Content-Encoding"); !slices.Equal(enc, []string{"zstd"}) {
				t.Fatalf("Content-Encoding = %q, want zstd", enc)
			}
			got, err := dec.DecodeAll(up.raw, nil)
			if err != nil || !bytes.Equal(got, want) {
				t.Fatalf("decoded %d bytes (%v) that differ from the %d-byte body", len(got), err, len(want))
			}
			if decode(t, rec.Body.String())["object"] != "chat.completion" {
				t.Fatalf("client got %s", rec.Body.String())
			}
		})
	}
}

// codexBodyOf returns n bytes of JSON-like text that differ for each seed.
func codexBodyOf(seed, n int) []byte {
	b := make([]byte, 0, n+64)
	for i := 0; len(b) < n; i++ {
		b = fmt.Appendf(b, `{"role":"user","content":"lorem ipsum %d %x"},`, seed, i*2654435761)
	}
	return b[:n]
}

// One user's large Codex bodies must not hold the only encoder while everyone else's wait. The
// library exposes no hook inside EncodeAll, so instead of timing overlap this reads the size of
// the encoder pool EncodeAll takes from: it is exactly how many encodes can run at once.
func TestZstdEncoderRunsInParallel(t *testing.T) {
	zstdEncoder.EncodeAll(nil, nil) // the pool is built on first use
	pool := reflect.ValueOf(zstdEncoder).Elem().FieldByName("encoders")
	if !pool.IsValid() || pool.Kind() != reflect.Chan {
		t.Fatal("zstd.Encoder no longer keeps its encoders in a channel; re-check how EncodeAll is bounded")
	}
	if pool.Cap() < 2 {
		t.Fatalf("zstd encoder pool holds %d encoder, so every Codex body waits for the one before it", pool.Cap())
	}

	dec, err := zstd.NewReader(nil)
	if err != nil {
		t.Fatal(err)
	}
	defer dec.Close()
	// Twice the pool, alternating the one-block and multi-block paths, all decode to their input.
	n := 2 * pool.Cap()
	errs := make(chan error, n)
	for i := range n {
		go func() {
			body := codexBodyOf(i, []int{1 << 10, 300 << 10}[i%2])
			got, err := dec.DecodeAll(zstdEncoder.EncodeAll(body, nil), nil)
			if err == nil && !bytes.Equal(got, body) {
				err = fmt.Errorf("body %d decoded to %d bytes that differ from its %d", i, len(got), len(body))
			}
			errs <- err
		}()
	}
	for range n {
		if err := <-errs; err != nil {
			t.Fatal(err)
		}
	}
}

// 16 concurrent 10 MiB Codex bodies, one user's in-flight limit.
func BenchmarkZstdEncode16x10MiB(b *testing.B) {
	body := codexBodyOf(0, 10<<20)
	b.SetBytes(16 * int64(len(body)))
	for b.Loop() {
		done := make(chan struct{})
		for range 16 {
			go func() { zstdEncoder.EncodeAll(body, nil); done <- struct{}{} }()
		}
		for range 16 {
			<-done
		}
	}
}

func TestOtherKindsNeverCompress(t *testing.T) {
	for _, tc := range []struct{ kind, wire string }{
		{kindOpenAI, ""}, {kindOpenAICompatible, ""}, {kindAnthropic, ""},
		{kindGitHubCopilot, wireChatCompletions}, {kindGitHubCopilot, wireResponses}, {kindGitHubCopilot, wireAnthropicMessages},
		{kindOpenCodeGo, wireChatCompletions}, {kindOpenCodeGo, wireResponses}, {kindOpenCodeGo, wireAnthropicMessages},
	} {
		t.Run(tc.kind+" "+tc.wire, func(t *testing.T) {
			srv, seen := wireMock(t)
			u := subscriptionUpstream(tc.kind, tc.wire, "")
			if tc.kind == kindOpenAICompatible {
				u.BaseURL = srv.URL
			} else {
				u.TestBaseURL = srv.URL
			}
			if _, err := u.do(context.Background(), httptest.NewRecorder(), chatWithContent(t, 2<<20)); err != nil {
				t.Fatal(err)
			}
			up := <-seen
			if enc := up.header.Values("Content-Encoding"); len(enc) != 0 || up.body == nil || len(up.raw) < 2<<20 {
				t.Fatalf("Content-Encoding %q, %d bytes, JSON %v", enc, len(up.raw), up.body != nil)
			}
		})
	}
}

func TestUpstreamBases(t *testing.T) {
	const testBase = "http://127.0.0.1:9"
	for _, tc := range []struct {
		name, kind, wire, baseURL, testBaseURL, want string
	}{
		{"openai default", kindOpenAI, "", "", "", "https://api.openai.com/v1/chat/completions"},
		{"anthropic fixed", kindAnthropic, "", "", "", "https://api.anthropic.com/v1/messages"},
		{"copilot chat", kindGitHubCopilot, wireChatCompletions, "", "", "https://api.githubcopilot.com/chat/completions"},
		{"copilot responses", kindGitHubCopilot, wireResponses, "", "", "https://api.githubcopilot.com/responses"},
		{"copilot messages", kindGitHubCopilot, wireAnthropicMessages, "", "", "https://api.githubcopilot.com/v1/messages"},
		{"copilot stored", kindGitHubCopilot, wireAnthropicMessages, "https://copilot.example.githubcopilot.com", "", "https://copilot.example.githubcopilot.com/v1/messages"},
		{"codex default", kindChatGPTCodex, "", "", "", "https://chatgpt.com/backend-api/codex/responses"},
		{"go chat", kindOpenCodeGo, wireChatCompletions, "", "", "https://opencode.ai/inference/go/openai/v1/chat/completions"},
		{"go responses", kindOpenCodeGo, wireResponses, "", "", "https://opencode.ai/inference/go/openai/v1/responses"},
		{"go messages", kindOpenCodeGo, wireAnthropicMessages, "", "", "https://opencode.ai/inference/go/anthropic/v1/messages"},

		{"test base replaces openai", kindOpenAI, "", "", testBase, testBase + "/chat/completions"},
		{"test base replaces anthropic", kindAnthropic, "", "", testBase, testBase + "/messages"},
		{"test base replaces copilot default", kindGitHubCopilot, wireResponses, "", testBase, testBase + "/responses"},
		{"test base replaces codex default", kindChatGPTCodex, "", "", testBase, testBase + "/responses"},
		{"test base replaces go chat", kindOpenCodeGo, wireChatCompletions, "", testBase, testBase + "/openai/v1/chat/completions"},
		{"test base replaces go responses", kindOpenCodeGo, wireResponses, "", testBase, testBase + "/openai/v1/responses"},
		{"test base replaces go messages", kindOpenCodeGo, wireAnthropicMessages, "", testBase, testBase + "/anthropic/v1/messages"},
		{"stored copilot base wins", kindGitHubCopilot, wireChatCompletions, "https://api.githubcopilot.com", testBase, "https://api.githubcopilot.com/chat/completions"},
		{"stored codex base wins", kindChatGPTCodex, "", "https://chatgpt.com/backend-api/codex", testBase, "https://chatgpt.com/backend-api/codex/responses"},
		{"stored compatible base wins", kindOpenAICompatible, "", "https://llm.example.test/v1", testBase, "https://llm.example.test/v1/chat/completions"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			u := upstream{Kind: tc.kind, WireAPI: tc.wire, BaseURL: tc.baseURL, TestBaseURL: tc.testBaseURL}
			_, path, err := u.route()
			if err != nil {
				t.Fatal(err)
			}
			got, err := u.endpoint(path)
			if err != nil || got != tc.want {
				t.Fatalf("endpoint = %q, %v; want %q", got, err, tc.want)
			}
		})
	}
	if _, err := (upstream{Kind: kindOpenAICompatible, TestBaseURL: testBase}).endpoint("chat/completions"); err == nil {
		t.Fatal("an openai_compatible provider without a base_url got the test base")
	}
}

func TestUnroutableRequestsSendNothing(t *testing.T) {
	for _, tc := range []struct{ name, kind, wire string }{
		{"opencode_go without a wire API", kindOpenCodeGo, ""},
		{"opencode_go with an unknown wire API", kindOpenCodeGo, "websocket"},
		{"github_copilot without a wire API", kindGitHubCopilot, ""},
		{"github_copilot with an unknown wire API", kindGitHubCopilot, "websocket"},
		{"unknown kind", "gemini", ""},
		{"codex without an account id", kindChatGPTCodex, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv, seen := wireMock(t)
			u := subscriptionUpstream(tc.kind, tc.wire, srv.URL)
			u.AccountID = nil
			res, err := u.do(context.Background(), httptest.NewRecorder(),
				chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 300))
			var ve *validationError
			if err == nil || errors.As(err, &ve) || errors.Is(err, errUpstream) || res.Contacted {
				t.Fatalf("err %v, result %+v; want an internal error before any request", err, res)
			}
			select {
			case up := <-seen:
				t.Fatalf("upstream got %s", up.path)
			default:
			}
		})
	}
}

func TestGatewayPassesTheTestBaseToFixedBaseKinds(t *testing.T) {
	g := newGateway(t)
	srv, seen := wireMock(t)
	fr := g.h.d.Resources.(*fakeResources)
	fr.kind, fr.baseURL = kindAnthropic, ""
	g.h.d.TestBaseURL = srv.URL

	if rec := g.chat(g.shareID, modelPriced, false); rec.Code != http.StatusOK {
		t.Fatalf("%d %s", rec.Code, rec.Body.String())
	}
	if up := <-seen; up.path != "/messages" {
		t.Fatalf("path = %q", up.path)
	}
}
