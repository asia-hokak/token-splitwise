package resource

import (
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type obj = map[string]any

func (f *fixture) call(user, method, target, body string) (int, obj, string) {
	f.t.Helper()
	mux := http.NewServeMux()
	for _, rt := range Routes(f.s) {
		mux.HandleFunc(rt.Pattern, rt.Handler)
	}
	req := httptest.NewRequest(method, target, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	req = req.WithContext(api.WithPrincipal(req.Context(), user, "session"))
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, req)
	var out obj
	if rec.Body.Len() > 0 {
		if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
			f.t.Fatalf("%s %s: body is not a JSON object: %q", method, target, rec.Body)
		}
	}
	return rec.Code, out, rec.Body.String()
}

func (f *fixture) want(status int, user, method, target, body string) obj {
	f.t.Helper()
	got, out, raw := f.call(user, method, target, body)
	if got != status {
		f.t.Fatalf("%s %s = %d %s, want %d", method, target, got, raw, status)
	}
	return out
}

func (f *fixture) invalid(field, user, method, target, body string) {
	f.t.Helper()
	out := f.want(http.StatusBadRequest, user, method, target, body)
	e, _ := out["error"].(obj)
	fields, _ := e["fields"].(obj)
	if e["code"] != "validation_failed" || fields[field] == nil {
		f.t.Fatalf("%s %s error = %v, want validation_failed on %q", method, target, e, field)
	}
}

// onlyKeys enforces the contract's closed response shapes.
func onlyKeys(t *testing.T, o obj, allowed ...string) {
	t.Helper()
	for k := range o {
		if !slices.Contains(allowed, k) {
			t.Fatalf("unexpected key %q in %v", k, slices.Sorted(maps.Keys(o)))
		}
	}
}

func itemsOf(out obj) []obj {
	var list []obj
	for _, it := range out["items"].([]any) {
		list = append(list, it.(obj))
	}
	return list
}

func ids(list []obj, key func(obj) string) []string {
	out := make([]string, len(list))
	for i, o := range list {
		out[i] = key(o)
	}
	return out
}

func manyModels(n int) string {
	models := make([]string, n)
	for i := range models {
		models[i] = fmt.Sprintf(`"model-%d"`, i)
	}
	return strings.Join(models, ",")
}

func byID(o obj) string { return o["id"].(string) }

func borrowedID(o obj) string { return o["provider"].(obj)["id"].(string) }

func inADay() string { return time.Now().Add(24 * time.Hour).UTC().Format(time.RFC3339) }

func providerBody(credential, extra string) string {
	return `{"kind":"anthropic","display_name":"Claude","credential":"` + credential +
		`","models":["model-a","model-b"],"visibility":"friends"` + extra + `}`
}

func shareBody(providerID, grantee, extra string) string {
	return `{"provider_id":"` + providerID + `","grantee":` + grantee + `,"approval_mode":"auto","ends_at":"` +
		inADay() + `","models":["model-a"]` + extra + `}`
}

func userGrantee(id string) string  { return `{"type":"user","id":"` + id + `"}` }
func groupGrantee(id string) string { return `{"type":"group","id":"` + id + `"}` }

const unknownID = "0190c4b2-7a3e-7cde-8f00-123456789abc"

func TestProviderRoutes(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	const credential = "synthetic-credential-7f3a9c"

	created := f.want(http.StatusCreated, alice, "POST", "/providers", providerBody(credential, ""))
	onlyKeys(t, created, "id", "kind", "display_name", "base_url", "models", "visibility", "visible_group_ids",
		"credential_set", "credential_type", "subscription", "created_at")
	if created["credential_set"] != true || fmt.Sprint(created["models"]) != "[map[id:model-a] map[id:model-b]]" {
		t.Fatalf("created = %v", created)
	}
	id := created["id"].(string)

	for _, c := range []struct{ field, body string }{
		{"sec_unknown", providerBody(credential, `,"sec_unknown":true`)},
		{"models", strings.Replace(providerBody(credential, ""), `["model-a","model-b"]`, `[]`, 1)},
		{"kind", strings.Replace(providerBody(credential, ""), `"anthropic"`, `"sec_kind"`, 1)},
		{"display_name", strings.Replace(providerBody(credential, ""), `"Claude"`, `"   "`, 1)},
		{"display_name", strings.Replace(providerBody(credential, ""), `"Claude"`, `"\t\n"`, 1)},
		{"models", strings.Replace(providerBody(credential, ""), `"model-b"`, `"   "`, 1)},
		{"base_url", strings.Replace(providerBody(credential, `,"base_url":"https://127.0.0.1/v1"`), `"anthropic"`, `"openai_compatible"`, 1)},
		{"base_url", strings.Replace(providerBody(credential, ""), `"anthropic"`, `"openai_compatible"`, 1)},
		{"base_url", providerBody(credential, `,"base_url":"https://example.com/`+strings.Repeat("a", 2048)+`"`)},
		{"models", strings.Replace(providerBody(credential, ""), `"model-b"`, `"`+strings.Repeat("m", 129)+`"`, 1)},
		{"models", strings.Replace(providerBody(credential, ""), `"model-a","model-b"`, manyModels(101), 1)},
		{"visible_group_ids", strings.Replace(providerBody(credential, `,"visible_group_ids":[`+strings.Repeat(`"`+unknownID+`",`, 100)+`"`+unknownID+`"]`), `"friends"`, `"groups"`, 1)},
	} {
		f.invalid(c.field, alice, "POST", "/providers", c.body)
	}

	for _, target := range []string{"/providers", "/providers?limit=100", "/providers/" + id} {
		_, _, raw := f.call(alice, "GET", target, "")
		if !strings.Contains(raw, id) || strings.Contains(raw, credential) {
			t.Fatalf("GET %s = %s", target, raw)
		}
	}
	f.invalid("limit", alice, "GET", "/providers?limit=0", "")
	f.invalid("limit", alice, "GET", "/providers?limit=101", "")
	f.invalid("cursor", alice, "GET", "/providers?cursor="+strings.Repeat("a", 257), "")
	if list := itemsOf(f.want(http.StatusOK, bob, "GET", "/providers", "")); len(list) != 0 {
		t.Fatalf("bob sees %v", list)
	}

	for _, method := range []string{"GET", "PATCH", "DELETE"} {
		f.want(http.StatusNotFound, bob, method, "/providers/"+id, `{"display_name":"pwned"}`)
		f.want(http.StatusNotFound, alice, method, "/providers/has.dot", `{"display_name":"x"}`)
	}

	const rotated = "synthetic-credential-rotated-41be"
	_, _, raw := f.call(alice, "PATCH", "/providers/"+strings.ToUpper(id), `{"display_name":"Renamed","credential":"`+rotated+`"}`)
	if !strings.Contains(raw, `"display_name":"Renamed"`) || strings.Contains(raw, rotated) {
		t.Fatalf("PATCH = %s", raw)
	}
	f.invalid("base_url", alice, "PATCH", "/providers/"+id, `{"base_url":"https://127.0.0.1/v1"}`)
	f.invalid("models", alice, "PATCH", "/providers/"+id, `{"models":[]}`)
	f.invalid("display_name", alice, "PATCH", "/providers/"+id, `{"display_name":"\t\n"}`)
	f.invalid("models", alice, "PATCH", "/providers/"+id, `{"models":["model-a","\t"]}`)

	f.want(http.StatusNoContent, alice, "DELETE", "/providers/"+id, "")
	f.want(http.StatusNotFound, alice, "GET", "/providers/"+id, "")
}

func TestProviderSubscriptionFlag(t *testing.T) {
	f := newFixture(t)
	alice := f.user("alice")
	sub := func(o obj) any { return o["subscription"] }

	created := f.want(http.StatusCreated, alice, "POST", "/providers", providerBody("c", `,"subscription":true`))
	id := created["id"].(string)
	plain := f.want(http.StatusCreated, alice, "POST", "/providers", providerBody("c", ""))
	if sub(created) != true || sub(plain) != false {
		t.Fatalf("created subscription = %v and %v, want true and false", sub(created), sub(plain))
	}
	if got := sub(f.want(http.StatusOK, alice, "GET", "/providers/"+id, "")); got != true {
		t.Fatalf("GET subscription = %v", got)
	}
	for _, it := range itemsOf(f.want(http.StatusOK, alice, "GET", "/providers", "")) {
		if sub(it) != (it["id"] == id) {
			t.Fatalf("listed %v with subscription %v", it["id"], sub(it))
		}
	}

	for _, c := range []struct {
		body string
		want bool
	}{
		{`{"subscription":false}`, false},
		{`{"display_name":"Renamed"}`, false},
		{`{"subscription":true}`, true},
		{`{"models":["model-a","model-b"]}`, true},
	} {
		if got := sub(f.want(http.StatusOK, alice, "PATCH", "/providers/"+id, c.body)); got != c.want {
			t.Fatalf("PATCH %s subscription = %v, want %v", c.body, got, c.want)
		}
	}
	for _, c := range []struct{ method, target, body string }{
		{"POST", "/providers", providerBody("c", `,"subscription":1`)},
		{"PATCH", "/providers/" + id, `{"subscription":"yes"}`},
	} {
		e, _ := f.want(http.StatusBadRequest, alice, c.method, c.target, c.body)["error"].(obj)
		if fields, _ := e["fields"].(obj); e["code"] != "validation_failed" || fields["subscription"] != "has the wrong type" {
			t.Fatalf("%s non-boolean subscription = %v", c.method, e)
		}
	}
}

func TestShareRoutes(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.befriend(alice, bob)
	ours := f.group("ours", alice, bob)
	theirs := f.group("theirs", carol)
	p := f.provider(alice, visibilityFriends)

	sh := f.want(http.StatusCreated, alice, "POST", "/shares", shareBody(p.ID, userGrantee(bob), `,"usd_limit":{"amount":"10.00","currency":"USD"}`))
	onlyKeys(t, sh, "id", "provider", "lender", "grantee", "status", "approval_mode", "terms", "spent", "requests_used", "created_at")
	terms := sh["terms"].(obj)
	onlyKeys(t, terms, "starts_at", "ends_at", "usd_limit", "request_limit", "max_output_tokens", "models")
	if sh["status"] != "active" || fmt.Sprint(terms["usd_limit"]) != "map[amount:10 currency:USD]" ||
		fmt.Sprint(sh["spent"]) != "map[amount:0 currency:USD]" {
		t.Fatalf("share = %v", sh)
	}
	id := sh["id"].(string)

	for _, money := range []string{
		`{"amount":"1234567890","currency":"USD"}`,
		`{"amount":"0.00","currency":"USD"}`,
		`{"amount":"-1","currency":"USD"}`,
		`{"amount":"1","currency":"EUR"}`,
		`{"amount":"1"}`,
	} {
		f.invalid("usd_limit", alice, "POST", "/shares", shareBody(p.ID, userGrantee(bob), `,"usd_limit":`+money))
	}
	f.invalid("usd_limit.amount", alice, "POST", "/shares", shareBody(p.ID, userGrantee(bob), `,"usd_limit":{"amount":1.5,"currency":"USD"}`))
	f.invalid("sec_extra", alice, "POST", "/shares", shareBody(p.ID, userGrantee(bob), `,"usd_limit":{"amount":"1","currency":"USD","sec_extra":"x"}`))
	f.invalid("lender_id", alice, "POST", "/shares", shareBody(p.ID, userGrantee(bob), `,"lender_id":"x"`))
	f.invalid("request_limit", alice, "POST", "/shares", shareBody(p.ID, userGrantee(bob), `,"request_limit":1000000001`))
	f.invalid("max_output_tokens", alice, "POST", "/shares", shareBody(p.ID, userGrantee(bob), `,"max_output_tokens":1000001`))
	f.invalid("models", alice, "POST", "/shares", strings.Replace(shareBody(p.ID, userGrantee(bob), ""), `["model-a"]`, `["`+strings.Repeat("m", 129)+`"]`, 1))
	f.invalid("provider_id", alice, "POST", "/shares", `{}`)
	f.want(http.StatusNotFound, alice, "POST", "/shares", shareBody(unknownID, userGrantee(bob), ""))
	f.want(http.StatusNotFound, alice, "POST", "/shares", shareBody(p.ID, groupGrantee(theirs), ""))
	f.want(http.StatusForbidden, alice, "POST", "/shares", shareBody(p.ID, userGrantee(carol), ""))
	f.want(http.StatusCreated, alice, "POST", "/shares", shareBody(p.ID, groupGrantee(ours), ""))

	f.want(http.StatusOK, bob, "GET", "/shares/"+id, "")
	f.want(http.StatusNotFound, carol, "GET", "/shares/"+id, "")
	f.want(http.StatusNotFound, alice, "GET", "/shares/"+unknownID, "")
	if got := ids(itemsOf(f.want(http.StatusOK, alice, "GET", "/shares?status=active&limit=1", "")), byID); len(got) != 1 {
		t.Fatalf("limit=1 returned %v", got)
	}
	if got := itemsOf(f.want(http.StatusOK, bob, "GET", "/shares", "")); len(got) != 0 {
		t.Fatalf("grantee lists lender's shares: %v", got)
	}
	f.invalid("status", alice, "GET", "/shares?status=bogus", "")

	f.want(http.StatusNotFound, bob, "PATCH", "/shares/"+id, `{"models":["model-b"]}`)
	f.invalid("request_limit", alice, "PATCH", "/shares/"+id, `{"request_limit":0}`)
	f.invalid("request_limit", alice, "PATCH", "/shares/"+id, `{"request_limit":1000000001}`)
	f.invalid("max_output_tokens", alice, "PATCH", "/shares/"+id, `{"max_output_tokens":1000001}`)
	f.invalid("models", alice, "PATCH", "/shares/"+id, `{"models":[`+manyModels(101)+`]}`)
	f.want(http.StatusOK, alice, "PATCH", "/shares/"+id, `{"request_limit":1000000000,"max_output_tokens":1000000}`)
	f.invalid("usd_limit", alice, "PATCH", "/shares/"+id, `{"usd_limit":{"amount":"0","currency":"USD"}}`)
	if out := f.want(http.StatusOK, alice, "PATCH", "/shares/"+id, `{"request_limit":100}`); out["terms"].(obj)["usd_limit"] == nil {
		t.Fatal("PATCH without usd_limit removed the cap")
	}
	out := f.want(http.StatusOK, alice, "PATCH", "/shares/"+id, `{"usd_limit":null}`)
	if _, ok := out["terms"].(obj)["usd_limit"]; ok || out["terms"].(obj)["request_limit"] != float64(100) {
		t.Fatalf("usd_limit null = %v", out["terms"])
	}

	for _, action := range []string{"pause", "resume", "revoke"} {
		f.want(http.StatusNotFound, bob, "POST", "/shares/"+id+"/"+action, "")
	}
	f.want(http.StatusNotFound, alice, "POST", "/shares/"+id+"/delete", "")
	f.want(http.StatusNotFound, alice, "POST", "/shares/has.dot/pause", "")
	for _, step := range [][2]string{{"pause", "paused"}, {"resume", "active"}, {"revoke", "revoked"}} {
		if got := f.want(http.StatusOK, alice, "POST", "/shares/"+id+"/"+step[0], "")["status"]; got != step[1] {
			t.Fatalf("%s: status = %v", step[0], got)
		}
	}
	f.want(http.StatusConflict, alice, "POST", "/shares/"+id+"/revoke", "")
}

func TestBorrowRoute(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.befriend(alice, bob)
	f.befriend(bob, carol)
	theirs := f.group("theirs", carol, alice)
	p := f.provider(alice, visibilityFriends)
	groupOnly := f.provider(carol, visibilityGroups, theirs)
	sh := f.share(alice, p.ID, toUser(bob), approvalAuto, f.terms())

	list := itemsOf(f.want(http.StatusOK, bob, "GET", "/borrow", ""))
	if got := ids(list, borrowedID); !slices.Contains(got, p.ID) || slices.Contains(got, groupOnly.ID) {
		t.Fatalf("bob borrows %v", got)
	}
	for _, b := range list {
		onlyKeys(t, b, "provider", "owner", "via", "usable", "share", "remaining", "pending_request_id")
		if borrowedID(b) == p.ID && (b["usable"] != true || b["share"].(obj)["id"] != sh.ID) {
			t.Fatalf("borrowable = %v", b)
		}
	}
	if e, _ := f.want(http.StatusNotFound, bob, "GET", "/borrow?group_id="+theirs, "")["error"].(obj); e["code"] != "not_found" {
		t.Fatalf("group filter on a group bob is not in = %v", e)
	}
	if got := ids(itemsOf(f.want(http.StatusOK, alice, "GET", "/borrow?group_id="+theirs, "")), borrowedID); !slices.Contains(got, groupOnly.ID) {
		t.Fatalf("member alice borrows %v", got)
	}
	f.invalid("group_id", bob, "GET", "/borrow?group_id=nope", "")
	f.invalid("limit", bob, "GET", "/borrow?limit=0", "")

	unshared := f.provider(alice, visibilityFriends)
	first := f.want(http.StatusOK, bob, "GET", "/borrow?limit=1", "")
	if got := ids(itemsOf(first), borrowedID); !slices.Equal(got, []string{p.ID}) || first["next_cursor"] != sh.ID {
		t.Fatalf("first page = %v, next_cursor %v; want the usable share's item, then its share id", got, first["next_cursor"])
	}
	second := f.want(http.StatusOK, bob, "GET", "/borrow?limit=1&cursor="+sh.ID, "")
	if got := ids(itemsOf(second), borrowedID); !slices.Equal(got, []string{unshared.ID}) || second["next_cursor"] != nil {
		t.Fatalf("second page = %v, next_cursor %v", got, second["next_cursor"])
	}
}

func TestBidiControlsRefused(t *testing.T) {
	f := newFixture(t)
	owner, asker := f.user("owner"), f.user("asker")
	f.befriend(owner, asker)
	p := f.provider(owner, visibilityFriends)

	for _, tc := range []struct{ field, user, method, target, body string }{
		{"display_name", owner, "POST", "/providers", strings.Replace(providerBody("synthetic-credential-7f3a9c", ""), `"Claude"`, `"Claude\u202e"`, 1)},
		{"display_name", owner, "PATCH", "/providers/" + p.ID, `{"display_name":"Clau\u2068de"}`},
		{"models", owner, "POST", "/providers", strings.Replace(providerBody("synthetic-credential-7f3a9c", ""), `"model-b"`, `"model-\u202eb"`, 1)},
		{"models", owner, "PATCH", "/providers/" + p.ID, `{"models":["model-a","model-\u2068b"]}`},
		{"message", asker, "POST", "/share-requests", `{"provider_id":"` + p.ID + `","terms":{"ends_at":"` + inADay() + `","models":["model-a"]},"message":"pay \u202bme"}`},
	} {
		code, out, raw := f.call(tc.user, tc.method, tc.target, tc.body)
		e, _ := out["error"].(obj)
		fields, _ := e["fields"].(obj)
		if code != http.StatusBadRequest || e["code"] != "validation_failed" || fields[tc.field] == nil {
			t.Errorf("%s %s = %d %s, want validation_failed on %q", tc.method, tc.target, code, raw, tc.field)
		}
	}
}

func TestShareRequestRoutes(t *testing.T) {
	f := newFixture(t)
	owner, asker, stranger := f.user("owner"), f.user("asker"), f.user("stranger")
	f.befriend(owner, asker)
	p := f.provider(owner, visibilityFriends)
	ask := `{"provider_id":"` + p.ID + `","terms":{"ends_at":"` + inADay() + `","models":["model-a"]},"message":"please"}`
	counter := `{"ends_at":"` + inADay() + `","models":["model-a"],"request_limit":10}`

	req := f.want(http.StatusCreated, asker, "POST", "/share-requests", ask)
	onlyKeys(t, req, "id", "provider_id", "requester", "owner", "status", "terms", "counter_terms", "message", "share_id",
		"created_at", "updated_at")
	id := req["id"].(string)
	f.want(http.StatusConflict, asker, "POST", "/share-requests", ask)
	f.invalid("provider_id", asker, "POST", "/share-requests", `{}`)
	f.invalid("terms", asker, "POST", "/share-requests", `{"provider_id":"`+p.ID+`"}`)
	f.invalid("ends_at", asker, "POST", "/share-requests", `{"provider_id":"`+p.ID+`","terms":{"models":["model-a"]}}`)
	f.invalid("spent", asker, "POST", "/share-requests", `{"provider_id":"`+p.ID+`","terms":{"ends_at":"`+inADay()+`","models":["model-a"],"spent":{}}}`)
	f.want(http.StatusNotFound, asker, "POST", "/share-requests", strings.Replace(ask, p.ID, unknownID, 1))
	f.want(http.StatusNotFound, stranger, "POST", "/share-requests", ask)

	if got := ids(itemsOf(f.want(http.StatusOK, owner, "GET", "/share-requests", "")), byID); !slices.Equal(got, []string{id}) {
		t.Fatalf("incoming = %v", got)
	}
	if got := ids(itemsOf(f.want(http.StatusOK, asker, "GET", "/share-requests?direction=outgoing&status=pending", "")), byID); !slices.Equal(got, []string{id}) {
		t.Fatalf("outgoing = %v", got)
	}
	if got := itemsOf(f.want(http.StatusOK, stranger, "GET", "/share-requests?direction=outgoing", "")); len(got) != 0 {
		t.Fatalf("stranger sees %v", got)
	}
	f.invalid("direction", owner, "GET", "/share-requests?direction=sideways", "")

	for _, action := range []string{"accept", "decline", "counter"} {
		f.want(http.StatusNotFound, stranger, "POST", "/share-requests/"+id+"/"+action, counter)
		f.want(http.StatusNotFound, owner, "POST", "/share-requests/"+unknownID+"/"+action, counter)
		f.want(http.StatusNotFound, owner, "POST", "/share-requests/has.dot/"+action, counter)
	}
	f.invalid("ends_at", owner, "POST", "/share-requests/"+id+"/counter", `{}`)
	f.invalid("request_limit", owner, "POST", "/share-requests/"+id+"/counter", strings.Replace(counter, "10}", "1000000001}", 1))
	f.invalid("body", owner, "POST", "/share-requests/"+id+"/counter", "")

	out := f.want(http.StatusOK, owner, "POST", "/share-requests/"+id+"/counter", counter)
	if out["status"] != "countered" || out["counter_terms"].(obj)["request_limit"] != float64(10) {
		t.Fatalf("countered = %v", out)
	}
	f.want(http.StatusConflict, owner, "POST", "/share-requests/"+id+"/accept", "")
	out = f.want(http.StatusOK, asker, "POST", "/share-requests/"+id+"/accept", "")
	if out["status"] != "accepted" || out["share_id"] == nil {
		t.Fatalf("accepted = %v", out)
	}
	f.want(http.StatusOK, asker, "GET", "/shares/"+out["share_id"].(string), "")
	f.want(http.StatusConflict, asker, "POST", "/share-requests/"+id+"/decline", "")

	second := f.want(http.StatusCreated, asker, "POST", "/share-requests", ask)["id"].(string)
	f.want(http.StatusConflict, asker, "POST", "/share-requests/"+second+"/decline", "")
	if got := f.want(http.StatusOK, owner, "POST", "/share-requests/"+second+"/decline", "")["status"]; got != "declined" {
		t.Fatalf("declined status = %v", got)
	}
}

func TestGroupShareRequestShowsTheGroup(t *testing.T) {
	f := newFixture(t)
	owner, asker := f.user("owner"), f.user("asker")
	g := f.group("Night Shift", owner, asker)
	p := f.provider(owner, visibilityGroups, g)
	body := `{"provider_id":"` + p.ID + `","group_id":"` + g + `","terms":{"ends_at":"` + inADay() + `","models":["model-a"]}}`

	req := f.want(http.StatusCreated, asker, "POST", "/share-requests", body)
	if fmt.Sprint(req["group"]) != fmt.Sprintf("map[id:%s name:Night Shift]", g) {
		t.Fatalf("group = %v", req["group"])
	}
	id := req["id"].(string)
	for _, list := range []obj{
		f.want(http.StatusOK, owner, "GET", "/share-requests", ""),
		f.want(http.StatusOK, asker, "GET", "/share-requests?direction=outgoing", ""),
	} {
		if items := itemsOf(list); len(items) != 1 || items[0]["group"].(obj)["id"] != g {
			t.Fatalf("listed = %v", items)
		}
	}
	accepted := f.want(http.StatusOK, owner, "POST", "/share-requests/"+id+"/accept", "")
	if accepted["group"].(obj)["name"] != "Night Shift" {
		t.Fatalf("accepted = %v", accepted)
	}

	var asked, decided string
	if err := f.pool.QueryRow(f.ctx, `SELECT
			(SELECT body FROM notifications WHERE user_id = $1 AND kind = 'share_request'),
			(SELECT body FROM notifications WHERE user_id = $2 AND kind = 'share_request_decided')`,
		owner, asker).Scan(&asked, &decided); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(asked, `"Night Shift"`) || !strings.Contains(decided, `"Night Shift"`) {
		t.Fatalf("notification bodies = %q, %q", asked, decided)
	}
}

func TestConflictMessages(t *testing.T) {
	f := newFixture(t)
	n := 0
	user := func() string {
		n++
		return f.user(fmt.Sprintf("user%d", n))
	}
	friends := func() (string, string) {
		a, b := user(), user()
		f.befriend(a, b)
		return a, b
	}
	share := func(terms shareTerms) (string, string) {
		lender, borrower := friends()
		p := f.provider(lender, visibilityFriends)
		return lender, f.share(lender, p.ID, toUser(borrower), approvalAuto, terms).ID
	}
	changeShare := func(lender, id, action string) {
		if _, err := f.s.changeShareState(f.ctx, lender, id, action); err != nil {
			t.Fatal(err)
		}
	}
	ask := func(asker string, p provider, group string, terms shareTerms) string {
		r, err := f.s.createShareRequest(f.ctx, asker, shareRequestCreate{ProviderID: p.ID, GroupID: group, Terms: terms})
		if err != nil {
			t.Fatal(err)
		}
		return r.ID
	}
	friendRequest := func() (owner, asker string, p provider, id string) {
		owner, asker = friends()
		p = f.provider(owner, visibilityFriends)
		return owner, asker, p, ask(asker, p, "", f.terms())
	}
	groupRequest := func() (owner, asker, group, id string) {
		owner, asker = user(), user()
		group = f.group("g", user(), owner, asker)
		p := f.provider(owner, visibilityGroups, group)
		return owner, asker, group, ask(asker, p, group, f.terms())
	}
	counter := func(owner, id string) {
		if _, err := f.s.counterShareRequest(f.ctx, owner, id, f.terms()); err != nil {
			t.Fatal(err)
		}
	}
	decline := func(owner, id string) {
		if _, err := f.s.declineShareRequest(f.ctx, owner, id); err != nil {
			t.Fatal(err)
		}
	}
	leave := func(group, member string) {
		f.exec(`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, group, member)
	}
	post := func(user, path, body string) [4]string { return [4]string{user, "POST", path, body} }

	cases := []struct {
		name, want string
		setup      func() [4]string
	}{
		{"edit a revoked share", "This share was revoked.", func() [4]string {
			lender, id := share(f.terms())
			changeShare(lender, id, actionRevoke)
			return [4]string{lender, "PATCH", "/shares/" + id, `{"request_limit":5}`}
		}},
		{"edit an expired share", "This share has expired.", func() [4]string {
			lender, id := share(f.terms())
			f.exec(`UPDATE shares SET status = 'expired' WHERE id = $1`, id)
			return [4]string{lender, "PATCH", "/shares/" + id, `{"request_limit":5}`}
		}},
		{"revoke a revoked share", "This share was revoked.", func() [4]string {
			lender, id := share(f.terms())
			changeShare(lender, id, actionRevoke)
			return post(lender, "/shares/"+id+"/revoke", "")
		}},
		{"pause a paused share", "This share is already paused.", func() [4]string {
			lender, id := share(f.terms())
			changeShare(lender, id, actionPause)
			return post(lender, "/shares/"+id+"/pause", "")
		}},
		{"pause a scheduled share", "Only an active share can be paused.", func() [4]string {
			terms := f.terms()
			starts := f.now.Add(time.Hour)
			terms.StartsAt = &starts
			lender, id := share(terms)
			return post(lender, "/shares/"+id+"/pause", "")
		}},
		{"resume an active share", "This share is not paused.", func() [4]string {
			lender, id := share(f.terms())
			return post(lender, "/shares/"+id+"/resume", "")
		}},
		{"remove a shared model", "A share still grants a model you are removing; revoke or change that share first.", func() [4]string {
			lender, borrower := friends()
			p := f.provider(lender, visibilityFriends)
			f.share(lender, p.ID, toUser(borrower), approvalAuto, f.terms("model-a"))
			return [4]string{lender, "PATCH", "/providers/" + p.ID, `{"models":["model-b"]}`}
		}},
		{"ask twice", "You already have an open request for this provider.", func() [4]string {
			_, asker, p, _ := friendRequest()
			return post(asker, "/share-requests", `{"provider_id":"`+p.ID+`","terms":{"ends_at":"`+inADay()+`","models":["model-a"]}}`)
		}},
		{"accept after the provider is deleted", "This provider was deleted.", func() [4]string {
			owner, asker, p, id := friendRequest()
			counter(owner, id)
			if err := f.s.deleteProvider(f.ctx, owner, p.ID); err != nil {
				t.Fatal(err)
			}
			return post(asker, "/share-requests/"+id+"/accept", "")
		}},
		{"accept a declined request", "This request was withdrawn or already answered.", func() [4]string {
			owner, _, _, id := friendRequest()
			decline(owner, id)
			return post(owner, "/share-requests/"+id+"/accept", "")
		}},
		{"accept your own counter", "This request is waiting for the other person's answer.", func() [4]string {
			owner, _, _, id := friendRequest()
			counter(owner, id)
			return post(owner, "/share-requests/"+id+"/accept", "")
		}},
		{"accept after the requester left the group", "The requester is no longer in the group.", func() [4]string {
			owner, asker, group, id := groupRequest()
			leave(group, asker)
			return post(owner, "/share-requests/"+id+"/accept", "")
		}},
		{"accept a counter after the owner left the group", "The provider's owner is no longer in the group.", func() [4]string {
			owner, asker, group, id := groupRequest()
			counter(owner, id)
			leave(group, owner)
			return post(asker, "/share-requests/"+id+"/accept", "")
		}},
		{"accept after you left the group", "You are no longer in the group.", func() [4]string {
			owner, _, group, id := groupRequest()
			leave(group, owner)
			return post(owner, "/share-requests/"+id+"/accept", "")
		}},
		{"accept after unfriending", "You are no longer friends with the requester.", func() [4]string {
			owner, asker, _, id := friendRequest()
			f.unfriend(owner, asker)
			return post(owner, "/share-requests/"+id+"/accept", "")
		}},
		{"accept a counter after unfriending", "You are no longer friends with the provider's owner.", func() [4]string {
			owner, asker, _, id := friendRequest()
			counter(owner, id)
			f.unfriend(owner, asker)
			return post(asker, "/share-requests/"+id+"/accept", "")
		}},
		{"accept after the end date", "The requested end date has already passed.", func() [4]string {
			owner, _, _, id := friendRequest()
			f.exec(`UPDATE share_requests SET terms = jsonb_set(terms, '{ends_at}', to_jsonb($2::text)) WHERE id = $1`,
				id, f.now.Add(-time.Hour).Format(time.RFC3339))
			return post(owner, "/share-requests/"+id+"/accept", "")
		}},
		{"accept a model the provider dropped", "The requested terms no longer fit this provider.", func() [4]string {
			owner, _, p, id := friendRequest()
			if _, err := f.s.updateProvider(f.ctx, owner, p.ID, providerUpdate{Models: []string{"model-b"}}); err != nil {
				t.Fatal(err)
			}
			return post(owner, "/share-requests/"+id+"/accept", "")
		}},
		{"decline an answered request", "This request was withdrawn or already answered.", func() [4]string {
			owner, _, _, id := friendRequest()
			decline(owner, id)
			return post(owner, "/share-requests/"+id+"/decline", "")
		}},
		{"decline your own request", "This request is waiting for the other person's answer.", func() [4]string {
			_, asker, _, id := friendRequest()
			return post(asker, "/share-requests/"+id+"/decline", "")
		}},
		{"counter as the requester", "Only the provider's owner can counter this request.", func() [4]string {
			_, asker, _, id := friendRequest()
			return post(asker, "/share-requests/"+id+"/counter", `{"ends_at":"`+inADay()+`","models":["model-a"]}`)
		}},
		{"counter an answered request", "This request was withdrawn or already answered.", func() [4]string {
			owner, _, _, id := friendRequest()
			decline(owner, id)
			return post(owner, "/share-requests/"+id+"/counter", `{"ends_at":"`+inADay()+`","models":["model-a"]}`)
		}},
	}
	for _, c := range cases {
		r := c.setup()
		status, out, raw := f.call(r[0], r[1], r[2], r[3])
		if e, _ := out["error"].(obj); status != http.StatusConflict || e["code"] != "conflict" || e["message"] != c.want {
			t.Errorf("%s: %s %s = %d %s, want 409 conflict %q", c.name, r[1], r[2], status, raw, c.want)
		}
	}
}

func TestBareConflictIsStill409(t *testing.T) {
	for _, err := range []error{errConflict, fmt.Errorf("resource: wrapped: %w", errConflict)} {
		rec := httptest.NewRecorder()
		writeError(rec, httptest.NewRequest("POST", "/shares", nil), err)
		var out struct {
			Error struct{ Code, Message string }
		}
		if jerr := json.Unmarshal(rec.Body.Bytes(), &out); jerr != nil || rec.Code != http.StatusConflict ||
			out.Error.Code != "conflict" || out.Error.Message != "This changed in the meantime; check it and try again." {
			t.Errorf("%v: %d %s", err, rec.Code, rec.Body)
		}
	}
}
