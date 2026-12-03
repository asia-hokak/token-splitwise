package proxy

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

type Resources interface {
	Admit(ctx context.Context, userID, id, model string, req AdmitRequest) (Admission, error)
	Release(ctx context.Context, shareID string, reservedNano int64) error
	UsableModels(ctx context.Context, userID string) ([]UsableModel, error)
}

type UsageRecorder interface {
	RecordUsage(ctx context.Context, tx pgx.Tx, in ledger.UsageInput) (eventID string, cost *accounting.Money, created bool, err error)
}

type Deps struct {
	Pool      *pgxpool.Pool
	Resources Resources
	Settle    func(ctx context.Context, tx pgx.Tx, shareID string, reservedNano int64, cost *accounting.Money) (exhausted bool, err error)
	Usage     UsageRecorder
	// RateCard returns nil, nil when the model has no card at that time.
	RateCard      func(ctx context.Context, q storage.Querier, kind, model string, at time.Time) (*accounting.RateCard, error)
	Dial          func(ctx context.Context, network, addr string) (net.Conn, error)
	WatchdogEvery time.Duration // 0 means one second
}

// Routes serves /v1 and, until ctx ends, cancels in-flight requests of stopped shares.
func Routes(ctx context.Context, d Deps) []api.Route {
	if d.WatchdogEvery <= 0 {
		d.WatchdogEvery = time.Second
	}
	h := newHandler(d)
	go h.runWatchdog(ctx)
	return h.routes()
}

type handler struct {
	d        Deps
	client   *http.Client
	registry *Registry
}

func newHandler(d Deps) *handler {
	return &handler{d: d, client: NewClient(d.Dial), registry: &Registry{}}
}

func (h *handler) routes() []api.Route {
	return []api.Route{
		{Pattern: "GET /v1/models", Auth: api.ProxyKey, RateLimit: api.ProxyLimit, Handler: h.models},
		{Pattern: "POST /v1/chat/completions", Auth: api.ProxyKey, RateLimit: api.ProxyLimit, Handler: h.chat},
	}
}

func (h *handler) runWatchdog(ctx context.Context) {
	Watchdog{Registry: h.registry, Every: h.d.WatchdogEvery, Check: h.stoppedShares}.Run(ctx)
}

type modelEntry struct {
	ID      string `json:"id"`
	Object  string `json:"object"`
	Created int64  `json:"created"`
	OwnedBy string `json:"owned_by"`
}

func (h *handler) models(w http.ResponseWriter, r *http.Request) {
	usable, err := h.d.Resources.UsableModels(r.Context(), api.UserID(r.Context()))
	if err != nil {
		api.Internal(w, r, err)
		return
	}
	data := make([]modelEntry, 0, len(usable))
	for _, m := range usable {
		data = append(data, modelEntry{ID: m.ID, Object: "model", OwnedBy: m.OwnedBy})
	}
	api.WriteJSON(w, http.StatusOK, struct {
		Object string       `json:"object"`
		Data   []modelEntry `json:"data"`
	}{"list", data})
}

func (h *handler) chat(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		api.Validation(w, map[string]string{"body": "Content-Type must be application/json"})
		return
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			api.Validation(w, map[string]string{"body": "must be at most 10 MiB"})
		} else {
			api.Validation(w, map[string]string{"body": "could not be read"})
		}
		return
	}
	req, err := ParseChatRequest(body)
	if err != nil {
		writeError(w, r, Result{}, err)
		return
	}
	// Anything not addressable is 404, never a 400 that would confirm an id exists.
	target, model, _ := strings.Cut(req.Model, "/")
	id, ok := api.ParseID(target)
	if !ok || model == "" {
		api.NotFound(w)
		return
	}

	userID := api.UserID(r.Context())
	adm, err := h.d.Resources.Admit(r.Context(), userID, id, model, AdmitRequest{
		MaxOutputTokens: req.MaxTokens,
		Estimate:        h.estimator(model, promptTokenBound(req.Fields), start),
	})
	if err != nil {
		writeAdmitError(w, r, err)
		return
	}
	req.UpstreamModel, req.MaxOutputTokens = model, adm.MaxOutputTokens

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	unregister := h.registry.Register(adm.ShareID, cancel)
	up := Upstream{Kind: adm.ProviderKind, BaseURL: adm.BaseURL, Credential: adm.Credential, Client: h.client}
	res, err := up.Do(ctx, w, req)
	unregister()
	clear(adm.Credential)

	if res.Contacted {
		h.record(r.Context(), userID, model, start, adm, res)
	} else {
		h.release(r.Context(), adm)
	}
	if res.Outcome == OutcomeUpstreamError {
		slog.WarnContext(r.Context(), "proxy: upstream request failed", "request_id", api.RequestID(r.Context()),
			"upstream_status", res.UpstreamStatus, "contacted", res.Contacted)
	}
	if err != nil && !res.WroteResponse {
		writeError(w, r, res, err)
	}
}

func writeAdmitError(w http.ResponseWriter, r *http.Request, err error) {
	rejections := []struct {
		err          error
		status       int
		code, reason string
	}{
		{ErrSharePaused, http.StatusForbidden, "share_paused", "the share is paused"},
		{ErrShareRevoked, http.StatusForbidden, "share_revoked", "the share is revoked"},
		{ErrShareExpired, http.StatusForbidden, "share_expired", "the share has expired"},
		{ErrShareScheduled, http.StatusForbidden, "share_scheduled", "the share has not started"},
		{ErrShareRequiresApproval, http.StatusForbidden, "share_requires_approval", "the share must be requested first"},
		{ErrModelNotAllowed, http.StatusForbidden, "model_not_allowed", "the model is not allowed"},
		{ErrPricingUnavailable, http.StatusForbidden, "pricing_unavailable", "the model has no price for this share's USD limit"},
		{ErrLimitExhausted, http.StatusPaymentRequired, "limit_exhausted", "the share's limit cannot cover this request"},
	}
	if errors.Is(err, ErrNotFound) {
		api.NotFound(w)
		return
	}
	for _, rj := range rejections {
		if errors.Is(err, rj.err) {
			api.Error(w, rj.status, rj.code, rj.reason)
			return
		}
	}
	api.Internal(w, r, err)
}

func writeError(w http.ResponseWriter, r *http.Request, res Result, err error) {
	var ve *ValidationError
	switch {
	case errors.As(err, &ve):
		api.Validation(w, map[string]string{ve.Field: ve.Message})
	case r.Context().Err() != nil: // the client is gone
	case errors.Is(err, ErrUpstreamRateLimited):
		api.RateLimited(w, time.Duration(res.RetryAfter)*time.Second)
	case errors.Is(err, ErrUpstream), errors.Is(err, context.Canceled):
		api.Error(w, http.StatusBadGateway, "upstream_error", "the upstream provider failed")
	default:
		api.Internal(w, r, err)
	}
}

// The estimate runs while resource holds the share row lock: it must query through q, the
// admission transaction, because a second pool connection per admit deadlocks under load.
func (h *handler) estimator(model string, promptTokens int64, at time.Time) func(context.Context, storage.Querier, string, int) (accounting.Money, bool) {
	return func(ctx context.Context, q storage.Querier, kind string, maxOutput int) (accounting.Money, bool) {
		card, err := h.d.RateCard(ctx, q, kind, model, at)
		if err != nil {
			slog.ErrorContext(ctx, "proxy: rate card lookup failed", "request_id", api.RequestID(ctx), "error", err)
			return accounting.Money{}, false
		}
		if card == nil {
			return accounting.Money{}, false
		}
		return estimateReserve(card, promptTokens, maxOutput)
	}
}

var controlFields = map[string]bool{
	"model": true, "stream": true, "stream_options": true, "max_tokens": true,
	"max_completion_tokens": true, "temperature": true, "top_p": true,
}

const (
	// A provider's tool-use system prompt, which the body does not show.
	toolPromptTokens = 1024
	// Image and file parts are billed by resolution or page count, not by their bytes; this
	// covers the dearest tile pricing (gpt-4o-mini: 2,833 + 8 tiles × 5,667 tokens).
	attachmentPromptTokens = 50_000
)

// promptTokenBound must not undershoot: no byte-level token is shorter than one byte, and
// the JSON framing of a message outweighs the chat template's tokens for it.
func promptTokenBound(fields map[string]json.RawMessage) int64 {
	var n int64
	for name, raw := range fields {
		if !controlFields[name] {
			n += int64(len(raw))
		}
	}
	if present(fields, "tools") || present(fields, "functions") {
		n += toolPromptTokens
	}
	var messages []struct {
		Content json.RawMessage `json:"content"`
	}
	_ = json.Unmarshal(fields["messages"], &messages)
	for _, m := range messages {
		var parts []struct {
			Type string `json:"type"`
		}
		_ = json.Unmarshal(m.Content, &parts)
		for _, p := range parts {
			if p.Type != "text" {
				n += attachmentPromptTokens
			}
		}
	}
	return n
}

// Every prompt token is priced at the dearest prompt-side rate and the whole output cap at
// the dearest output-side rate.
func estimateReserve(card *accounting.RateCard, promptTokens int64, maxOutput int) (accounting.Money, bool) {
	in, out := promptTokens, int64(maxOutput)
	prompt, ok := dearest(card,
		accounting.TokenUsage{Input: in},
		accounting.TokenUsage{CacheWrite: in},
		accounting.TokenUsage{Other: map[string]int64{accounting.OtherCacheWrite1h: in}})
	if !ok {
		return accounting.Money{}, false
	}
	completion, ok := dearest(card, accounting.TokenUsage{Output: out}, accounting.TokenUsage{Reasoning: out})
	if !ok {
		return accounting.Money{}, false
	}
	total, err := prompt.Add(completion)
	return total, err == nil
}

// The first candidate must be priced; the others can only raise the estimate.
func dearest(card *accounting.RateCard, first accounting.TokenUsage, others ...accounting.TokenUsage) (accounting.Money, bool) {
	v := accounting.Price(&first, card)
	if v.Resolution != accounting.Resolved {
		return accounting.Money{}, false
	}
	best := *v.Cost
	for _, u := range others {
		if v := accounting.Price(&u, card); v.Resolution == accounting.Resolved && v.Cost.Nanos() > best.Nanos() {
			best = *v.Cost
		}
	}
	return best, true
}

// Accounting must commit even after the client has gone.
func detached(ctx context.Context) (context.Context, context.CancelFunc) {
	return context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
}

func (h *handler) release(reqCtx context.Context, adm Admission) {
	if adm.ShareID == "" {
		return
	}
	ctx, cancel := detached(reqCtx)
	defer cancel()
	if err := h.d.Resources.Release(ctx, adm.ShareID, adm.ReservedNano); err != nil {
		slog.ErrorContext(ctx, "proxy: release reservation failed", "request_id", api.RequestID(ctx), "error", err)
	}
}

func (h *handler) record(reqCtx context.Context, userID, model string, start time.Time, adm Admission, res Result) {
	ctx, cancel := detached(reqCtx)
	defer cancel()
	usage := res.Usage
	switch {
	case res.UsageInconsistent:
		usage = nil
	case usage == nil && res.UpstreamStatus != 0 && (res.UpstreamStatus < 200 || res.UpstreamStatus > 299):
		usage = &accounting.TokenUsage{} // providers do not bill a request they rejected
	}
	in := ledger.UsageInput{
		RequestID: "req_" + rand.Text(), OccurredAt: start,
		ShareID: adm.ShareID, ProviderID: adm.ProviderID, ProviderKind: adm.ProviderKind, Model: model,
		BorrowerID: userID, LenderID: adm.LenderID, GroupID: adm.GroupID,
		Usage: usage, UnmodelledPricing: res.UnmodelledPricing, Outcome: res.Outcome,
	}
	exhausted, err := h.book(ctx, in, adm.ReservedNano)
	if err != nil {
		// The reservation stays held: the upstream may have billed, and releasing it unbooked
		// would let new admissions spend past the USD limit.
		slog.ErrorContext(ctx, "proxy: record usage failed", "request_id", api.RequestID(ctx), "error", err)
		return
	}
	if exhausted {
		h.cancelIfStopped(ctx, adm.ShareID)
	}
}

// book records the usage and settles the reservation in one transaction. A replayed
// request id settles with no cost: the reservation is released, the spend not repeated.
func (h *handler) book(ctx context.Context, in ledger.UsageInput, reservedNano int64) (exhausted bool, err error) {
	err = storage.WithTx(ctx, h.d.Pool, func(tx pgx.Tx) error {
		_, cost, created, err := h.d.Usage.RecordUsage(ctx, tx, in)
		if err != nil || in.ShareID == "" {
			return err
		}
		if !created {
			cost = nil
		}
		exhausted, err = h.d.Settle(ctx, tx, in.ShareID, reservedNano, cost)
		return err
	})
	return exhausted, err
}

// Settle also reports a share exhausted by its request count, which must not cancel
// requests already admitted; only the watchdog's stop rules may.
func (h *handler) cancelIfStopped(ctx context.Context, shareID string) {
	stop, err := h.stoppedShares(ctx, []string{shareID})
	if err != nil {
		slog.ErrorContext(ctx, "proxy: share stop check failed", "error", err)
		return
	}
	h.registry.CancelShares(stop)
}

func (h *handler) stoppedShares(ctx context.Context, shareIDs []string) ([]string, error) {
	rows, err := h.d.Pool.Query(ctx, `SELECT s.id::text FROM shares s JOIN providers p ON p.id = s.provider_id
		WHERE s.id = ANY($1::uuid[]) AND (s.status IN ('revoked', 'expired') OR s.ends_at <= now()
			OR (s.usd_limit_nano IS NOT NULL AND s.spent_nano >= s.usd_limit_nano) OR p.deleted_at IS NOT NULL)`, shareIDs)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowTo[string])
}
