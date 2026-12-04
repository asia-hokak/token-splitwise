package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/klauspost/compress/zstd"
)

const fakeCredential = "test-credential"

type captured struct {
	path   string
	header http.Header
	raw    []byte         // as sent
	body   map[string]any // decoded, as the handler reads it
}

func mockUpstream(t *testing.T, handler http.HandlerFunc) (*httptest.Server, <-chan captured) {
	t.Helper()
	seen := make(chan captured, 1)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		decoded := raw
		if r.Header.Get("Content-Encoding") == "zstd" {
			dec, _ := zstd.NewReader(nil)
			decoded, _ = dec.DecodeAll(raw, nil)
			dec.Close()
		}
		var body map[string]any
		_ = json.Unmarshal(decoded, &body)
		select {
		case seen <- captured{path: r.URL.Path, header: r.Header.Clone(), raw: raw, body: body}:
		default:
		}
		r.Body = io.NopCloser(bytes.NewReader(decoded))
		handler(w, r)
	}))
	t.Cleanup(srv.Close)
	return srv, seen
}

func testUpstream(kind, baseURL string) upstream {
	return upstream{
		Kind:       kind,
		BaseURL:    baseURL,
		Credential: []byte(fakeCredential),
		Client:     newClient((&net.Dialer{Timeout: 5 * time.Second}).DialContext, time.Minute),
	}
}

func chatRequest(t *testing.T, body, upstreamModel string, maxOutput int) parsedRequest {
	t.Helper()
	req, err := parseChatRequest([]byte(body))
	if err != nil {
		t.Fatalf("parseChatRequest: %v", err)
	}
	req.UpstreamModel, req.MaxOutputTokens = upstreamModel, maxOutput
	return req
}

func writeSSE(w http.ResponseWriter, event, data string) {
	if event != "" {
		fmt.Fprintf(w, "event: %s\n", event)
	}
	for line := range strings.SplitSeq(data, "\n") {
		fmt.Fprintf(w, "data: %s\n", line)
	}
	fmt.Fprint(w, "\n")
	w.(http.Flusher).Flush()
}

func clientEvents(t *testing.T, body string) []string {
	t.Helper()
	var out []string
	for _, ev := range strings.Split(strings.TrimSpace(body), "\n\n") {
		data, ok := strings.CutPrefix(ev, "data: ")
		if !ok {
			t.Fatalf("event without data line: %q", ev)
		}
		out = append(out, data)
	}
	return out
}

func decode(t *testing.T, s string) map[string]any {
	t.Helper()
	var m map[string]any
	if err := json.Unmarshal([]byte(s), &m); err != nil {
		t.Fatalf("decode %q: %v", s, err)
	}
	return m
}

func TestParseChatRequest(t *testing.T) {
	const msgs = `"messages":[{"role":"user","content":"hi"}]`
	rejects := map[string]string{
		"not an object":       `[1,2]`,
		"missing model":       `{` + msgs + `}`,
		"empty messages":      `{"model":"m","messages":[]}`,
		"message not object":  `{"model":"m","messages":["hi"]}`,
		"stream not bool":     `{"model":"m",` + msgs + `,"stream":"yes"}`,
		"n of 2":              `{"model":"m",` + msgs + `,"n":2}`,
		"zero max_tokens":     `{"model":"m",` + msgs + `,"max_tokens":0}`,
		"max_tokens over 1e6": `{"model":"m",` + msgs + `,"max_tokens":1000001}`,
		"max_completion over": `{"model":"m",` + msgs + `,"max_completion_tokens":1000001}`,
		"model over 193":      `{"model":"` + strings.Repeat("é", 194) + `",` + msgs + `}`,
		"fractional max":      `{"model":"m",` + msgs + `,"max_completion_tokens":1.5}`,
		"priority tier":       `{"model":"m",` + msgs + `,"service_tier":"priority"}`,
		"stream_options list": `{"model":"m",` + msgs + `,"stream":true,"stream_options":[]}`,
		"audio output":        `{"model":"m",` + msgs + `,"audio":{"voice":"alloy","format":"wav"}}`,
		"audio modality":      `{"model":"m",` + msgs + `,"modalities":["text","audio"]}`,
		"audio input":         `{"model":"m","messages":[{"role":"user","content":[{"type":"input_audio","input_audio":{"data":"AAAA","format":"wav"}}]}]}`,
		"null message":        `{"model":"m","messages":[null]}`,
		"10001 messages":      `{"model":"m","messages":[` + repeatJSON(`{}`, 10001) + `]}`,
		"1001 content parts":  `{"model":"m","messages":[{"role":"user","content":[` + repeatJSON(`{"type":"text","text":"a"}`, 1001) + `]}]}`,
		"20001 parts in all":  `{"model":"m","messages":[` + repeatJSON(`{"content":[`+repeatJSON(`{}`, 1000)+`]}`, 20) + `,{"content":[{}]}]}`,
	}
	for name, body := range rejects {
		t.Run(name, func(t *testing.T) {
			_, err := parseChatRequest([]byte(body))
			var ve *validationError
			if !errors.As(err, &ve) {
				t.Fatalf("err = %v, want *ValidationError", err)
			}
		})
	}

	req, err := parseChatRequest([]byte(`{"model":"s/m",` + msgs + `,"n":1,"stream":true,"max_tokens":500,"max_completion_tokens":200,"service_tier":"auto"}`))
	if err != nil {
		t.Fatalf("valid request rejected: %v", err)
	}
	if req.Model != "s/m" || !req.Stream || req.MaxTokens != 200 {
		t.Fatalf("got model %q stream %v max %d; want s/m true 200", req.Model, req.Stream, req.MaxTokens)
	}
	if _, err := parseChatRequest([]byte(`{"model":"` + strings.Repeat("é", 193) + `",` + msgs + `,"max_tokens":1000000}`)); err != nil {
		t.Fatalf("request at the bounds rejected: %v", err)
	}
	atCaps := `{"model":"m","messages":[` + repeatJSON(`{}`, 9980) + `,` + repeatJSON(`{"role":"user","content":[`+repeatJSON(`{"type":"text","text":"a"}`, 1000)+`]}`, 20) + `]}`
	if _, err := parseChatRequest([]byte(atCaps)); err != nil {
		t.Fatalf("10000 messages with 20000 parts, 1000 in each, rejected: %v", err)
	}
}

func repeatJSON(elem string, n int) string {
	return strings.TrimSuffix(strings.Repeat(elem+",", n), ",")
}

func TestUpstreamErrorBodyNeverReachesClient(t *testing.T) {
	const leak = "internal detail test-credential-echo"
	for _, tc := range []struct {
		status int
		want   error
	}{
		{http.StatusInternalServerError, errUpstream},
		{http.StatusBadRequest, errUpstream},
		{http.StatusTooManyRequests, errUpstreamRateLimited},
		{http.StatusUnauthorized, errCredentialRejected},
		{http.StatusForbidden, errCredentialRejected},
	} {
		for _, kind := range []string{kindOpenAI, kindAnthropic} {
			t.Run(fmt.Sprintf("%s %d", kind, tc.status), func(t *testing.T) {
				srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
					w.Header().Set("Retry-After", "7")
					w.WriteHeader(tc.status)
					fmt.Fprintf(w, `{"error":{"message":%q}}`, leak)
				})
				rec := httptest.NewRecorder()
				res, err := testUpstream(kind, srv.URL).do(context.Background(), rec,
					chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 16))
				if !errors.Is(err, tc.want) {
					t.Fatalf("err = %v, want %v", err, tc.want)
				}
				if strings.Contains(err.Error(), "internal detail") {
					t.Fatalf("error message carries the upstream body: %v", err)
				}
				if res.WroteResponse || rec.Body.Len() != 0 {
					t.Fatalf("wrote %q to the client", rec.Body.String())
				}
				if res.Outcome != outcomeUpstreamError || res.Usage != nil || !res.Contacted || res.UpstreamStatus != tc.status {
					t.Fatalf("result = %+v", res)
				}
				if wantRetry := map[bool]int{true: 7}[tc.status == http.StatusTooManyRequests]; res.RetryAfter != wantRetry {
					t.Fatalf("RetryAfter = %d, want %d", res.RetryAfter, wantRetry)
				}
			})
		}
	}
}

func TestRedirectsAreNotFollowed(t *testing.T) {
	var hits atomic.Int32
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { hits.Add(1) }))
	t.Cleanup(target.Close)
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, target.URL+"/v1/chat/completions", http.StatusTemporaryRedirect)
	})

	rec := httptest.NewRecorder()
	res, err := testUpstream(kindOpenAI, srv.URL+"/v1").do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 16))
	if !errors.Is(err, errUpstream) || res.Outcome != outcomeUpstreamError {
		t.Fatalf("err = %v, outcome %q; want ErrUpstream, upstream_error", err, res.Outcome)
	}
	if hits.Load() != 0 {
		t.Fatalf("redirect target was contacted %d times", hits.Load())
	}
}

func TestUnreachableUpstreamIsNotContacted(t *testing.T) {
	srv := httptest.NewServer(http.NotFoundHandler())
	srv.Close()
	res, err := testUpstream(kindOpenAICompatible, srv.URL).do(context.Background(), httptest.NewRecorder(),
		chatRequest(t, `{"model":"s/m","messages":[{"role":"user","content":"hi"}]}`, "m", 16))
	if !errors.Is(err, errUpstream) || res.Contacted || res.UpstreamStatus != 0 || res.WroteResponse {
		t.Fatalf("err %v, result %+v; want an uncontacted upstream error", err, res)
	}
}

type cancelOnWrite struct {
	*httptest.ResponseRecorder
	cancel context.CancelFunc
}

func (c cancelOnWrite) Write(b []byte) (int, error) {
	n, err := c.ResponseRecorder.Write(b)
	c.cancel()
	return n, err
}
