package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

func (g *gateway) responsesAs(ctx context.Context, userID, body string, headers map[string]string) *httptest.ResponseRecorder {
	r := httptest.NewRequestWithContext(api.WithPrincipal(ctx, userID, ""), http.MethodPost, "/v1/responses", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	rec := httptest.NewRecorder()
	g.route("POST /v1/responses")(rec, r)
	return rec
}

type upstreamCall struct {
	header http.Header
	body   []byte // zstd-decoded
}

// passthroughUpstream records each request and answers it with the next of replies.
func passthroughUpstream(t *testing.T, g *gateway, kind, wire string, replies ...string) <-chan upstreamCall {
	t.Helper()
	calls := make(chan upstreamCall, len(replies)+1)
	n := 0
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		if r.Header.Get("Content-Encoding") == "zstd" {
			dec, _ := zstd.NewReader(nil)
			raw, _ = dec.DecodeAll(raw, nil)
			dec.Close()
		}
		calls <- upstreamCall{r.Header.Clone(), raw}
		if r.URL.Path != "/responses" || n >= len(replies) {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		reply := replies[n]
		n++
		if strings.HasPrefix(reply, "event:") {
			w.Header().Set("Content-Type", "text/event-stream")
		}
		_, _ = io.WriteString(w, reply)
	}))
	t.Cleanup(srv.Close)
	f := g.h.d.Resources.(*fakeResources)
	f.baseURL, f.kind, f.wire = srv.URL, kind, wire
	return calls
}

const passthroughUsage = `{"input_tokens":1000,"input_tokens_details":{"cached_tokens":200},"output_tokens":500,"output_tokens_details":{"reasoning_tokens":100},"total_tokens":1500}`

// codexTurnSSE mixes LF and CRLF endings and a comment, as a stream may.
func codexTurnSSE(turn int) string {
	return fmt.Sprintf("event: response.created\n"+
		`data: {"type":"response.created","sequence_number":0,"response":{"id":"resp_%[1]d","object":"response","status":"in_progress","model":"gpt-5.1-codex","output":[]}}`+"\n\n"+
		": keep-alive\n\n"+
		"event: response.output_item.done\r\n"+
		`data: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_%[1]d","type":"reasoning","encrypted_content":"gAAAAB%[1]dsynthetic==","summary":[]}}`+"\r\n\r\n"+
		"event: response.output_text.delta\n"+
		`data: {"type":"response.output_text.delta","output_index":1,"delta":"ok <b> & done"}`+"\n\n"+
		"event: response.completed\n"+
		`data: {"type":"response.completed","response":{"id":"resp_%[1]d","object":"response","status":"completed","usage":%[2]s}}`+"\n\n",
		turn, passthroughUsage)
}

// The client's own fields, unchanged by the server, with odd spacing inside values on purpose.
const codexCommon = `"instructions":"You are a coding agent.",
 "tools":[ {"type":"function","name":"bash","description":"Run a command","parameters":{"type":"object","properties":{"cmd":{"type":"string"}},"required":["cmd"]},"strict":false} ],
 "tool_choice":"auto","parallel_tool_calls":true,"reasoning":{"effort":"medium","summary":"auto"},
 "include":["reasoning.encrypted_content"],"text":{"verbosity":"low"},"stream":true,
 "prompt_cache_key":"ses_synthetic","max_output_tokens":32000,"metadata":{"session":"synthetic"},"safety_identifier":"synthetic-user",
 "x_future_field":{"big":12345678901234567890,"precise":0.1000000000000000055511151231257827,"text":"a <b> & é"}`

const (
	turn1Input = `[ {"type":"message","role":"user","content":[{"type":"input_text","text":"List the files."}]} ]`
	turn2Input = `[ {"type":"message","role":"user","content":[{"type":"input_text","text":"List the files."}]},
 {"type":"reasoning","id":"rs_1","encrypted_content":"gAAAAB1synthetic==","summary":[{"type":"summary_text","text":"Plan"}]},
 {"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Listing.","annotations":[]}]},
 {"type":"function_call","id":"fc_1","call_id":"call_1","name":"bash","arguments":"{\"cmd\":\"ls\"}","status":"completed"},
 {"type":"message","role":"user","content":[{"type":"input_text","text":"Go on."}]} ]`
	turn3Input = `[ {"type":"message","role":"user","content":[{"type":"input_text","text":"List the files."}]},
 {"type":"reasoning","id":"rs_1","encrypted_content":"gAAAAB1synthetic==","summary":[{"type":"summary_text","text":"Plan"}]},
 {"type":"message","id":"msg_1","role":"assistant","status":"completed","content":[{"type":"output_text","text":"Listing.","annotations":[]}]},
 {"type":"function_call","id":"fc_1","call_id":"call_1","name":"bash","arguments":"{\"cmd\":\"ls\"}","status":"completed"},
 {"type":"function_call_output","call_id":"call_1","output":"a.txt\nb.txt"},
 {"type":"reasoning","id":"rs_2","summary":[]} ]`
)

var hexKey = regexp.MustCompile(`^[0-9a-f]{64}$`)

// assertEdited checks that upstream is client apart from exactly the contract's edits.
func assertEdited(t *testing.T, client, upstream []byte, upstreamModel string, outputCap int) {
	t.Helper()
	var c, u map[string]json.RawMessage
	if err := json.Unmarshal(client, &c); err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(upstream, &u); err != nil {
		t.Fatalf("upstream body %q: %v", upstream, err)
	}
	want := map[string]json.RawMessage{}
	for k, v := range c {
		want[k] = v
	}
	want["model"] = mustJSON(upstreamModel)
	delete(want, "metadata")
	delete(want, "safety_identifier")
	delete(want, "max_output_tokens")
	if outputCap > 0 {
		want["max_output_tokens"] = mustJSON(outputCap)
	}
	if _, ok := want["store"]; !ok {
		want["store"] = json.RawMessage("false")
	}
	if key, ok := c["prompt_cache_key"]; ok {
		got := u["prompt_cache_key"]
		var s string
		if json.Unmarshal(got, &s) != nil || !hexKey.MatchString(s) || bytes.Equal(got, key) {
			t.Errorf("prompt_cache_key = %s, want a 64-char hex hash of %s", got, key)
		}
		want["prompt_cache_key"] = got
	}
	for k, v := range want {
		if !bytes.Equal(u[k], v) {
			t.Errorf("%s = %s, want %s", k, u[k], v)
		}
	}
	for k := range u {
		if _, ok := want[k]; !ok {
			t.Errorf("unexpected upstream field %s = %s", k, u[k])
		}
	}
}

var codexHeaders = map[string]string{
	"Authorization": "Bearer " + fakeCredential, "Chatgpt-Account-Id": fakeAccountID, "Originator": "opencode",
	"X-Codex-Beta-Features": "remote_compaction_v2", "Content-Encoding": "zstd", "Content-Type": "application/json",
}

// Headers Go's transport adds itself.
var transportHeaders = map[string]bool{"User-Agent": true, "Accept-Encoding": true, "Content-Length": true}

// A conversation's history, tool calls and results, and encrypted reasoning reach Codex exactly as
// OpenCode sent them, and Codex's events reach OpenCode byte for byte.
func TestPassthroughCodexConversation(t *testing.T) {
	g := newGateway(t)
	calls := passthroughUpstream(t, g, kindChatGPTCodex, "", codexTurnSSE(1), codexTurnSSE(2), codexTurnSSE(3))
	clientHeaders := map[string]string{
		"Authorization": "Bearer tsk_synthetic-client-key", "X-Opencode-Project": "synthetic-project", "X-Session-Id": "ses_synthetic",
		"Session_id": "ses_synthetic", "OpenAI-Beta": "responses=experimental", "Chatgpt-Account-Id": "client-chosen-account",
		"Originator": "client", "Cookie": "a=b",
	}
	var cacheKeys []string
	for i, input := range []string{turn1Input, turn2Input, turn3Input} {
		store := ""
		if i > 0 {
			store = `"store":false,`
		}
		body := fmt.Sprintf(`{"model":%q, %s "input": %s, %s}`, g.shareID+"/"+modelPriced, store, input, codexCommon)
		rec := g.responsesAs(g.ctx, g.borrower, body, clientHeaders)
		if rec.Code != http.StatusOK || rec.Header().Get("Content-Type") != "text/event-stream" {
			t.Fatalf("turn %d: status %d %q body %s", i+1, rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
		}
		if got, want := rec.Body.String(), codexTurnSSE(i+1); got != want {
			t.Fatalf("turn %d: client got\n%q\nwant\n%q", i+1, got, want)
		}
		up := <-calls
		assertEdited(t, []byte(body), up.body, modelPriced, 0)
		var u map[string]json.RawMessage
		_ = json.Unmarshal(up.body, &u)
		cacheKeys = append(cacheKeys, string(u["prompt_cache_key"]))
		for name, want := range codexHeaders {
			if got := up.header.Values(name); len(got) != 1 || got[0] != want {
				t.Errorf("turn %d: %s = %q, want %q", i+1, name, got, want)
			}
		}
		for name := range up.header {
			if _, ok := codexHeaders[name]; !ok && !transportHeaders[name] {
				t.Errorf("turn %d: upstream got header %s = %q", i+1, name, up.header.Values(name))
			}
		}
	}
	if cacheKeys[0] != cacheKeys[1] || cacheKeys[1] != cacheKeys[2] {
		t.Errorf("prompt_cache_key changed between turns: %v", cacheKeys)
	}
	evs := g.events()
	if len(evs) != 3 {
		t.Fatalf("usage events = %d, want 3", len(evs))
	}
	for _, e := range evs {
		if e.outcome != outcomeCompleted || e.resolution != "resolved" || e.model != modelPriced || e.cost == nil || *e.cost != pricedCostNano {
			t.Fatalf("event = %+v", e)
		}
	}
	if spent, reserved := g.spentReserved(); spent != 3*pricedCostNano || reserved != 0 {
		t.Fatalf("spent %d reserved %d; want %d and 0", spent, reserved, 3*pricedCostNano)
	}
}

func TestPassthroughNonStream(t *testing.T) {
	g := newGateway(t)
	reply := `{"id":"resp_1","object":"response","status":"completed","model":"m",` +
		`"output":[{"type":"message","id":"msg_1","role":"assistant","content":[{"type":"output_text","text":"<b>hi</b>"}]}],` +
		`"usage":` + passthroughUsage + `,"x_unknown":12345678901234567890}`
	calls := passthroughUpstream(t, g, kindGitHubCopilot, wireResponses, reply)
	body := fmt.Sprintf(`{"model":%q,"input":"hi","max_output_tokens":9000,"metadata":{"a":"b"},"temperature":0.30000000000000004}`, g.shareID+"/"+modelPriced)
	rec := g.responsesAs(g.ctx, g.borrower, body, nil)
	if rec.Code != http.StatusOK || rec.Body.String() != reply || rec.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("status %d %q body %s", rec.Code, rec.Header().Get("Content-Type"), rec.Body.String())
	}
	up := <-calls
	assertEdited(t, []byte(body), up.body, modelPriced, 16)
	if up.header.Get("Content-Encoding") != "" || up.header.Get("Openai-Intent") != "conversation-edits" {
		t.Errorf("copilot headers %v", up.header)
	}
	if evs := g.events(); len(evs) != 1 || evs[0].cost == nil || *evs[0].cost != pricedCostNano {
		t.Fatalf("events = %+v", evs)
	}
}

func TestPassthroughRefusals(t *testing.T) {
	g := newGateway(t)
	calls := passthroughUpstream(t, g, kindChatGPTCodex, "")
	input := `[{"role":"user","content":"hi"}]`
	part := func(p string) string { return `[{"role":"user","content":[` + p + `]}]` }
	for _, tc := range []struct{ field, extra, input string }{
		{"previous_response_id", `"previous_response_id":"resp_1"`, input},
		{"conversation", `"conversation":"conv_1"`, input},
		{"background", `"background":true`, input},
		{"prompt", `"prompt":{"id":"pmpt_1"}`, input},
		{"user", `"user":"someone"`, input},
		{"store", `"store":true`, input},
		{"include", `"include":["reasoning.encrypted_content","file_search_call.results"]`, input},
		{"tools", `"tools":[{"type":"function","name":"f"},{"type":"web_search"}]`, input},
		{"tools", `"tools":[{"type":"file_search","vector_store_ids":["vs_1"]}]`, input},
		{"tool_choice", `"tool_choice":{"type":"web_search_preview"}`, input},
		{"tool_choice", `"tool_choice":{"type":"allowed_tools","mode":"auto","tools":[{"type":"function","name":"f"},{"type":"mcp","server_label":"x"}]}`, input},
		{"input", "", `[{"type":"item_reference","id":"msg_1"}]`},
		{"input", "", `[{"id":"msg_1"}]`},
		{"input", "", part(`{"type":"input_file","file_id":"file_1"}`)},
		{"input", "", part(`{"type":"input_image","file_id":"file_1","detail":"auto"}`)},
		{"input", "", part(`{"type":"input_image","image_url":"http://example.test/a.png"}`)},
		{"input", "", part(`{"type":"input_file","file_url":"ftp://example.test/a.pdf"}`)},
		{"input", "", `[{"type":"function_call_output","call_id":"c","output":[{"type":"input_image","file_id":"file_1"}]}]`},
		{"input", "", `""`},
		{"input", "", `[1]`},
		{"input", "", `[` + strings.Repeat(`{"role":"user","content":"m"},`, maxMessages) + `{"role":"user","content":"m"}]`},
		{"max_output_tokens", `"max_output_tokens":0`, input},
		{"max_output_tokens", `"max_output_tokens":1000001`, input},
		{"model", "", input},
	} {
		t.Run(tc.field+" "+tc.extra+" "+tc.input[:min(len(tc.input), 60)], func(t *testing.T) {
			model := fmt.Sprintf(`"model":%q,`, g.shareID+"/"+modelPriced)
			if tc.field == "model" {
				model = `"model":"",`
			}
			extra := tc.extra
			if extra != "" {
				extra += ","
			}
			rec := g.responsesAs(g.ctx, g.borrower, `{`+model+extra+`"stream":true,"input":`+tc.input+`}`, nil)
			if rec.Code != http.StatusBadRequest || decodeErrorCode(t, rec) != "validation_failed" {
				t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
			}
			var e struct {
				Error struct{ Fields map[string]string } `json:"error"`
			}
			if json.Unmarshal(rec.Body.Bytes(), &e); len(e.Error.Fields) != 1 || e.Error.Fields[tc.field] == "" {
				t.Fatalf("fields = %v, want only %s", e.Error.Fields, tc.field)
			}
		})
	}
	select {
	case <-calls:
		t.Fatal("a refused request reached the upstream")
	default:
	}
	if len(g.events()) != 0 {
		t.Fatal("a refused request was recorded")
	}
}

// Nothing outside the contract's list is refused.
func TestPassthroughAccepts(t *testing.T) {
	g := newGateway(t)
	part := func(p string) string { return `[{"role":"user","content":[` + p + `]}]` }
	for _, tc := range []struct{ name, extra, input string }{
		{"item ids and encrypted reasoning", "", turn3Input},
		{"reasoning without encrypted_content", "", `[{"type":"reasoning","id":"rs_1","summary":[]},{"role":"user","content":"hi"}]`},
		{"compaction item", "", `[{"type":"compaction","id":"cmp_1","encrypted_content":"gAAAA=="},{"role":"user","content":"hi"}]`},
		{"string input", "", `"hi"`},
		{"unknown fields", `"x_new":{"a":[1,2]},"service_tier":"priority","truncation":"auto"`, `"hi"`},
		{"store false and nulls", `"store":false,"previous_response_id":null,"user":null`, `"hi"`},
		{"allowed includes", `"include":["reasoning.encrypted_content","message.output_text.logprobs"]`, `"hi"`},
		{"function and custom tools", `"tools":[{"type":"function","name":"f"},{"type":"custom","name":"g"}],"tool_choice":{"type":"custom","name":"g"}`, `"hi"`},
		{"allowed function tools", `"tools":[{"type":"function","name":"f"}],"tool_choice":{"type":"allowed_tools","mode":"auto","tools":[{"type":"function","name":"f"}]}`, `"hi"`},
		{"string tool_choice", `"tool_choice":"required"`, `"hi"`},
		{"https and data URLs", "", part(`{"type":"input_image","image_url":"HTTPS://example.test/a.png"},{"type":"input_image","image_url":"data:image/png;base64,AAAA"},` +
			`{"type":"input_file","file_url":"https://example.test/a.pdf"},{"type":"input_file","filename":"a.pdf","file_data":"data:application/pdf;base64,AAAA"}`)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			calls := passthroughUpstream(t, g, kindChatGPTCodex, "", codexTurnSSE(1))
			extra := tc.extra
			if extra != "" {
				extra += ","
			}
			body := fmt.Sprintf(`{"model":%q,%s"stream":true,"input":%s}`, g.shareID+"/"+modelPriced, extra, tc.input)
			if rec := g.responsesAs(g.ctx, g.borrower, body, nil); rec.Code != http.StatusOK {
				t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
			}
			assertEdited(t, []byte(body), (<-calls).body, modelPriced, 0)
		})
	}
}

func TestPassthroughNeedsAResponsesModel(t *testing.T) {
	for _, up := range []struct{ kind, wire string }{
		{kindOpenAICompatible, ""}, {kindAnthropic, ""}, {kindGitHubCopilot, wireChatCompletions}, {kindGitHubCopilot, wireAnthropicMessages},
	} {
		t.Run(up.kind+" "+up.wire, func(t *testing.T) {
			g := newGateway(t)
			calls := passthroughUpstream(t, g, up.kind, up.wire)
			rec := g.responsesAs(g.ctx, g.borrower, fmt.Sprintf(`{"model":%q,"input":"hi"}`, g.shareID+"/"+modelPriced), nil)
			if rec.Code != http.StatusBadRequest || decodeErrorCode(t, rec) != "validation_failed" || !strings.Contains(rec.Body.String(), `"fields":{"model":`) {
				t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
			}
			select {
			case <-calls:
				t.Fatal("the upstream was called")
			default:
			}
			g.assertReleasedUnsent()
		})
	}
}

func TestPassthroughCodexNeedsStream(t *testing.T) {
	for _, stream := range []string{``, `"stream":false,`} {
		g := newGateway(t)
		calls := passthroughUpstream(t, g, kindChatGPTCodex, "")
		rec := g.responsesAs(g.ctx, g.borrower, fmt.Sprintf(`{"model":%q,%s"input":"hi"}`, g.shareID+"/"+modelPriced, stream), nil)
		if rec.Code != http.StatusBadRequest || decodeErrorCode(t, rec) != "validation_failed" || !strings.Contains(rec.Body.String(), `"fields":{"stream":`) {
			t.Fatalf("%s: status %d body %s", stream, rec.Code, rec.Body.String())
		}
		select {
		case <-calls:
			t.Fatal("the upstream was called")
		default:
		}
		g.assertReleasedUnsent()
	}
}

func TestPromptCacheKeyIsPerCaller(t *testing.T) {
	key := json.RawMessage(`"ses_1"`)
	a, a2, b := promptCacheKey("user-a", key), promptCacheKey("user-a", key), promptCacheKey("user-b", key)
	if a != a2 || a == b || !hexKey.MatchString(a) || !hexKey.MatchString(b) {
		t.Fatalf("keys %q %q %q: want stable per caller, distinct across callers, 64 hex chars", a, a2, b)
	}
	if promptCacheKey("user-a", json.RawMessage(`"ses_2"`)) == a {
		t.Fatal("two prompt cache keys of one caller collide")
	}
	if promptCacheKey("ab", json.RawMessage(`"c"`)) == promptCacheKey("a", json.RawMessage(`"bc"`)) {
		t.Fatal("caller and key are not separated")
	}

	g := newGateway(t)
	calls := passthroughUpstream(t, g, kindChatGPTCodex, "", codexTurnSSE(1), codexTurnSSE(2))
	sent := map[string]string{}
	for _, as := range []struct{ user, target string }{{g.borrower, g.shareID}, {g.lender, g.provider}} {
		rec := g.responsesAs(g.ctx, as.user, fmt.Sprintf(`{"model":%q,"stream":true,"input":"hi","prompt_cache_key":"ses_1"}`, as.target+"/"+modelPriced), nil)
		if rec.Code != http.StatusOK {
			t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
		}
		var u map[string]json.RawMessage
		_ = json.Unmarshal((<-calls).body, &u)
		sent[as.user] = string(u["prompt_cache_key"])
	}
	if sent[g.borrower] != string(mustJSON(promptCacheKey(g.borrower, key))) || sent[g.lender] != string(mustJSON(promptCacheKey(g.lender, key))) {
		t.Fatalf("sent %v", sent)
	}
}

func TestPassthroughUpstreamErrorStatus(t *testing.T) {
	g := newGateway(t)
	var logs bytes.Buffer
	defer slog.SetDefault(slog.Default())
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		fmt.Fprintf(w, `{"error":{"message":%q,"type":"invalid_request_error","code":"context_length_exceeded"}}`, upstreamSecret)
	}))
	t.Cleanup(srv.Close)
	f := g.h.d.Resources.(*fakeResources)
	f.baseURL, f.kind = srv.URL, kindChatGPTCodex
	rec := g.responsesAs(g.ctx, g.borrower, fmt.Sprintf(`{"model":%q,"stream":true,"input":"hi"}`, g.shareID+"/"+modelPriced), nil)
	assertUpstreamError(t, rec, false)
	if strings.Contains(rec.Body.String(), upstreamSecret) || strings.Contains(logs.String(), upstreamSecret) {
		t.Fatalf("upstream body leaked: %s %s", rec.Body.String(), logs.String())
	}
	if n := strings.Count(logs.String(), `"level":"WARN"`); n != 1 || !strings.Contains(logs.String(), `"upstream_error_code":"context_length_exceeded"`) {
		t.Fatalf("%d WARN lines: %s", n, logs.String())
	}
	if evs := g.events(); len(evs) != 1 || evs[0].cost == nil || *evs[0].cost != 0 {
		t.Fatalf("events = %+v, want one costing nothing", evs)
	}
}

func assertResponsesErrorEnd(t *testing.T, body, code string) {
	t.Helper()
	end := body[strings.LastIndex(strings.TrimSuffix(body, "\n\n"), "\n\n")+2:]
	data, ok := strings.CutPrefix(end, "event: error\ndata: ")
	if !ok || !strings.HasSuffix(data, "\n\n") {
		t.Fatalf("stream ends %q, want an event: error", end)
	}
	var e map[string]any
	if err := json.Unmarshal([]byte(data), &e); err != nil {
		t.Fatal(err)
	}
	msg, _ := e["message"].(string)
	if len(e) != 4 || e["type"] != "error" || e["code"] != code || e["param"] != nil || msg == "" {
		t.Fatalf("error event %s, want type error, code %s, a message and param null", data, code)
	}
	if want, ok := stopMessages[code]; ok && msg != want {
		t.Fatalf("message %q, want %q", msg, want)
	}
}

func TestPassthroughStoppedStream(t *testing.T) {
	g := newGateway(t)
	ctx, stop := context.WithCancel(g.ctx)
	defer stop()
	go g.h.runWatchdog(ctx)
	first := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\"}}\n\n"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		_, _ = io.WriteString(w, first)
		w.(http.Flusher).Flush()
		g.stalled <- struct{}{}
		<-r.Context().Done()
	}))
	t.Cleanup(srv.Close)
	f := g.h.d.Resources.(*fakeResources)
	f.baseURL, f.kind = srv.URL, kindChatGPTCodex

	done := make(chan *httptest.ResponseRecorder)
	go func() {
		done <- g.responsesAs(g.ctx, g.borrower, fmt.Sprintf(`{"model":%q,"stream":true,"input":"hi"}`, g.shareID+"/"+modelPriced), nil)
	}()
	select {
	case <-g.stalled:
	case <-time.After(5 * time.Second):
		t.Fatal("stream never reached the upstream")
	}
	g.exec(`UPDATE shares SET status = 'revoked' WHERE id = $1`, g.shareID)
	var rec *httptest.ResponseRecorder
	select {
	case rec = <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("revoked share's stream was not cancelled")
	}
	if !strings.HasPrefix(rec.Body.String(), first) {
		t.Fatalf("client got %q", rec.Body.String())
	}
	assertResponsesErrorEnd(t, rec.Body.String(), "share_revoked")
	if evs := g.events(); len(evs) != 1 || evs[0].outcome != outcomeCancelled || evs[0].resolution != "unresolved_usage" {
		t.Fatalf("events = %+v", evs)
	}
}

// An upstream error event, or a stream cut short, ends with the server's own error event,
// never the upstream's, and leaves usage unresolved.
func TestPassthroughStreamFailures(t *testing.T) {
	created := "event: response.created\ndata: {\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\"}}\n\n"
	for name, reply := range map[string]string{
		"error event":    created + "event: error\ndata: {\"type\":\"error\",\"code\":\"x\",\"message\":\"" + upstreamSecret + "\"}\n\n",
		"failed event":   created + "event: response.failed\ndata: {\"type\":\"response.failed\",\"response\":{\"error\":{\"message\":\"" + upstreamSecret + "\"}}}\n\n",
		"ended early":    created,
		"not JSON event": created + "data: {oops\n\n",
	} {
		t.Run(name, func(t *testing.T) {
			g := newGateway(t)
			passthroughUpstream(t, g, kindChatGPTCodex, "", reply)
			rec := g.responsesAs(g.ctx, g.borrower, fmt.Sprintf(`{"model":%q,"stream":true,"input":"hi"}`, g.shareID+"/"+modelPriced), nil)
			body := rec.Body.String()
			if !strings.HasPrefix(body, created) || strings.Contains(body, upstreamSecret) {
				t.Fatalf("client got %q", body)
			}
			assertResponsesErrorEnd(t, body, "upstream_error")
			if evs := g.events(); len(evs) != 1 || evs[0].outcome != outcomeUpstreamError || evs[0].resolution != "unresolved_usage" {
				t.Fatalf("events = %+v", evs)
			}
		})
	}
}

func TestSSEReaderKeepsRawBytes(t *testing.T) {
	stream := ": hi\r\n\r\nevent: a\ndata: {\"x\":1}\ndata: 2\n\n\nid: 7\ndata: last\r\n\r\n"
	in := newSSEReader(strings.NewReader(stream))
	in.keepRaw = true
	var raw, datas []string
	for {
		data, err := in.next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			t.Fatal(err)
		}
		raw, datas = append(raw, string(in.raw)), append(datas, string(data))
	}
	if strings.Join(raw, "") != stream || fmt.Sprint(datas) != fmt.Sprint([]string{"", "{\"x\":1}\n2", "", "last"}) {
		t.Fatalf("raw %q data %q", raw, datas)
	}
}

func TestPassthroughAttachmentsCountInTheEstimate(t *testing.T) {
	req, err := parseResponsesRequest([]byte(`{"model":"s/m","input":[{"role":"user","content":[{"type":"input_text","text":"a"},` +
		`{"type":"input_image","image_url":"data:,"}]},{"type":"function_call_output","call_id":"c","output":[{"type":"input_file","file_data":"x"}]}]}`))
	if err != nil || req.Attachments != 2 || promptTokenBound(req) < 2*attachmentPromptTokens {
		t.Fatalf("err %v, attachments %d, bound %d", err, req.Attachments, promptTokenBound(req))
	}
}
