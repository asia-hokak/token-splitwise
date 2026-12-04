package proxy

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

const openAICompletion = `{"id":"chatcmpl-1","object":"chat.completion","created":1,"model":"gpt-test",
 "service_tier":"default",
 "choices":[{"index":0,"message":{"role":"assistant","content":"hello"},"finish_reason":"stop"}],
 "usage":{"prompt_tokens":100,"completion_tokens":50,"total_tokens":150,
  "prompt_tokens_details":{"cached_tokens":30},"completion_tokens_details":{"reasoning_tokens":20}}}`

func TestOpenAINonStream(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(openAICompletion))
	})
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindOpenAI, srv.URL+"/v1").do(context.Background(), rec,
		chatRequest(t, `{"model":"share/gpt-test","messages":[{"role":"user","content":"hi"}],"max_tokens":9000,"temperature":0.2}`, "gpt-test", 256))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}

	up := <-seen
	if up.path != "/v1/chat/completions" {
		t.Errorf("path = %q", up.path)
	}
	if got := up.header.Get("Authorization"); got != "Bearer "+fakeCredential {
		t.Errorf("Authorization = %q", got)
	}
	if up.body["model"] != "gpt-test" || up.body["max_completion_tokens"] != float64(256) || up.body["temperature"] != 0.2 {
		t.Errorf("upstream body = %v", up.body)
	}
	if _, ok := up.body["max_tokens"]; ok {
		t.Errorf("client max_tokens was forwarded to openai")
	}

	if res.Outcome != outcomeCompleted || !res.WroteResponse || res.UnmodelledPricing || res.UsageInconsistent {
		t.Errorf("result = %+v", res)
	}
	want := &accounting.TokenUsage{Input: 70, CacheRead: 30, Output: 30, Reasoning: 20}
	if !reflect.DeepEqual(res.Usage, want) {
		t.Errorf("usage = %+v, want %+v", res.Usage, want)
	}
	got := decode(t, rec.Body.String())
	if got["model"] != "share/gpt-test" || rec.Header().Get("Content-Type") != "application/json" {
		t.Errorf("client response = %v", got)
	}
}

func TestOpenAICompatiblePathAndCap(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(openAICompletion))
	})
	_, err := testUpstream(kindOpenAICompatible, srv.URL+"/api/v1/").do(context.Background(), httptest.NewRecorder(),
		chatRequest(t, `{"model":"share/local","messages":[{"role":"user","content":"hi"}],"max_completion_tokens":9000}`, "local", 128))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}
	up := <-seen
	if up.path != "/api/v1/chat/completions" {
		t.Errorf("path = %q, want /api/v1/chat/completions", up.path)
	}
	if up.body["max_tokens"] != float64(128) {
		t.Errorf("max_tokens = %v, want 128", up.body["max_tokens"])
	}
	if _, ok := up.body["max_completion_tokens"]; ok {
		t.Errorf("max_completion_tokens forwarded to a compatible provider")
	}
}

func TestOpenAICompatibleNeedsBaseURL(t *testing.T) {
	_, err := testUpstream(kindOpenAICompatible, "").do(context.Background(), httptest.NewRecorder(),
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 16))
	if err == nil {
		t.Fatal("compatible provider without base URL was accepted")
	}
}

func TestOpenAIStream(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/event-stream")
		writeSSE(w, "", `{"id":"c1","object":"chat.completion.chunk","model":"gpt-test","choices":[{"index":0,"delta":{"role":"assistant","content":"He"}}]}`)
		_, _ = w.Write([]byte(": keep-alive comment\n\n"))
		writeSSE(w, "", `{"id":"c1","object":"chat.completion.chunk","model":"gpt-test","choices":[{"index":0,"delta":{"content":"llo"},"finish_reason":"stop"}]}`)
		writeSSE(w, "", `{"id":"c1","object":"chat.completion.chunk","model":"gpt-test","service_tier":"default","choices":[],"usage":{"prompt_tokens":12,"completion_tokens":40,"prompt_tokens_details":{"cached_tokens":2},"completion_tokens_details":{"reasoning_tokens":25}}}`)
		writeSSE(w, "", `[DONE]`)
	})
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindOpenAI, srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"share/gpt-test","messages":[{"role":"user","content":"hi"}],"stream":true,"stream_options":{"include_usage":false,"keep":1}}`, "gpt-test", 64))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}

	up := <-seen
	opts, _ := up.body["stream_options"].(map[string]any)
	if opts["include_usage"] != true || opts["keep"] != float64(1) {
		t.Errorf("upstream stream_options = %v", up.body["stream_options"])
	}

	events := clientEvents(t, rec.Body.String())
	if len(events) != 4 || events[3] != "[DONE]" {
		t.Fatalf("client events = %q", events)
	}
	for _, ev := range events[:3] {
		if m := decode(t, ev); m["model"] != "share/gpt-test" {
			t.Errorf("event model = %v", m["model"])
		}
	}
	if rec.Header().Get("Content-Type") != "text/event-stream" {
		t.Errorf("Content-Type = %q", rec.Header().Get("Content-Type"))
	}
	want := &accounting.TokenUsage{Input: 10, CacheRead: 2, Output: 15, Reasoning: 25}
	if !reflect.DeepEqual(res.Usage, want) || res.Outcome != outcomeCompleted || !res.WroteResponse {
		t.Errorf("result = %+v usage %+v, want usage %+v", res, res.Usage, want)
	}
}

func TestOpenAIUsageEdgeCases(t *testing.T) {
	tests := []struct {
		name         string
		raw          string
		want         *accounting.TokenUsage
		inconsistent bool
	}{
		{"missing", ``, nil, false},
		{"null", `null`, nil, false},
		{"no completion total", `{"prompt_tokens":5}`, nil, false},
		{"no details", `{"prompt_tokens":5,"completion_tokens":7}`, &accounting.TokenUsage{Input: 5, Output: 7}, false},
		{"cached above prompt", `{"prompt_tokens":5,"completion_tokens":7,"prompt_tokens_details":{"cached_tokens":9}}`,
			&accounting.TokenUsage{Input: 0, CacheRead: 5, Output: 7}, true},
		{"negative", `{"prompt_tokens":-1,"completion_tokens":7}`, &accounting.TokenUsage{Output: 7}, true},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			got, inconsistent := openAIUsage([]byte(tc.raw))
			if !reflect.DeepEqual(got, tc.want) || inconsistent != tc.inconsistent {
				t.Fatalf("got %+v inconsistent=%v, want %+v inconsistent=%v", got, inconsistent, tc.want, tc.inconsistent)
			}
		})
	}
}

func TestOpenAIMissingUsageIsNil(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"x","object":"chat.completion","choices":[]}`))
	})
	res, err := testUpstream(kindOpenAI, srv.URL).do(context.Background(), httptest.NewRecorder(),
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 16))
	if err != nil || res.Usage != nil || res.Outcome != outcomeCompleted {
		t.Fatalf("err %v, result %+v; want completed with nil usage", err, res)
	}
}

func TestOpenAIUnmodelledServiceTier(t *testing.T) {
	for tier, want := range map[string]bool{`"default"`: false, `"auto"`: false, `null`: false, `"flex"`: true, `"priority"`: true, `"scale"`: true} {
		t.Run(tier, func(t *testing.T) {
			srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
				_, _ = w.Write([]byte(`{"id":"x","service_tier":` + tier + `,"choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}`))
			})
			res, err := testUpstream(kindOpenAI, srv.URL).do(context.Background(), httptest.NewRecorder(),
				chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 16))
			if err != nil || res.UnmodelledPricing != want || res.Usage == nil {
				t.Fatalf("err %v, unmodelled %v (want %v), usage %+v", err, res.UnmodelledPricing, want, res.Usage)
			}
		})
	}
}

func TestOpenAIStreamErrorEvent(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeSSE(w, "", `{"id":"c1","model":"gpt-test","choices":[{"index":0,"delta":{"content":"He"}}]}`)
		writeSSE(w, "", `{"error":{"message":"internal detail","type":"server_error"}}`)
	})
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindOpenAI, srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}],"stream":true}`, "m", 16))
	if !errors.Is(err, errUpstream) || res.Outcome != outcomeUpstreamError || !res.WroteResponse {
		t.Fatalf("err %v, result %+v", err, res)
	}
	assertGenericErrorEnd(t, rec.Body.String(), "upstream_error")
}

func TestOpenAIStreamEndingEarlyIsUpstreamError(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeSSE(w, "", `{"id":"c1","model":"gpt-test","choices":[{"index":0,"delta":{"content":"He"}}]}`)
	})
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindOpenAI, srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}],"stream":true}`, "m", 16))
	if !errors.Is(err, errUpstream) || res.Outcome != outcomeUpstreamError || res.Usage != nil {
		t.Fatalf("err %v, result %+v", err, res)
	}
	assertGenericErrorEnd(t, rec.Body.String(), "upstream_error")
}

func TestOpenAIStreamCancelledMidStream(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeSSE(w, "", `{"id":"c1","model":"gpt-test","choices":[{"index":0,"delta":{"content":"He"}}]}`)
		<-r.Context().Done()
	})
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindOpenAI, srv.URL).do(ctx, cancelOnWrite{rec, cancel},
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}],"stream":true}`, "m", 16))
	if !errors.Is(err, context.Canceled) || res.Outcome != outcomeCancelled || !res.WroteResponse {
		t.Fatalf("err %v, result %+v", err, res)
	}
	if res.Usage != nil {
		t.Fatalf("usage = %+v, want nil: OpenAI reports usage only at the end", res.Usage)
	}
	assertGenericErrorEnd(t, rec.Body.String(), "request_cancelled")
}

func assertGenericErrorEnd(t *testing.T, body, code string) {
	t.Helper()
	if strings.Contains(body, "internal detail") {
		t.Fatalf("upstream error detail reached the client: %q", body)
	}
	events := clientEvents(t, body)
	last := decode(t, events[len(events)-1])
	e, _ := last["error"].(map[string]any)
	msg, _ := e["message"].(string)
	typ := map[string]string{
		"share_revoked":   "permission_denied",
		"share_expired":   "permission_denied",
		"limit_exhausted": "insufficient_quota",
	}[code]
	if typ == "" {
		typ = code
	}
	if len(e) != 3 || e["code"] != code || e["type"] != typ {
		t.Fatalf("last event = %v, want exactly message, type %q and code %q", last, typ, code)
	}
	assertSentence(t, code, msg)
	if code == "upstream_error" && msg != "The provider failed to answer." {
		t.Fatalf("upstream_error message = %q", msg)
	}
	if strings.Contains(body, "[DONE]") {
		t.Fatalf("stream with an error also sent [DONE]")
	}
}
