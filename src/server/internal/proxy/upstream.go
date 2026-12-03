// Package proxy forwards OpenAI-shaped chat completion requests to upstream LLM
// providers and normalises their responses and usage back to the OpenAI shape.
//
// The adapters never log: credentials, headers, prompts and completions must not
// reach a log line, and upstream error bodies never reach the client.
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
	"net/url"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

// Provider kinds, as stored on a provider.
const (
	KindOpenAI           = "openai"
	KindOpenAICompatible = "openai_compatible"
	KindAnthropic        = "anthropic"
)

// Outcomes of one forwarded request, as recorded on its usage event.
const (
	OutcomeCompleted     = "completed"
	OutcomeCancelled     = "cancelled"
	OutcomeUpstreamError = "upstream_error"
)

const (
	defaultOpenAIBaseURL    = "https://api.openai.com/v1"
	defaultAnthropicBaseURL = "https://api.anthropic.com/v1"
	anthropicVersion        = "2023-06-01"

	maxResponseBytes = 10 << 20 // non-stream upstream response body
	maxEventBytes    = 1 << 20  // one upstream SSE line or event
)

var (
	// ErrUpstream means the upstream failed or answered with something unusable.
	// The gateway maps it to 502 upstream_error. Its message never carries the
	// upstream body.
	ErrUpstream = errors.New("upstream error")
	// ErrUpstreamRateLimited means the upstream answered 429. The gateway may map it
	// to 429 rate_limited.
	ErrUpstreamRateLimited = errors.New("upstream rate limited")
)

// ValidationError rejects a request before any upstream is contacted. The gateway
// maps it to 400 validation_failed.
type ValidationError struct {
	Field   string
	Message string
}

func (e *ValidationError) Error() string { return e.Field + ": " + e.Message }

func invalid(field, msg string) error { return &ValidationError{Field: field, Message: msg} }

// Upstream is one provider endpoint with its decrypted credential.
type Upstream struct {
	Kind string
	// BaseURL is required for openai_compatible. For openai and anthropic an empty
	// BaseURL means the provider's public API; a non-empty one (tests) is used as is.
	BaseURL    string
	Credential []byte
	// Client must come from NewClient with an SSRF-checking dialer. Do refuses a nil
	// Client rather than fall back to http.DefaultClient, which follows redirects.
	Client *http.Client
}

// ChatRequest is a client's chat completion request after ParseChatRequest.
type ChatRequest struct {
	Fields    map[string]json.RawMessage // the client's JSON object
	Model     string                     // client-facing model id, echoed as "model" in responses
	Stream    bool
	MaxTokens int // client-requested output cap; 0 when unspecified

	// Set by the gateway after admission, before Do.
	UpstreamModel   string
	MaxOutputTokens int // effective cap sent upstream; must be >= 1
}

// Result is what Do observed.
type Result struct {
	// Usage is nil when the upstream did not report usage (for example a stream
	// cancelled before its usage arrived). It is never a zero stand-in.
	Usage *accounting.TokenUsage
	// UsageInconsistent means the reported counts contradicted each other (a part
	// larger than its total, a negative count) and were clamped at zero. The usage
	// is kept but should be recorded as unresolved.
	UsageInconsistent bool
	// UnmodelledPricing means the upstream used a price the rate cards do not model
	// (batch, non-standard service tier, regional inference, fast mode).
	UnmodelledPricing bool
	Outcome           string // OutcomeCompleted, OutcomeCancelled or OutcomeUpstreamError
	// WroteResponse means the response status was committed to the client; the
	// gateway must not write an error envelope after that.
	WroteResponse bool
}

// NewClient returns the HTTP client for upstream calls. dial must re-check the
// connected address against SSRF rules; the client never follows redirects and
// ignores proxy environment variables. There is no overall timeout because streams
// are long-lived; cancellation comes from the request context.
func NewClient(dial func(ctx context.Context, network, addr string) (net.Conn, error)) *http.Client {
	return &http.Client{
		Transport: &http.Transport{
			Proxy:                 nil,
			DialContext:           dial,
			ForceAttemptHTTP2:     true,
			TLSHandshakeTimeout:   10 * time.Second,
			ResponseHeaderTimeout: 10 * time.Minute, // non-stream completions answer only when done
			ExpectContinueTimeout: time.Second,
			IdleConnTimeout:       90 * time.Second,
			MaxIdleConns:          100,
		},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}
}

// ParseChatRequest validates the client's request body at the boundary. It checks
// only what every provider kind needs; Do applies kind-specific translation.
func ParseChatRequest(body []byte) (ChatRequest, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		return ChatRequest{}, invalid("body", "must be a JSON object")
	}
	req := ChatRequest{Fields: fields}

	if json.Unmarshal(fields["model"], &req.Model) != nil || req.Model == "" {
		return ChatRequest{}, invalid("model", "must be a non-empty string")
	}
	var messages []json.RawMessage
	if json.Unmarshal(fields["messages"], &messages) != nil || len(messages) == 0 {
		return ChatRequest{}, invalid("messages", "must be a non-empty array")
	}
	for _, m := range messages {
		var obj map[string]json.RawMessage
		if json.Unmarshal(m, &obj) != nil || obj == nil {
			return ChatRequest{}, invalid("messages", "each message must be an object")
		}
	}
	if present(fields, "stream") && json.Unmarshal(fields["stream"], &req.Stream) != nil {
		return ChatRequest{}, invalid("stream", "must be a boolean")
	}
	if present(fields, "stream_options") {
		var opts map[string]json.RawMessage
		if json.Unmarshal(fields["stream_options"], &opts) != nil || opts == nil {
			return ChatRequest{}, invalid("stream_options", "must be an object")
		}
	}
	if present(fields, "n") {
		var n int
		if json.Unmarshal(fields["n"], &n) != nil || n != 1 {
			// Each extra choice multiplies output cost beyond the reservation.
			return ChatRequest{}, invalid("n", "only 1 is supported")
		}
	}
	for _, name := range []string{"max_completion_tokens", "max_tokens"} {
		if !present(fields, name) {
			continue
		}
		var v int
		if json.Unmarshal(fields[name], &v) != nil || v < 1 {
			return ChatRequest{}, invalid(name, "must be a positive integer")
		}
		if req.MaxTokens == 0 || v < req.MaxTokens {
			req.MaxTokens = v
		}
	}
	if present(fields, "service_tier") {
		// Other tiers are priced differently from the rate cards; a borrower must not
		// be able to buy them on a lender's credential at an unresolved price.
		var tier string
		if json.Unmarshal(fields["service_tier"], &tier) != nil || (tier != "auto" && tier != "default") {
			return ChatRequest{}, invalid("service_tier", `only "auto" and "default" are supported`)
		}
	}
	return req, nil
}

// present reports whether name is set to something other than null.
func present(fields map[string]json.RawMessage, name string) bool {
	raw, ok := fields[name]
	return ok && string(bytes.TrimSpace(raw)) != "null"
}

// Do sends req to the upstream and writes the OpenAI-shaped response (JSON, or SSE
// when req.Stream) to w, flushing per event. It never retries.
//
// A *ValidationError means the upstream was not contacted and nothing was written.
// Otherwise err is non-nil exactly when Result.Outcome is not OutcomeCompleted;
// when Result.WroteResponse is false the gateway writes the error response itself.
func (u Upstream) Do(ctx context.Context, w http.ResponseWriter, req ChatRequest) (Result, error) {
	if u.Client == nil {
		return Result{}, errors.New("proxy: upstream has no HTTP client")
	}
	if req.UpstreamModel == "" || req.MaxOutputTokens < 1 {
		return Result{}, errors.New("proxy: upstream model and max output tokens must be set")
	}
	switch u.Kind {
	case KindOpenAI, KindOpenAICompatible:
		return u.doOpenAI(ctx, w, req)
	case KindAnthropic:
		return u.doAnthropic(ctx, w, req)
	default:
		return Result{}, fmt.Errorf("proxy: unknown provider kind %q", u.Kind)
	}
}

// endpoint joins the kind's base URL with path.
func (u Upstream) endpoint(path string) (string, error) {
	base := u.BaseURL
	if base == "" {
		switch u.Kind {
		case KindOpenAI:
			base = defaultOpenAIBaseURL
		case KindAnthropic:
			base = defaultAnthropicBaseURL
		default:
			return "", errors.New("proxy: provider has no base URL")
		}
	}
	p, err := url.Parse(base)
	if err != nil || p.Scheme == "" || p.Host == "" {
		return "", errors.New("proxy: invalid provider base URL")
	}
	return p.JoinPath(path).String(), nil
}

// send POSTs body and returns the response only for a 2xx status. A non-2xx body is
// drained and discarded so it can never reach the client or a log.
func (u Upstream) send(ctx context.Context, endpoint string, body []byte, setAuth func(http.Header)) (*http.Response, error) {
	hr, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("%w: cannot build request", ErrUpstream)
	}
	hr.Header.Set("Content-Type", "application/json")
	setAuth(hr.Header)
	resp, err := u.Client.Do(hr)
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err // drop the URL from the message
		}
		return nil, fmt.Errorf("%w: %v", ErrUpstream, err)
	}
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 64<<10))
		resp.Body.Close()
		if resp.StatusCode == http.StatusTooManyRequests {
			return nil, ErrUpstreamRateLimited
		}
		return nil, fmt.Errorf("%w: status %d", ErrUpstream, resp.StatusCode)
	}
	return resp, nil
}

// failed classifies an error that ended a request: cancellation wins over the error
// it caused.
func failed(ctx context.Context, res Result, err error) (Result, error) {
	if ctx.Err() != nil {
		res.Outcome = OutcomeCancelled
		return res, ctx.Err()
	}
	res.Outcome = OutcomeUpstreamError
	return res, err
}

// readBody reads a non-stream response body up to maxResponseBytes.
func readBody(r io.Reader) ([]byte, error) {
	b, err := io.ReadAll(io.LimitReader(r, maxResponseBytes+1))
	if err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUpstream, err)
	}
	if len(b) > maxResponseBytes {
		return nil, fmt.Errorf("%w: response too large", ErrUpstream)
	}
	return b, nil
}

func writeJSON(w http.ResponseWriter, body []byte) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(body) // a vanished client changes nothing: the upstream already finished
}

// split returns total-part and part, clamped so that neither is negative; ok is
// false when clamping was needed.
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
