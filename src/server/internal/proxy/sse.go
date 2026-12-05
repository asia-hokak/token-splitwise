package proxy

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"

	"github.com/asia-hokak/token-splitwise/server/internal/resource"
)

type sseReader struct {
	sc *bufio.Scanner
	// With keepRaw, next also returns at a blank line that ends no event, such as one after a
	// comment, and raw holds every byte it read, line endings included, until the next call.
	keepRaw bool
	raw     []byte
}

func newSSEReader(r io.Reader) *sseReader {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64<<10), maxEventBytes)
	sc.Split(scanLineWithEnding)
	return &sseReader{sc: sc}
}

func scanLineWithEnding(data []byte, atEOF bool) (int, []byte, error) {
	if i := bytes.IndexByte(data, '\n'); i >= 0 {
		return i + 1, data[:i+1], nil
	}
	if atEOF && len(data) > 0 {
		return len(data), data, nil
	}
	return 0, nil, nil
}

// An incomplete trailing event is discarded, as the SSE format requires.
func (s *sseReader) next() ([]byte, error) {
	var data []byte
	seen := false
	s.raw = s.raw[:0]
	for s.sc.Scan() {
		if s.keepRaw {
			if len(s.raw)+len(s.sc.Bytes()) > 2*maxEventBytes {
				return nil, fmt.Errorf("%w: stream event too large", errUpstream)
			}
			s.raw = append(s.raw, s.sc.Bytes()...)
		}
		line := bytes.TrimSuffix(bytes.TrimSuffix(s.sc.Bytes(), []byte("\n")), []byte("\r"))
		if len(line) == 0 {
			if seen || s.keepRaw {
				return data, nil
			}
			continue
		}
		field, value, _ := bytes.Cut(line, []byte(":"))
		if string(field) != "data" {
			continue
		}
		value = bytes.TrimPrefix(value, []byte(" "))
		if seen {
			data = append(data, '\n')
		}
		if len(data)+len(value) > maxEventBytes {
			return nil, fmt.Errorf("%w: stream event too large", errUpstream)
		}
		data = append(data, value...)
		seen = true
	}
	if err := s.sc.Err(); err != nil {
		return nil, fmt.Errorf("%w: %w", errUpstream, err)
	}
	return nil, io.EOF
}

// The status is committed on the first event, so a stream that fails before any
// event can still get an error status.
type sseWriter struct {
	w       http.ResponseWriter
	rc      *http.ResponseController
	started bool
	// Ends a stream with the Responses API's error event instead of chat completions' one.
	responsesErrors bool
}

var errClientGone = errors.New("client write failed")

func newSSEWriter(w http.ResponseWriter) *sseWriter {
	return &sseWriter{w: w, rc: http.NewResponseController(w)}
}

func (s *sseWriter) send(data []byte) error {
	return s.write(fmt.Appendf(nil, "data: %s\n\n", data))
}

func (s *sseWriter) write(b []byte) error {
	if !s.started {
		h := s.w.Header()
		h.Set("Content-Type", "text/event-stream")
		h.Set("Cache-Control", "no-cache")
		s.w.WriteHeader(http.StatusOK)
		s.started = true
	}
	if _, err := s.w.Write(b); err != nil {
		return errClientGone
	}
	if err := s.rc.Flush(); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return errClientGone
	}
	return nil
}

// Upstream error details never reach the client.
func (s *sseWriter) sendError(code, message string) {
	if s.responsesErrors {
		b, _ := json.Marshal(struct {
			Type    string  `json:"type"`
			Code    string  `json:"code"`
			Message string  `json:"message"`
			Param   *string `json:"param"`
		}{"error", code, message, nil})
		_ = s.write(fmt.Appendf(nil, "event: error\ndata: %s\n\n", b))
		return
	}
	b, _ := json.Marshal(map[string]map[string]string{"error": {"message": message, "type": sseErrorType(code), "code": code}})
	_ = s.send(b)
}

// OpenAI-compatible clients retry by type; these types tell them a retry cannot help.
func sseErrorType(code string) string {
	switch code {
	case "share_revoked", "share_expired":
		return "permission_denied"
	case "limit_exhausted":
		return "insufficient_quota"
	}
	return code
}

// stopCode gives a request the server stopped the status and code admission returns for the
// same cause; status is 0 for any other cause.
func stopCode(cause error) (status int, code, reason string) {
	switch {
	case errors.Is(cause, resource.ErrShareRevoked):
		return http.StatusForbidden, "share_revoked", "The request was stopped: this share was revoked. Pick another model, or ask for access again with /borrow."
	case errors.Is(cause, resource.ErrShareExpired):
		return http.StatusForbidden, "share_expired", "The request was stopped: this share has expired. Pick another model, or ask for access again with /borrow."
	case errors.Is(cause, resource.ErrLimitExhausted):
		return http.StatusPaymentRequired, "limit_exhausted", "The request was stopped: this share's limit is used up. Pick another model, or ask the lender to raise the limit."
	}
	return 0, "request_cancelled", "The request was cancelled."
}

const msgUpstreamError = "The provider failed to answer."

var errStreamEvent = fmt.Errorf("%w: error event in stream", errUpstream)

// A stream that ends before handle reports done is an upstream error.
func pump(ctx context.Context, in *sseReader, out *sseWriter, handle func(data []byte) (done bool, err error)) (string, error) {
	for {
		data, err := in.next()
		if err == nil {
			var done bool
			done, err = handle(data)
			if done {
				// The upstream finished; a failed [DONE] write is not a cancellation.
				return outcomeCompleted, nil
			}
		}
		if err == nil {
			continue
		}
		switch {
		case ctx.Err() != nil:
			_, code, reason := stopCode(context.Cause(ctx))
			out.sendError(code, reason)
			return outcomeCancelled, ctx.Err()
		case errors.Is(err, errClientGone):
			return outcomeCancelled, err
		case errors.Is(err, io.EOF):
			err = fmt.Errorf("%w: stream ended early", errUpstream)
		}
		out.sendError("upstream_error", msgUpstreamError)
		return outcomeUpstreamError, err
	}
}
