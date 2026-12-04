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

type sseReader struct{ sc *bufio.Scanner }

func newSSEReader(r io.Reader) *sseReader {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64<<10), maxEventBytes)
	return &sseReader{sc: sc}
}

// An incomplete trailing event is discarded, as the SSE format requires.
func (s *sseReader) next() ([]byte, error) {
	var data []byte
	seen := false
	for s.sc.Scan() {
		line := s.sc.Bytes()
		if len(line) == 0 {
			if seen {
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
}

var errClientGone = errors.New("client write failed")

func newSSEWriter(w http.ResponseWriter) *sseWriter {
	return &sseWriter{w: w, rc: http.NewResponseController(w)}
}

func (s *sseWriter) send(data []byte) error {
	if !s.started {
		h := s.w.Header()
		h.Set("Content-Type", "text/event-stream")
		h.Set("Cache-Control", "no-cache")
		s.w.WriteHeader(http.StatusOK)
		s.started = true
	}
	if _, err := fmt.Fprintf(s.w, "data: %s\n\n", data); err != nil {
		return errClientGone
	}
	if err := s.rc.Flush(); err != nil && !errors.Is(err, http.ErrNotSupported) {
		return errClientGone
	}
	return nil
}

// Upstream error details never reach the client.
func (s *sseWriter) sendError(code, message string) {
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
