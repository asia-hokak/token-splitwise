package ledger_test

import (
	"encoding/json"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type obj = map[string]any

// serve is safe to call from several goroutines; the other helpers report through f.t.
func (f *fixture) serve(user, method, target, body string) *httptest.ResponseRecorder {
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	return f.serveRequest(user, req)
}

func (f *fixture) serveRequest(user string, req *http.Request) *httptest.ResponseRecorder {
	mux := http.NewServeMux()
	for _, rt := range ledger.NewHandler(f.svc).Routes() {
		mux.HandleFunc(rt.Pattern, rt.Handler)
	}
	req = req.WithContext(api.WithPrincipal(req.Context(), user, "session"))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	return rec
}

func (f *fixture) do(user, method, target, body string) (int, obj) {
	f.t.Helper()
	rec := f.serve(user, method, target, body)
	var out obj
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		f.t.Fatalf("%s %s: response is not a JSON object: %q", method, target, rec.Body.String())
	}
	return rec.Code, out
}

func (f *fixture) ok(want int, user, method, target, body string) obj {
	f.t.Helper()
	status, out := f.do(user, method, target, body)
	if status != want {
		f.t.Fatalf("%s %s = %d %v, want %d", method, target, status, out, want)
	}
	return out
}

func (f *fixture) rejected(status int, code, field, user, method, target, body string) {
	f.t.Helper()
	out := f.ok(status, user, method, target, body)
	e, _ := out["error"].(obj)
	if e == nil || e["code"] != code {
		f.t.Fatalf("%s %s error = %v, want code %s", method, target, out, code)
	}
	if field != "" {
		if fields, _ := e["fields"].(obj); fields == nil || fields[field] == nil {
			f.t.Fatalf("%s %s fields = %v, want %q", method, target, e["fields"], field)
		}
	}
}

func items(out obj) []obj {
	var list []obj
	for _, it := range out["items"].([]any) {
		list = append(list, it.(obj))
	}
	return list
}

func money(amount string) obj { return obj{"amount": amount, "currency": "USD"} }

func wantKeys(t *testing.T, o obj, present, absent []string) {
	t.Helper()
	for _, k := range present {
		if _, ok := o[k]; !ok {
			t.Errorf("missing %q in %v", k, o)
		}
	}
	for _, k := range absent {
		if _, ok := o[k]; ok {
			t.Errorf("unexpected %q in %v", k, o)
		}
	}
}

func equalJSON(t *testing.T, what string, got, want any) {
	t.Helper()
	g, _ := json.Marshal(got)
	w, _ := json.Marshal(want)
	if string(g) != string(w) {
		t.Errorf("%s = %s, want %s", what, g, w)
	}
}

func TestHandlerUsageAndBalances(t *testing.T) {
	f := newFixture(t)
	borrower, lender := f.user("borrower"), f.user("lender")
	provider := f.provider(lender, "anthropic")
	share := f.share(provider, lender, borrower, "")

	priced := f.usage(provider, share, borrower, lender, "", 1000)
	priced.Usage.Other = map[string]int64{accounting.OtherCacheWrite1h: 0}
	f.record(priced)
	noUsage := f.usage(provider, share, borrower, lender, "", 0)
	noUsage.Usage = nil
	f.record(noUsage)
	f.record(f.usage(provider, "", lender, lender, "", 10))

	page := f.ok(200, borrower, "GET", "/usage?role=borrower", "")
	if page["next_cursor"] != nil {
		t.Errorf("next_cursor = %v, want null", page["next_cursor"])
	}
	list := items(page)
	if len(list) != 2 {
		t.Fatalf("borrower usage = %v", list)
	}
	unresolved, resolved := list[0], list[1]
	wantKeys(t, unresolved, []string{"share_id", "resolution"}, []string{"tokens", "cost", "pricing", "group_id"})
	if unresolved["resolution"] != "unresolved_usage" {
		t.Errorf("newest resolution = %v", unresolved["resolution"])
	}
	card := accounting.SeedRateCards()[0]
	equalJSON(t, "cost", resolved["cost"], money("0.004"))
	equalJSON(t, "pricing", resolved["pricing"], obj{"source": card.Source, "version": card.Version})
	equalJSON(t, "tokens", resolved["tokens"], obj{"input": 1000, "output": 0, "cache_read": 0, "cache_write": 0,
		"reasoning": 0, "other": obj{accounting.OtherCacheWrite1h: 0}})
	if resolved["model"] != "claude-opus-5-5" || resolved["share_id"] != share || resolved["own_resource"] != false ||
		resolved["subscription_equivalent"] != false || resolved["outcome"] != "completed" ||
		resolved["occurred_at"] != "2026-12-05T12:00:00Z" {
		t.Errorf("resolved event = %v", resolved)
	}
	equalJSON(t, "borrower", resolved["borrower"], obj{"id": borrower, "handle": "borrower", "display_name": "borrower"})

	own := items(f.ok(200, lender, "GET", "/usage?role=borrower", ""))
	if len(own) != 1 || own[0]["own_resource"] != true {
		t.Fatalf("lender's own usage = %v", own)
	}
	wantKeys(t, own[0], []string{"cost"}, []string{"share_id"})

	b := f.ok(200, borrower, "GET", "/balances", "")
	equalJSON(t, "borrower balances", b, obj{
		"total": money("-0.004"), "you_owe": money("0.004"), "you_are_owed": money("0"),
		"entries":          []obj{{"counterparty": obj{"type": "user", "id": lender, "display_name": "lender"}, "net": money("-0.004")}},
		"unresolved_count": 1,
	})
	equalJSON(t, "lender balances", f.ok(200, lender, "GET", "/balances", ""), obj{
		"total": money("0.004"), "you_owe": money("0"), "you_are_owed": money("0.004"),
		"entries":          []obj{{"counterparty": obj{"type": "user", "id": borrower, "display_name": "borrower"}, "net": money("0.004")}},
		"unresolved_count": 1,
	})

	for _, tc := range []struct{ query, field string }{
		{"role=owner", "role"},
		{"share_id=nope", "share_id"},
		{"since=yesterday", "since"},
		{"until=2026-12-05", "until"},
		{"since=2026-12-05T00:00:00Z&until=2026-12-05T00:00:00Z", "until"},
		{"limit=0", "limit"},
		{"limit=101", "limit"},
		{"cursor=x", "cursor"},
	} {
		f.rejected(400, "validation_failed", tc.field, borrower, "GET", "/usage?"+tc.query, "")
	}
	if got := items(f.ok(200, borrower, "GET", "/usage?since=2026-12-05T12:00:00Z&share_id="+strings.ToUpper(share), "")); len(got) != 2 {
		t.Errorf("filtered usage = %d events, want 2", len(got))
	}
}

func TestHandlerSettlementsAndExpenses(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.friends(alice, bob)
	body := func(to, amount string) string {
		return `{"to_user_id":"` + to + `","amount":{"amount":"` + amount + `","currency":"USD"},"note":"lunch"}`
	}

	for _, tc := range []struct{ name, body, field string }{
		{"ten integer digits", body(bob, "1000000000"), "amount"},
		{"zero", body(bob, "0"), "amount"},
		{"zero with decimals", body(bob, "0.000000000"), "amount"},
		{"negative", body(bob, "-1"), "amount"},
		{"ten fraction digits", body(bob, "0.0000000001"), "amount"},
		{"other currency", `{"to_user_id":"` + bob + `","amount":{"amount":"1","currency":"EUR"}}`, "amount"},
		{"leading zero", body(bob, "01.00"), "amount"},
		{"exponent", body(bob, "1e3"), "amount"},
		{"number amount", `{"to_user_id":"` + bob + `","amount":{"amount":1.5,"currency":"USD"}}`, "amount.amount"},
		{"no currency", `{"to_user_id":"` + bob + `","amount":{"amount":"1"}}`, "amount"},
		{"extra money field", `{"to_user_id":"` + bob + `","amount":{"amount":"1","currency":"USD","x":1}}`, "x"},
		{"bare string amount", `{"to_user_id":"` + bob + `","amount":"1"}`, "amount"},
		{"missing amount", `{"to_user_id":"` + bob + `"}`, "amount"},
		{"bad recipient", body("bob", "1"), "to_user_id"},
		{"bad group", `{"to_user_id":"` + bob + `","group_id":"g","amount":{"amount":"1","currency":"USD"}}`, "group_id"},
		{"unknown field", `{"to_user_id":"` + bob + `","amount":{"amount":"1","currency":"USD"},"status":"confirmed"}`, "status"},
		{"self", body(alice, "1"), "to_user_id"},
		{"self in upper case", body(strings.ToUpper(alice), "1"), "to_user_id"},
		{"long note", `{"to_user_id":"` + bob + `","amount":{"amount":"1","currency":"USD"},"note":"` + strings.Repeat("x", 201) + `"}`, "note"},
		{"note with a bidi override", `{"to_user_id":"` + bob + `","amount":{"amount":"1","currency":"USD"},"note":"rent \u202e01"}`, "note"},
		{"note with a bidi isolate", `{"to_user_id":"` + bob + `","amount":{"amount":"1","currency":"USD"},"note":"rent \u2067x"}`, "note"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f.rejected(400, "validation_failed", tc.field, alice, "POST", "/settlements", tc.body)
		})
	}
	f.rejected(404, "not_found", "", alice, "POST", "/settlements", body(carol, "1"))
	textPlain := httptest.NewRequest("POST", "/settlements", strings.NewReader(body(bob, "1")))
	textPlain.Header.Set("Content-Type", "text/plain")
	if rec := f.serveRequest(alice, textPlain); rec.Code != 400 || !strings.Contains(rec.Body.String(), "validation_failed") {
		t.Errorf("text/plain body = %d %s, want 400 validation_failed", rec.Code, rec.Body)
	}
	if n := f.count(`SELECT count(*) FROM settlements`); n != 0 {
		t.Fatalf("rejected requests stored %d settlements", n)
	}

	max := f.ok(201, alice, "POST", "/settlements", body(bob, "999999999.999999999"))
	equalJSON(t, "max amount", max["amount"], money("999999999.999999999"))
	created := f.ok(201, alice, "POST", "/settlements", body(bob, "0.004"))
	wantKeys(t, created, []string{"id", "created_at", "note"}, []string{"resolved_at", "group_id"})
	equalJSON(t, "from", created["from"], obj{"id": alice, "handle": "alice", "display_name": "alice"})
	if created["status"] != "pending" || created["note"] != "lunch" {
		t.Fatalf("created = %v", created)
	}
	id := created["id"].(string)

	f.rejected(404, "not_found", "", bob, "POST", "/settlements/"+id+"/maybe", "")
	f.rejected(404, "not_found", "", bob, "POST", "/settlements/not-a-uuid/confirm", "")
	f.rejected(403, "forbidden", "", alice, "POST", "/settlements/"+id+"/confirm", "")
	f.rejected(403, "forbidden", "", alice, "POST", "/settlements/"+id+"/reject", "")
	f.rejected(404, "not_found", "", carol, "POST", "/settlements/"+id+"/confirm", "")
	confirmed := f.ok(200, bob, "POST", "/settlements/"+strings.ToUpper(id)+"/confirm", "")
	wantKeys(t, confirmed, []string{"resolved_at"}, nil)
	if confirmed["status"] != "confirmed" || confirmed["id"] != id {
		t.Fatalf("confirmed = %v", confirmed)
	}
	f.rejected(409, "conflict", "", bob, "POST", "/settlements/"+id+"/reject", "")

	expenses := items(f.ok(200, alice, "GET", "/expenses?counterparty_id="+bob, ""))
	if len(expenses) != 1 {
		t.Fatalf("expenses = %v", expenses)
	}
	wantKeys(t, expenses[0], []string{"settlement_id", "occurred_at"}, []string{"usage_event_id", "group_id"})
	equalJSON(t, "expense", obj{"kind": expenses[0]["kind"], "amount": expenses[0]["amount"],
		"debtor": expenses[0]["debtor"].(obj)["id"], "creditor": expenses[0]["creditor"].(obj)["id"]},
		obj{"kind": "settlement", "amount": money("0.004"), "debtor": bob, "creditor": alice})
	if got := items(f.ok(200, carol, "GET", "/expenses", "")); len(got) != 0 {
		t.Errorf("carol's expenses = %v", got)
	}
	f.rejected(400, "validation_failed", "counterparty_id", alice, "GET", "/expenses?counterparty_id=bob", "")
	f.rejected(400, "validation_failed", "group_id", alice, "GET", "/expenses?group_id=trip", "")
	for _, list := range []string{"/expenses", "/settlements"} {
		for _, limit := range []string{"0", "101"} {
			f.rejected(400, "validation_failed", "limit", alice, "GET", list+"?limit="+limit, "")
		}
	}

	first := f.ok(200, alice, "GET", "/settlements?limit=1", "")
	next, _ := first["next_cursor"].(string)
	if len(items(first)) != 1 || items(first)[0]["id"] != id || next != id {
		t.Fatalf("first page = %v", first)
	}
	second := f.ok(200, alice, "GET", "/settlements?limit=1&cursor="+next, "")
	if len(items(second)) != 1 || items(second)[0]["id"] != max["id"] || second["next_cursor"] != nil {
		t.Fatalf("second page = %v", second)
	}
	if got := items(f.ok(200, carol, "GET", "/settlements", "")); len(got) != 0 {
		t.Errorf("carol's settlements = %v", got)
	}
}

func TestHandlerConflictMessages(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.friends(alice, bob)
	settle := func() string {
		created := f.ok(201, alice, "POST", "/settlements", `{"to_user_id":"`+bob+`","amount":{"amount":"1","currency":"USD"}}`)
		return created["id"].(string)
	}
	confirmed, rejected := settle(), settle()
	f.ok(200, bob, "POST", "/settlements/"+confirmed+"/confirm", "")
	f.ok(200, bob, "POST", "/settlements/"+rejected+"/reject", "")

	for _, c := range []struct{ state, id, decision, want string }{
		{"confirmed", confirmed, "confirm", "You already confirmed this payment."},
		{"confirmed", confirmed, "reject", "You already confirmed this payment."},
		{"rejected", rejected, "confirm", "You already rejected this payment."},
		{"rejected", rejected, "reject", "You already rejected this payment."},
	} {
		status, out := f.do(bob, "POST", "/settlements/"+c.id+"/"+c.decision, "")
		if e, _ := out["error"].(obj); status != http.StatusConflict || e["code"] != "conflict" || e["message"] != c.want {
			t.Errorf("%s a %s settlement = %d %v, want 409 conflict %q", c.decision, c.state, status, out, c.want)
		}
	}
}

func TestHandlerRoutes(t *testing.T) {
	f := newFixture(t)
	idempotent := map[string]bool{}
	for _, rt := range ledger.NewHandler(f.svc).Routes() {
		limit := api.NoLimit
		if rt.Pattern == "POST /settlements" {
			limit = api.SettlementLimit
		}
		if rt.Auth != api.Session || rt.RateLimit != limit {
			t.Errorf("%s: auth %v, rate limit %v", rt.Pattern, rt.Auth, rt.RateLimit)
		}
		idempotent[rt.Pattern] = rt.Idempotent
	}
	want := map[string]bool{"GET /usage": false, "GET /balances": false, "GET /expenses": false,
		"GET /settlements": false, "POST /settlements": true, "POST /settlements/{settlementId}/{decision}": false}
	if !maps.Equal(idempotent, want) {
		t.Fatalf("routes = %v, want %v", idempotent, want)
	}
}

func TestHandlerConcurrentConfirmsMoveTheBalanceOnce(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.friends(alice, bob)
	id := f.ok(201, alice, "POST", "/settlements", `{"to_user_id":"`+bob+`","amount":{"amount":"0.5","currency":"USD"}}`)["id"].(string)

	const n = 5
	codes := make([]int, n)
	f.confirmTogether(id, n, func(i int) { codes[i] = f.serve(bob, "POST", "/settlements/"+id+"/confirm", "").Code })

	slices.Sort(codes)
	if !slices.Equal(codes, []int{200, 409, 409, 409, 409}) {
		t.Fatalf("statuses = %v, want one 200 and four 409", codes)
	}
	equalJSON(t, "alice's balances", f.ok(200, alice, "GET", "/balances", "")["entries"],
		[]obj{{"counterparty": obj{"type": "user", "id": bob, "display_name": "bob"}, "net": money("0.5")}})
}
