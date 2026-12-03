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
)

// sseReader reads server-sent events one at a time, never buffering more than one
// event of at most maxEventBytes.
type sseReader struct{ sc *bufio.Scanner }

func newSSEReader(r io.Reader) *sseReader {
	sc := bufio.NewScanner(r)
	sc.Buffer(make([]byte, 0, 64<<10), maxEventBytes)
	return &sseReader{sc: sc}
}

// next returns the data of the next event. It returns io.EOF when the stream ends;
// an incomplete trailing event is discarded, as the SSE format requires.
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
			continue // comments, "event:", "id:" and "retry:" carry nothing we use
		}
		value = bytes.TrimPrefix(value, []byte(" "))
		if seen {
			data = append(data, '\n')
		}
		if len(data)+len(value) > maxEventBytes {
			return nil, fmt.Errorf("%w: stream event too large", ErrUpstream)
		}
		data = append(data, value...)
		seen = true
	}
	if err := s.sc.Err(); err != nil {
		return nil, fmt.Errorf("%w: %v", ErrUpstream, err)
	}
	return nil, io.EOF
}

// sseWriter writes OpenAI-style SSE to the client. The status is committed on the
// first event, so a stream that fails before any event can still get an error status.
type sseWriter struct {
	w       http.ResponseWriter
	rc      *http.ResponseController
	started bool
}

// errClientGone means a write to the client failed.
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

// sendError ends a stream with one OpenAI-style error event carrying a generic
// message; upstream error details never reach the client.
func (s *sseWriter) sendError(code, message string) {
	b, _ := json.Marshal(map[string]map[string]string{"error": {"message": message, "type": code, "code": code}})
	_ = s.send(b)
}

// errStreamEvent means the upstream reported an error inside its stream.
var errStreamEvent = fmt.Errorf("%w: error event in stream", ErrUpstream)

// pump feeds upstream events to handle until handle reports done, then classifies
// how the stream ended. On failure it tells the client with one error event. A
// stream that ends before handle reports done is an upstream error.
func pump(ctx context.Context, in *sseReader, out *sseWriter, handle func(data []byte) (done bool, err error)) (string, error) {
	for {
		data, err := in.next()
		if err == nil {
			var done bool
			done, err = handle(data)
			if done {
				// The upstream finished; a failed write of the terminator alone does
				// not make the request cancelled.
				return OutcomeCompleted, nil
			}
		}
		if err == nil {
			continue
		}
		switch {
		case ctx.Err() != nil:
			out.sendError("request_cancelled", "request cancelled")
			return OutcomeCancelled, ctx.Err()
		case errors.Is(err, errClientGone):
			return OutcomeCancelled, err
		case errors.Is(err, io.EOF):
			err = fmt.Errorf("%w: stream ended early", ErrUpstream)
		}
		out.sendError("upstream_error", "upstream error")
		return OutcomeUpstreamError, err
	}
}
