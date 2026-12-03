package ledger_test

import (
	"slices"
	"testing"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

type entry struct {
	typ, name string
	net       int64
}

func entries(b ledger.BalanceSummary) []entry {
	out := []entry{}
	for _, e := range b.Entries {
		out = append(out, entry{e.Counterparty.Type, e.Counterparty.DisplayName, e.Net.Nanos()})
	}
	return out
}

func TestBalancesPerUserAndPerGroup(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, dave := f.user("alice"), f.user("bob"), f.user("carol"), f.user("dave")
	f.friends(alice, dave)
	trip := f.group("trip", bob, alice, carol)
	pAlice, pBob := f.provider(alice, "anthropic"), f.provider(bob, "anthropic")

	const m = opusInputNano * 1000
	f.record(f.usage(pBob, f.share(pBob, bob, alice, ""), alice, bob, "", 1000))
	f.record(f.usage(pAlice, f.share(pAlice, alice, dave, ""), dave, alice, "", 500))
	groupShare := f.share(pBob, bob, "", trip)
	f.record(f.usage(pBob, groupShare, alice, bob, trip, 2000))
	f.record(f.usage(pBob, groupShare, carol, bob, trip, 500))

	tests := []struct {
		user                     string
		want                     []entry
		total, youOwe, youAreOwd int64
	}{
		{alice, []entry{{"user", "bob", -m}, {"user", "dave", m / 2}, {"group", "trip", -2 * m}}, -2.5 * m, 3 * m, m / 2},
		{bob, []entry{{"user", "alice", m}, {"group", "trip", 2.5 * m}}, 3.5 * m, 0, 3.5 * m},
		{carol, []entry{{"group", "trip", -m / 2}}, -m / 2, m / 2, 0},
		{dave, []entry{{"user", "alice", -m / 2}}, -m / 2, m / 2, 0},
	}
	for _, tt := range tests {
		b := f.balances(tt.user)
		if got := entries(b); !slices.Equal(got, tt.want) {
			t.Errorf("entries = %v, want %v", got, tt.want)
		}
		if b.Total.Nanos() != tt.total || b.YouOwe.Nanos() != tt.youOwe || b.YouAreOwed.Nanos() != tt.youAreOwd {
			t.Errorf("total %v, you owe %v, you are owed %v; want %d, %d, %d",
				b.Total, b.YouOwe, b.YouAreOwed, tt.total, tt.youOwe, tt.youAreOwd)
		}
	}
	if net(f.balances(alice), trip) != -2*m || net(f.balances(bob), trip) != 2.5*m {
		t.Error("group entry ids are not the group id")
	}

	st, err := f.svc.CreateSettlement(f.ctx, dave, alice, "", usd(m/2), "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.svc.RespondSettlement(f.ctx, alice, st.ID, true); err != nil {
		t.Fatal(err)
	}
	if got := entries(f.balances(dave)); len(got) != 0 {
		t.Fatalf("dave's entries after settling = %v, want none", got)
	}
	if got := entries(f.balances(alice)); !slices.Equal(got, []entry{{"user", "bob", -m}, {"group", "trip", -2 * m}}) {
		t.Fatalf("alice's entries after dave settled = %v", got)
	}

	t.Run("expenses", func(t *testing.T) {
		list := func(counterparty, group string) []ledger.Expense {
			t.Helper()
			out, err := f.svc.Expenses(f.ctx, alice, counterparty, group, api.PageParams{Limit: 10})
			if err != nil {
				t.Fatal(err)
			}
			return out
		}
		all := list("", "")
		if len(all) != 4 {
			t.Fatalf("alice's expenses = %d, want 4", len(all))
		}
		newest := all[0]
		if newest.Kind != "settlement" || newest.SettlementID != st.ID || newest.UsageEventID != "" ||
			newest.Debtor.ID != alice || newest.Creditor.Handle != "dave" || newest.Amount.Nanos() != m/2 {
			t.Fatalf("newest expense = %+v", newest)
		}
		if oldest := all[3]; oldest.Kind != "usage" || oldest.UsageEventID == "" || oldest.Debtor.ID != alice ||
			oldest.Creditor.ID != bob || oldest.GroupID != "" || oldest.Amount.Nanos() != m {
			t.Fatalf("oldest expense = %+v", oldest)
		}
		if got := list(bob, ""); len(got) != 2 {
			t.Fatalf("expenses with bob = %d, want 2", len(got))
		}
		if got := list("", trip); len(got) != 1 || got[0].GroupID != trip {
			t.Fatalf("expenses in trip = %+v", got)
		}
		if got := list(carol, ""); len(got) != 0 {
			t.Fatalf("expenses with carol = %d, want 0", len(got))
		}
		_, err := f.svc.Expenses(f.ctx, alice, "bob", "", api.PageParams{Limit: 10})
		wantValidation(t, err, "counterparty_id")
		_, err = f.svc.Expenses(f.ctx, alice, "", "trip", api.PageParams{Limit: 10})
		wantValidation(t, err, "group_id")
		if got, err := f.svc.Expenses(f.ctx, carol, alice, "", api.PageParams{Limit: 10}); err != nil || len(got) != 0 {
			t.Fatalf("carol filtered by alice sees %v, %v", got, err)
		}
	})
}

func walk[T any](t *testing.T, limit int, list func(api.PageParams) ([]T, error), id func(T) string) [][]string {
	t.Helper()
	var pages [][]string
	cursor := ""
	for {
		rows, err := list(api.PageParams{Limit: limit, Cursor: cursor})
		if err != nil {
			t.Fatal(err)
		}
		if len(rows) > limit+1 {
			t.Fatalf("got %d rows for limit %d", len(rows), limit)
		}
		more := len(rows) > limit
		if more {
			rows = rows[:limit]
		}
		var page []string
		for _, r := range rows {
			page = append(page, id(r))
		}
		pages = append(pages, page)
		if !more {
			return pages
		}
		cursor = page[len(page)-1]
	}
}

func TestPagination(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.friends(alice, bob)
	var created []string
	for range 5 {
		st, err := f.svc.CreateSettlement(f.ctx, alice, bob, "", usd(1), "")
		if err != nil {
			t.Fatal(err)
		}
		if _, err := f.svc.RespondSettlement(f.ctx, bob, st.ID, true); err != nil {
			t.Fatal(err)
		}
		created = append(created, st.ID)
	}
	newestFirst := slices.Clone(created)
	slices.Reverse(newestFirst)

	settlements := func(p api.PageParams) ([]ledger.Settlement, error) { return f.svc.Settlements(f.ctx, alice, p) }
	expenses := func(p api.PageParams) ([]ledger.Expense, error) { return f.svc.Expenses(f.ctx, bob, "", "", p) }

	for _, tt := range []struct {
		limit int
		sizes []int
	}{{1, []int{1, 1, 1, 1, 1}}, {2, []int{2, 2, 1}}, {4, []int{4, 1}}, {5, []int{5}}, {100, []int{5}}} {
		for name, pages := range map[string][][]string{
			"settlements": walk(t, tt.limit, settlements, func(s ledger.Settlement) string { return s.ID }),
			"expenses":    walk(t, tt.limit, expenses, func(e ledger.Expense) string { return e.SettlementID }),
		} {
			var sizes []int
			var all []string
			for _, p := range pages {
				sizes = append(sizes, len(p))
				all = append(all, p...)
			}
			if !slices.Equal(sizes, tt.sizes) || !slices.Equal(all, newestFirst) {
				t.Errorf("%s limit %d: page sizes %v (want %v), order %v (want %v)",
					name, tt.limit, sizes, tt.sizes, all, newestFirst)
			}
		}
	}

	if got, err := f.svc.Settlements(f.ctx, alice, api.PageParams{Limit: 10, Cursor: created[0]}); err != nil || len(got) != 0 {
		t.Fatalf("page after the oldest = %v, %v", got, err)
	}
	for _, p := range []api.PageParams{{Limit: 0}, {Limit: 101}} {
		_, err := f.svc.Settlements(f.ctx, alice, p)
		wantValidation(t, err, "limit")
	}
	_, err := f.svc.Settlements(f.ctx, alice, api.PageParams{Limit: 10, Cursor: "abc"})
	wantValidation(t, err, "cursor")
}

func TestBalancesOverflow(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.friends(bob, alice)
	f.friends(bob, carol)
	const maxRequest = 999_999_999_999_999_999 // largest request amount, 999999999.999999999
	settle := func(to string, times int) {
		t.Helper()
		for range times {
			st, err := f.svc.CreateSettlement(f.ctx, bob, to, "", usd(maxRequest), "")
			if err != nil {
				t.Fatal(err)
			}
			if _, err := f.svc.RespondSettlement(f.ctx, to, st.ID, true); err != nil {
				t.Fatal(err)
			}
		}
	}
	wantInternal := func(user string) {
		t.Helper()
		_, err := f.svc.Balances(f.ctx, user)
		wantErr(t, err, accounting.ErrOverflow)
		f.rejected(500, "internal", "", user, "GET", "/balances", "")
	}

	settle(alice, 9)
	got := f.ok(200, alice, "GET", "/balances", "")
	equalJSON(t, "total", got["total"], money("-8999999999.999999991"))
	equalJSON(t, "you owe", got["you_owe"], money("8999999999.999999991"))

	settle(carol, 1) // bob's two nets fit int64, their total does not
	wantInternal(bob)

	settle(alice, 1) // alice's single net, summed in SQL, leaves int64
	wantInternal(alice)
}
