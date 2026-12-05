package management

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"slices"
	"strconv"
	"sync"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

const (
	notifyChannel      = "ts_notifications"
	maxStreamsPerUser  = 5
	maxStreamsTotal    = 1000
	maxStreamsPerIP    = 50
	heartbeatEvery     = 25 * time.Second
	sessionRecheck     = time.Minute
	eventWriteTimeout  = 30 * time.Second
	replayBatch        = 100
	listenBackoffStart = 100 * time.Millisecond
	listenBackoffMax   = 10 * time.Second
	zeroID             = "00000000-0000-0000-0000-000000000000"
)

// A row's uuidv7 is taken at INSERT but it is visible only at COMMIT, so a lower id can appear
// after a higher one was sent. Each read looks back this far behind the cursor.
const lateCommitWindow = 10 * time.Second

// eventHub fans NOTIFY wake-ups out to the user's open streams. A wake-up means "re-read":
// payloads carry only the user id, and streams query their own rows.
type eventHub struct {
	pool *pgxpool.Pool
	done chan struct{}
	// Re-checked at most every recheck so logout or expiry ends the stream; nil refuses all streams.
	sessionAuth sessionAuthenticator
	recheck     time.Duration
	maxStreams  int
	maxPerIP    int
	// writeTimeout bounds each write, so a client that stops reading cannot hold the stream,
	// its session recheck or shutdown in Write.
	writeTimeout time.Duration
	// beforeSubscribe is a test hook, nil in production.
	beforeSubscribe func(userID, sessionID string)

	mu        sync.Mutex
	streams   map[string]map[*subscriber]struct{}
	total     int
	perIP     map[string]int
	closeOnce sync.Once
}

type subscriber struct {
	sessionID string
	ip        string
	// wake holds at most one pending wake-up, so bursts coalesce.
	wake chan struct{}
	// revoked is closed, under the hub's mutex, when the stream's session is revoked.
	revoked chan struct{}
	ended   bool
}

func (s *subscriber) signal() {
	select {
	case s.wake <- struct{}{}:
	default:
	}
}

func newEventHub(pool *pgxpool.Pool) *eventHub {
	return &eventHub{pool: pool, done: make(chan struct{}), streams: map[string]map[*subscriber]struct{}{}, perIP: map[string]int{},
		recheck: sessionRecheck, maxStreams: maxStreamsTotal, maxPerIP: maxStreamsPerIP, writeTimeout: eventWriteTimeout}
}

func (h *eventHub) subscribe(userID, sessionID, ip string) (*subscriber, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if len(h.streams[userID]) >= maxStreamsPerUser || h.total >= h.maxStreams || h.perIP[ip] >= h.maxPerIP {
		return nil, false
	}
	if h.streams[userID] == nil {
		h.streams[userID] = map[*subscriber]struct{}{}
	}
	sub := &subscriber{sessionID: sessionID, ip: ip, wake: make(chan struct{}, 1), revoked: make(chan struct{})}
	h.streams[userID][sub] = struct{}{}
	h.total++
	h.perIP[ip]++
	return sub, true
}

func (h *eventHub) unsubscribe(userID string, sub *subscriber) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.streams[userID], sub)
	h.total--
	if len(h.streams[userID]) == 0 {
		delete(h.streams, userID)
	}
	h.perIP[sub.ip]--
	if h.perIP[sub.ip] == 0 {
		delete(h.perIP, sub.ip)
	}
}

// endSessions ends the open streams of sessions just revoked; the recheck is only a backstop.
func (h *eventHub) endSessions(userID string, sessionIDs []string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.streams[userID] {
		if !sub.ended && slices.Contains(sessionIDs, sub.sessionID) {
			sub.ended = true
			close(sub.revoked)
		}
	}
}

func (h *eventHub) wake(userID string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for sub := range h.streams[userID] {
		sub.signal()
	}
}

func (h *eventHub) wakeAll() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, user := range h.streams {
		for sub := range user {
			sub.signal()
		}
	}
}

// close ends every stream so http.Server.Shutdown does not wait for them.
func (h *eventHub) close() { h.closeOnce.Do(func() { close(h.done) }) }

func (h *eventHub) listen(ctx context.Context) {
	backoff := listenBackoffStart
	for ctx.Err() == nil {
		err := h.listenOnce(ctx, func() { backoff = listenBackoffStart })
		if ctx.Err() != nil {
			return
		}
		slog.Warn("notification listener lost; reconnecting", "error", err, "retry_in", backoff.String())
		select {
		case <-ctx.Done():
			return
		case <-time.After(backoff):
		}
		backoff = min(backoff*2, listenBackoffMax)
	}
}

func (h *eventHub) listenOnce(ctx context.Context, connected func()) error {
	conn, err := listenConn(ctx, h.pool)
	if err != nil {
		return err
	}
	defer conn.Close(context.WithoutCancel(ctx))
	if _, err := conn.Exec(ctx, "LISTEN "+notifyChannel); err != nil {
		return err
	}
	connected()
	// Anything committed while we were not listening was missed: every stream re-reads.
	h.wakeAll()
	for {
		n, err := conn.WaitForNotification(ctx)
		if err != nil {
			return err
		}
		h.wake(n.Payload)
	}
}

// LISTEN needs a connection of its own: a pooled one would be handed to other queries.
// The pool's AfterConnect does not run for it, so it is called here.
func listenConn(ctx context.Context, pool *pgxpool.Pool) (*pgx.Conn, error) {
	cfg := pool.Config()
	conn, err := pgx.ConnectConfig(ctx, cfg.ConnConfig)
	if err != nil || cfg.AfterConnect == nil {
		return conn, err
	}
	if err := cfg.AfterConnect(ctx, conn); err != nil {
		conn.Close(context.WithoutCancel(ctx))
		return nil, err
	}
	return conn, nil
}

func (h *eventHub) route() api.Route {
	return api.Route{Pattern: "GET /events", Auth: api.Session, Handler: h.serveEvents}
}

func (h *eventHub) serveEvents(w http.ResponseWriter, r *http.Request) {
	ctx, userID := r.Context(), api.UserID(r.Context())
	var lastEventID any // nil: start live
	if field, v := resumeFrom(r); v != "" {
		if !api.ValidID(v) {
			api.Validation(w, map[string]string{field: "must be 1 to 64 letters, digits, _ or -"})
			return
		}
		// A valid Id that is not a UUID was never issued here.
		if id, ok := api.ParseID(v); ok {
			lastEventID = id
		}
	}

	if h.beforeSubscribe != nil {
		h.beforeSubscribe(userID, api.SessionID(ctx))
	}
	sub, ok := h.subscribe(userID, api.SessionID(ctx), api.ClientIP(r))
	if !ok {
		api.RateLimited(w, 30*time.Second)
		return
	}
	defer h.unsubscribe(userID, sub)
	// A revoke that committed before subscribe found no stream to end; one after it will.
	if !authOK(w, r, api.Session, userID, h.checkSession(r, userID)) {
		return
	}

	// Subscribe before reading the start point, so nothing committed in between is lost. The
	// caller's own Last-Event-ID replays from lateCommitWindow before it; any other id, another
	// user's included, starts after the caller's latest row, with the rows visible in one
	// snapshot marked sent.
	var cursor string
	sent := map[string]struct{}{}
	err := pgx.BeginTxFunc(ctx, h.pool, pgx.TxOptions{IsoLevel: pgx.RepeatableRead, AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		if err := tx.QueryRow(ctx, `SELECT COALESCE(
				(SELECT id FROM notifications WHERE id = $3::uuid AND user_id = $1),
				(SELECT id FROM notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 1),
				$2::uuid)::text`, userID, zeroID, lastEventID).Scan(&cursor); err != nil {
			return err
		}
		if cursor == lastEventID {
			return nil
		}
		rows, err := tx.Query(ctx, `SELECT id::text FROM notifications
			WHERE user_id = $1 AND id > $2::uuid AND id <= $3::uuid`, userID, windowStart(cursor), cursor)
		if err != nil {
			return err
		}
		ids, err := pgx.CollectRows(rows, pgx.RowTo[string])
		for _, id := range ids {
			sent[id] = struct{}{}
		}
		return err
	})
	if err != nil {
		api.Internal(w, r, err)
		return
	}

	rc := http.NewResponseController(w)
	w.Header().Set("Content-Type", "text/event-stream")
	w.WriteHeader(http.StatusOK)
	h.setDeadline(rc)
	// EventSource stays CONNECTING until the first body byte, and a drop then is never retried.
	if _, err := fmt.Fprint(w, ": connected\n\n"); err != nil || rc.Flush() != nil {
		return
	}

	heartbeat := time.NewTicker(heartbeatEvery)
	defer heartbeat.Stop()
	recheck := time.NewTicker(h.recheck)
	defer recheck.Stop()
	checkedAt := time.Now()
	for {
		if time.Since(checkedAt) >= h.recheck {
			if !h.sessionValid(r, userID) {
				return
			}
			checkedAt = time.Now()
		}
		next, err := h.send(ctx, w, rc, sub.revoked, userID, cursor, sent)
		if err != nil {
			if ctx.Err() == nil && !errors.Is(err, errClientGone) && !errors.Is(err, errRevoked) {
				slog.ErrorContext(ctx, "event stream", "request_id", api.RequestID(ctx), "error", err)
			}
			return
		}
		cursor = next
		select {
		case <-ctx.Done():
			return
		case <-h.done:
			return
		case <-sub.revoked:
			return
		case <-sub.wake:
		case <-recheck.C:
			checkedAt = time.Time{}
		case <-heartbeat.C:
			h.setDeadline(rc)
			if _, err := fmt.Fprint(w, ": heartbeat\n\n"); err != nil || rc.Flush() != nil {
				return
			}
		}
	}
}

// resumeFrom picks the resume id and the parameter it came from. A new EventSource cannot set
// the header, so the query carries it; the header wins when both are sent.
func resumeFrom(r *http.Request) (field, value string) {
	if v := r.Header.Get("Last-Event-ID"); v != "" {
		return "Last-Event-ID", v
	}
	return "last_event_id", r.URL.Query().Get("last_event_id")
}

func (h *eventHub) sessionValid(r *http.Request, userID string) bool {
	err := h.checkSession(r, userID)
	if err != nil && !errors.Is(err, api.ErrUnauthenticated) && r.Context().Err() == nil {
		slog.WarnContext(r.Context(), "event stream session check", "request_id", api.RequestID(r.Context()), "error", err)
	}
	return err == nil
}

// An error other than api.ErrUnauthenticated means the session could not be verified.
func (h *eventHub) checkSession(r *http.Request, userID string) error {
	if h.sessionAuth == nil {
		return api.ErrUnauthenticated
	}
	token, hasBearer := bearerToken(r)
	if !hasBearer {
		if c, err := r.Cookie(api.SessionCookie); err == nil {
			token = c.Value
		}
	}
	id, _, err := h.sessionAuth(r.Context(), token)
	if err == nil && id != userID {
		return api.ErrUnauthenticated
	}
	return err
}

// setDeadline bounds the next write. A writer without deadlines writes unbounded.
func (h *eventHub) setDeadline(rc *http.ResponseController) {
	_ = rc.SetWriteDeadline(time.Now().Add(h.writeTimeout))
}

var (
	errClientGone = errors.New("client gone")
	errRevoked    = errors.New("session revoked")
)

// send writes the rows after windowStart(cursor) that are not in sent, and returns the highest
// id sent. sent keeps only ids inside the window.
func (h *eventHub) send(ctx context.Context, w http.ResponseWriter, rc *http.ResponseController, revoked <-chan struct{}, userID, cursor string, sent map[string]struct{}) (string, error) {
	after := windowStart(cursor)
	for {
		batch, err := notificationsAfter(ctx, h.pool, userID, after, replayBatch)
		if err != nil {
			return cursor, err
		}
		// Checked after the read: a row that committed after the revocation is never sent.
		select {
		case <-revoked:
			return cursor, errRevoked
		default:
		}
		wrote := false
		for _, n := range batch {
			after = n.ID
			if _, ok := sent[n.ID]; ok {
				continue
			}
			data, err := json.Marshal(struct {
				Type         string       `json:"type"`
				Notification notification `json:"notification"`
			}{"notification", n})
			if err != nil {
				return cursor, err
			}
			h.setDeadline(rc)
			if _, err := fmt.Fprintf(w, "id: %s\ndata: %s\n\n", n.ID, data); err != nil {
				return cursor, errClientGone
			}
			sent[n.ID], wrote = struct{}{}, true
			cursor = max(cursor, n.ID)
		}
		if wrote {
			h.setDeadline(rc)
			if rc.Flush() != nil {
				return cursor, errClientGone
			}
		}
		low := windowStart(cursor)
		for id := range sent {
			if id <= low {
				delete(sent, id)
			}
		}
		if len(batch) < replayBatch {
			return cursor, nil
		}
	}
}

// windowStart is the lowest uuidv7 lateCommitWindow before id's timestamp. Canonical
// lowercase uuid text sorts like the uuid, so ids compare as strings.
func windowStart(id string) string {
	ms, err := strconv.ParseUint(id[:8]+id[9:13], 16, 64)
	back := uint64(lateCommitWindow.Milliseconds())
	if err != nil || ms <= back {
		return zeroID
	}
	ms -= back
	return fmt.Sprintf("%08x-%04x-0000-0000-000000000000", ms>>16, ms&0xffff)
}
