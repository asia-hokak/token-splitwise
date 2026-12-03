package api

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net/http"
	"regexp"
	"strings"
)

// MaxBodyBytes caps Decode. Proxy routes allow larger bodies and must decode them themselves.
const MaxBodyBytes = 1 << 20

type errorBody struct {
	Error errorDetail `json:"error"`
}

type errorDetail struct {
	Code    string            `json:"code"`
	Message string            `json:"message"`
	Fields  map[string]string `json:"fields,omitempty"`
}

func WriteJSON(w http.ResponseWriter, status int, v any) {
	body, err := json.Marshal(v)
	if err != nil {
		slog.Error("encode response", "error", err)
		status = http.StatusInternalServerError
		body = []byte(`{"error":{"code":"internal","message":"internal server error"}}`)
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(append(body, '\n'))
}

// Error's message reaches any client: no secrets, SQL, paths or upstream bodies.
func Error(w http.ResponseWriter, status int, code, message string) {
	WriteJSON(w, status, errorBody{errorDetail{Code: code, Message: message}})
}

func Validation(w http.ResponseWriter, fields map[string]string) {
	WriteJSON(w, http.StatusBadRequest, errorBody{errorDetail{
		Code: "validation_failed", Message: "request validation failed", Fields: fields,
	}})
}

// NotFound is also the answer for "exists but not visible to you".
func NotFound(w http.ResponseWriter) {
	Error(w, http.StatusNotFound, "not_found", "not found")
}

// statusClientClosed is nginx's 499: nobody receives it, but the access log then does not
// count a hang-up as a server error.
const statusClientClosed = 499

// ConflictMessage is the 409 message when no more specific reason is known. Clients show it
// verbatim, in a browser or a terminal.
const ConflictMessage = "This changed in the meantime; check it and try again."

// ProxyInternalMessage is the 500 message on /v1, whose clients show it to people.
const ProxyInternalMessage = "The server hit an unexpected error; try again."

// Internal logs err with the request id; the client gets a generic 500. A failure caused by
// the client hanging up is not a server fault and is logged at Info instead.
func Internal(w http.ResponseWriter, r *http.Request, err error) {
	internal(w, r, err, "internal server error")
}

// ProxyInternal is Internal for /v1 routes.
func ProxyInternal(w http.ResponseWriter, r *http.Request, err error) {
	internal(w, r, err, ProxyInternalMessage)
}

func internal(w http.ResponseWriter, r *http.Request, err error, message string) {
	ctx := r.Context()
	if ctx.Err() != nil && errors.Is(err, context.Canceled) {
		slog.InfoContext(ctx, "request cancelled by client",
			"request_id", RequestID(ctx), "method", r.Method, "route", r.Pattern)
		w.WriteHeader(statusClientClosed)
		return
	}
	slog.ErrorContext(ctx, "internal error",
		"request_id", RequestID(ctx), "method", r.Method, "route", r.Pattern, "error", err)
	Error(w, http.StatusInternalServerError, "internal", message)
}

// fieldName limits which unknown field names are echoed; nothing else from the body is.
var fieldName = regexp.MustCompile(`^[A-Za-z0-9_.]{1,64}$`)

// Decode reads exactly one JSON value into dst, rejecting a non-JSON Content-Type, bodies
// over MaxBodyBytes, unknown fields and trailing data. On failure it writes 400 and returns
// false.
func Decode(w http.ResponseWriter, r *http.Request, dst any) bool {
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		Validation(w, map[string]string{"body": "Content-Type must be application/json"})
		return false
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, MaxBodyBytes))
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		Validation(w, decodeFailure(err))
		return false
	}
	if err := dec.Decode(&struct{}{}); !errors.Is(err, io.EOF) {
		if tooLarge(err) {
			Validation(w, map[string]string{"body": "must be at most 1 MiB"})
		} else {
			Validation(w, map[string]string{"body": "must contain a single JSON value"})
		}
		return false
	}
	return true
}

func tooLarge(err error) bool {
	var mbe *http.MaxBytesError
	return errors.As(err, &mbe)
}

func decodeFailure(err error) map[string]string {
	var typeErr *json.UnmarshalTypeError
	switch {
	case errors.Is(err, io.EOF):
		return map[string]string{"body": "required"}
	case tooLarge(err):
		return map[string]string{"body": "must be at most 1 MiB"}
	case errors.As(err, &typeErr) && typeErr.Field != "":
		// Field comes from dst's own JSON tags, not from the body.
		return map[string]string{typeErr.Field: "has the wrong type"}
	}
	// encoding/json reports unknown fields only as text.
	if name, ok := strings.CutPrefix(err.Error(), `json: unknown field "`); ok {
		name = strings.TrimSuffix(name, `"`)
		if fieldName.MatchString(name) {
			return map[string]string{name: "unknown field"}
		}
		return map[string]string{"body": "unknown field"}
	}
	return map[string]string{"body": "malformed JSON"}
}
