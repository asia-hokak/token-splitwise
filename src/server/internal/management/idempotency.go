package management

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

const maxStoredResponse = 1 << 20

type storedResponse struct {
	hash   []byte
	status *int16 // nil: still in flight
	body   []byte
}

// Storing the response is not atomic with the handler's transaction. If it fails the row
// stays in flight (409 until it expires): releasing it could repeat a money action.
func withIdempotency(pool *pgxpool.Pool, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("Idempotency-Key")
		if key == "" {
			next.ServeHTTP(w, r)
			return
		}
		if !validIdempotencyKey(key) {
			api.Validation(w, map[string]string{"Idempotency-Key": "must be 8 to 128 visible ASCII characters"})
			return
		}
		body, err := io.ReadAll(r.Body)
		if err != nil {
			api.Validation(w, map[string]string{"body": "could not be read or is too large"})
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))

		ctx, userID := r.Context(), api.UserID(r.Context())
		hash := requestHash(r.Method, r.URL.EscapedPath(), body)
		claimed, prev, err := claimIdempotencyKey(ctx, pool, userID, key, hash)
		switch {
		case err != nil:
			api.Internal(w, r, err)
			return
		case !claimed && !bytes.Equal(prev.hash, hash):
			api.Error(w, http.StatusUnprocessableEntity, "idempotency_conflict",
				"this Idempotency-Key was used for a different request")
			return
		case !claimed && prev.status == nil:
			api.Error(w, http.StatusConflict, "conflict", "a request with this Idempotency-Key is still in progress")
			return
		case !claimed:
			w.Header().Set("Idempotent-Replayed", "true")
			if bytes.Equal(prev.body, []byte("null")) { // stored for a bodyless response
				w.WriteHeader(int(*prev.status))
				return
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(int(*prev.status))
			_, _ = w.Write(append(prev.body, '\n'))
			return
		}

		cw := &captureWriter{ResponseWriter: w}
		completed := false
		// Deferred so a panic releases the key; WithoutCancel so a hang-up does not strand it.
		defer func() {
			finishIdempotencyKey(context.WithoutCancel(ctx), r, pool, userID, key, cw, completed)
		}()
		next.ServeHTTP(cw, r)
		completed = true
	})
}

func validIdempotencyKey(k string) bool {
	if len(k) < 8 || len(k) > 128 {
		return false
	}
	for i := 0; i < len(k); i++ {
		if k[i] < 0x21 || k[i] > 0x7e {
			return false
		}
	}
	return true
}

// EscapedPath cannot contain a raw newline, so the separators are unambiguous.
func requestHash(method, path string, body []byte) []byte {
	h := sha256.New()
	h.Write([]byte(method + "\n" + path + "\n"))
	h.Write(body)
	return h.Sum(nil)
}

func claimIdempotencyKey(ctx context.Context, pool *pgxpool.Pool, userID, key string, hash []byte) (bool, storedResponse, error) {
	var prev storedResponse
	// Retried once: the row vanishes if the first request fails between INSERT and SELECT.
	for range 2 {
		if _, err := pool.Exec(ctx, `DELETE FROM idempotency_keys
			WHERE user_id = $1 AND key = $2 AND created_at < now() - interval '24 hours'`, userID, key); err != nil {
			return false, prev, err
		}
		tag, err := pool.Exec(ctx, `INSERT INTO idempotency_keys (user_id, key, request_hash)
			VALUES ($1, $2, $3) ON CONFLICT (user_id, key) DO NOTHING`, userID, key, hash)
		if err != nil {
			return false, prev, err
		}
		if tag.RowsAffected() == 1 {
			return true, prev, nil
		}
		err = pool.QueryRow(ctx, `SELECT request_hash, response_status, response
			FROM idempotency_keys WHERE user_id = $1 AND key = $2`, userID, key).
			Scan(&prev.hash, &prev.status, &prev.body)
		if err == nil {
			return false, prev, nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return false, prev, err
		}
	}
	return false, storedResponse{hash: hash}, nil
}

func finishIdempotencyKey(ctx context.Context, r *http.Request, pool *pgxpool.Pool, userID, key string, cw *captureWriter, completed bool) {
	status := cw.status
	if status == 0 {
		status = http.StatusOK
	}
	body := cw.body.Bytes()
	if len(body) == 0 {
		body = []byte("null")
	}
	var err error
	if completed && status >= 200 && status < 300 && !cw.overflow && json.Valid(body) {
		_, err = pool.Exec(ctx, `UPDATE idempotency_keys SET response_status = $3, response = $4
			WHERE user_id = $1 AND key = $2`, userID, key, status, json.RawMessage(body))
	} else {
		_, err = pool.Exec(ctx, `DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2`, userID, key)
	}
	if err != nil {
		slog.ErrorContext(ctx, "finish idempotency key", "request_id", api.RequestID(ctx),
			"route", r.Pattern, "error", err)
	}
}

type captureWriter struct {
	http.ResponseWriter
	status   int
	body     bytes.Buffer
	overflow bool
}

func (c *captureWriter) WriteHeader(status int) {
	if c.status == 0 {
		c.status = status
	}
	c.ResponseWriter.WriteHeader(status)
}

func (c *captureWriter) Write(p []byte) (int, error) {
	if c.body.Len()+len(p) > maxStoredResponse {
		c.overflow = true
	} else if !c.overflow {
		c.body.Write(p)
	}
	return c.ResponseWriter.Write(p)
}

func (c *captureWriter) Unwrap() http.ResponseWriter { return c.ResponseWriter }
