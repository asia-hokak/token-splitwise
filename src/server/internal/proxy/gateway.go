package proxy

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/resource"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

type Resources interface {
	Admit(ctx context.Context, userID, id, model string, req resource.AdmitRequest) (resource.Admission, error)
	Release(ctx context.Context, shareID string, reservedNano int64) error
	UsableModels(ctx context.Context, userID string) ([]resource.UsableModel, error)
	CredentialProblem(ctx context.Context, providerID string, credentialNonce []byte, expired bool) error
}

type UsageRecorder interface {
	RecordUsage(ctx context.Context, tx pgx.Tx, in ledger.UsageInput) (eventID string, cost *accounting.Money, created bool, err error)
}

type Deps struct {
	Pool      *pgxpool.Pool
	Resources Resources
	Settle    func(ctx context.Context, tx pgx.Tx, shareID string, reservedNano int64, cost *accounting.Money) (stopInFlight bool, err error)
	// StoppedGrants maps each share whose in-flight requests must all be cancelled to its
	// admission error, and returns the grants whose borrower may no longer use the share.
	StoppedGrants func(ctx context.Context, grants []resource.Grant) (stopped map[string]error, revoked []resource.Grant, err error)
	Usage         UsageRecorder
	// RateCard returns nil, nil when the model has no card at that time.
	RateCard      func(ctx context.Context, q storage.Querier, kind, model string, at time.Time) (*accounting.RateCard, error)
	Dial          func(ctx context.Context, network, addr string) (net.Conn, error)
	WatchdogEvery time.Duration // 0 means one second
	HeaderTimeout time.Duration
	IdleTimeout   time.Duration
	MaxDuration   time.Duration
	// Test-only: see upstream.TestBaseURL.
	TestBaseURL string
}

const (
	DefaultHeaderTimeout = 300 * time.Second
	DefaultIdleTimeout   = 120 * time.Second
	DefaultMaxDuration   = 60 * time.Minute
)

// Routes serves /v1 and, until ctx ends, polls StoppedGrants to cancel in-flight requests.
// cancelShares cancels them at once, for a revoke that should not wait for the next poll.
func Routes(ctx context.Context, d Deps) (routes []api.Route, cancelShares func(stopped map[string]error)) {
	h := newHandler(d)
	go h.runWatchdog(ctx)
	return h.routes(), h.registry.cancelShares
}

type handler struct {
	d        Deps
	client   *http.Client
	registry *registry
	slots    *slots
}

func newHandler(d Deps) *handler {
	if d.WatchdogEvery <= 0 {
		d.WatchdogEvery = time.Second
	}
	return &handler{d: d, client: newClient(d.Dial, d.HeaderTimeout), registry: &registry{},
		slots: &slots{perUser: maxInFlightPerUser, total: maxInFlightTotal}}
}

func (h *handler) routes() []api.Route {
	return []api.Route{
		{Pattern: "GET /v1/models", Auth: api.ProxyKey, RateLimit: api.ProxyLimit, Handler: h.models},
		{Pattern: "POST /v1/chat/completions", Auth: api.ProxyKey, RateLimit: api.ProxyLimit, Handler: h.chat},
		{Pattern: "POST /v1/responses", Auth: api.ProxyKey, RateLimit: api.ProxyLimit, Handler: h.responses},
	}
}

func (h *handler) runWatchdog(ctx context.Context) {
	watchdog{Registry: h.registry, Every: h.d.WatchdogEvery, Check: h.d.StoppedGrants}.run(ctx)
}

type modelEntry struct {
	ID                  string             `json:"id"`
	API                 string             `json:"api"`
	Object              string             `json:"object"`
	Created             int64              `json:"created"`
	OwnedBy             string             `json:"owned_by"`
	ProviderDisplayName string             `json:"provider_display_name"`
	Own                 bool               `json:"own"`
	EndsAt              *time.Time         `json:"ends_at,omitempty"`
	USDLimit            *api.Money         `json:"usd_limit,omitempty"`
	Capabilities        *modelCapabilities `json:"capabilities,omitempty"`
}

type modelCapabilities struct {
	Tools           bool  `json:"tools"`
	ImageInput      bool  `json:"image_input"`
	ContextTokens   int64 `json:"context_tokens"`
	MaxOutputTokens int64 `json:"max_output_tokens"`
}

func (h *handler) models(w http.ResponseWriter, r *http.Request) {
	usable, err := h.d.Resources.UsableModels(r.Context(), api.UserID(r.Context()))
	if err != nil {
		api.ProxyInternal(w, r, err)
		return
	}
	data := make([]modelEntry, 0, len(usable))
	for _, m := range usable {
		e := modelEntry{ID: m.ID, API: modelAPI(m.ProviderKind, m.WireAPI), Object: "model", OwnedBy: m.OwnedBy, ProviderDisplayName: m.ProviderDisplayName, Own: m.Own}
		if m.EndsAt != nil {
			end := m.EndsAt.UTC()
			e.EndsAt = &end
		}
		if m.USDLimit != nil {
			limit := api.MoneyOf(*m.USDLimit)
			e.USDLimit = &limit
		}
		if c, ok := accounting.KnownCapabilities(m.ProviderKind, m.Model); ok {
			e.Capabilities = (*modelCapabilities)(&c)
		}
		data = append(data, e)
	}
	api.WriteJSON(w, http.StatusOK, struct {
		Object string       `json:"object"`
		Data   []modelEntry `json:"data"`
	}{"list", data})
}

func modelAPI(kind, wireAPI string) string {
	if wire, _, _ := (upstream{Kind: kind, WireAPI: wireAPI}).route(); wire == wireResponses {
		return wireResponses
	}
	return wireChatCompletions
}

// Bounds the upstream connections, buffered bodies and reservations one user, or everyone,
// can hold at once; the per-user rate limit alone does not, since a stream lasts minutes.
const (
	maxInFlightPerUser = 16
	maxInFlightTotal   = 512
)

func (h *handler) chat(w http.ResponseWriter, r *http.Request) {
	h.serve(w, r, parseChatRequest)
}

func (h *handler) responses(w http.ResponseWriter, r *http.Request) {
	h.serve(w, r, parseResponsesRequest)
}

func (h *handler) serve(w http.ResponseWriter, r *http.Request, parse func(body []byte) (parsedRequest, error)) {
	start := time.Now()
	userID := api.UserID(r.Context())
	if !h.slots.acquire(userID) {
		w.Header().Set("Retry-After", "1")
		fail(w, http.StatusTooManyRequests, v1Error{Code: "rate_limited",
			Message: "Too many requests are in progress; wait for one to finish, then try again."})
		return
	}
	defer h.slots.release(userID)
	if mt, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || mt != "application/json" {
		invalidBody(w, "The request body must be JSON, sent with Content-Type: application/json.", "Content-Type must be application/json")
		return
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		var tooLarge *http.MaxBytesError
		if errors.As(err, &tooLarge) {
			invalidBody(w, "The request body is too large; the limit is 10 MiB.", "must be at most 10 MiB")
		} else {
			invalidBody(w, "The request body could not be read.", "could not be read")
		}
		return
	}
	req, err := parse(body)
	if err != nil {
		writeError(w, r, result{}, err)
		return
	}
	// Anything not addressable is 404, never a 400 that would confirm an id exists.
	target, model, _ := strings.Cut(req.Model, "/")
	id, ok := api.ParseID(target)
	if !ok || model == "" {
		fail(w, http.StatusNotFound, errNotFound)
		return
	}

	adm, err := h.d.Resources.Admit(r.Context(), userID, id, model, resource.AdmitRequest{
		MaxOutputTokens: req.MaxTokens,
		Estimate:        h.estimator(model, promptTokenBound(req), start),
	})
	if err != nil {
		writeAdmitError(w, r, err)
		if errors.Is(err, resource.ErrCredentialExpired) && adm.ProviderID != "" {
			h.credentialProblem(r.Context(), adm, true)
		}
		return
	}
	req.UpstreamModel, req.MaxOutputTokens, req.CallerID = model, adm.MaxOutputTokens, userID

	ctx, cancel := context.WithCancelCause(r.Context())
	defer cancel(nil)
	unregister := h.registry.register(adm.ShareID, userID, cancel)
	up := upstream{Kind: adm.ProviderKind, BaseURL: adm.BaseURL, Credential: adm.Credential, AccountID: adm.AccountID,
		WireAPI: adm.WireAPI, TestBaseURL: h.d.TestBaseURL, Client: h.client, IdleTimeout: h.d.IdleTimeout, MaxDuration: h.d.MaxDuration}
	res, err := up.do(ctx, w, req)
	unregister()
	clear(adm.Credential)
	clear(adm.AccountID)

	if res.Contacted {
		h.record(r.Context(), userID, model, start, adm, res)
	} else {
		h.release(r.Context(), adm)
	}
	if res.Outcome == outcomeUpstreamError {
		attrs := []any{"request_id", api.RequestID(r.Context()), "upstream_status", res.UpstreamStatus, "contacted", res.Contacted}
		if res.UpstreamErrorCode != "" {
			attrs = append(attrs, "upstream_error_code", res.UpstreamErrorCode)
		}
		if res.UpstreamErrorType != "" {
			attrs = append(attrs, "upstream_error_type", res.UpstreamErrorType)
		}
		slog.WarnContext(r.Context(), "proxy: upstream request failed", attrs...)
	}
	if err != nil && !res.WroteResponse {
		if status, code, reason := stopCode(context.Cause(ctx)); status != 0 {
			fail(w, status, v1Error{Code: code, Message: reason})
		} else {
			writeError(w, r, res, err)
		}
	}
	if errors.Is(err, errCredentialRejected) {
		h.credentialProblem(r.Context(), adm, false)
	}
}

// credentialProblem tells the owner; resource sends it once per credential.
func (h *handler) credentialProblem(reqCtx context.Context, adm resource.Admission, expired bool) {
	ctx, cancel := detached(reqCtx)
	defer cancel()
	if err := h.d.Resources.CredentialProblem(ctx, adm.ProviderID, adm.CredentialNonce, expired); err != nil {
		slog.ErrorContext(ctx, "proxy: credential problem notice failed", "request_id", api.RequestID(ctx),
			"provider_id", adm.ProviderID, "error", err)
	}
}

func writeAdmitError(w http.ResponseWriter, r *http.Request, err error) {
	rejections := []struct {
		err          error
		status       int
		code, reason string
	}{
		{resource.ErrSharePaused, http.StatusForbidden, "share_paused", "This share is paused; ask the lender to resume it."},
		{resource.ErrShareRevoked, http.StatusForbidden, "share_revoked", "This share was revoked. Pick another model, or ask for access again with /borrow."},
		{resource.ErrShareExpired, http.StatusForbidden, "share_expired", "This share has expired. Pick another model, or ask for access again with /borrow."},
		{resource.ErrShareRequiresApproval, http.StatusForbidden, "share_requires_approval",
			"This share needs the lender's approval; ask for access with /borrow in OpenCode or on the dashboard's Borrow page."},
		{resource.ErrModelNotAllowed, http.StatusForbidden, "model_not_allowed", "This share does not include that model; pick another from the model list."},
		{resource.ErrPricingUnavailable, http.StatusForbidden, "pricing_unavailable",
			"This model has no known price, so it can't be used on a share with a dollar limit; ask the lender to pick a priced model, or use another model."},
		{resource.ErrLimitCannotCover, http.StatusPaymentRequired, "limit_exhausted",
			"This share has less left than this request could cost; ask the lender to raise the limit, or set a lower max_tokens."},
		{resource.ErrLimitExhausted, http.StatusPaymentRequired, "limit_exhausted", "This share's limit is used up. Pick another model, or ask the lender to raise the limit."},
		{resource.ErrCredentialUnavailable, http.StatusBadGateway, "credential_unavailable", "The lender's credential for this provider can't be used; ask them to re-enter it in the dashboard."},
		{resource.ErrCredentialExpired, http.StatusBadGateway, "credential_expired", "The lender's sign-in for this provider has expired; ask them to open OpenCode to renew it."},
	}
	if errors.Is(err, resource.ErrNotFound) {
		fail(w, http.StatusNotFound, errNotFound)
		return
	}
	if se := (*resource.ShareScheduledError)(nil); errors.As(err, &se) {
		fail(w, http.StatusForbidden, v1Error{Code: "share_scheduled",
			Message: "This share starts at " + se.StartsAt.UTC().Format("2006-01-02 15:04 UTC") + "."})
		return
	}
	for _, rj := range rejections {
		if errors.Is(err, rj.err) {
			fail(w, rj.status, v1Error{Code: rj.code, Message: rj.reason})
			return
		}
	}
	api.ProxyInternal(w, r, err)
}

type v1Error struct {
	Code    string            `json:"code"`
	Message string            `json:"message"`
	Fields  map[string]string `json:"fields,omitempty"`
}

var errNotFound = v1Error{Code: "not_found", Message: "No model with that ID is available to you; pick one from the model list."}

func invalidBody(w http.ResponseWriter, message, detail string) {
	fail(w, http.StatusBadRequest, v1Error{"validation_failed", message, map[string]string{"body": detail}})
}

// fail writes a /v1 error. One a retry cannot fix carries x-should-retry: false, which
// OpenAI-compatible clients honour instead of retrying.
func fail(w http.ResponseWriter, status int, e v1Error) {
	switch {
	case status == http.StatusBadRequest, status == http.StatusPaymentRequired, status == http.StatusForbidden,
		status == http.StatusNotFound, e.Code == "credential_unavailable", e.Code == "credential_expired", e.Code == "credential_rejected", e.Code == "upstream_blocked":
		w.Header().Set("x-should-retry", "false")
	}
	api.WriteJSON(w, status, map[string]v1Error{"error": e})
}

func writeError(w http.ResponseWriter, r *http.Request, res result, err error) {
	var ve *validationError
	switch {
	case errors.As(err, &ve):
		fail(w, http.StatusBadRequest, v1Error{"validation_failed",
			fmt.Sprintf("Invalid %s: %s.", ve.Field, strings.TrimSuffix(ve.Message, ".")), map[string]string{ve.Field: ve.Message}})
	case r.Context().Err() != nil: // the client is gone
	case errors.Is(err, errUpstreamRateLimited):
		w.Header().Set("Retry-After", strconv.Itoa(max(res.RetryAfter, 1)))
		fail(w, http.StatusTooManyRequests, v1Error{Code: "upstream_rate_limited", Message: "The provider is limiting requests right now; try again shortly."})
	case errors.Is(err, resource.ErrUnsafeDial):
		fail(w, http.StatusBadGateway, v1Error{Code: "upstream_blocked",
			Message: "This provider's address is not on the public internet, so it can't be called; ask its owner to correct it."})
	case errors.Is(err, errCredentialRejected):
		fail(w, http.StatusBadGateway, v1Error{Code: "credential_rejected",
			Message: "The provider rejected the lender's credential; ask them to re-enter or reconnect it in the dashboard."})
	case errors.Is(err, errUpstream), errors.Is(err, context.Canceled):
		// A provider's 403 (access, plan, policy or region) is final, but no credential problem.
		if mayHaveBilled(res) || res.UpstreamStatus == http.StatusForbidden {
			w.Header().Set("x-should-retry", "false")
		}
		fail(w, http.StatusBadGateway, v1Error{Code: "upstream_error", Message: msgUpstreamError})
	default:
		api.ProxyInternal(w, r, err)
	}
}

// A retry of a request the upstream may have billed could be billed twice. One it rejected
// with a non-2xx status was not billed, so it stays retryable.
func mayHaveBilled(res result) bool {
	return res.Contacted && (res.UpstreamStatus == 0 || res.UpstreamStatus >= 200 && res.UpstreamStatus <= 299)
}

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
func promptTokenBound(req parsedRequest) int64 {
	var n int64
	for name, raw := range req.Fields {
		if !controlFields[name] {
			n += int64(len(raw))
		}
	}
	if present(req.Fields, "tools") || present(req.Fields, "functions") {
		n += toolPromptTokens
	}
	n += int64(req.Attachments) * attachmentPromptTokens
	for _, m := range req.Messages {
		for _, p := range m.Parts {
			if p.Type != "text" {
				n += attachmentPromptTokens
			}
		}
	}
	return n
}

// The prompt could fall in any tier up to the bound's, and tier rates need not rise, so the
// dearest of those tiers is reserved.
func estimateReserve(card *accounting.RateCard, promptTokens int64, maxOutput int) (accounting.Money, bool) {
	tiers := card.TiersUpTo(promptTokens)
	var worst accounting.Money
	for i := range tiers {
		m, ok := estimateAtFlatRates(&tiers[i], promptTokens, maxOutput)
		if !ok {
			return accounting.Money{}, false
		}
		if m.Nanos() > worst.Nanos() {
			worst = m
		}
	}
	return worst, len(tiers) > 0
}

// Every prompt token is priced at the dearest prompt-side rate and the whole output cap at
// the dearest output-side rate.
func estimateAtFlatRates(card *accounting.RateCard, promptTokens int64, maxOutput int) (accounting.Money, bool) {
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

func (h *handler) release(reqCtx context.Context, adm resource.Admission) {
	if adm.ShareID == "" {
		return
	}
	ctx, cancel := detached(reqCtx)
	defer cancel()
	if err := h.d.Resources.Release(ctx, adm.ShareID, adm.ReservedNano); err != nil {
		slog.ErrorContext(ctx, "proxy: release reservation failed", "request_id", api.RequestID(ctx), "error", err)
	}
}

func (h *handler) record(reqCtx context.Context, userID, model string, start time.Time, adm resource.Admission, res result) {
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
		BorrowerID: userID, LenderID: adm.LenderID, GroupID: adm.GroupID, SubscriptionEquivalent: adm.Subscription,
		Usage: usage, UnmodelledPricing: res.UnmodelledPricing, Outcome: res.Outcome,
	}
	stop, err := h.book(ctx, in, adm.ReservedNano)
	for _, wait := range bookBackoff {
		if err == nil {
			break
		}
		time.Sleep(wait)
		stop, err = h.book(ctx, in, adm.ReservedNano)
	}
	if err != nil {
		// The reservation stays held: the upstream may have billed, and releasing it unbooked
		// would let new admissions spend past the USD limit.
		slog.ErrorContext(ctx, "proxy: record usage failed; reservation stays held", "request_id", api.RequestID(ctx),
			"share_id", adm.ShareID, "reserved_nano", adm.ReservedNano, "error", err)
		return
	}
	if stop {
		h.registry.cancelShares(map[string]error{adm.ShareID: resource.ErrLimitExhausted})
	}
}

var bookBackoff = []time.Duration{50 * time.Millisecond, 200 * time.Millisecond}

// book records the usage and settles the reservation in one transaction. A replayed
// request id is a retry whose earlier commit's ack was lost, so it settles nothing: that
// commit already settled the reservation. An unpriced event charges its whole reservation
// to the share: the upstream may have billed up to it, so releasing it would let the
// borrower spend past the USD limit.
func (h *handler) book(ctx context.Context, in ledger.UsageInput, reservedNano int64) (stopInFlight bool, err error) {
	err = storage.WithTx(ctx, h.d.Pool, func(tx pgx.Tx) error {
		_, cost, created, err := h.d.Usage.RecordUsage(ctx, tx, in)
		if err != nil || in.ShareID == "" || !created {
			return err
		}
		if cost == nil {
			hold := accounting.FromNanos(reservedNano)
			cost = &hold
		}
		stopInFlight, err = h.d.Settle(ctx, tx, in.ShareID, reservedNano, cost)
		return err
	})
	return stopInFlight, err
}
