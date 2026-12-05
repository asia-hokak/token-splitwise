package resource

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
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
		{Pattern: "POST /providers", Auth: api.Session, RateLimit: api.ProviderLimit, Handler: h.createProvider},
		{Pattern: "GET /providers/{providerId}", Auth: api.Session, Handler: h.getProvider},
		{Pattern: "PATCH /providers/{providerId}", Auth: api.Session, Handler: h.updateProvider},
		{Pattern: "DELETE /providers/{providerId}", Auth: api.Session, Handler: h.deleteProvider},
		{Pattern: "GET /shares", Auth: api.Session, Handler: h.listShares},
		{Pattern: "POST /shares", Auth: api.Session, Idempotent: true, RateLimit: api.ShareLimit, Handler: h.createShare},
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
	if errors.Is(err, errForbidden) {
		api.Error(w, http.StatusForbidden, "forbidden", "you can share only with friends and your groups")
		return
	}
	api.ServiceError(w, r, err, ErrNotFound, errConflict)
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

func (b termsBody) terms(bad map[string]string) shareTerms {
	t := shareTerms{StartsAt: b.StartsAt, USDLimit: parseLimit(bad, b.USDLimit), RequestLimit: b.RequestLimit,
		MaxOutputTokens: b.MaxOutputTokens, Models: b.Models}
	if b.EndsAt == nil {
		bad["ends_at"] = "required"
	} else {
		t.EndsAt = *b.EndsAt
	}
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
	ID                  string            `json:"id"`
	Kind                string            `json:"kind"`
	DisplayName         string            `json:"display_name"`
	BaseURL             string            `json:"base_url,omitempty"`
	Models              []modelJSON       `json:"models"`
	Visibility          string            `json:"visibility"`
	VisibleGroupIDs     []string          `json:"visible_group_ids,omitempty"`
	Subscription        bool              `json:"subscription"`
	CredentialSet       bool              `json:"credential_set"`
	CredentialType      string            `json:"credential_type"`
	CredentialExpiresAt *time.Time        `json:"credential_expires_at,omitempty"`
	WireAPIs            map[string]string `json:"wire_apis,omitempty"`
	CreatedAt           time.Time         `json:"created_at"`
}

func providerOf(p provider) providerJSON {
	return providerJSON{p.ID, p.Kind, p.DisplayName, p.BaseURL, modelsOf(p.Models), p.Visibility,
		p.VisibleGroupIDs, p.Subscription, p.CredentialSet, p.CredentialType, microseconds(p.CredentialExpiresAt),
		p.WireAPIs, p.CreatedAt.UTC()}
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

func granteeOf(g granteeRef) granteeJSON { return granteeJSON{g.Type, g.ID, g.DisplayName} }

// termsOf reuses the stored-terms shape, which is the contract's ShareTerms.
func termsOf(t shareTerms) termsJSON {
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
		j.USDLimit = &m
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

func shareOf(sh share) shareJSON {
	p := sh.Provider
	return shareJSON{sh.ID, providerRefJSON{p.ID, p.Kind, p.DisplayName}, sh.Lender, granteeOf(sh.Grantee),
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

// A usable item pages by its share id, any other by its provider id: see borrow's cursor condition.
func (b borrowableJSON) cursor() string {
	if b.Usable && b.Share != nil {
		return b.Share.ID
	}
	return b.Provider.ID
}

func borrowableOf(b borrowable) borrowableJSON {
	p := b.Provider
	out := borrowableJSON{
		Provider: borrowProviderJSON{p.ID, p.Kind, p.DisplayName, modelsOf(b.Models)},
		Owner:    b.Owner, Via: granteeOf(b.Via), Usable: b.Usable, PendingRequestID: b.PendingRequestID,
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
	Group        *groupJSON  `json:"group,omitempty"`
	ShareID      string      `json:"share_id,omitempty"`
	CreatedAt    time.Time   `json:"created_at"`
	UpdatedAt    time.Time   `json:"updated_at"`
}

type groupJSON struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

func shareRequestOf(r shareRequest) shareRequestJSON {
	out := shareRequestJSON{ID: r.ID, ProviderID: r.ProviderID, Requester: r.Requester,
		Owner: r.Owner, Status: r.Status, Terms: termsOf(r.Terms), Message: r.Message, ShareID: r.ShareID,
		CreatedAt: r.CreatedAt.UTC(), UpdatedAt: r.UpdatedAt.UTC()}
	if r.CounterTerms != nil {
		ct := termsOf(*r.CounterTerms)
		out.CounterTerms = &ct
	}
	if r.GroupID != "" {
		out.Group = &groupJSON{r.GroupID, r.GroupName}
	}
	return out
}

func (h *handler) listProviders(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	list, err := h.svc.listProviders(r.Context(), api.UserID(r.Context()), p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WritePage(w, p, list, providerOf, func(j providerJSON) string { return j.ID })
}

func (h *handler) createProvider(w http.ResponseWriter, r *http.Request) {
	var b struct {
		Kind                string            `json:"kind"`
		DisplayName         string            `json:"display_name"`
		BaseURL             string            `json:"base_url"`
		Credential          string            `json:"credential"`
		CredentialType      string            `json:"credential_type"`
		CredentialExpiresAt *time.Time        `json:"credential_expires_at"`
		CredentialAccountID *string           `json:"credential_account_id"`
		WireAPIs            map[string]string `json:"wire_apis"`
		Models              []string          `json:"models"`
		Visibility          string            `json:"visibility"`
		VisibleGroupIDs     []string          `json:"visible_group_ids"`
		Subscription        bool              `json:"subscription"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	pr, err := h.svc.createProvider(r.Context(), api.UserID(r.Context()), providerCreate{
		Kind: b.Kind, DisplayName: b.DisplayName, BaseURL: b.BaseURL, Credential: b.Credential,
		CredentialType: b.CredentialType, CredentialExpiresAt: b.CredentialExpiresAt,
		CredentialAccountID: b.CredentialAccountID, WireAPIs: b.WireAPIs,
		Models: b.Models, Visibility: b.Visibility, VisibleGroupIDs: normIDs(b.VisibleGroupIDs),
		Subscription: b.Subscription,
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
	pr, err := h.svc.getProvider(r.Context(), api.UserID(r.Context()), id)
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
		DisplayName         *string           `json:"display_name"`
		Credential          *string           `json:"credential"`
		CredentialExpiresAt *time.Time        `json:"credential_expires_at"`
		CredentialAccountID *string           `json:"credential_account_id"`
		WireAPIs            map[string]string `json:"wire_apis"`
		Models              []string          `json:"models"`
		Visibility          *string           `json:"visibility"`
		VisibleGroupIDs     []string          `json:"visible_group_ids"`
		Subscription        *bool             `json:"subscription"`
	}
	if !api.Decode(w, r, &b) {
		return
	}
	pr, err := h.svc.updateProvider(r.Context(), api.UserID(r.Context()), id, providerUpdate{
		DisplayName: b.DisplayName, Credential: b.Credential, CredentialExpiresAt: b.CredentialExpiresAt,
		CredentialAccountID: b.CredentialAccountID, WireAPIs: b.WireAPIs, Models: b.Models,
		Visibility: b.Visibility, VisibleGroupIDs: normIDs(b.VisibleGroupIDs), Subscription: b.Subscription,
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
	if err := h.svc.deleteProvider(r.Context(), api.UserID(r.Context()), id); err != nil {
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
	list, err := h.svc.listShares(r.Context(), api.UserID(r.Context()), r.URL.Query().Get("status"), p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WritePage(w, p, list, shareOf, func(j shareJSON) string { return j.ID })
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
	sh, err := h.svc.createShare(r.Context(), api.UserID(r.Context()), shareCreate{
		ProviderID: normID(b.ProviderID), Grantee: granteeRef{Type: b.Grantee.Type, ID: normID(b.Grantee.ID)},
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
	sh, err := h.svc.getShare(r.Context(), api.UserID(r.Context()), id)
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
	in := shareUpdate{
		EndsAt:      b.EndsAt,
		SetUSDLimit: b.USDLimit.Set, USDLimit: parseLimit(bad, b.USDLimit.Value),
		SetRequestLimit: b.RequestLimit.Set, RequestLimit: b.RequestLimit.Value,
		SetMaxOutputTokens: b.MaxOutputTokens.Set, MaxOutputTokens: b.MaxOutputTokens.Value,
		Models: b.Models, ApprovalMode: b.ApprovalMode,
	}
	if len(bad) > 0 {
		api.Validation(w, bad)
		return
	}
	sh, err := h.svc.updateShare(r.Context(), api.UserID(r.Context()), id, in)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, shareOf(sh))
}

func (h *handler) changeShareState(w http.ResponseWriter, r *http.Request) {
	id, ok := api.ParseID(r.PathValue("shareId"))
	action := r.PathValue("action")
	if !ok || (action != actionPause && action != actionResume && action != actionRevoke) {
		api.NotFound(w)
		return
	}
	sh, err := h.svc.changeShareState(r.Context(), api.UserID(r.Context()), id, action)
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
	list, err := h.svc.borrow(r.Context(), api.UserID(r.Context()), group, p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WritePage(w, p, list, borrowableOf, borrowableJSON.cursor)
}

func (h *handler) listShareRequests(w http.ResponseWriter, r *http.Request) {
	p, ok := api.ParsePage(w, r)
	if !ok {
		return
	}
	q := r.URL.Query()
	list, err := h.svc.listShareRequests(r.Context(), api.UserID(r.Context()), q.Get("direction"), q.Get("status"),
		p.Limit, p.Cursor)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WritePage(w, p, list, shareRequestOf, func(j shareRequestJSON) string { return j.ID })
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
	var terms shareTerms
	if b.Terms == nil {
		bad["terms"] = "required"
	} else {
		terms = b.Terms.terms(bad)
	}
	if len(bad) > 0 {
		api.Validation(w, bad)
		return
	}
	req, err := h.svc.createShareRequest(r.Context(), api.UserID(r.Context()), shareRequestCreate{
		ProviderID: normID(b.ProviderID), GroupID: normID(b.GroupID), Terms: terms, Message: b.Message,
	})
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusCreated, shareRequestOf(req))
}

func (h *handler) acceptShareRequest(w http.ResponseWriter, r *http.Request) {
	h.decideShareRequest(w, r, h.svc.acceptShareRequest)
}

func (h *handler) declineShareRequest(w http.ResponseWriter, r *http.Request) {
	h.decideShareRequest(w, r, h.svc.declineShareRequest)
}

func (h *handler) decideShareRequest(w http.ResponseWriter, r *http.Request,
	decide func(ctx context.Context, userID, id string) (shareRequest, error)) {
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
	req, err := h.svc.counterShareRequest(r.Context(), api.UserID(r.Context()), id, terms)
	if err != nil {
		writeError(w, r, err)
		return
	}
	api.WriteJSON(w, http.StatusOK, shareRequestOf(req))
}
