package proxy

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/resource"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

const (
	modelPriced       = "gw-priced"
	modelInconsistent = "gw-inconsistent"
	modelStall        = "gw-stall"
	modelHold         = "gw-hold"
	modelFail         = "gw-fail"
	modelLimited      = "gw-limited"
	modelLimitedBare  = "gw-limited-bare"
	modelSlowHeaders  = "gw-slow-headers"
	modelSilentBody   = "gw-silent-body"
	modelPing         = "gw-ping"
	modelRejected     = "gw-rejected"
	modelRejectedOdd  = "gw-rejected-odd"
	modelRejectedText = "gw-rejected-text"
	modelRejectedLate = "gw-rejected-late"
	modelKnown        = "claude-opus-5-5"
	upstreamSecret    = "upstream-internal-detail"
)

// mockOpenAI answers like an OpenAI-compatible upstream; the model picks the scenario.
// Stalled streams report on stalled and hold until the client disconnects; held streams
// report on stalled too, then finish once release is closed.
func mockOpenAI(stalled chan<- struct{}, release <-chan struct{}) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+fakeCredential {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		raw, _ := io.ReadAll(r.Body)
		req, err := parseChatRequest(raw)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var opts struct {
			IncludeUsage bool `json:"include_usage"`
		}
		_ = json.Unmarshal(req.Fields["stream_options"], &opts)
		usage := `{"prompt_tokens":1000,"completion_tokens":500,"prompt_tokens_details":{"cached_tokens":200},"completion_tokens_details":{"reasoning_tokens":100}}`
		switch req.Model {
		case modelFail:
			w.WriteHeader(http.StatusInternalServerError)
			fmt.Fprintf(w, `{"error":{"message":%q}}`, upstreamSecret)
			return
		case modelRejected:
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprintf(w, `{"error":{"code":"invalid_api_key","type":"invalid_request_error","message":"Incorrect key %s"}}`, fakeCredential)
			return
		case modelRejectedOdd:
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprintf(w, `{"error":{"code":"Key %s","type":"invalid_request_error","message":"m"}}`, fakeCredential)
			return
		case modelRejectedText:
			w.WriteHeader(http.StatusBadGateway)
			fmt.Fprintf(w, `<html>invalid_api_key %s</html>`, fakeCredential)
			return
		case modelRejectedLate:
			w.WriteHeader(http.StatusBadRequest)
			fmt.Fprintf(w, `{"pad":%q,"error":{"code":"invalid_api_key","type":"invalid_request_error"}}`, strings.Repeat("x", 8<<10))
			return
		case modelLimited, modelLimitedBare:
			if req.Model == modelLimited {
				w.Header().Set("Retry-After", "7200")
			}
			w.WriteHeader(http.StatusTooManyRequests)
			return
		case modelSlowHeaders:
			<-r.Context().Done()
			return
		case modelSilentBody:
			w.WriteHeader(http.StatusOK)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			return
		case modelPing:
			// Keep-alive comments reset the idle timer forever.
			writeSSE(w, "", `{"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"}}]}`)
			for {
				select {
				case <-r.Context().Done():
					return
				case <-time.After(20 * time.Millisecond):
				}
				fmt.Fprint(w, ": ping\n\n")
				w.(http.Flusher).Flush()
			}
		case modelInconsistent:
			usage = `{"prompt_tokens":5,"completion_tokens":5,"prompt_tokens_details":{"cached_tokens":9}}`
		}
		if !req.Stream {
			fmt.Fprintf(w, `{"id":"c1","object":"chat.completion","model":%q,"choices":[{"index":0,"message":{"role":"assistant","content":"hi"},"finish_reason":"stop"}],"usage":%s}`, req.Model, usage)
			return
		}
		if req.Model == modelStall {
			// Some compatible servers send a running usage total in every chunk.
			for i := range 3 {
				writeSSE(w, "", fmt.Sprintf(`{"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"}}],"usage":{"prompt_tokens":10,"completion_tokens":%d}}`, i+1))
			}
			stalled <- struct{}{}
			<-r.Context().Done()
			return
		}
		writeSSE(w, "", `{"id":"c1","object":"chat.completion.chunk","choices":[{"index":0,"delta":{"content":"hi"}}]}`)
		if req.Model == modelHold {
			stalled <- struct{}{}
			select {
			case <-release:
			case <-r.Context().Done():
				return
			}
		}
		if opts.IncludeUsage {
			writeSSE(w, "", `{"id":"c1","object":"chat.completion.chunk","choices":[],"usage":`+usage+`}`)
		}
		writeSSE(w, "", "[DONE]")
	}
}

// mockAnthropicStall streams message_start (input and one output token), three text
// deltas, then stalls before the message_delta that carries the final usage.
func mockAnthropicStall(stalled chan<- struct{}) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("x-api-key") != fakeCredential {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		writeSSE(w, "message_start", `{"type":"message_start","message":{"id":"msg_1","usage":{"input_tokens":10,"output_tokens":1}}}`)
		writeSSE(w, "content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`)
		for range 3 {
			writeSSE(w, "content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}`)
		}
		stalled <- struct{}{}
		<-r.Context().Done()
	}
}

type settleCall struct {
	reserved int64
	cost     *accounting.Money
}

type gateway struct {
	t                                   *testing.T
	ctx                                 context.Context
	pool                                *pgxpool.Pool
	h                                   *handler
	lender, borrower, provider, shareID string
	// member is a second borrower, used once the share is a group share.
	member           string
	stalled, release chan struct{}

	mu       sync.Mutex
	admitErr error
	settles  []settleCall
	releases int
}

// newGateway seeds a lender, a borrower, an openai_compatible provider and an active
// USD-capped share on real Postgres. Admit and Release are stand-ins that keep
// shares.reserved_nano the way resource does.
func newGateway(t *testing.T) *gateway {
	t.Helper()
	pool := storagetest.NewDB(t)
	g := &gateway{t: t, ctx: context.Background(), pool: pool, stalled: make(chan struct{}, 1), release: make(chan struct{})}
	upstream := httptest.NewServer(mockOpenAI(g.stalled, g.release))
	t.Cleanup(upstream.Close)

	g.lender = g.id(`INSERT INTO users (handle, display_name, password_hash) VALUES ('lender', 'L', 'x') RETURNING id`)
	g.borrower = g.id(`INSERT INTO users (handle, display_name, password_hash) VALUES ('borrower', 'B', 'x') RETURNING id`)
	g.member = g.id(`INSERT INTO users (handle, display_name, password_hash) VALUES ('member', 'M', 'x') RETURNING id`)
	g.provider = g.id(`INSERT INTO providers (owner_id, kind, display_name, base_url, credential_ciphertext,
			credential_nonce, credential_key_version)
		VALUES ($1, 'openai_compatible', 'p', 'https://llm.example.test/v1', '\x01', '\x01', 1) RETURNING id`, g.lender)
	g.shareID = g.id(`INSERT INTO shares (provider_id, lender_id, grantee_user_id, approval_mode, status, ends_at, usd_limit_nano)
		VALUES ($1, $2, $3, 'auto', 'active', now() + interval '1 day', 1000000000) RETURNING id`, g.provider, g.lender, g.borrower)

	var cards []accounting.RateCard
	priced := map[string][]string{
		kindOpenAICompatible: {modelPriced, modelInconsistent, modelStall, modelHold, modelFail, modelLimited, modelLimitedBare, modelSlowHeaders, modelSilentBody, modelPing, modelRejected, modelRejectedOdd, modelRejectedText, modelRejectedLate},
		kindAnthropic:        {modelPriced, modelStall},
		kindGitHubCopilot:    {modelPriced},
		kindChatGPTCodex:     {modelPriced},
	}
	for kind, models := range priced {
		for _, m := range models {
			cards = append(cards, accounting.RateCard{
				ProviderKind: kind, Model: m, Source: "synthetic", Version: "v1",
				EffectiveFrom: time.Date(2000, 1, 1, 0, 0, 0, 0, time.UTC),
				RatesPerMillion: map[accounting.Category]int64{
					accounting.CategoryInput: 1_000_000_000, accounting.CategoryOutput: 2_000_000_000,
					accounting.CategoryCacheRead: 500_000_000, accounting.CategoryReasoning: 2_000_000_000,
				},
			})
		}
	}
	if err := ledger.LoadRateCards(g.ctx, pool, cards); err != nil {
		t.Fatalf("load rate cards: %v", err)
	}

	sealer, err := resource.NewSealer(bytes.Repeat([]byte{0x42}, 32))
	if err != nil {
		t.Fatal(err)
	}
	resources := resource.New(pool, sealer, resource.NewGuard(nil))
	g.h = newHandler(Deps{
		Pool:          pool,
		Resources:     &fakeResources{g: g, baseURL: upstream.URL, kind: kindOpenAICompatible},
		Settle:        g.settle,
		StoppedGrants: resources.StoppedGrants,
		Usage:         ledger.New(pool),
		RateCard: func(ctx context.Context, q storage.Querier, kind, model string, at time.Time) (*accounting.RateCard, error) {
			card, _, err := ledger.LookupRateCard(ctx, q, kind, model, at)
			return card, err
		},
		Dial:          (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		WatchdogEvery: 20 * time.Millisecond,
		HeaderTimeout: DefaultHeaderTimeout,
		IdleTimeout:   DefaultIdleTimeout,
		MaxDuration:   DefaultMaxDuration,
	})
	return g
}

func (g *gateway) id(sql string, args ...any) string {
	g.t.Helper()
	var id string
	if err := g.pool.QueryRow(g.ctx, sql, args...).Scan(&id); err != nil {
		g.t.Fatalf("%s: %v", sql, err)
	}
	return id
}

func (g *gateway) exec(sql string, args ...any) {
	g.t.Helper()
	if _, err := g.pool.Exec(g.ctx, sql, args...); err != nil {
		g.t.Fatalf("%s: %v", sql, err)
	}
}

func (g *gateway) settle(ctx context.Context, tx pgx.Tx, shareID string, reserved int64, cost *accounting.Money) (bool, error) {
	g.mu.Lock()
	g.settles = append(g.settles, settleCall{reserved, cost})
	g.mu.Unlock()
	return resource.Settle(ctx, tx, shareID, reserved, cost)
}

type fakeResources struct {
	g       *gateway
	baseURL string
	kind    string
	wire    string
	// Guarded by g.mu.
	problems   []credentialProblem
	problemErr error
	onAdmit    func()
}

type credentialProblem struct {
	providerID string
	nonce      string
	expired    bool
	ctxErr     error
}

const fakeNonce = "synthetic-nonce"

func (f *fakeResources) CredentialProblem(ctx context.Context, providerID string, credentialNonce []byte, expired bool) error {
	f.g.mu.Lock()
	defer f.g.mu.Unlock()
	f.problems = append(f.problems, credentialProblem{providerID, string(credentialNonce), expired, ctx.Err()})
	return f.problemErr
}

func (f *fakeResources) Admit(ctx context.Context, userID, id, model string, req resource.AdmitRequest) (resource.Admission, error) {
	g := f.g
	g.mu.Lock()
	err, onAdmit := g.admitErr, f.onAdmit
	g.mu.Unlock()
	if onAdmit != nil {
		onAdmit()
	}
	if errors.Is(err, resource.ErrCredentialExpired) {
		return resource.Admission{ProviderID: g.provider, CredentialNonce: []byte(fakeNonce)}, err
	}
	if err != nil {
		return resource.Admission{}, err
	}
	a := resource.Admission{ProviderID: g.provider, ProviderKind: f.kind, BaseURL: f.baseURL,
		LenderID: g.lender, Credential: []byte(fakeCredential), CredentialNonce: []byte(fakeNonce), MaxOutputTokens: 16, WireAPI: f.wire}
	if f.kind == kindChatGPTCodex {
		a.AccountID = []byte(fakeAccountID)
	}
	if err := g.pool.QueryRow(ctx, `SELECT subscription FROM providers WHERE id = $1`, g.provider).Scan(&a.Subscription); err != nil {
		return resource.Admission{}, err
	}
	switch {
	case id == g.shareID && (userID == g.borrower || userID == g.member):
		reserve, priced := req.Estimate(ctx, g.pool, f.kind, a.MaxOutputTokens)
		if !priced {
			return resource.Admission{}, resource.ErrPricingUnavailable
		}
		a.ShareID, a.ReservedNano = g.shareID, reserve.Nanos()
		// The same USD check resource makes under the share row lock.
		tag, err := g.pool.Exec(ctx, `UPDATE shares SET reserved_nano = reserved_nano + $2, requests_used = requests_used + 1
			WHERE id = $1 AND status = 'active' AND (usd_limit_nano IS NULL OR spent_nano + reserved_nano + $2 <= usd_limit_nano)`,
			g.shareID, a.ReservedNano)
		if err == nil && tag.RowsAffected() == 0 {
			err = resource.ErrLimitExhausted
		}
		return a, err
	case id == g.provider && userID == g.lender:
		return a, nil
	}
	return resource.Admission{}, resource.ErrNotFound
}

func (f *fakeResources) Release(ctx context.Context, shareID string, reserved int64) error {
	f.g.mu.Lock()
	f.g.releases++
	f.g.mu.Unlock()
	_, err := f.g.pool.Exec(ctx, `UPDATE shares SET reserved_nano = GREATEST(reserved_nano - $2, 0) WHERE id = $1`, shareID, reserved)
	return err
}

const uncappedShareID = "0190f1c2-0000-7000-8000-0000000000aa"

func (f *fakeResources) UsableModels(_ context.Context, userID string) ([]resource.UsableModel, error) {
	switch userID {
	case f.g.borrower:
		limit, err := accounting.ParseUSD("12.5")
		if err != nil {
			return nil, err
		}
		end := time.Date(2030, 1, 2, 3, 4, 5, 0, time.FixedZone("UTC+8", 8*3600))
		return []resource.UsableModel{{ID: f.g.shareID + "/" + modelPriced, ShareID: f.g.shareID, ProviderID: f.g.provider,
			ProviderKind: f.kind, Model: modelPriced, OwnedBy: "lender", ProviderDisplayName: "p", EndsAt: &end, USDLimit: &limit},
			{ID: uncappedShareID + "/" + modelPriced, ShareID: uncappedShareID, ProviderID: f.g.provider,
				ProviderKind: f.kind, Model: modelPriced, OwnedBy: "lender", ProviderDisplayName: "p", EndsAt: &end}}, nil
	case f.g.lender:
		return []resource.UsableModel{{ID: f.g.provider + "/" + modelPriced, ProviderID: f.g.provider, ProviderKind: f.kind,
			Model: modelPriced, OwnedBy: "lender", ProviderDisplayName: "p", Own: true},
			{ID: f.g.provider + "/" + modelKnown, ProviderID: f.g.provider, ProviderKind: kindAnthropic,
				Model: modelKnown, OwnedBy: "lender", ProviderDisplayName: "p", Own: true}}, nil
	}
	return nil, nil
}

func (g *gateway) route(pattern string) http.HandlerFunc {
	for _, rt := range g.h.routes() {
		if rt.Pattern == pattern {
			if rt.Auth != api.ProxyKey || rt.RateLimit != api.ProxyLimit {
				g.t.Fatalf("%s is not a rate-limited proxy-key route", pattern)
			}
			return rt.Handler
		}
	}
	g.t.Fatalf("no route %s", pattern)
	return nil
}

func (g *gateway) chatAs(ctx context.Context, userID, body string) *httptest.ResponseRecorder {
	r := httptest.NewRequestWithContext(api.WithPrincipal(ctx, userID, ""), http.MethodPost, "/v1/chat/completions", strings.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	g.route("POST /v1/chat/completions")(rec, r)
	return rec
}

func (g *gateway) chat(target, model string, stream bool) *httptest.ResponseRecorder {
	return g.chatAs(g.ctx, g.borrower, fmt.Sprintf(`{"model":%q,"stream":%v,"messages":[{"role":"user","content":"hi"}]}`, target+"/"+model, stream))
}

type event struct {
	outcome, resolution, model string
	share                      *string
	own, subscription          bool
	input, output              *int64
	cost                       *int64
}

func (g *gateway) events() []event {
	g.t.Helper()
	rows, err := g.pool.Query(g.ctx, `SELECT outcome, resolution, model, share_id::text, own_resource, subscription_equivalent,
		input_tokens, output_tokens, cost_nano FROM usage_events ORDER BY occurred_at`)
	if err != nil {
		g.t.Fatal(err)
	}
	evs, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (event, error) {
		var e event
		return e, r.Scan(&e.outcome, &e.resolution, &e.model, &e.share, &e.own, &e.subscription, &e.input, &e.output, &e.cost)
	})
	if err != nil {
		g.t.Fatal(err)
	}
	return evs
}

func (g *gateway) spentReserved() (spent, reserved int64) {
	g.t.Helper()
	if err := g.pool.QueryRow(g.ctx, `SELECT spent_nano, reserved_nano FROM shares WHERE id = $1`, g.shareID).Scan(&spent, &reserved); err != nil {
		g.t.Fatal(err)
	}
	return spent, reserved
}

func (g *gateway) ledgerRows() int {
	var n int
	if err := g.pool.QueryRow(g.ctx, `SELECT count(*) FROM ledger_entries`).Scan(&n); err != nil {
		g.t.Fatal(err)
	}
	return n
}

// 800 input + 200 cache reads + 400 output + 100 reasoning at the synthetic rates.
const pricedCostNano = 1_900_000

func TestGatewayBorrowedRequestRecordsAndSettles(t *testing.T) {
	for _, stream := range []bool{false, true} {
		t.Run(fmt.Sprintf("stream=%v", stream), func(t *testing.T) {
			g := newGateway(t)
			rec := g.chat(g.shareID, modelPriced, stream)
			if rec.Code != http.StatusOK || strings.Contains(rec.Body.String(), fakeCredential) {
				t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
			}
			evs := g.events()
			if len(evs) != 1 {
				t.Fatalf("usage events = %d, want 1", len(evs))
			}
			e := evs[0]
			if e.outcome != outcomeCompleted || e.resolution != "resolved" || e.model != modelPriced || e.cost == nil || *e.cost != pricedCostNano ||
				e.share == nil || *e.share != g.shareID || e.own {
				t.Fatalf("event = %+v", e)
			}
			if spent, reserved := g.spentReserved(); spent != pricedCostNano || reserved != 0 {
				t.Fatalf("share spent %d reserved %d; want %d and 0", spent, reserved, pricedCostNano)
			}
			if g.ledgerRows() != 1 {
				t.Fatalf("ledger rows = %d, want 1", g.ledgerRows())
			}
		})
	}
}

// A replay is a retried booking whose first commit's ack was lost: that commit already
// settled the reservation, so the replay must not release it again, or another request's.
func TestGatewayReplayedRequestIDIsNotDoubleCounted(t *testing.T) {
	g := newGateway(t)
	g.exec(`UPDATE shares SET reserved_nano = 200 WHERE id = $1`, g.shareID)
	in := ledger.UsageInput{
		RequestID: "req_replayed", OccurredAt: time.Now(), ShareID: g.shareID, ProviderID: g.provider,
		ProviderKind: kindOpenAICompatible, Model: modelPriced, BorrowerID: g.borrower, LenderID: g.lender,
		Usage: &accounting.TokenUsage{Input: 1000}, Outcome: outcomeCompleted,
	}
	for range 2 {
		if _, err := g.h.book(g.ctx, in, 100); err != nil {
			t.Fatalf("book: %v", err)
		}
	}
	if len(g.events()) != 1 || g.ledgerRows() != 1 {
		t.Fatalf("events %d ledger rows %d; want 1 and 1", len(g.events()), g.ledgerRows())
	}
	if spent, reserved := g.spentReserved(); spent != 1_000_000 || reserved != 100 || len(g.settles) != 1 {
		t.Fatalf("spent %d reserved %d settles %d; want 1000000, the other 100 still reserved, and one settle", spent, reserved, len(g.settles))
	}
}

// A stream the watchdog stops ends with the code admission would give for the same reason.
func TestGatewayStoppedShareEndsStreamWithAdmissionCode(t *testing.T) {
	for _, tc := range []struct{ name, stop, code string }{
		{"revoked", `UPDATE shares SET status = 'revoked' WHERE id = $1`, "share_revoked"},
		{"provider deleted", `UPDATE providers SET deleted_at = now() WHERE id = (SELECT provider_id FROM shares WHERE id = $1)`, "share_revoked"},
		{"expired", `UPDATE shares SET status = 'expired' WHERE id = $1`, "share_expired"},
		{"past ends_at", `UPDATE shares SET starts_at = now() - interval '1 hour', ends_at = now() WHERE id = $1`, "share_expired"},
		{"USD cap spent", `UPDATE shares SET spent_nano = usd_limit_nano WHERE id = $1`, "limit_exhausted"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGateway(t)
			ctx, stop := context.WithCancel(g.ctx)
			defer stop()
			go g.h.runWatchdog(ctx)

			done := make(chan *httptest.ResponseRecorder)
			go func() { done <- g.chat(g.shareID, modelStall, true) }()
			select {
			case <-g.stalled:
			case <-time.After(5 * time.Second):
				t.Fatal("stream never reached the upstream")
			}
			g.exec(tc.stop, g.shareID)

			var rec *httptest.ResponseRecorder
			select {
			case rec = <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("stopped share's stream was not cancelled")
			}
			assertStopEnd(t, rec.Body.String(), tc.code)
			evs := g.events()
			if len(evs) != 1 || evs[0].outcome != outcomeCancelled || evs[0].resolution != "unresolved_usage" || evs[0].input != nil {
				t.Fatalf("events = %+v, want one cancelled unresolved_usage event", evs)
			}
			if _, reserved := g.spentReserved(); reserved != 0 {
				t.Fatalf("reserved = %d after cancellation, want 0", reserved)
			}
		})
	}
}

var stopMessages = map[string]string{
	"share_revoked":   "The request was stopped: this share was revoked. Pick another model, or ask for access again with /borrow.",
	"share_expired":   "The request was stopped: this share has expired. Pick another model, or ask for access again with /borrow.",
	"limit_exhausted": "The request was stopped: this share's limit is used up. Pick another model, or ask the lender to raise the limit.",
}

func assertStopEnd(t *testing.T, body, code string) {
	t.Helper()
	assertGenericErrorEnd(t, body, code)
	want := stopMessages[code]
	events := clientEvents(t, body)
	if e, _ := decode(t, events[len(events)-1])["error"].(map[string]any); e["message"] != want {
		t.Fatalf("stop event = %v, want message %q", e, want)
	}
}

// A stopped non-streaming request answers with the same code, never a retryable upstream_error.
func TestGatewayStoppedNonStreamGetsAdmissionCode(t *testing.T) {
	for _, tc := range []struct {
		name, stop, code string
		status           int
	}{
		{"revoked", `UPDATE shares SET status = 'revoked' WHERE id = $1`, "share_revoked", http.StatusForbidden},
		{"expired", `UPDATE shares SET status = 'expired' WHERE id = $1`, "share_expired", http.StatusForbidden},
		{"USD cap spent", `UPDATE shares SET spent_nano = usd_limit_nano WHERE id = $1`, "limit_exhausted", http.StatusPaymentRequired},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGateway(t)
			reached := make(chan struct{}, 1)
			upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, _ = io.ReadAll(r.Body)
				reached <- struct{}{}
				<-r.Context().Done()
			}))
			t.Cleanup(upstream.Close)
			g.h.d.Resources.(*fakeResources).baseURL = upstream.URL
			ctx, stop := context.WithCancel(g.ctx)
			defer stop()
			go g.h.runWatchdog(ctx)

			done := make(chan *httptest.ResponseRecorder, 1)
			go func() { done <- g.chat(g.shareID, modelPriced, false) }()
			select {
			case <-reached:
			case <-time.After(5 * time.Second):
				t.Fatal("request never reached the upstream")
			}
			g.exec(tc.stop, g.shareID)

			var rec *httptest.ResponseRecorder
			select {
			case rec = <-done:
			case <-time.After(2 * time.Second):
				t.Fatal("stopped share's request was not cancelled")
			}
			if rec.Code != tc.status || decodeErrorCode(t, rec) != tc.code || !strings.Contains(rec.Body.String(), stopMessages[tc.code]) {
				t.Fatalf("status %d body %s; want %d %s", rec.Code, rec.Body.String(), tc.status, tc.code)
			}
		})
	}
}

// toGroup makes the share a group share for the borrower and member and starts the watchdog.
func (g *gateway) toGroup() (groupID string) {
	g.t.Helper()
	groupID = g.id(`INSERT INTO groups (name) VALUES ('g') RETURNING id`)
	g.exec(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'owner'), ($1, $3, 'member'), ($1, $4, 'member')`,
		groupID, g.lender, g.borrower, g.member)
	g.exec(`UPDATE shares SET grantee_user_id = NULL, grantee_group_id = $2 WHERE id = $1`, g.shareID, groupID)
	ctx, stop := context.WithCancel(g.ctx)
	g.t.Cleanup(stop)
	go g.h.runWatchdog(ctx)
	return groupID
}

func (g *gateway) heldStream(userID string) <-chan *httptest.ResponseRecorder {
	g.t.Helper()
	// Ended at cleanup so that a failed test does not leave upstream.Close waiting on it.
	ctx, disconnect := context.WithCancel(g.ctx)
	g.t.Cleanup(disconnect)
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- g.chatAs(ctx, userID, fmt.Sprintf(`{"model":%q,"stream":true,"messages":[{"role":"user","content":"hi"}]}`, g.shareID+"/"+modelHold))
	}()
	select {
	case <-g.stalled:
	case <-time.After(5 * time.Second):
		g.t.Fatal("stream never reached the upstream")
	}
	return done
}

func TestGatewayRemovedMemberStreamEndsOthersContinue(t *testing.T) {
	g := newGateway(t)
	group := g.toGroup()
	removed, kept := g.heldStream(g.borrower), g.heldStream(g.member)

	g.exec(`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, group, g.borrower)
	select {
	case rec := <-removed:
		assertStopEnd(t, rec.Body.String(), "share_revoked")
	case <-time.After(2 * time.Second):
		t.Fatal("removed member's stream was not cancelled")
	}
	select {
	case rec := <-kept:
		t.Fatalf("remaining member's stream ended: %q", rec.Body.String())
	case <-time.After(5 * g.h.d.WatchdogEvery):
	}
	close(g.release)
	if rec := <-kept; !strings.Contains(rec.Body.String(), "[DONE]") || strings.Contains(rec.Body.String(), `"error"`) {
		t.Fatalf("remaining member's stream did not complete: %q", rec.Body.String())
	}

	rows, err := g.pool.Query(g.ctx, `SELECT borrower_id::text, outcome, resolution FROM usage_events`)
	if err != nil {
		t.Fatal(err)
	}
	outcomes, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (string, error) {
		var borrower, outcome, resolution string
		err := r.Scan(&borrower, &outcome, &resolution)
		return borrower + " " + outcome + " " + resolution, err
	})
	if err != nil {
		t.Fatal(err)
	}
	slices.Sort(outcomes)
	want := []string{g.borrower + " cancelled unresolved_usage", g.member + " completed resolved"}
	slices.Sort(want)
	if !slices.Equal(outcomes, want) {
		t.Fatalf("events = %v, want %v", outcomes, want)
	}
	var held int64
	for _, c := range g.settles {
		if c.cost.Nanos() != pricedCostNano {
			held = c.reserved
		}
	}
	if spent, reserved := g.spentReserved(); held <= 0 || spent != held+pricedCostNano || reserved != 0 {
		t.Fatalf("spent %d reserved %d; want the removed member's reservation %d held plus the other's cost", spent, reserved, held)
	}
}

func TestGatewayRevokedGroupShareCancelsEveryMember(t *testing.T) {
	g := newGateway(t)
	g.toGroup()
	streams := []<-chan *httptest.ResponseRecorder{g.heldStream(g.borrower), g.heldStream(g.member)}
	g.exec(`UPDATE shares SET status = 'revoked' WHERE id = $1`, g.shareID)
	for _, done := range streams {
		select {
		case rec := <-done:
			assertStopEnd(t, rec.Body.String(), "share_revoked")
		case <-time.After(2 * time.Second):
			t.Fatal("revoked share's stream was not cancelled")
		}
	}
}

func TestGatewaySpentCapCancelsInFlightWithoutWatchdog(t *testing.T) {
	g := newGateway(t)
	done := make(chan *httptest.ResponseRecorder)
	go func() { done <- g.chat(g.shareID, modelStall, true) }()
	select {
	case <-g.stalled:
	case <-time.After(5 * time.Second):
		t.Fatal("stream never reached the upstream")
	}
	// Room for the second reservation, but not for its 1.9M-nano actual cost.
	g.exec(`UPDATE shares SET usd_limit_nano = reserved_nano + 200000 WHERE id = $1`, g.shareID)
	if rec := g.chat(g.shareID, modelPriced, false); rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	select {
	case rec := <-done:
		assertStopEnd(t, rec.Body.String(), "limit_exhausted")
	case <-time.After(2 * time.Second):
		t.Fatal("settling past the USD cap did not cancel the in-flight stream")
	}
}

// The borrower drops the connection after a few deltas, before the final usage: the event
// is unresolved, never priced from partial counts, and the whole reservation stays spent.
func TestGatewayInterruptedStreamHoldsTheCap(t *testing.T) {
	for _, kind := range []string{kindOpenAICompatible, kindAnthropic} {
		t.Run(kind, func(t *testing.T) {
			g := newGateway(t)
			if kind == kindAnthropic {
				srv := httptest.NewServer(mockAnthropicStall(g.stalled))
				t.Cleanup(srv.Close)
				fr := g.h.d.Resources.(*fakeResources)
				fr.kind, fr.baseURL = kind, srv.URL
			}
			ctx, disconnect := context.WithCancel(g.ctx)
			done := make(chan *httptest.ResponseRecorder)
			go func() {
				done <- g.chatAs(ctx, g.borrower, fmt.Sprintf(`{"model":%q,"stream":true,"messages":[{"role":"user","content":"hi"}]}`, g.shareID+"/"+modelStall))
			}()
			select {
			case <-g.stalled:
			case <-time.After(5 * time.Second):
				t.Fatal("stream never reached the upstream")
			}
			disconnect()
			select {
			case <-done:
			case <-time.After(5 * time.Second):
				t.Fatal("request did not end after the client disconnected")
			}

			evs := g.events()
			if len(evs) != 1 || evs[0].outcome != outcomeCancelled || evs[0].resolution != "unresolved_usage" ||
				evs[0].input != nil || evs[0].output != nil || evs[0].cost != nil {
				t.Fatalf("events = %+v, want one cancelled unresolved_usage event without tokens or cost", evs)
			}
			held := g.settles[0].reserved
			if spent, reserved := g.spentReserved(); held <= 0 || spent != held || reserved != 0 {
				t.Fatalf("spent %d reserved %d; want the whole reservation %d spent and none reserved", spent, reserved, held)
			}
			if g.ledgerRows() != 0 {
				t.Fatalf("ledger rows = %d, want none for an unresolved event", g.ledgerRows())
			}

			g.exec(`UPDATE shares SET usd_limit_nano = spent_nano + 1 WHERE id = $1`, g.shareID)
			rec := g.chat(g.shareID, modelPriced, false)
			if rec.Code != http.StatusPaymentRequired || decodeErrorCode(t, rec) != "limit_exhausted" {
				t.Fatalf("next request: %d %s; want 402 limit_exhausted", rec.Code, rec.Body.String())
			}
		})
	}
}

func TestGatewayInFlightCaps(t *testing.T) {
	g := newGateway(t)
	g.h.slots = &slots{perUser: 1, total: 2}
	other := g.id(`INSERT INTO users (handle, display_name, password_hash) VALUES ('other', 'O', 'x') RETURNING id`)
	stream := func(ctx context.Context, user, target string) <-chan *httptest.ResponseRecorder {
		done := make(chan *httptest.ResponseRecorder, 1)
		go func() {
			done <- g.chatAs(ctx, user, fmt.Sprintf(`{"model":%q,"stream":true,"messages":[{"role":"user","content":"hi"}]}`, target+"/"+modelStall))
		}()
		select {
		case <-g.stalled:
		case <-time.After(5 * time.Second):
			t.Fatal("stream never reached the upstream")
		}
		return done
	}
	limited := func(rec *httptest.ResponseRecorder) bool {
		return rec.Code == http.StatusTooManyRequests && decodeErrorCode(t, rec) == "rate_limited" && rec.Header().Get("Retry-After") != ""
	}

	ctxB, stopB := context.WithCancel(g.ctx)
	doneB := stream(ctxB, g.borrower, g.shareID)
	if rec := g.chat(g.shareID, modelPriced, false); !limited(rec) {
		t.Fatalf("second request of the same user: %d %s %v", rec.Code, rec.Body.String(), rec.Header())
	}
	ctxL, stopL := context.WithCancel(g.ctx)
	doneL := stream(ctxL, g.lender, g.provider)
	if rec := g.chatAs(g.ctx, other, `{"model":"`+g.shareID+`/m","messages":[{"role":"user","content":"hi"}]}`); !limited(rec) {
		t.Fatalf("request past the global cap: %d %s", rec.Code, rec.Body.String())
	}
	stopB()
	stopL()
	<-doneB
	<-doneL

	g.mu.Lock()
	g.admitErr = resource.ErrLimitExhausted
	g.mu.Unlock()
	g.chat(g.shareID, modelPriced, false) // 402
	g.mu.Lock()
	g.admitErr = nil
	g.mu.Unlock()
	g.chatAs(g.ctx, g.borrower, `{"model":"no-slash","messages":[{"role":"user","content":"hi"}]}`) // 404
	g.chatAs(g.ctx, g.borrower, `{"messages":[]}`)                                                  // 400
	if rec := g.chat(g.shareID, modelPriced, false); rec.Code != http.StatusOK {
		t.Fatalf("after every slot was released: %d %s", rec.Code, rec.Body.String())
	}
	if g.h.slots.inUse != 0 || len(g.h.slots.byUser) != 0 {
		t.Fatalf("slots still held: %d %v", g.h.slots.inUse, g.h.slots.byUser)
	}
}

func TestGatewayRejections(t *testing.T) {
	g := newGateway(t)
	for _, tc := range []struct {
		err    error
		status int
		code   string
	}{
		{resource.ErrNotFound, 404, "not_found"},
		{resource.ErrSharePaused, 403, "share_paused"},
		{resource.ErrShareRevoked, 403, "share_revoked"},
		{resource.ErrShareExpired, 403, "share_expired"},
		{resource.ErrShareRequiresApproval, 403, "share_requires_approval"},
		{resource.ErrModelNotAllowed, 403, "model_not_allowed"},
		{resource.ErrLimitExhausted, 402, "limit_exhausted"},
		{resource.ErrLimitCannotCover, 402, "limit_exhausted"},
		{resource.ErrPricingUnavailable, 403, "pricing_unavailable"},
	} {
		g.mu.Lock()
		g.admitErr = tc.err
		g.mu.Unlock()
		rec := g.chat(g.shareID, modelPriced, false)
		if rec.Code != tc.status || decodeErrorCode(t, rec) != tc.code {
			t.Errorf("%v: got %d %s, want %d %s", tc.err, rec.Code, rec.Body.String(), tc.status, tc.code)
		}
	}
	if len(g.events()) != 0 {
		t.Fatal("a rejected request was recorded")
	}
}

func TestGatewayScheduledAndAskMessages(t *testing.T) {
	g := newGateway(t)
	start := time.Date(2099, 12, 5, 17, 0, 30, 0, time.FixedZone("UTC+8", 8*3600))
	for _, tc := range []struct {
		err        error
		code, want string
	}{
		{&resource.ShareScheduledError{StartsAt: start}, "share_scheduled", "This share starts at 2099-12-05 09:00 UTC."},
		{resource.ErrShareRequiresApproval, "share_requires_approval",
			"This share needs the lender's approval; ask for access with /borrow in OpenCode or on the dashboard's Borrow page."},
	} {
		g.mu.Lock()
		g.admitErr = tc.err
		g.mu.Unlock()
		rec := g.chat(g.shareID, modelPriced, false)
		e, _ := decode(t, rec.Body.String())["error"].(map[string]any)
		if rec.Code != http.StatusForbidden || decodeErrorCode(t, rec) != tc.code || e["message"] != tc.want {
			t.Errorf("%v: got %d %s, want 403 %s %q", tc.err, rec.Code, rec.Body.String(), tc.code, tc.want)
		}
	}
}

const msgCannotCover = "This share has less left than this request could cost; ask the lender to raise the limit, or set a lower max_tokens."

func TestGatewayLimitMessages(t *testing.T) {
	g := newGateway(t)
	for _, tc := range []struct {
		err  error
		want string
	}{
		{resource.ErrLimitExhausted, "This share's limit is used up. Pick another model, or ask the lender to raise the limit."},
		{resource.ErrLimitCannotCover, msgCannotCover},
	} {
		g.mu.Lock()
		g.admitErr = tc.err
		g.mu.Unlock()
		rec := g.chat(g.shareID, modelPriced, false)
		e, _ := decode(t, rec.Body.String())["error"].(map[string]any)
		if rec.Code != http.StatusPaymentRequired || decodeErrorCode(t, rec) != "limit_exhausted" || e["message"] != tc.want {
			t.Errorf("%v: got %d %s, want 402 limit_exhausted %q", tc.err, rec.Code, rec.Body.String(), tc.want)
		}
	}
}

func TestGatewayInternalErrorIsWordedForV1(t *testing.T) {
	g := newGateway(t)
	g.mu.Lock()
	g.admitErr = errors.New("admission query failed")
	g.mu.Unlock()
	if rec := g.chat(g.shareID, modelPriced, false); rec.Code != http.StatusInternalServerError || decodeErrorCode(t, rec) != "internal" {
		t.Errorf("admission failure: %d %s", rec.Code, rec.Body.String())
	}

	g = newGateway(t)
	g.h.d.Resources.(*fakeResources).baseURL = ""
	if rec := g.chat(g.shareID, modelPriced, false); rec.Code != http.StatusInternalServerError || decodeErrorCode(t, rec) != "internal" {
		t.Errorf("upstream setup failure: %d %s", rec.Code, rec.Body.String())
	}
}

func TestGatewayUnaddressableModelIsNotFound(t *testing.T) {
	g := newGateway(t)
	for _, model := range []string{"no-slash", "not-a-uuid/" + modelPriced, g.shareID + "/", "/" + modelPriced} {
		rec := g.chatAs(g.ctx, g.borrower, fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"hi"}]}`, model))
		if rec.Code != http.StatusNotFound || decodeErrorCode(t, rec) != "not_found" {
			t.Errorf("model %q: %d %s", model, rec.Code, rec.Body.String())
		}
	}
}

func TestGatewayRequestValidation(t *testing.T) {
	g := newGateway(t)
	r := httptest.NewRequestWithContext(api.WithPrincipal(g.ctx, g.borrower, ""), http.MethodPost, "/v1/chat/completions",
		strings.NewReader(`{"model":"x/y","messages":[{"role":"user","content":"hi"}]}`))
	r.Header.Set("Content-Type", "text/plain")
	rec := httptest.NewRecorder()
	g.route("POST /v1/chat/completions")(rec, r)
	if rec.Code != http.StatusBadRequest || decodeErrorCode(t, rec) != "validation_failed" {
		t.Errorf("wrong content type: %d", rec.Code)
	}
	if rec := g.chatAs(g.ctx, g.borrower, `{"model":"`+g.shareID+`/m","n":3,"messages":[{"role":"user","content":"hi"}]}`); rec.Code != http.StatusBadRequest ||
		decodeErrorCode(t, rec) != "validation_failed" {
		t.Errorf("n=3: %d", rec.Code)
	}
	if rec := g.chatAs(g.ctx, g.borrower, `{"model":"`+g.shareID+`/m","max_tokens":1000001,"messages":[{"role":"user","content":"hi"}]}`); rec.Code != http.StatusBadRequest ||
		decodeErrorCode(t, rec) != "validation_failed" {
		t.Errorf("max_tokens over 1e6: %d %s", rec.Code, rec.Body.String())
	}
	for name, messages := range map[string]string{
		"10001 messages":     repeatJSON(`{"role":"user","content":"hi"}`, 10001),
		"1001 content parts": `{"role":"user","content":[` + repeatJSON(`{"type":"text","text":"a"}`, 1001) + `]}`,
		"20001 parts in all": repeatJSON(`{"role":"user","content":[`+repeatJSON(`{}`, 1000)+`]}`, 20) + `,{"role":"user","content":[{}]}`,
	} {
		if rec := g.chatAs(g.ctx, g.borrower, `{"model":"`+g.shareID+`/m","messages":[`+messages+`]}`); rec.Code != http.StatusBadRequest ||
			decodeErrorCode(t, rec) != "validation_failed" || !strings.Contains(rec.Body.String(), `"messages"`) {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body.String())
		}
	}
}

func TestGatewayInconsistentUsageIsUnresolved(t *testing.T) {
	g := newGateway(t)
	if rec := g.chat(g.shareID, modelInconsistent, false); rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	evs := g.events()
	if len(evs) != 1 || evs[0].resolution != "unresolved_usage" || evs[0].input != nil || evs[0].output != nil || evs[0].cost != nil {
		t.Fatalf("events = %+v, want one unresolved_usage event without tokens", evs)
	}
	bal, err := ledger.New(g.pool).Balances(g.ctx, g.borrower)
	if err != nil {
		t.Fatal(err)
	}
	if bal.UnresolvedCount != 1 || bal.YouOwe.Nanos() != 0 {
		t.Fatalf("balances = %+v, want one unresolved and nothing owed", bal)
	}
	if _, reserved := g.spentReserved(); reserved != 0 {
		t.Fatalf("reserved = %d, want 0", reserved)
	}
}

func TestGatewayOwnProviderIsOwnResourceWithoutDebt(t *testing.T) {
	for _, subscription := range []bool{false, true} {
		t.Run(fmt.Sprintf("subscription=%v", subscription), func(t *testing.T) {
			g := newGateway(t)
			g.exec(`UPDATE providers SET subscription = $2 WHERE id = $1`, g.provider, subscription)
			rec := g.chatAs(g.ctx, g.lender, fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"hi"}]}`, g.provider+"/"+modelPriced))
			if rec.Code != http.StatusOK {
				t.Fatalf("status %d", rec.Code)
			}
			evs := g.events()
			if len(evs) != 1 || !evs[0].own || evs[0].share != nil || evs[0].resolution != "resolved" || evs[0].subscription != subscription {
				t.Fatalf("events = %+v", evs)
			}
			if g.ledgerRows() != 0 || len(g.settles) != 0 {
				t.Fatalf("own use posted %d ledger rows and %d settlements", g.ledgerRows(), len(g.settles))
			}
		})
	}
}

func TestGatewaySubscriptionIsFixedAtAdmission(t *testing.T) {
	g := newGateway(t)
	for _, subscription := range []bool{true, false} {
		g.exec(`UPDATE providers SET subscription = $2 WHERE id = $1`, g.provider, subscription)
		if rec := g.chat(g.shareID, modelPriced, false); rec.Code != http.StatusOK {
			t.Fatalf("status %d", rec.Code)
		}
	}
	evs := g.events()
	if len(evs) != 2 || !evs[0].subscription || evs[1].subscription {
		t.Fatalf("events = %+v, want subscription_equivalent true then false", evs)
	}
	for _, e := range evs {
		if e.resolution != "resolved" || e.cost == nil || *e.cost != pricedCostNano {
			t.Fatalf("event = %+v, want the unflagged price %d", e, pricedCostNano)
		}
	}
	var debts int
	if err := g.pool.QueryRow(g.ctx, `SELECT count(*) FROM ledger_entries WHERE kind = 'usage'
		AND debtor_id = $1 AND creditor_id = $2 AND amount_nano = $3`, g.borrower, g.lender, pricedCostNano).Scan(&debts); err != nil {
		t.Fatal(err)
	}
	if debts != 2 || g.ledgerRows() != 2 {
		t.Fatalf("usage debts = %d of %d ledger rows, want 2 of 2", debts, g.ledgerRows())
	}
	if spent, reserved := g.spentReserved(); spent != 2*pricedCostNano || reserved != 0 {
		t.Fatalf("share spent %d reserved %d", spent, reserved)
	}
}

func TestGatewayUpstreamFailureIsGeneric(t *testing.T) {
	g := newGateway(t)
	rec := g.chat(g.shareID, modelFail, false)
	assertUpstreamError(t, rec, false)
	if strings.Contains(rec.Body.String(), upstreamSecret) || strings.Contains(rec.Body.String(), fakeCredential) {
		t.Fatalf("body %q", rec.Body.String())
	}
	evs := g.events()
	if len(evs) != 1 || evs[0].outcome != outcomeUpstreamError || evs[0].input == nil || *evs[0].input != 0 {
		t.Fatalf("events = %+v, want one upstream_error event with zero usage", evs)
	}
	if _, reserved := g.spentReserved(); reserved != 0 {
		t.Fatalf("reserved = %d, want 0", reserved)
	}
}

// The contract lets the log carry only the status and the error's code and type, each only as a
// short lowercase identifier, and never the message.
func TestGatewayUpstreamErrorLogsOnlyIdentifiers(t *testing.T) {
	for _, tc := range []struct {
		model, code, typ string
		status           float64
	}{
		{modelRejected, "invalid_api_key", "invalid_request_error", 400},
		{modelRejectedOdd, "", "invalid_request_error", 400},
		{modelRejectedText, "", "", 502},
		{modelRejectedLate, "", "", 400},
		{modelFail, "", "", 500},
	} {
		t.Run(tc.model, func(t *testing.T) {
			g := newGateway(t)
			var logs bytes.Buffer
			defer slog.SetDefault(slog.Default())
			slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
			ctx := api.WithRequestID(g.ctx, "req-upstream-error")
			rec := g.chatAs(ctx, g.borrower, fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"hi"}]}`, g.shareID+"/"+tc.model))
			assertUpstreamError(t, rec, false)
			for _, leak := range []string{fakeCredential, "Incorrect", upstreamSecret, "<html>"} {
				if strings.Contains(logs.String(), leak) || strings.Contains(rec.Body.String(), leak) {
					t.Fatalf("%q leaked: log %s, body %s", leak, logs.String(), rec.Body.String())
				}
			}
			var line map[string]any
			warnings := 0
			for l := range strings.Lines(logs.String()) {
				var m map[string]any
				if json.Unmarshal([]byte(l), &m) != nil || m["level"] != "WARN" {
					continue
				}
				warnings++
				if m["msg"] == "proxy: upstream request failed" {
					line = m
				}
			}
			if warnings != 1 {
				t.Errorf("%d WARN lines, want one per failed call: %s", warnings, logs.String())
			}
			if line == nil || line["upstream_status"] != tc.status || line["request_id"] != "req-upstream-error" {
				t.Fatalf("log %s; want a WARN with upstream_status %v and the request id", logs.String(), tc.status)
			}
			for field, want := range map[string]string{"upstream_error_code": tc.code, "upstream_error_type": tc.typ} {
				got, ok := line[field]
				if want == "" && ok || want != "" && got != want {
					t.Errorf("%s = %v (present %v), want %q", field, got, ok, want)
				}
			}
		})
	}
}

// A 401 is a refused credential; a 403 (access, plan, policy or region) is not, so its owner
// hears nothing. Both are final, cost nothing and release the reservation, on every wire API.
func TestGatewayProviderRefusalIsFinal(t *testing.T) {
	for _, refusal := range []struct {
		status   int
		code     string
		problems int
	}{
		{http.StatusUnauthorized, "credential_rejected", 1},
		{http.StatusForbidden, "upstream_error", 0},
	} {
		for _, up := range []struct{ kind, wire string }{
			{kindOpenAICompatible, ""}, {kindAnthropic, ""}, {kindGitHubCopilot, wireResponses}, {kindChatGPTCodex, ""},
		} {
			for _, stream := range []bool{false, true} {
				t.Run(fmt.Sprintf("%d %s %s stream=%v", refusal.status, up.kind, up.wire, stream), func(t *testing.T) {
					g := newGateway(t)
					var hits atomic.Int32
					upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
						hits.Add(1)
						w.WriteHeader(refusal.status)
						fmt.Fprintf(w, `{"error":{"message":%q}}`, upstreamSecret)
					}))
					t.Cleanup(upstream.Close)
					fr := g.h.d.Resources.(*fakeResources)
					fr.kind, fr.wire, fr.baseURL = up.kind, up.wire, upstream.URL

					rec := g.chat(g.shareID, modelPriced, stream)
					if rec.Code != http.StatusBadGateway || decodeErrorCode(t, rec) != refusal.code || rec.Header().Get("x-should-retry") != "false" {
						t.Fatalf("%d %s x-should-retry %q; want 502 %s with false", rec.Code, rec.Body.String(), rec.Header().Get("x-should-retry"), refusal.code)
					}
					if strings.Contains(rec.Body.String(), upstreamSecret) || strings.Contains(rec.Body.String(), fakeCredential) {
						t.Fatalf("body %q", rec.Body.String())
					}
					if hits.Load() != 1 {
						t.Fatalf("upstream hits = %d, want 1", hits.Load())
					}
					if got := g.problems(); len(got) != refusal.problems {
						t.Fatalf("credential problems = %+v, want %d", got, refusal.problems)
					}
					evs := g.events()
					if len(evs) != 1 || evs[0].outcome != outcomeUpstreamError || evs[0].input == nil || *evs[0].input != 0 {
						t.Fatalf("events = %+v, want one upstream_error event with zero usage", evs)
					}
					if spent, reserved := g.spentReserved(); spent != 0 || reserved != 0 {
						t.Fatalf("spent %d reserved %d; want 0 and 0", spent, reserved)
					}
				})
			}
		}
	}
}

func TestGatewayUpstreamRateLimitPassesRetryAfter(t *testing.T) {
	g := newGateway(t)
	for model, want := range map[string]string{modelLimited: "3600", modelLimitedBare: "1"} {
		rec := g.chat(g.shareID, model, false)
		if rec.Code != http.StatusTooManyRequests || decodeErrorCode(t, rec) != "upstream_rate_limited" || rec.Header().Get("Retry-After") != want {
			t.Errorf("%s: %d %s Retry-After %q; want 429 upstream_rate_limited %s", model, rec.Code, rec.Body.String(), rec.Header().Get("Retry-After"), want)
		}
	}
}

// Both timeouts fire after contact: the event is unresolved and the whole reservation stays
// spent, whether or not the client already saw bytes.
func TestGatewayUpstreamTimeouts(t *testing.T) {
	for _, tc := range []struct {
		name, model string
		stream      bool
		wantStatus  int
		wantBody    string
	}{
		{"no headers", modelSlowHeaders, false, http.StatusBadGateway, `"upstream_error"`},
		{"silent before any byte", modelSilentBody, false, http.StatusBadGateway, `"upstream_error"`},
		{"silent mid-stream", modelStall, true, http.StatusOK, `"code":"upstream_error"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := newGateway(t)
			g.h.client = newClient((&net.Dialer{Timeout: 5 * time.Second}).DialContext, 200*time.Millisecond)
			g.h.d.IdleTimeout = 200 * time.Millisecond

			rec := g.chat(g.shareID, tc.model, tc.stream)
			if rec.Code != tc.wantStatus || !strings.Contains(rec.Body.String(), tc.wantBody) {
				t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
			}
			if tc.stream {
				assertGenericErrorEnd(t, rec.Body.String(), "upstream_error")
			} else {
				assertUpstreamError(t, rec, true)
			}
			evs := g.events()
			if len(evs) != 1 || evs[0].outcome != outcomeUpstreamError || evs[0].resolution != "unresolved_usage" ||
				evs[0].input != nil || evs[0].cost != nil {
				t.Fatalf("events = %+v, want one unresolved upstream_error event", evs)
			}
			if spent, reserved := g.spentReserved(); g.releases != 0 || spent != g.settles[0].reserved || reserved != 0 {
				t.Fatalf("releases %d spent %d reserved %d; want the reservation %d held", g.releases, spent, reserved, g.settles[0].reserved)
			}
		})
	}
}

// The cap ends a request however the upstream keeps it alive, with the idle timeout's outcome.
func TestGatewayUpstreamMaxDuration(t *testing.T) {
	for _, tc := range []struct {
		name, model string
		stream      bool
		wantStatus  int
		wantBody    string
	}{
		{"pings mid-stream", modelPing, true, http.StatusOK, `"code":"upstream_error"`},
		{"pings in a non-stream body", modelPing, false, http.StatusBadGateway, `"upstream_error"`},
		{"no headers", modelSlowHeaders, false, http.StatusBadGateway, `"upstream_error"`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			const maxDuration, deadline = 300 * time.Millisecond, 3 * time.Second
			g := newGateway(t)
			g.h.client = newClient((&net.Dialer{Timeout: 5 * time.Second}).DialContext, 5*time.Second)
			g.h.d.IdleTimeout = time.Second
			g.h.d.MaxDuration = maxDuration

			ctx, cancel := context.WithCancel(g.ctx)
			defer cancel()
			done := make(chan *httptest.ResponseRecorder, 1)
			start := time.Now()
			go func() {
				done <- g.chatAs(ctx, g.borrower, fmt.Sprintf(`{"model":%q,"stream":%v,"messages":[{"role":"user","content":"hi"}]}`, g.shareID+"/"+tc.model, tc.stream))
			}()
			var rec *httptest.ResponseRecorder
			select {
			case rec = <-done:
			case <-time.After(deadline):
				cancel()
				<-done
				t.Fatalf("request still running at the %v deadline (max duration %v)", deadline, maxDuration)
			}
			t.Logf("ended after %v (max duration %v)", time.Since(start).Round(time.Millisecond), maxDuration)

			if rec.Code != tc.wantStatus || !strings.Contains(rec.Body.String(), tc.wantBody) {
				t.Fatalf("status %d body %q", rec.Code, rec.Body.String())
			}
			if tc.stream {
				assertGenericErrorEnd(t, rec.Body.String(), "upstream_error")
			} else {
				assertUpstreamError(t, rec, true)
			}
			evs := g.events()
			if len(evs) != 1 || evs[0].outcome != outcomeUpstreamError || evs[0].resolution != "unresolved_usage" ||
				evs[0].input != nil || evs[0].cost != nil {
				t.Fatalf("events = %+v, want one unresolved upstream_error event", evs)
			}
			g.h.slots.mu.Lock()
			inUse := g.h.slots.inUse
			g.h.slots.mu.Unlock()
			if inUse != 0 {
				t.Fatalf("%d slots in use, want 0", inUse)
			}
		})
	}
}

func TestGatewayOversizedUpstreamHeaderIsUpstreamError(t *testing.T) {
	g := newGateway(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.Header().Set("X-Padding", strings.Repeat("a", 80<<10))
		fmt.Fprint(w, `{"id":"c1","object":"chat.completion","choices":[],"usage":{"prompt_tokens":1,"completion_tokens":1}}`)
	}))
	t.Cleanup(upstream.Close)
	g.h.d.Resources.(*fakeResources).baseURL = upstream.URL

	assertUpstreamError(t, g.chat(g.shareID, modelPriced, false), true)
}

func TestGatewayResetAfterSendIsFinal(t *testing.T) {
	g := newGateway(t)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.ReadAll(r.Body)
		conn, _, err := http.NewResponseController(w).Hijack()
		if err == nil {
			conn.(*net.TCPConn).SetLinger(0)
			conn.Close()
		}
	}))
	t.Cleanup(upstream.Close)
	g.h.d.Resources.(*fakeResources).baseURL = upstream.URL
	assertUpstreamError(t, g.chat(g.shareID, modelPriced, false), true)
}

func TestGatewayRefusedDialIsBlockedAndReleases(t *testing.T) {
	g := newGateway(t)
	g.h.client = newClient(resource.NewGuard(nil).DialContext, time.Minute) // the mock listens on loopback

	rec := g.chat(g.shareID, modelPriced, false)
	if rec.Code != http.StatusBadGateway || decodeErrorCode(t, rec) != "upstream_blocked" {
		t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
	}
	g.assertReleasedUnsent()
}

func TestGatewayUnusableCredentialSendsNothing(t *testing.T) {
	g := newGateway(t)
	var hits atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { hits.Add(1) }))
	t.Cleanup(upstream.Close)
	g.h.d.Resources.(*fakeResources).baseURL = upstream.URL
	g.mu.Lock()
	g.admitErr = resource.ErrCredentialUnavailable
	g.mu.Unlock()

	rec := g.chat(g.shareID, modelPriced, false)
	if rec.Code != http.StatusBadGateway || decodeErrorCode(t, rec) != "credential_unavailable" {
		t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
	}
	if hits.Load() != 0 || len(g.events()) != 0 || len(g.settles) != 0 {
		t.Fatalf("upstream hits %d events %d settles %d; want none", hits.Load(), len(g.events()), len(g.settles))
	}
	if spent, reserved := g.spentReserved(); spent != 0 || reserved != 0 {
		t.Fatalf("spent %d reserved %d; want 0 and 0", spent, reserved)
	}
}

// A request that was never written cannot have been billed: the reservation is released,
// never held, so a dead provider cannot drain the borrower's cap.
func TestGatewayUnsentRequestReleases(t *testing.T) {
	closed := httptest.NewServer(http.NotFoundHandler())
	closed.Close()
	noTLS, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { noTLS.Close() })
	go func() {
		for {
			c, err := noTLS.Accept()
			if err != nil {
				return
			}
			c.Close()
		}
	}()
	for name, baseURL := range map[string]string{
		"dial refused":  closed.URL,
		"TLS handshake": "https://" + noTLS.Addr().String() + "/v1",
	} {
		t.Run(name, func(t *testing.T) {
			g := newGateway(t)
			g.h.d.Resources.(*fakeResources).baseURL = baseURL
			assertUpstreamError(t, g.chat(g.shareID, modelPriced, false), false)
			g.assertReleasedUnsent()
		})
	}
}

func (g *gateway) assertReleasedUnsent() {
	g.t.Helper()
	if len(g.events()) != 0 || g.releases != 1 || len(g.settles) != 0 {
		g.t.Fatalf("events %d releases %d settles %d; want 0, 1 and 0", len(g.events()), g.releases, len(g.settles))
	}
	if spent, reserved := g.spentReserved(); spent != 0 || reserved != 0 {
		g.t.Fatalf("spent %d reserved %d; want 0 and 0", spent, reserved)
	}
}

func TestGatewayAdapterValidationReleases(t *testing.T) {
	g := newGateway(t)
	g.h.d.Resources.(*fakeResources).kind = kindAnthropic
	rec := g.chatAs(g.ctx, g.borrower, `{"model":"`+g.shareID+`/`+modelPriced+`","messages":[{"role":"user","content":[{"type":"image_url","image_url":{"url":"https://example.invalid/a.png"}}]}]}`)
	if rec.Code != http.StatusBadRequest || decodeErrorCode(t, rec) != "validation_failed" {
		t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
	}
	if len(g.events()) != 0 || g.releases != 1 {
		t.Fatalf("events %d releases %d; want 0 and 1", len(g.events()), g.releases)
	}
	if _, reserved := g.spentReserved(); reserved != 0 {
		t.Fatalf("reserved = %d, want 0", reserved)
	}
}

func TestGatewayModels(t *testing.T) {
	g := newGateway(t)
	entry := `{"id":"%s/%s","api":"chat_completions","object":"model","created":0,"owned_by":"lender","provider_display_name":"p","own":%t%s}`
	list := `{"object":"list","data":[%s]}`
	known := `,"capabilities":{"tools":true,"image_input":true,"context_tokens":1000000,"max_output_tokens":128000}`
	end := `,"ends_at":"2030-01-01T19:04:05Z"`
	for user, want := range map[string]string{
		g.borrower: fmt.Sprintf(list, fmt.Sprintf(entry, g.shareID, modelPriced, false, end+`,"usd_limit":{"amount":"12.5","currency":"USD"}`)+","+
			fmt.Sprintf(entry, uncappedShareID, modelPriced, false, end)),
		g.lender: fmt.Sprintf(list, fmt.Sprintf(entry, g.provider, modelPriced, true, "")+","+
			fmt.Sprintf(entry, g.provider, modelKnown, true, known)),
	} {
		r := httptest.NewRequestWithContext(api.WithPrincipal(g.ctx, user, ""), http.MethodGet, "/v1/models", nil)
		rec := httptest.NewRecorder()
		g.route("GET /v1/models")(rec, r)
		if rec.Code != http.StatusOK || strings.TrimSpace(rec.Body.String()) != want {
			t.Fatalf("status %d body %s, want %s", rec.Code, rec.Body.String(), want)
		}
	}
}

type modelsOnly struct {
	Resources
	models []resource.UsableModel
}

func (m modelsOnly) UsableModels(context.Context, string) ([]resource.UsableModel, error) {
	return m.models, nil
}

func TestGatewayModelsAPI(t *testing.T) {
	cases := []struct{ kind, wire, api string }{
		{kindChatGPTCodex, "", "responses"},
		{kindGitHubCopilot, wireResponses, "responses"},
		{kindOpenCodeGo, wireResponses, "responses"},
		{kindGitHubCopilot, wireChatCompletions, "chat_completions"},
		{kindGitHubCopilot, wireAnthropicMessages, "chat_completions"},
		{kindOpenCodeGo, wireAnthropicMessages, "chat_completions"},
		{kindOpenAI, "", "chat_completions"},
		{kindOpenAICompatible, "", "chat_completions"},
		{kindAnthropic, "", "chat_completions"},
	}
	var models []resource.UsableModel
	for i, c := range cases {
		models = append(models, resource.UsableModel{ID: fmt.Sprintf("p/m%d", i), ProviderKind: c.kind, WireAPI: c.wire})
	}
	h := newHandler(Deps{Resources: modelsOnly{models: models}})
	rec := httptest.NewRecorder()
	h.models(rec, httptest.NewRequestWithContext(api.WithPrincipal(context.Background(), "u", ""), http.MethodGet, "/v1/models", nil))
	var got struct {
		Data []struct {
			API string `json:"api"`
		} `json:"data"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || len(got.Data) != len(cases) {
		t.Fatalf("status %d body %s", rec.Code, rec.Body.String())
	}
	for i, c := range cases {
		if got.Data[i].API != c.api {
			t.Errorf("%s %q: api = %q, want %q", c.kind, c.wire, got.Data[i].API, c.api)
		}
	}
}

func TestEstimateReserveNeverUndershoots(t *testing.T) {
	card := &accounting.RateCard{
		ProviderKind: kindAnthropic, Model: "m", Source: "s", Version: "v", EffectiveFrom: time.Unix(0, 0),
		RatesPerMillion: map[accounting.Category]int64{
			accounting.CategoryInput: 1_000_000_000, accounting.CategoryCacheWrite: 1_250_000_000,
			accounting.CategoryCacheRead: 100_000_000, accounting.CategoryOutput: 5_000_000_000,
		},
		OtherRatesPerMillion: map[string]int64{accounting.OtherCacheWrite1h: 2_000_000_000},
	}
	got, ok := estimateReserve(card, 1_000_000, 1_000_000)
	if !ok || got.Nanos() != 7_000_000_000 {
		t.Fatalf("estimate = %v %v, want 7 USD (1h cache-write rate for the prompt, output rate for the cap)", got, ok)
	}
	delete(card.RatesPerMillion, accounting.CategoryInput)
	if _, ok := estimateReserve(card, 10, 10); ok {
		t.Fatal("a card without an input rate was treated as priced")
	}
}

func TestEstimateReserveAtTheHighestTierThePromptBoundAllows(t *testing.T) {
	var haiku *accounting.RateCard
	for _, c := range accounting.SeedRateCards() {
		if c.ProviderKind == "anthropic" && c.Model == "claude-haiku-5-5" {
			haiku = &c
		}
	}
	// Haiku 5.5 per million: 1h cache writes $0.20, output $0.50 up to 100,000 prompt tokens; $1.00 and $2.50 above.
	for _, tc := range []struct {
		name   string
		prompt int64
		want   int64
	}{
		{"short prompt", 50_000, 10_000_000 + 500_000},
		{"prompt bound exactly at the tier bound", 100_000, 20_000_000 + 500_000},
		{"prompt bound one over the tier bound", 100_001, 100_001_000 + 2_500_000},
		{"long prompt", 150_000, 150_000_000 + 2_500_000},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got, ok := estimateReserve(haiku, tc.prompt, 1000); !ok || got.Nanos() != tc.want {
				t.Fatalf("estimate = %d %v, want %d", got.Nanos(), ok, tc.want)
			}
		})
	}
}

func TestEstimateReserveTakesTheDearestTierThePromptCouldFallIn(t *testing.T) {
	rates := func(input, output int64) accounting.PromptTier {
		return accounting.PromptTier{RatesPerMillion: map[accounting.Category]int64{
			accounting.CategoryInput: input * 1_000_000, accounting.CategoryOutput: output * 1_000_000}}
	}
	cheapAbove := &accounting.RateCard{ProviderKind: kindOpenAICompatible, Model: "m", Source: "s", Version: "v",
		EffectiveFrom: time.Unix(0, 0), PromptCounting: accounting.PromptInputAndCache,
		Tiers: []accounting.PromptTier{rates(10, 20), rates(1, 2)}}
	cheapAbove.Tiers[0].MaxPromptTokens = 1000

	if got, ok := estimateReserve(cheapAbove, 2000, 100); !ok || got.Nanos() != 2000*10+100*20 {
		t.Fatalf("estimate = %d %v, want the dearer lower tier's %d", got.Nanos(), ok, 2000*10+100*20)
	}
	if got, ok := estimateReserve(cheapAbove, 500, 100); !ok || got.Nanos() != 500*10+100*20 {
		t.Fatalf("estimate = %d %v, want %d", got.Nanos(), ok, 500*10+100*20)
	}
}

// flakyRecorder fails its first fails calls, then records through UsageRecorder.
type flakyRecorder struct {
	UsageRecorder
	fails int
	ids   []string
}

func (f *flakyRecorder) RecordUsage(ctx context.Context, tx pgx.Tx, in ledger.UsageInput) (string, *accounting.Money, bool, error) {
	f.ids = append(f.ids, in.RequestID)
	if len(f.ids) <= f.fails {
		return "", nil, false, errors.New("record failed")
	}
	return f.UsageRecorder.RecordUsage(ctx, tx, in)
}

func TestGatewayTransientBookingFailureIsRetried(t *testing.T) {
	g := newGateway(t)
	rec := &flakyRecorder{UsageRecorder: g.h.d.Usage, fails: 1}
	g.h.d.Usage = rec
	if resp := g.chat(g.shareID, modelPriced, false); resp.Code != http.StatusOK {
		t.Fatalf("status %d", resp.Code)
	}
	if len(rec.ids) != 2 || rec.ids[0] != rec.ids[1] {
		t.Fatalf("request ids %v; want two tries with the same id", rec.ids)
	}
	if len(g.events()) != 1 || g.ledgerRows() != 1 || len(g.settles) != 1 {
		t.Fatalf("events %d ledger rows %d settles %d; want 1, 1 and 1", len(g.events()), g.ledgerRows(), len(g.settles))
	}
	if spent, reserved := g.spentReserved(); spent != pricedCostNano || reserved != 0 {
		t.Fatalf("spent %d reserved %d; want %d and 0", spent, reserved, pricedCostNano)
	}
}

func TestGatewayFailedBookingKeepsReservation(t *testing.T) {
	g := newGateway(t)
	rec := &flakyRecorder{fails: 1 << 30}
	g.h.d.Usage = rec
	var logs bytes.Buffer
	defer slog.SetDefault(slog.Default())
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))
	ctx := api.WithRequestID(g.ctx, "req-held")
	body := fmt.Sprintf(`{"model":%q,"messages":[{"role":"user","content":"hi"}]}`, g.shareID+"/"+modelPriced)
	if rec := g.chatAs(ctx, g.borrower, body); rec.Code != http.StatusOK {
		t.Fatalf("status %d", rec.Code)
	}
	if len(rec.ids) != 3 {
		t.Fatalf("booking tried %d times, want 3", len(rec.ids))
	}
	if _, reserved := g.spentReserved(); reserved == 0 || g.releases != 0 {
		t.Fatalf("reserved %d releases %d; want the reservation still held", reserved, g.releases)
	}
	if out := logs.String(); !strings.Contains(out, `"level":"ERROR"`) || !strings.Contains(out, `"share_id":"`+g.shareID+`"`) ||
		!strings.Contains(out, `"request_id":"req-held"`) {
		t.Fatalf("log %q lacks an ERROR with share_id and request_id", out)
	}
}

func TestPromptTokenBound(t *testing.T) {
	bound := func(body string) int64 {
		req, err := parseChatRequest([]byte(body))
		if err != nil {
			t.Fatal(err)
		}
		return promptTokenBound(req)
	}
	messages := `[{"role":"user","content":"perf ping"}]`
	if got := bound(`{"model":"x/y","stream":false,"max_tokens":5,"messages":` + messages + `}`); got != int64(len(messages)) {
		t.Errorf("control fields counted: %d, want %d", got, len(messages))
	}
	if got := bound(`{"model":"x/y","tools":[],"messages":` + messages + `}`); got != int64(len(messages)+len("[]")+toolPromptTokens) {
		t.Errorf("tools: %d", got)
	}
	image := `[{"role":"user","content":[{"type":"text","text":"a"},{"type":"image_url","image_url":{"url":"https://x.test/a.png"}}]}]`
	if got := bound(`{"model":"x/y","messages":` + image + `}`); got != int64(len(image)+attachmentPromptTokens) {
		t.Errorf("image: %d", got)
	}
}

// assertSentence: clients show the message as is, so it is a plain sentence.
func assertSentence(t *testing.T, code, msg string) {
	t.Helper()
	if msg == "" || !unicode.IsUpper([]rune(msg)[0]) || !strings.HasSuffix(msg, ".") {
		t.Errorf("%s message %q is not a sentence", code, msg)
	}
}

// decodeErrorCode also checks what every /v1 error carries: a message, and
// x-should-retry: false exactly when a retry cannot fix it.
func decodeErrorCode(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	m := decode(t, rec.Body.String())
	e, _ := m["error"].(map[string]any)
	code, _ := e["code"].(string)
	msg, _ := e["message"].(string)
	assertSentence(t, code, msg)
	if want, pinned := map[string]string{
		"share_revoked":          "This share was revoked. Pick another model, or ask for access again with /borrow.",
		"share_expired":          "This share has expired. Pick another model, or ask for access again with /borrow.",
		"limit_exhausted":        "This share's limit is used up. Pick another model, or ask the lender to raise the limit.",
		"pricing_unavailable":    "This model has no known price, so it can't be used on a share with a dollar limit; ask the lender to pick a priced model, or use another model.",
		"upstream_error":         "The provider failed to answer.",
		"credential_unavailable": "The lender's credential for this provider can't be used; ask them to re-enter it in the dashboard.",
		"credential_rejected":    "The provider rejected the lender's credential; ask them to re-enter or reconnect it in the dashboard.",
		"credential_expired":     "The lender's sign-in for this provider has expired; ask them to open OpenCode to renew it.",
		"internal":               "The server hit an unexpected error; try again.",
	}[code]; pinned && msg != want && msg != stopMessages[code] && (code != "limit_exhausted" || msg != msgCannotCover) {
		t.Errorf("%s message = %q, want %q", code, msg, want)
	}
	final, known := map[string]bool{
		"validation_failed": true, "not_found": true, "share_paused": true, "share_revoked": true,
		"share_expired": true, "share_scheduled": true, "share_requires_approval": true, "model_not_allowed": true,
		"pricing_unavailable": true, "limit_exhausted": true, "credential_unavailable": true, "credential_rejected": true, "credential_expired": true, "upstream_blocked": true,
		"upstream_rate_limited": false, "rate_limited": false, "internal": false,
	}[code]
	if got := rec.Header().Get("x-should-retry"); code != "upstream_error" && (!known || final != (got == "false") || !final && got != "") {
		t.Errorf("%d %s: x-should-retry %q", rec.Code, code, got)
	}
	return code
}

// upstream_error is final once the upstream may have billed the request: sent, and not
// rejected with a non-2xx status.
func assertUpstreamError(t *testing.T, rec *httptest.ResponseRecorder, final bool) {
	t.Helper()
	want := ""
	if final {
		want = "false"
	}
	if got := rec.Header().Get("x-should-retry"); rec.Code != http.StatusBadGateway || decodeErrorCode(t, rec) != "upstream_error" || got != want {
		t.Fatalf("%d %s x-should-retry %q; want 502 upstream_error with %q", rec.Code, rec.Body.String(), got, want)
	}
}
