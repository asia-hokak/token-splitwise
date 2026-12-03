package ledger

import (
	"errors"
	"net/http"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type Handler struct {
	svc *Service
}

func NewHandler(svc *Service) *Handler { return &Handler{svc: svc} }

func (h *Handler) Routes() []api.Route {
	return []api.Route{
		{Pattern: "GET /usage", Auth: api.Session, Handler: h.listUsage},
		{Pattern: "GET /balances", Auth: api.Session, Handler: h.getBalances},
		{Pattern: "GET /expenses", Auth: api.Session, Handler: h.listExpenses},
		{Pattern: "GET /settlements", Auth: api.Session, Handler: h.listSettlements},
		{Pattern: "POST /settlements", Auth: api.Session, Idempotent: true, RateLimit: api.SettlementLimit, Handler: h.createSettlement},
		{Pattern: "POST /settlements/{settlementId}/{decision}", Auth: api.Session, Handler: h.respondSettlement},
	}
}

func writeError(w http.ResponseWriter, r *http.Request, err error) {
	var v *ValidationError
	var ce *conflictError
	switch {
	case errors.As(err, &v):
		api.Validation(w, v.Fields)
	case errors.Is(err, ErrNotFound):
		api.NotFound(w)
	case errors.Is(err, ErrForbidden):
		api.Error(w, http.StatusForbidden, "forbidden", "only the recipient may decide this settlement")
	case errors.As(err, &ce):
		api.Error(w, http.StatusConflict, "conflict", ce.message)
	case errors.Is(err, ErrConflict):
		api.Error(w, http.StatusConflict, "conflict", "This conflicts with the current state; reload and try again.")
	default:
		api.Internal(w, r, err)
	}
}

func queryIDs(r *http.Request, bad map[string]string, names ...string) map[string]string {
	out := make(map[string]string, len(names))
	for _, name := range names {
		if s := r.URL.Query().Get(name); s != "" {
			id, ok := api.ParseID(s)
			if !ok {
				bad[name] = "must be a valid id"
			}
			out[name] = id
		}
	}
	return out
}

func queryTime(r *http.Request, bad map[string]string, name string) time.Time {
	s := r.URL.Query().Get(name)
	if s == "" {
		return time.Time{}
	}
	t, err := time.Parse(time.RFC3339, s)
	if err != nil {
		bad[name] = "must be an RFC 3339 date-time"
	}
	return t
}

type tokensJSON struct {
	Input      int64            `json:"input"`
	Output     int64            `json:"output"`
	CacheRead  int64            `json:"cache_read"`
	CacheWrite int64            `json:"cache_write"`
	Reasoning  int64            `json:"reasoning"`
	Other      map[string]int64 `json:"other,omitempty"`
}

type pricingJSON struct {
	Source  string `json:"source"`
	Version string `json:"version"`
}

type usageEventJSON struct {
	ID                     string       `json:"id"`
	OccurredAt             time.Time    `json:"occurred_at"`
	ShareID                string       `json:"share_id,omitempty"`
	ProviderID             string       `json:"provider_id"`
	Model                  string       `json:"model"`
	Borrower               api.UserRef  `json:"borrower"`
	Lender                 api.UserRef  `json:"lender"`
	GroupID                string       `json:"group_id,omitempty"`
	Tokens                 *tokensJSON  `json:"tokens,omitempty"`
	Cost                   *api.Money   `json:"cost,omitempty"`
	Pricing                *pricingJSON `json:"pricing,omitempty"`
	Resolution             string       `json:"resolution"`
	OwnResource            bool         `json:"own_resource"`
	SubscriptionEquivalent bool         `json:"subscription_equivalent"`
	Outcome                string       `json:"outcome"`
}

func usageEventOf(e UsageEvent) usageEventJSON {
	out := usageEventJSON{
		ID: e.ID, OccurredAt: e.OccurredAt, ShareID: e.ShareID, ProviderID: e.ProviderID, Model: e.Model,
		Borrower: e.Borrower, Lender: e.Lender, GroupID: e.GroupID, Resolution: string(e.Resolution),
		OwnResource: e.OwnResource, SubscriptionEquivalent: e.SubscriptionEquivalent, Outcome: e.Outcome,
	}
	if t := e.Tokens; t != nil {
		out.Tokens = &tokensJSON{t.Input, t.Output, t.CacheRead, t.CacheWrite, t.Reasoning, t.Other}
	}
	if e.Cost != nil {
		m := api.MoneyOf(*e.Cost)
		out.Cost = &m
	}
	if e.Pricing != nil {
		out.Pricing = &pricingJSON{e.Pricing.Source, e.Pricing.Version}
	}
	return out
}

func (h *Handler) listUsage(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	bad := map[string]string{}
	ids := queryIDs(r, bad, "share_id")
	f := UsageFilter{
		Role:    r.URL.Query().Get("role"),
		ShareID: ids["share_id"],
		Since:   queryTime(r, bad, "since"),
		Until:   queryTime(r, bad, "until"),
	}
	if len(bad) > 0 {
		api.Validation(w, bad)
		return
	}
	events, err := h.svc.Usage(r.Context(), api.UserID(r.Context()), f, p)
	if err != nil {
		writeError(w, r, err)
		return
	}
	rows := make([]usageEventJSON, len(events))
	for i, e := range events {
		rows[i] = usageEventOf(e)
	}
	api.WriteJSON(w, http.StatusOK, api.NewPage(rows, p.Limit, func(e usageEventJSON) string { return e.ID }))
}

type counterpartyJSON struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	DisplayName string `json:"display_name"`
}

type balanceEntryJSON struct {
	Counterparty counterpartyJSON `json:"counterparty"`
	Net          api.Money        `json:"net"`
}

type balanceSummaryJSON struct {
	Total           api.Money          `json:"total"`
	YouOwe          api.Money          `json:"you_owe"`
	YouAreOwed      api.Money          `json:"you_are_owed"`
	Entries         []balanceEntryJSON `json:"entries"`
	UnresolvedCount int64              `json:"unresolved_count"`
}

func (h *Handler) getBalances(w http.ResponseWriter, r *http.Request) {
	b, err := h.svc.Balances(r.Context(), api.UserID(r.Context()))
	if err != nil {
		writeError(w, r, err)
		return
	}
	out := balanceSummaryJSON{
		Total:           api.MoneyOf(b.Total),
		YouOwe:          api.MoneyOf(b.YouOwe),
		YouAreOwed:      api.MoneyOf(b.YouAreOwed),
		Entries:         make([]balanceEntryJSON, len(b.Entries)),
		UnresolvedCount: b.UnresolvedCount,
	}
	for i, e := range b.Entries {
		c := e.Counterparty
		out.Entries[i] = balanceEntryJSON{counterpartyJSON{c.Type, c.ID, c.DisplayName}, api.MoneyOf(e.Net)}
	}
	api.WriteJSON(w, http.StatusOK, out)
}

type expenseJSON struct {
	ID           string      `json:"id"`
	Kind         string      `json:"kind"`
	OccurredAt   time.Time   `json:"occurred_at"`
	Debtor       api.UserRef `json:"debtor"`
	Creditor     api.UserRef `json:"creditor"`
	GroupID      string      `json:"group_id,omitempty"`
	Amount       api.Money   `json:"amount"`
	UsageEventID string      `json:"usage_event_id,omitempty"`
	SettlementID string      `json:"settlement_id,omitempty"`
}

func (h *Handler) listExpenses(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	bad := map[string]string{}
	ids := queryIDs(r, bad, "counterparty_id", "group_id")
	if len(bad) > 0 {
		api.Validation(w, bad)
		return
	}
	expenses, err := h.svc.Expenses(r.Context(), api.UserID(r.Context()), ids["counterparty_id"], ids["group_id"], p)
	if err != nil {
		writeError(w, r, err)
		return
	}
	rows := make([]expenseJSON, len(expenses))
	for i, e := range expenses {
		rows[i] = expenseJSON{e.ID, e.Kind, e.OccurredAt, e.Debtor, e.Creditor, e.GroupID,
			api.MoneyOf(e.Amount), e.UsageEventID, e.SettlementID}
	}
	api.WriteJSON(w, http.StatusOK, api.NewPage(rows, p.Limit, func(e expenseJSON) string { return e.ID }))
}

type settlementJSON struct {
	ID         string      `json:"id"`
	From       api.UserRef `json:"from"`
	To         api.UserRef `json:"to"`
	GroupID    string      `json:"group_id,omitempty"`
	Amount     api.Money   `json:"amount"`
	Note       string      `json:"note"`
	Status     string      `json:"status"`
	CreatedAt  time.Time   `json:"created_at"`
	ResolvedAt *time.Time  `json:"resolved_at,omitempty"`
}

func settlementOf(s Settlement) settlementJSON {
	return settlementJSON{s.ID, s.From, s.To, s.GroupID, api.MoneyOf(s.Amount), s.Note, s.Status, s.CreatedAt, s.ResolvedAt}
}

func (h *Handler) listSettlements(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	list, err := h.svc.Settlements(r.Context(), api.UserID(r.Context()), p)
	if err != nil {
		writeError(w, r, err)
		return
	}
	rows := make([]settlementJSON, len(list))
	for i, s := range list {
		rows[i] = settlementOf(s)
	}
	api.WriteJSON(w, http.StatusOK, api.NewPage(rows, p.Limit, func(s settlementJSON) string { return s.ID }))
}

func (h *Handler) createSettlement(w http.ResponseWriter, r *http.Request) {
	var body struct {
		ToUserID string     `json:"to_user_id"`
		GroupID  string     `json:"group_id"`
		Amount   *api.Money `json:"amount"`
		Note     string     `json:"note"`
	}
	if !api.Decode(w, r, &body) {
		return
	}
	bad := map[string]string{}
	to, ok := api.ParseID(body.ToUserID)
	if !ok {
		bad["to_user_id"] = "must be a valid id"
	}
	group := ""
	if body.GroupID != "" {
		if group, ok = api.ParseID(body.GroupID); !ok {
			bad["group_id"] = "must be a valid id"
		}
	}
	var amount accounting.Money
	if body.Amount == nil {
		bad["amount"] = "required"
	} else if m, err := api.ParseMoney(*body.Amount, true); err != nil {
		// Not accounting.ParseUSD: only ParseMoney enforces the contract's 9 integer digits.
		bad["amount"] = err.Error()
	} else {
		amount = m
	}
	if len(bad) > 0 {
		api.Validation(w, bad)
		return
	}
	s, err := h.svc.CreateSettlement(r.Context(), api.UserID(r.Context()), to, group, amount, body.Note)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusCreated, settlementOf(s))
}

func (h *Handler) respondSettlement(w http.ResponseWriter, r *http.Request) {
	id, ok := api.ParseID(r.PathValue("settlementId"))
	decision := r.PathValue("decision")
	if !ok || (decision != "confirm" && decision != "reject") {
		api.NotFound(w)
		return
	}
	s, err := h.svc.RespondSettlement(r.Context(), api.UserID(r.Context()), id, decision == "confirm")
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, settlementOf(s))
}
