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
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

const (
	maxStoredResponse = 1 << 20
	// A claim older than this is abandoned (its holder crashed or never finished): the next
	// request with the same key and body takes it over. Far above any handler's run time.
	idempotencyStale = time.Minute
)

// idempotencyWait bounds how long a duplicate waits for the first request to finish.
var idempotencyWait = 10 * time.Second

// Each waiting duplicate polls the database, so one caller may not tie up the pool with them.
const maxIdempotencyWaiters = 4

var idempotencyWaiters = waiterCount{n: map[string]int{}}

type waiterCount struct {
	mu sync.Mutex
	n  map[string]int // by user; a user with none has no entry
}

func (c *waiterCount) join(userID string) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.n[userID] >= maxIdempotencyWaiters {
		return false
	}
	c.n[userID]++
	return true
}

func (c *waiterCount) leave(userID string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.n[userID]--; c.n[userID] <= 0 {
		delete(c.n, userID)
	}
}

type storedResponse struct {
	hash   []byte
	status *int16 // nil: still in flight
	body   []byte
}

// Duplicates wait for the first request and replay its response. Storing the response is
// not atomic with the handler's transaction: if storing fails the claim stays in flight
// until it goes stale, then a retry runs the handler again.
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
		claim, ok := awaitClaim(w, r, pool, userID, key, hash)
		if !ok {
			return
		}

		cw := &captureWriter{ResponseWriter: w}
		completed := false
		// Deferred so a panic releases the key; WithoutCancel so a hang-up does not strand it.
		defer func() {
			finishIdempotencyKey(context.WithoutCancel(ctx), r, pool, userID, key, claim, cw, completed)
		}()
		next.ServeHTTP(cw, r)
		completed = true
	})
}

// awaitClaim claims the key, or waits for the request holding it and replays its response.
// When ok is false the response has been written.
func awaitClaim(w http.ResponseWriter, r *http.Request, pool *pgxpool.Pool, userID, key string, hash []byte) (claim time.Time, ok bool) {
	ctx := r.Context()
	deadline := time.Now().Add(idempotencyWait)
	waiting := false
	defer func() {
		if waiting {
			idempotencyWaiters.leave(userID)
		}
	}()
	for backoff := 10 * time.Millisecond; ; backoff = min(backoff*2, 200*time.Millisecond) {
		claimed, at, prev, err := claimIdempotencyKey(ctx, pool, userID, key, hash)
		switch {
		case err != nil:
			api.Internal(w, r, err)
		case claimed:
			return at, true
		case !bytes.Equal(prev.hash, hash):
			api.Error(w, http.StatusConflict, "idempotency_conflict",
				"this Idempotency-Key was used for a different request")
		case prev.status != nil:
			replay(w, prev)
		case time.Now().After(deadline):
			api.Error(w, http.StatusConflict, "conflict",
				"Your earlier attempt is still being processed. Wait a few seconds, then check before trying again.")
		case !waiting && !idempotencyWaiters.join(userID):
			api.Error(w, http.StatusConflict, "conflict",
				"Too many of your attempts are waiting for earlier ones to finish. Wait a few seconds, then check before trying again.")
		default:
			waiting = true
			select {
			case <-ctx.Done():
			case <-time.After(backoff):
				continue
			}
		}
		return time.Time{}, false
	}
}

func replay(w http.ResponseWriter, prev storedResponse) {
	w.Header().Set("Idempotent-Replayed", "true")
	if bytes.Equal(prev.body, []byte("null")) { // stored for a bodyless response
		w.WriteHeader(int(*prev.status))
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(int(*prev.status))
	_, _ = w.Write(append(prev.body, '\n'))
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

// claimIdempotencyKey returns claimed with the claim's timestamp, which identifies the claim
// when finishing; otherwise the current row, or an in-flight placeholder if it just vanished.
func claimIdempotencyKey(ctx context.Context, pool *pgxpool.Pool, userID, key string, hash []byte) (bool, time.Time, storedResponse, error) {
	var at time.Time
	if _, err := pool.Exec(ctx, `DELETE FROM idempotency_keys
		WHERE user_id = $1 AND key = $2 AND created_at < now() - interval '24 hours'`, userID, key); err != nil {
		return false, at, storedResponse{}, err
	}
	err := pool.QueryRow(ctx, `INSERT INTO idempotency_keys (user_id, key, request_hash)
		VALUES ($1, $2, $3) ON CONFLICT (user_id, key) DO NOTHING RETURNING created_at`, userID, key, hash).Scan(&at)
	if err == nil {
		return true, at, storedResponse{}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return false, at, storedResponse{}, err
	}
	// The row lock makes a stale takeover single-winner: a second taker re-reads created_at.
	err = pool.QueryRow(ctx, `UPDATE idempotency_keys SET created_at = clock_timestamp()
		WHERE user_id = $1 AND key = $2 AND request_hash = $3 AND response_status IS NULL
		  AND created_at < now() - make_interval(secs => $4) RETURNING created_at`,
		userID, key, hash, idempotencyStale.Seconds()).Scan(&at)
	if err == nil {
		return true, at, storedResponse{}, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return false, at, storedResponse{}, err
	}
	var prev storedResponse
	err = pool.QueryRow(ctx, `SELECT request_hash, response_status, response
		FROM idempotency_keys WHERE user_id = $1 AND key = $2`, userID, key).
		Scan(&prev.hash, &prev.status, &prev.body)
	if errors.Is(err, pgx.ErrNoRows) {
		return false, at, storedResponse{hash: hash}, nil
	}
	return false, at, prev, err
}

// The claim timestamp scopes both statements, so a holder whose stale claim was taken over
// cannot overwrite or release the new holder's row.
func finishIdempotencyKey(ctx context.Context, r *http.Request, pool *pgxpool.Pool, userID, key string, claim time.Time, cw *captureWriter, completed bool) {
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
			WHERE user_id = $1 AND key = $2 AND created_at = $5`, userID, key, status, json.RawMessage(body), claim)
	} else {
		_, err = pool.Exec(ctx, `DELETE FROM idempotency_keys WHERE user_id = $1 AND key = $2 AND created_at = $3`, userID, key, claim)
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
