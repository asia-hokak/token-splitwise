// Package proxy forwards OpenAI-shaped chat completions, and Responses API requests, to upstream
// providers. Prompts, responses and credentials are never logged or stored; upstream error bodies
// never reach the client.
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
	"net/http/httptrace"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"sync/atomic"
	"time"
	"unicode/utf8"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

const (
	kindOpenAI           = "openai"
	kindOpenAICompatible = "openai_compatible"
	kindAnthropic        = "anthropic"
	kindGitHubCopilot    = "github_copilot"
	kindChatGPTCodex     = "chatgpt_codex"
	kindOpenCodeGo       = "opencode_go"
)

const (
	wireChatCompletions   = "chat_completions"
	wireResponses         = "responses"
	wireAnthropicMessages = "anthropic_messages"
)

const (
	outcomeCompleted     = "completed"
	outcomeCancelled     = "cancelled"
	outcomeUpstreamError = "upstream_error"
)

const (
	anthropicVersion  = "2023-06-01"
	copilotAPIVersion = "2026-08-01"

	maxModelChars   = 64 + 1 + 128 // an id, a slash and a model name
	maxOutputTokens = 1_000_000
	maxMessages     = 10_000
	maxContentParts = 1_000
	maxTotalParts   = 20_000

	maxResponseBytes = 10 << 20
	maxEventBytes    = 1 << 20
)

// The base for a kind whose provider stores none: fixed for anthropic, openai and opencode_go, a
// default that a stored base_url overrides for github_copilot and chatgpt_codex.
var defaultBaseURLs = map[string]string{
	kindOpenAI:        "https://api.openai.com/v1",
	kindAnthropic:     "https://api.anthropic.com/v1",
	kindGitHubCopilot: "https://api.githubcopilot.com",
	kindChatGPTCodex:  "https://chatgpt.com/backend-api/codex",
	kindOpenCodeGo:    "https://opencode.ai/inference/go",
}

var (
	// errUpstream maps to 502 upstream_error; its message never carries the upstream body.
	errUpstream            = errors.New("upstream error")
	errUpstreamRateLimited = errors.New("upstream rate limited")
	errCredentialRejected  = errors.New("upstream rejected the credential")
)

// validationError means no upstream was contacted and nothing was written.
type validationError struct {
	Field   string
	Message string
}

func (e *validationError) Error() string { return e.Field + ": " + e.Message }

const audioUnsupported = "audio input and output are not supported"

func invalid(field, msg string) error { return &validationError{Field: field, Message: msg} }

type upstream struct {
	Kind string
	// Required for openai_compatible; empty means the kind's base in defaultBaseURLs.
	BaseURL    string
	Credential []byte
	AccountID  []byte // chatgpt_codex only
	WireAPI    string // github_copilot and opencode_go only: the model's wire API
	// Test-only (TS_UPSTREAM_TEST_BASE_URL): replaces every defaultBaseURLs base; BaseURL still wins.
	TestBaseURL string
	// From newClient; never http.DefaultClient, which follows redirects.
	Client *http.Client
	// The longest silence allowed while reading a response body; 0 means none.
	IdleTimeout time.Duration
	// The longest the whole exchange may take; 0 means none.
	MaxDuration time.Duration
	// Speak POST {base}/responses instead of the kind's own wire format. No provider sets it yet.
	ResponsesAPI bool
}

type parsedRequest struct {
	Fields    map[string]json.RawMessage
	Messages  []chatMessage
	Model     string // client-facing id, echoed in responses
	Stream    bool
	MaxTokens int // 0 when unspecified
	// A Responses API body for POST /v1/responses, forwarded as it is but for the contract's edits.
	Passthrough bool
	// Image and file parts of a Passthrough body.
	Attachments int

	// Set by the gateway after admission.
	UpstreamModel   string
	MaxOutputTokens int
	CallerID        string
}

type result struct {
	// nil when the upstream reported none; never a zero stand-in.
	Usage *accounting.TokenUsage
	// Counts contradicted each other and were clamped at zero; not billable.
	UsageInconsistent bool
	// Batch, non-standard tier, regional inference or fast mode.
	UnmodelledPricing bool
	Outcome           string
	// The status is committed: the gateway must not write an error envelope.
	WroteResponse bool
	// The request was fully written: the upstream may have done, and billed, work.
	Contacted      bool
	UpstreamStatus int // 0 when no response arrived
	RetryAfter     int // seconds, from an upstream 429; 0 when absent

	// From an upstream error status's body, each only when it is an identifier; never its message.
	UpstreamErrorCode, UpstreamErrorType string
}

type chatMessage struct {
	Parts []contentPart // nil unless the content is an array
}

type contentPart struct {
	Type string `json:"type"`
}

// newClient never follows redirects and ignores proxy env; dial must re-check SSRF
// at connect time. No overall timeout: streams are long-lived.
func newClient(dial func(ctx context.Context, network, addr string) (net.Conn, error), headerTimeout time.Duration) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           dial,
			ForceAttemptHTTP2:     true,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: headerTimeout, // non-stream completions answer only when done
			ExpectContinueTimeout: time.Second,
			IdleConnTimeout:       90 * time.Second,
			MaxIdleConns:          100,

			// Go's default lets an upstream send 10 MiB of headers.
			MaxResponseHeaderBytes: 64 << 10,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// parseChatRequest checks only what every provider kind needs; upstream.do validates the rest.
func parseChatRequest(body []byte) (parsedRequest, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		return parsedRequest{}, invalid("body", "must be a JSON object")
	}
	req := parsedRequest{Fields: fields}

	var err error
	if req.Model, err = parseModel(fields); err != nil {
		return parsedRequest{}, err
	}
	if req.Messages, err = parseMessages(fields["messages"]); err != nil {
		return parsedRequest{}, err
	}
	for _, m := range req.Messages {
		if slices.ContainsFunc(m.Parts, func(p contentPart) bool { return p.Type == "input_audio" }) {
			return parsedRequest{}, invalid("messages", audioUnsupported)
		}
	}
	// Audio is billed at rates the rate cards and reservations do not model.
	if present(fields, "audio") {
		return parsedRequest{}, invalid("audio", audioUnsupported)
	}
	if present(fields, "modalities") {
		var modalities []string
		if json.Unmarshal(fields["modalities"], &modalities) != nil || slices.ContainsFunc(modalities, func(m string) bool { return m != "text" }) {
			return parsedRequest{}, invalid("modalities", `only "text" is supported`)
		}
	}
	if present(fields, "stream") && json.Unmarshal(fields["stream"], &req.Stream) != nil {
		return parsedRequest{}, invalid("stream", "must be a boolean")
	}
	if present(fields, "stream_options") {
		var opts map[string]json.RawMessage
		if json.Unmarshal(fields["stream_options"], &opts) != nil || opts == nil {
			return parsedRequest{}, invalid("stream_options", "must be an object")
		}
	}
	if present(fields, "n") {
		var n int
		if json.Unmarshal(fields["n"], &n) != nil || n != 1 {
			// Each extra choice multiplies output cost beyond the reservation.
			return parsedRequest{}, invalid("n", "only 1 is supported")
		}
	}
	for _, name := range []string{"max_completion_tokens", "max_tokens"} {
		if !present(fields, name) {
			continue
		}
		var v int
		if json.Unmarshal(fields[name], &v) != nil || v < 1 || v > maxOutputTokens {
			return parsedRequest{}, invalid(name, "must be an integer from 1 to 1000000")
		}
		if req.MaxTokens == 0 || v < req.MaxTokens {
			req.MaxTokens = v
		}
	}
	if present(fields, "service_tier") {
		// A borrower must not buy unpriced tiers on a lender's credential.
		var tier string
		if json.Unmarshal(fields["service_tier"], &tier) != nil || (tier != "auto" && tier != "default") {
			return parsedRequest{}, invalid("service_tier", `only "auto" and "default" are supported`)
		}
	}
	return req, nil
}

func parseModel(fields map[string]json.RawMessage) (string, error) {
	var model string
	if json.Unmarshal(fields["model"], &model) != nil || model == "" || utf8.RuneCountInString(model) > maxModelChars {
		return "", invalid("model", "must be a string of 1 to 193 characters")
	}
	return model, nil
}

// parseMessages decodes one element at a time, so a body over the caps is rejected before
// the rest of it is decoded.
func parseMessages(raw json.RawMessage) ([]chatMessage, error) {
	if !bytes.HasPrefix(raw, []byte("[")) {
		return nil, invalid("messages", "must be a non-empty array")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	_, _ = dec.Token()
	var messages []chatMessage
	total := 0
	for dec.More() {
		if len(messages) == maxMessages {
			return nil, invalid("messages", "must have at most 10000 messages")
		}
		var m *struct {
			Content json.RawMessage `json:"content"`
		}
		if dec.Decode(&m) != nil || m == nil {
			return nil, invalid("messages", "each message must be an object")
		}
		parts, err := parseContentParts(m.Content, total)
		if err != nil {
			return nil, err
		}
		total += len(parts)
		messages = append(messages, chatMessage{Parts: parts})
	}
	if len(messages) == 0 {
		return nil, invalid("messages", "must be a non-empty array")
	}
	return messages, nil
}

func parseContentParts(content json.RawMessage, earlierParts int) ([]contentPart, error) {
	if !bytes.HasPrefix(content, []byte("[")) {
		return nil, nil
	}
	dec := json.NewDecoder(bytes.NewReader(content))
	_, _ = dec.Token()
	var parts []contentPart
	var p contentPart // reused: one per part would be one heap allocation per part
	for dec.More() {
		if len(parts) == maxContentParts {
			return nil, invalid("messages", "each message must have at most 1000 content parts")
		}
		if earlierParts+len(parts) == maxTotalParts {
			return nil, invalid("messages", "must have at most 20000 content parts in all")
		}
		p = contentPart{}
		_ = dec.Decode(&p) // a part that is not an object still counts, as an attachment
		parts = append(parts, p)
	}
	return parts, nil
}

func present(fields map[string]json.RawMessage, name string) bool {
	raw, ok := fields[name]
	return ok && string(bytes.TrimSpace(raw)) != "null"
}

// do never retries. Apart from *validationError, err is non-nil exactly when
// Outcome is not completed; if !WroteResponse the gateway writes the error itself.
func (u upstream) do(ctx context.Context, w http.ResponseWriter, req parsedRequest) (result, error) {
	if req.UpstreamModel == "" || req.MaxOutputTokens < 1 {
		return result{}, errors.New("proxy: upstream model and max output tokens must be set")
	}
	if u.Kind == kindChatGPTCodex && len(u.AccountID) == 0 {
		return result{}, errors.New("proxy: chatgpt_codex provider has no account id")
	}
	wire, path, err := u.route()
	if err != nil {
		return result{}, err
	}
	endpoint, err := u.endpoint(path)
	if err != nil {
		return result{}, err
	}
	var res result
	switch {
	case req.Passthrough && wire != wireResponses:
		return result{}, invalid("model", "not served over the Responses API; use /v1/chat/completions")
	case req.Passthrough:
		res, err = u.doPassthrough(ctx, w, req, endpoint)
	case wire == wireResponses:
		res, err = u.doResponses(ctx, w, req, endpoint)
	case wire == wireChatCompletions:
		res, err = u.doOpenAI(ctx, w, req, endpoint)
	case wire == wireAnthropicMessages:
		res, err = u.doAnthropic(ctx, w, req, endpoint)
	}
	if res.Outcome != outcomeCompleted {
		// Counts seen before an interruption are partial (Anthropic's message_start, or a
		// running total per chunk): unresolved, never a low cost.
		res.Usage, res.UsageInconsistent = nil, false
	}
	return res, err
}

// route picks the wire API and its path below the base. A github_copilot or opencode_go model
// without a known wire API is an error, never a guess.
func (u upstream) route() (wire, path string, err error) {
	if u.ResponsesAPI {
		return wireResponses, "responses", nil
	}
	switch u.Kind {
	case kindOpenAI, kindOpenAICompatible:
		return wireChatCompletions, "chat/completions", nil
	case kindAnthropic:
		return wireAnthropicMessages, "messages", nil
	case kindChatGPTCodex:
		return wireResponses, "responses", nil
	case kindGitHubCopilot:
		switch u.WireAPI {
		case wireChatCompletions:
			return u.WireAPI, "chat/completions", nil
		case wireResponses:
			return u.WireAPI, "responses", nil
		case wireAnthropicMessages:
			return u.WireAPI, "v1/messages", nil
		}
		return "", "", fmt.Errorf("proxy: github_copilot model has unknown wire API %q", u.WireAPI)
	case kindOpenCodeGo:
		switch u.WireAPI {
		case wireChatCompletions:
			return u.WireAPI, "openai/v1/chat/completions", nil
		case wireResponses:
			return u.WireAPI, "openai/v1/responses", nil
		case wireAnthropicMessages:
			return u.WireAPI, "anthropic/v1/messages", nil
		}
		return "", "", fmt.Errorf("proxy: opencode_go model has unknown wire API %q", u.WireAPI)
	}
	return "", "", fmt.Errorf("proxy: unknown provider kind %q", u.Kind)
}

func (u upstream) endpoint(path string) (string, error) {
	base := u.BaseURL
	if base == "" {
		base = defaultBaseURLs[u.Kind]
		if base == "" {
			return "", errors.New("proxy: provider has no base URL")
		}
		if u.TestBaseURL != "" {
			base = u.TestBaseURL
		}
	}
	p, err := url.Parse(base)
	if err != nil || p.Scheme == "" || p.Host == "" {
		return "", errors.New("proxy: invalid provider base URL")
	}
	return p.JoinPath(path).String(), nil
}

// A non-2xx body never reaches the client; only its error code and type may reach a log.
func (u upstream) send(ctx context.Context, res *result, endpoint string, body []byte, setHeaders func(http.Header)) (*http.Response, error) {
	var wrote atomic.Bool
	trace := &httptrace.ClientTrace{WroteRequest: func(info httptrace.WroteRequestInfo) {
		if info.Err == nil {
			wrote.Store(true)
		}
	}}
	// Keep-alive comments reset the idle timer, so only this deadline bounds a stream. It
	// cancels the same request context the idle timer does, so it fails the same way.
	var cancel context.CancelFunc
	if u.MaxDuration > 0 {
		ctx, cancel = context.WithTimeout(ctx, u.MaxDuration)
	} else {
		ctx, cancel = context.WithCancel(ctx)
	}
	hr, err := http.NewRequestWithContext(httptrace.WithClientTrace(ctx, trace), http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		cancel()
		return nil, fmt.Errorf("%w: cannot build request", errUpstream)
	}
	hr.Header.Set("Content-Type", "application/json")
	setHeaders(hr.Header)
	u.setKindHeaders(hr.Header)
	resp, err := u.Client.Do(hr)
	// WroteRequest(nil) runs before the transport reports the write done, and the header
	// timer starts only after that, so a header timeout always counts as contacted. A dial,
	// TLS or SSRF failure never writes, so its reservation is released.
	res.Contacted = wrote.Load() || resp != nil
	if err != nil {
		cancel()
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err // drop the URL from the message
		}
		return nil, fmt.Errorf("%w: %w", errUpstream, err)
	}
	res.UpstreamStatus = resp.StatusCode
	resp.Body = newIdleBody(resp.Body, u.IdleTimeout, cancel)
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		res.UpstreamErrorCode, res.UpstreamErrorType = upstreamErrorIdentifiers(resp.Body)
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests {
			if n, err := strconv.Atoi(resp.Header.Get("Retry-After")); err == nil && n > 0 {
				res.RetryAfter = min(n, 3600)
			}
			return nil, errUpstreamRateLimited
		}
		if resp.StatusCode == http.StatusUnauthorized {
			return nil, errCredentialRejected
		}
		return nil, fmt.Errorf("%w: status %d", errUpstream, resp.StatusCode)
	}
	return resp, nil
}

var errorIdentifier = regexp.MustCompile(`^[a-z0-9_.-]{1,64}$`)

// Only the code and type may be logged, each only as an identifier: a message may echo a secret or
// the prompt.
func upstreamErrorIdentifiers(body io.Reader) (code, typ string) {
	prefix, _ := io.ReadAll(io.LimitReader(body, 8<<10))
	var e struct {
		Error struct {
			Code json.RawMessage `json:"code"`
			Type json.RawMessage `json:"type"`
		} `json:"error"`
	}
	if json.Unmarshal(prefix, &e) != nil {
		return "", ""
	}
	identifier := func(raw json.RawMessage) string {
		var v string
		if json.Unmarshal(raw, &v) == nil && errorIdentifier.MatchString(v) {
			return v
		}
		return ""
	}
	return identifier(e.Error.Code), identifier(e.Error.Type)
}

// The values OpenCode sends for these subscriptions, except a User-Agent of our own.
func (u upstream) setKindHeaders(h http.Header) {
	switch u.Kind {
	case kindGitHubCopilot:
		// An oauth token, so Bearer even on the Messages API, which would otherwise get x-api-key.
		h.Del("x-api-key")
		h.Set("Authorization", "Bearer "+string(u.Credential))
		h.Set("Openai-Intent", "conversation-edits")
		h.Set("X-GitHub-Api-Version", copilotAPIVersion)
		h.Set("x-initiator", "user")
		h.Set("User-Agent", "token-splitwise")
	case kindChatGPTCodex:
		h.Set("chatgpt-account-id", string(u.AccountID))
		h.Set("originator", "opencode")
		h.Set("x-codex-beta-features", "remote_compaction_v2")
	}
}

// Cancellation wins over the error it caused.
func failed(ctx context.Context, res result, err error) (result, error) {
	if ctx.Err() != nil {
		res.Outcome = outcomeCancelled
		return res, ctx.Err()
	}
	res.Outcome = outcomeUpstreamError
	return res, err
}

func readBody(r io.Reader) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, maxResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: %w", errUpstream, err)
	}
	if len(b) > maxResponseBytes {
		return nil, fmt.Errorf("%w: response too large", errUpstream)
	}
	return b, nil
}

func writeJSON(w http.ResponseWriter, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body) // the upstream already finished; a gone client changes nothing
}

// split clamps both results at zero; ok is false when it had to.
func split(total, part int64) (rest, p int64, ok bool) {
	ok = true
	if total < 0 {
		total, ok = 0, false
	}
	if part < 0 {
		part, ok = 0, false
	}
	if part > total {
		part, ok = total, false
	}
	return total - part, part, ok
}

var errIdleTimeout = fmt.Errorf("%w: idle timeout", errUpstream)

// idleBody aborts the request once no byte arrives for every (0: never), which fails the
// pending Read; cancelling the request is the documented way to interrupt a body read.
type idleBody struct {
	io.ReadCloser
	every    time.Duration
	cancel   context.CancelFunc
	timer    *time.Timer
	timedOut atomic.Bool
}

func newIdleBody(rc io.ReadCloser, every time.Duration, cancel context.CancelFunc) io.ReadCloser {
	b := &idleBody{ReadCloser: rc, every: every, cancel: cancel}
	if every > 0 {
		b.timer = time.AfterFunc(every, func() {
			b.timedOut.Store(true)
			cancel()
		})
	}
	return b
}

func (b *idleBody) Read(p []byte) (int, error) {
	n, err := b.ReadCloser.Read(p)
	if n > 0 && b.timer != nil {
		b.timer.Reset(b.every)
	}
	if err != nil && b.timedOut.Load() {
		return n, errIdleTimeout
	}
	return n, err
}

func (b *idleBody) Close() error {
	if b.timer != nil {
		b.timer.Stop()
	}
	err := b.ReadCloser.Close()
	b.cancel()
	return err
}
