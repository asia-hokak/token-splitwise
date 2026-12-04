package proxy

import (
	"context"
	"errors"
	"maps"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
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
