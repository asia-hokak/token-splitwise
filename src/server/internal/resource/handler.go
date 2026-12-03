package resource

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"math"
	"net/http"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type handler struct {
	svc *Service
}

func Routes(svc *Service) []api.Route {
	h := &handler{svc: svc}
	return []api.Route{
		{Pattern: "GET /providers", Auth: api.Session, Handler: h.listProviders},
		{Pattern: "POST /providers", Auth: api.Session, Handler: h.createProvider},
		{Pattern: "GET /providers/{providerId}", Auth: api.Session, Handler: h.getProvider},
		{Pattern: "PATCH /providers/{providerId}", Auth: api.Session, Handler: h.updateProvider},
		{Pattern: "DELETE /providers/{providerId}", Auth: api.Session, Handler: h.deleteProvider},
		{Pattern: "GET /shares", Auth: api.Session, Handler: h.listShares},
		{Pattern: "POST /shares", Auth: api.Session, Idempotent: true, Handler: h.createShare},
		{Pattern: "GET /shares/{shareId}", Auth: api.Session, Handler: h.getShare},
		{Pattern: "PATCH /shares/{shareId}", Auth: api.Session, Handler: h.updateShare},
		{Pattern: "POST /shares/{shareId}/{action}", Auth: api.Session, Handler: h.changeShareState},
		{Pattern: "GET /borrow", Auth: api.Session, Handler: h.borrow},
		{Pattern: "GET /share-requests", Auth: api.Session, Handler: h.listShareRequests},
		{Pattern: "POST /share-requests", Auth: api.Session, Idempotent: true, RateLimit: api.ShareRequestLimit, Handler: h.createShareRequest},
		{Pattern: "POST /share-requests/{requestId}/accept", Auth: api.Session, Handler: h.acceptShareRequest},
		{Pattern: "POST /share-requests/{requestId}/decline", Auth: api.Session, Handler: h.declineShareRequest},
		{Pattern: "POST /share-requests/{requestId}/counter", Auth: api.Session, Handler: h.counterShareRequest},
	}
}

func writeError(w http.ResponseWriter, r *http.Request, err error) {
	var ve *ValidationError
	switch {
	case errors.As(err, &ve):
		api.Validation(w, ve.Fields)
	case errors.Is(err, ErrNotFound):
		api.NotFound(w)
	case errors.Is(err, ErrForbidden):
		api.Error(w, http.StatusForbidden, "forbidden", "you can share only with friends and your groups")
	case errors.Is(err, ErrConflict):
		api.Error(w, http.StatusConflict, "conflict", "this conflicts with the current state")
	default:
		api.Internal(w, r, err)
	}
}

func pathID(w http.ResponseWriter, r *http.Request, name string) (string, bool) {
	id, ok := api.ParseID(r.PathValue(name))
	if !ok {
		api.NotFound(w)
	}
	return id, ok
}

// normID lowercases a well-formed id; anything else is left for the service to reject.
func normID(s string) string {
	if id, ok := api.ParseID(s); ok {
		return id
	}
	return s
}

func normIDs(ids []string) []string {
	if ids == nil {
		return nil
	}
	out := make([]string, len(ids))
	for i, s := range ids {
		out[i] = normID(s)
	}
	return out
}

// optional tells an absent field (Set false) from an explicit null (Set true, Value nil).
type optional[T any] struct {
	Set   bool
	Value *T
}

func (o *optional[T]) UnmarshalJSON(b []byte) error {
	o.Set = true
	if string(b) == "null" {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	o.Value = new(T)
	return dec.Decode(o.Value)
}

// The columns are PostgreSQL integer; a larger value would fail as a 500.
func checkCount(bad map[string]string, field string, n *int) {
	if n != nil && *n > math.MaxInt32 {
		bad[field] = "must be at most 2147483647"
	}
}

func parseLimit(bad map[string]string, m *api.Money) *accounting.Money {
	if m == nil {
		return nil
	}
	v, err := api.ParseMoney(*m, true)
	if err != nil {
		bad["usd_limit"] = err.Error()
		return nil
	}
	return &v
}

type termsBody struct {
	StartsAt        *time.Time `json:"starts_at"`
	EndsAt          *time.Time `json:"ends_at"`
	USDLimit        *api.Money `json:"usd_limit"`
	RequestLimit    *int       `json:"request_limit"`
	MaxOutputTokens *int       `json:"max_output_tokens"`
	Models          []string   `json:"models"`
}

func (b termsBody) terms(bad map[string]string) ShareTerms {
	t := ShareTerms{StartsAt: b.StartsAt, USDLimit: parseLimit(bad, b.USDLimit), RequestLimit: b.RequestLimit,
		MaxOutputTokens: b.MaxOutputTokens, Models: b.Models}
	if b.EndsAt == nil {
		bad["ends_at"] = "required"
	} else {
		t.EndsAt = *b.EndsAt
	}
	checkCount(bad, "request_limit", b.RequestLimit)
	checkCount(bad, "max_output_tokens", b.MaxOutputTokens)
	return t
}

type modelJSON struct {
	ID string `json:"id"`
}

func modelsOf(models []string) []modelJSON {
	out := make([]modelJSON, len(models))
	for i, m := range models {
		out[i] = modelJSON{m}
	}
	return out
}

type providerJSON struct {
	ID              string      `json:"id"`
	Kind            string      `json:"kind"`
	DisplayName     string      `json:"display_name"`
	BaseURL         string      `json:"base_url,omitempty"`
	Models          []modelJSON `json:"models"`
	Visibility      string      `json:"visibility"`
	VisibleGroupIDs []string    `json:"visible_group_ids,omitempty"`
	CredentialSet   bool        `json:"credential_set"`
	CreatedAt       time.Time   `json:"created_at"`
}

func providerOf(p Provider) providerJSON {
	return providerJSON{p.ID, p.Kind, p.DisplayName, p.BaseURL, modelsOf(p.Models), p.Visibility,
		p.VisibleGroupIDs, p.CredentialSet, p.CreatedAt.UTC()}
}

type providerRefJSON struct {
	ID          string `json:"id"`
	Kind        string `json:"kind"`
	DisplayName string `json:"display_name"`
}

type granteeJSON struct {
	Type        string `json:"type"`
	ID          string `json:"id"`
	DisplayName string `json:"display_name,omitempty"`
}

func granteeOf(g Grantee) granteeJSON { return granteeJSON{g.Type, g.ID, g.DisplayName} }

func userRefOf(u UserRef) api.UserRef {
	return api.UserRef{ID: u.ID, Handle: u.Handle, DisplayName: u.DisplayName}
}

// termsOf reuses the stored-terms shape, which is the contract's ShareTerms.
func termsOf(t ShareTerms) termsJSON {
	j := termsJSON{EndsAt: t.EndsAt.UTC(), RequestLimit: t.RequestLimit, MaxOutputTokens: t.MaxOutputTokens,
		Models: t.Models}
	if j.Models == nil {
		j.Models = []string{}
	}
	if t.StartsAt != nil {
		s := t.StartsAt.UTC()
		j.StartsAt = &s
	}
	if t.USDLimit != nil {
		m := api.MoneyOf(*t.USDLimit)
		j.USDLimit = &moneyJSON{m.Amount, m.Currency}
	}
	return j
}

type shareJSON struct {
	ID           string          `json:"id"`
	Provider     providerRefJSON `json:"provider"`
	Lender       api.UserRef     `json:"lender"`
	Grantee      granteeJSON     `json:"grantee"`
	Status       string          `json:"status"`
	ApprovalMode string          `json:"approval_mode"`
	Terms        termsJSON       `json:"terms"`
	Spent        api.Money       `json:"spent"`
	RequestsUsed int             `json:"requests_used"`
	CreatedAt    time.Time       `json:"created_at"`
}

func shareOf(sh Share) shareJSON {
	p := sh.Provider
	return shareJSON{sh.ID, providerRefJSON{p.ID, p.Kind, p.DisplayName}, userRefOf(sh.Lender), granteeOf(sh.Grantee),
		sh.Status, sh.ApprovalMode, termsOf(sh.Terms), api.MoneyOf(sh.Spent), sh.RequestsUsed, sh.CreatedAt.UTC()}
}

type borrowProviderJSON struct {
	ID          string      `json:"id"`
	Kind        string      `json:"kind"`
	DisplayName string      `json:"display_name"`
	Models      []modelJSON `json:"models"`
}

type borrowableJSON struct {
	Provider         borrowProviderJSON `json:"provider"`
	Owner            api.UserRef        `json:"owner"`
	Via              granteeJSON        `json:"via"`
	Usable           bool               `json:"usable"`
	Share            *shareJSON         `json:"share,omitempty"`
	Remaining        *api.Money         `json:"remaining,omitempty"`
	PendingRequestID string             `json:"pending_request_id,omitempty"`
}

func borrowableOf(b Borrowable) borrowableJSON {
	p := b.Provider
	out := borrowableJSON{
		Provider: borrowProviderJSON{p.ID, p.Kind, p.DisplayName, modelsOf(b.Models)},
		Owner:    userRefOf(b.Owner), Via: granteeOf(b.Via), Usable: b.Usable, PendingRequestID: b.PendingRequestID,
	}
	if b.Share != nil {
		sh := shareOf(*b.Share)
		out.Share = &sh
	}
	if b.Remaining != nil {
		m := api.MoneyOf(*b.Remaining)
		out.Remaining = &m
	}
	return out
}

type shareRequestJSON struct {
	ID           string      `json:"id"`
	ProviderID   string      `json:"provider_id"`
	Requester    api.UserRef `json:"requester"`
	Owner        api.UserRef `json:"owner"`
	Status       string      `json:"status"`
	Terms        termsJSON   `json:"terms"`
	CounterTerms *termsJSON  `json:"counter_terms,omitempty"`
	Message      string      `json:"message,omitempty"`
	ShareID      string      `json:"share_id,omitempty"`
	CreatedAt    time.Time   `json:"created_at"`
	UpdatedAt    time.Time   `json:"updated_at"`
}

func shareRequestOf(r ShareRequest) shareRequestJSON {
	out := shareRequestJSON{ID: r.ID, ProviderID: r.ProviderID, Requester: userRefOf(r.Requester),
		Owner: userRefOf(r.Owner), Status: r.Status, Terms: termsOf(r.Terms), Message: r.Message, ShareID: r.ShareID,
		CreatedAt: r.CreatedAt.UTC(), UpdatedAt: r.UpdatedAt.UTC()}
	if r.CounterTerms != nil {
		ct := termsOf(*r.CounterTerms)
		out.CounterTerms = &ct
	}
	return out
}

func writePage[S, J any](w http.ResponseWriter, p api.PageParams, rows []S, of func(S) J, cursor func(J) string) {
	out := make([]J, len(rows))
	for i, row := range rows {
		out[i] = of(row)
	}
	api.WriteJSON(w, http.StatusOK, api.NewPage(out, p.Limit, cursor))
}

func (h *handler) listProviders(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	list, err := h.svc.ListProviders(r.Context(), api.UserID(r.Context()), p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writePage(w, p, list, providerOf, func(j providerJSON) string { return j.ID })
}

func (h *handler) createProvider(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Kind            string   `json:"kind"`
		DisplayName     string   `json:"display_name"`
		BaseURL         string   `json:"base_url"`
		Credential      string   `json:"credential"`
		Models          []string `json:"models"`
		Visibility      string   `json:"visibility"`
		VisibleGroupIDs []string `json:"visible_group_ids"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	pr, err := h.svc.CreateProvider(r.Context(), api.UserID(r.Context()), ProviderCreate{
		Kind: b.Kind, DisplayName: b.DisplayName, BaseURL: b.BaseURL, Credential: b.Credential,
		Models: b.Models, Visibility: b.Visibility, VisibleGroupIDs: normIDs(b.VisibleGroupIDs),
	})
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusCreated, providerOf(pr))
}

func (h *handler) getProvider(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "providerId")
	if !ok {
		return
	}
	pr, err := h.svc.GetProvider(r.Context(), api.UserID(r.Context()), id)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, providerOf(pr))
}

func (h *handler) updateProvider(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "providerId")
	if !ok {
		return
	}
	var b struct {
		DisplayName     *string  `json:"display_name"`
		Credential      *string  `json:"credential"`
		Models          []string `json:"models"`
		Visibility      *string  `json:"visibility"`
		VisibleGroupIDs []string `json:"visible_group_ids"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	pr, err := h.svc.UpdateProvider(r.Context(), api.UserID(r.Context()), id, ProviderUpdate{
		DisplayName: b.DisplayName, Credential: b.Credential, Models: b.Models,
		Visibility: b.Visibility, VisibleGroupIDs: normIDs(b.VisibleGroupIDs),
	})
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, providerOf(pr))
}

func (h *handler) deleteProvider(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "providerId")
	if !ok {
		return
	}
	if err := h.svc.DeleteProvider(r.Context(), api.UserID(r.Context()), id); err != nil {
		writeError(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

func (h *handler) listShares(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	list, err := h.svc.ListShares(r.Context(), api.UserID(r.Context()), r.URL.Query().Get("status"), p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writePage(w, p, list, shareOf, func(j shareJSON) string { return j.ID })
}

func (h *handler) createShare(w http.ResponseWriter, r *http.Request) {
	var b struct {
		ProviderID string `json:"provider_id"`
		Grantee    struct {
			Type string `json:"type"`
			ID   string `json:"id"`
		} `json:"grantee"`
		ApprovalMode string `json:"approval_mode"`
		termsBody
	}
	if !api.Decode(w, r, &b) {
		return
	}
	bad := map[string]string{}
	if b.ProviderID == "" {
		bad["provider_id"] = "required"
	}
	terms := b.terms(bad)
	if len(bad) > 0 {
		api.Validation(w, bad)
		return
	}
	sh, err := h.svc.CreateShare(r.Context(), api.UserID(r.Context()), ShareCreate{
		ProviderID: normID(b.ProviderID), Grantee: Grantee{Type: b.Grantee.Type, ID: normID(b.Grantee.ID)},
		ApprovalMode: b.ApprovalMode, Terms: terms,
	})
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusCreated, shareOf(sh))
}

func (h *handler) getShare(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "shareId")
	if !ok {
		return
	}
	sh, err := h.svc.GetShare(r.Context(), api.UserID(r.Context()), id)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, shareOf(sh))
}

func (h *handler) updateShare(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "shareId")
	if !ok {
		return
	}
	var b struct {
		EndsAt          *time.Time          `json:"ends_at"`
		USDLimit        optional[api.Money] `json:"usd_limit"`
		RequestLimit    optional[int]       `json:"request_limit"`
		MaxOutputTokens optional[int]       `json:"max_output_tokens"`
		Models          []string            `json:"models"`
		ApprovalMode    *string             `json:"approval_mode"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	bad := map[string]string{}
	in := ShareUpdate{
		EndsAt:      b.EndsAt,
		SetUSDLimit: b.USDLimit.Set, USDLimit: parseLimit(bad, b.USDLimit.Value),
		SetRequestLimit: b.RequestLimit.Set, RequestLimit: b.RequestLimit.Value,
		SetMaxOutputTokens: b.MaxOutputTokens.Set, MaxOutputTokens: b.MaxOutputTokens.Value,
		Models: b.Models, ApprovalMode: b.ApprovalMode,
	}
	checkCount(bad, "request_limit", in.RequestLimit)
	checkCount(bad, "max_output_tokens", in.MaxOutputTokens)
	if len(bad) > 0 {
		api.Validation(w, bad)
		return
	}
	sh, err := h.svc.UpdateShare(r.Context(), api.UserID(r.Context()), id, in)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, shareOf(sh))
}

func (h *handler) changeShareState(w http.ResponseWriter, r *http.Request) {
	id, ok := api.ParseID(r.PathValue("shareId"))
	action := r.PathValue("action")
	if !ok || (action != ActionPause && action != ActionResume && action != ActionRevoke) {
		api.NotFound(w)
		return
	}
	sh, err := h.svc.ChangeShareState(r.Context(), api.UserID(r.Context()), id, action)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, shareOf(sh))
}

func (h *handler) borrow(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	group := normID(r.URL.Query().Get("group_id"))
	list, err := h.svc.Borrow(r.Context(), api.UserID(r.Context()), group, p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writePage(w, p, list, borrowableOf, func(j borrowableJSON) string { return j.Provider.ID })
}

func (h *handler) listShareRequests(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	list, err := h.svc.ListShareRequests(r.Context(), api.UserID(r.Context()), q.Get("direction"), q.Get("status"),
		p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	writePage(w, p, list, shareRequestOf, func(j shareRequestJSON) string { return j.ID })
}

func (h *handler) createShareRequest(w http.ResponseWriter, r *http.Request) {
	var b struct {
		ProviderID string     `json:"provider_id"`
		GroupID    string     `json:"group_id"`
		Terms      *termsBody `json:"terms"`
		Message    string     `json:"message"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	bad := map[string]string{}
	if b.ProviderID == "" {
		bad["provider_id"] = "required"
	}
	var terms ShareTerms
	if b.Terms == nil {
		bad["terms"] = "required"
	} else {
		terms = b.Terms.terms(bad)
	}
	if len(bad) > 0 {
		api.Validation(w, bad)
		return
	}
	req, err := h.svc.CreateShareRequest(r.Context(), api.UserID(r.Context()), ShareRequestCreate{
		ProviderID: normID(b.ProviderID), GroupID: normID(b.GroupID), Terms: terms, Message: b.Message,
	})
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusCreated, shareRequestOf(req))
}

func (h *handler) acceptShareRequest(w http.ResponseWriter, r *http.Request) {
	h.decideShareRequest(w, r, h.svc.AcceptShareRequest)
}

func (h *handler) declineShareRequest(w http.ResponseWriter, r *http.Request) {
	h.decideShareRequest(w, r, h.svc.DeclineShareRequest)
}

func (h *handler) decideShareRequest(w http.ResponseWriter, r *http.Request,
	decide func(ctx context.Context, userID, id string) (ShareRequest, error)) {
	id, ok := pathID(w, r, "requestId")
	if !ok {
		return
	}
	req, err := decide(r.Context(), api.UserID(r.Context()), id)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, shareRequestOf(req))
}

func (h *handler) counterShareRequest(w http.ResponseWriter, r *http.Request) {
	id, ok := pathID(w, r, "requestId")
	if !ok {
		return
	}
	var b termsBody
	if !api.Decode(w, r, &b) {
		return
	}
	bad := map[string]string{}
	terms := b.terms(bad)
	if len(bad) > 0 {
		api.Validation(w, bad)
		return
	}
	req, err := h.svc.CounterShareRequest(r.Context(), api.UserID(r.Context()), id, terms)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, shareRequestOf(req))
}
