package ledger_test

import (
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/accounting/ledger"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
)

func usd(nanos int64) accounting.Money { return accounting.FromNanos(nanos) }

func (f *fixture) notificationKinds(user string) []string {
	f.t.Helper()
	rows, err := f.pool.Query(f.ctx, `SELECT kind FROM notifications WHERE user_id = $1 ORDER BY id`, user)
	if err != nil {
		f.t.Fatal(err)
	}
	defer rows.Close()
	var kinds []string
	for rows.Next() {
		var k string
		if err := rows.Scan(&k); err != nil {
			f.t.Fatal(err)
		}
		kinds = append(kinds, k)
	}
	return kinds
}

func TestSettlementLifecycle(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	f.friends(alice, bob)
	provider := f.provider(bob, "anthropic")
	const debt = 10_000 * opusInputNano
	f.record(f.usage(provider, f.share(provider, bob, alice, ""), alice, bob, "", 10_000))
	if got := net(f.balances(alice), bob); got != -debt {
		t.Fatalf("alice's net with bob = %d, want %d", got, -debt)
	}

	const paid = 15_000_000
	st, err := f.svc.CreateSettlement(f.ctx, alice, bob, "", usd(paid), "lunch")
	if err != nil {
		t.Fatal(err)
	}
	if st.Status != ledger.SettlementPending || st.From.ID != alice || st.To.Handle != "bob" ||
		st.Amount.Nanos() != paid || st.Note != "lunch" || st.ResolvedAt != nil || st.GroupID != "" {
		t.Fatalf("created = %+v", st)
	}
	if kinds := f.notificationKinds(bob); len(kinds) != 1 || kinds[0] != "settlement_proposed" {
		t.Fatalf("bob's notifications = %v", kinds)
	}
	if got := net(f.balances(alice), bob); got != -debt {
		t.Fatalf("a pending settlement moved the balance to %d", got)
	}
	settlementExpenses := func(t *testing.T) []ledger.Expense {
		t.Helper()
		all, err := f.svc.Expenses(f.ctx, alice, bob, "", api.PageParams{Limit: 10})
		if err != nil {
			t.Fatal(err)
		}
		return slices.DeleteFunc(all, func(e ledger.Expense) bool { return e.Kind != "settlement" })
	}
	if got := settlementExpenses(t); len(got) != 0 {
		t.Fatalf("a pending settlement is listed as an expense: %+v", got)
	}

	t.Run("only the recipient decides", func(t *testing.T) {
		_, err := f.svc.RespondSettlement(f.ctx, alice, st.ID, true)
		wantErr(t, err, ledger.ErrForbidden)
		_, err = f.svc.RespondSettlement(f.ctx, carol, st.ID, true)
		wantErr(t, err, ledger.ErrNotFound)
		_, err = f.svc.RespondSettlement(f.ctx, bob, "not-a-uuid", true)
		wantErr(t, err, ledger.ErrNotFound)
		_, err = f.svc.RespondSettlement(f.ctx, bob, "0190a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b", true)
		wantErr(t, err, ledger.ErrNotFound)
		if n := f.ledgerRows(); n != 1 {
			t.Fatalf("ledger rows = %d, want only the usage entry", n)
		}
	})

	t.Run("reject posts nothing", func(t *testing.T) {
		other, err := f.svc.CreateSettlement(f.ctx, alice, bob, "", usd(1), "")
		if err != nil {
			t.Fatal(err)
		}
		rejected, err := f.svc.RespondSettlement(f.ctx, bob, other.ID, false)
		if err != nil || rejected.Status != ledger.SettlementRejected || rejected.ResolvedAt == nil {
			t.Fatalf("reject = %+v, %v", rejected, err)
		}
		if got := net(f.balances(alice), bob); got != -debt {
			t.Fatalf("a rejected settlement moved the balance to %d", got)
		}
		if got := settlementExpenses(t); len(got) != 0 {
			t.Fatalf("a rejected settlement is listed as an expense: %+v", got)
		}
		_, err = f.svc.RespondSettlement(f.ctx, bob, other.ID, true)
		wantErr(t, err, ledger.ErrConflict)
	})

	t.Run("confirm offsets the debt once", func(t *testing.T) {
		confirmed, err := f.svc.RespondSettlement(f.ctx, bob, st.ID, true)
		if err != nil || confirmed.Status != ledger.SettlementConfirmed || confirmed.ResolvedAt == nil {
			t.Fatalf("confirm = %+v, %v", confirmed, err)
		}
		if got := net(f.balances(alice), bob); got != paid-debt {
			t.Fatalf("alice's net with bob = %d, want %d", got, paid-debt)
		}
		if got := net(f.balances(bob), alice); got != debt-paid {
			t.Fatalf("bob's net with alice = %d, want %d", got, debt-paid)
		}
		_, err = f.svc.RespondSettlement(f.ctx, bob, st.ID, true)
		wantErr(t, err, ledger.ErrConflict)
		_, err = f.svc.RespondSettlement(f.ctx, bob, st.ID, false)
		wantErr(t, err, ledger.ErrConflict)
		if n := f.count(`SELECT count(*) FROM ledger_entries WHERE settlement_id = $1
			AND debtor_id = $2 AND creditor_id = $3 AND amount_nano = $4`, st.ID, bob, alice, paid); n != 1 {
			t.Fatalf("settlement ledger entries = %d, want 1", n)
		}
		if kinds := f.notificationKinds(alice); len(kinds) != 2 || kinds[0] != "settlement_decided" || kinds[1] != "settlement_decided" {
			t.Fatalf("alice's notifications = %v", kinds)
		}
		if kinds := f.notificationKinds(bob); !slices.Equal(kinds, []string{"settlement_proposed", "settlement_proposed"}) {
			t.Fatalf("bob's notifications = %v", kinds)
		}
		got := settlementExpenses(t)
		if len(got) != 1 || got[0].SettlementID != st.ID || got[0].Debtor.ID != bob ||
			got[0].Creditor.ID != alice || got[0].Amount.Nanos() != paid {
			t.Fatalf("settlement expenses = %+v, want bob owing alice %d", got, paid)
		}
	})

	t.Run("listed for both parties only", func(t *testing.T) {
		for _, u := range []string{alice, bob} {
			list, err := f.svc.Settlements(f.ctx, u, api.PageParams{Limit: 10})
			if err != nil || len(list) != 2 {
				t.Fatalf("settlements = %v, %v", list, err)
			}
		}
		list, err := f.svc.Settlements(f.ctx, carol, api.PageParams{Limit: 10})
		if err != nil || len(list) != 0 {
			t.Fatalf("carol sees %v, %v", list, err)
		}
	})
}

func TestCreateSettlementRequiresARelationship(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol := f.user("alice"), f.user("bob"), f.user("carol")
	group := f.group("trip", alice, bob)

	_, err := f.svc.CreateSettlement(f.ctx, alice, carol, "", usd(1), "")
	wantErr(t, err, ledger.ErrNotFound)
	_, err = f.svc.CreateSettlement(f.ctx, alice, bob, "", usd(1), "")
	wantErr(t, err, ledger.ErrNotFound)
	_, err = f.svc.CreateSettlement(f.ctx, alice, carol, group, usd(1), "")
	wantErr(t, err, ledger.ErrNotFound)
	_, err = f.svc.CreateSettlement(f.ctx, carol, alice, group, usd(1), "")
	wantErr(t, err, ledger.ErrNotFound)

	st, err := f.svc.CreateSettlement(f.ctx, alice, bob, group, usd(1), "")
	if err != nil || st.GroupID != group {
		t.Fatalf("group settlement = %+v, %v", st, err)
	}
	if _, err := f.svc.RespondSettlement(f.ctx, bob, st.ID, true); err != nil {
		t.Fatal(err)
	}
	if got := net(f.balances(alice), group); got != 1 {
		t.Fatalf("alice's group net = %d, want 1", got)
	}
	if n := f.count(`SELECT count(*) FROM settlements`); n != 1 {
		t.Fatalf("settlements = %d, want 1", n)
	}
}

func (f *fixture) settleAndConfirm(t *testing.T, from, to, groupID string, nanos int64) {
	t.Helper()
	st, err := f.svc.CreateSettlement(f.ctx, from, to, groupID, usd(nanos), "")
	if err != nil {
		t.Fatalf("create settlement: %v", err)
	}
	confirmed, err := f.svc.RespondSettlement(f.ctx, to, st.ID, true)
	if err != nil || confirmed.Status != ledger.SettlementConfirmed {
		t.Fatalf("confirm settlement = %+v, %v", confirmed, err)
	}
}

func TestSettleARemainingBalanceWithAFormerParty(t *testing.T) {
	f := newFixture(t)
	alice, bob, carol, dave, erin := f.user("alice"), f.user("bob"), f.user("carol"), f.user("dave"), f.user("erin")
	const debt = 1_000 * opusInputNano

	f.friends(alice, bob)
	direct := f.provider(bob, "anthropic")
	f.record(f.usage(direct, f.share(direct, bob, alice, ""), alice, bob, "", 1_000))
	group := f.group("trip", bob, alice, carol)
	pooled := f.provider(bob, "anthropic")
	groupShare := f.share(pooled, bob, "", group)
	f.record(f.usage(pooled, groupShare, alice, bob, group, 1_000))
	f.record(f.usage(pooled, groupShare, carol, bob, group, 1_000))

	f.friends(alice, erin)
	f.settleAndConfirm(t, alice, erin, "", 5)
	f.settleAndConfirm(t, erin, alice, "", 5)

	if _, err := f.pool.Exec(f.ctx, `DELETE FROM friendships`); err != nil {
		t.Fatal(err)
	}
	if _, err := f.pool.Exec(f.ctx, `DELETE FROM group_members WHERE user_id IN ($1, $2)`, alice, carol); err != nil {
		t.Fatal(err)
	}

	t.Run("refused without a balance in that scope", func(t *testing.T) {
		for _, c := range []struct{ name, from, to, group string }{
			{"stranger", alice, dave, ""},
			{"former friend at zero", alice, erin, ""},
			{"former friend at zero, other way", erin, alice, ""},
			{"group balance is not direct", carol, bob, ""},
			{"stranger in the group", dave, bob, group},
		} {
			_, err := f.svc.CreateSettlement(f.ctx, c.from, c.to, c.group, usd(1), "")
			if !errors.Is(err, ledger.ErrNotFound) {
				t.Errorf("%s: err = %v, want %v", c.name, err, ledger.ErrNotFound)
			}
		}
	})

	t.Run("after a leave", func(t *testing.T) {
		f.settleAndConfirm(t, alice, bob, group, debt)
		if got := net(f.balances(alice), group); got != 0 {
			t.Fatalf("alice's group net = %d, want 0", got)
		}
		_, err := f.svc.CreateSettlement(f.ctx, alice, bob, group, usd(1), "")
		wantErr(t, err, ledger.ErrNotFound)
	})

	t.Run("after an unfriend", func(t *testing.T) {
		f.settleAndConfirm(t, alice, bob, "", debt)
		if got := net(f.balances(alice), bob); got != 0 {
			t.Fatalf("alice's direct net with bob = %d, want 0", got)
		}
		_, err := f.svc.CreateSettlement(f.ctx, alice, bob, "", usd(1), "")
		wantErr(t, err, ledger.ErrNotFound)
	})

	t.Run("after a removal, either side proposes", func(t *testing.T) {
		f.settleAndConfirm(t, bob, carol, group, 1)
		f.settleAndConfirm(t, carol, bob, group, debt+1)
		if got := net(f.balances(carol), group); got != 0 {
			t.Fatalf("carol's group net = %d, want 0", got)
		}
		_, err := f.svc.CreateSettlement(f.ctx, carol, bob, group, usd(1), "")
		wantErr(t, err, ledger.ErrNotFound)
	})
}

func TestCreateSettlementValidation(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.friends(alice, bob)
	tests := []struct {
		name, to, group string
		amount          int64
		note, field     string
	}{
		{"zero amount", bob, "", 0, "", "amount"},
		{"negative amount", bob, "", -1, "", "amount"},
		{"self", alice, "", 1, "", "to_user_id"},
		{"bad recipient id", "bob", "", 1, "", "to_user_id"},
		{"bad group id", bob, "x", 1, "", "group_id"},
		{"long note", bob, "", 1, strings.Repeat("é", ledger.MaxNoteLength+1), "note"},
		{"invalid utf-8 note", bob, "", 1, "\xff", "note"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			_, err := f.svc.CreateSettlement(f.ctx, alice, tt.to, tt.group, usd(tt.amount), tt.note)
			wantValidation(t, err, tt.field)
		})
	}
	if _, err := f.svc.CreateSettlement(f.ctx, alice, bob, "", usd(1), strings.Repeat("é", ledger.MaxNoteLength)); err != nil {
		t.Fatalf("200-character note: %v", err)
	}
}

// confirmTogether runs n responders on one settlement while its row is held, so all n are
// in flight before any can finish; without the hold they may simply run in turn.
func (f *fixture) confirmTogether(settlementID string, n int, respond func(i int)) {
	f.t.Helper()
	if limit := int(f.pool.Config().MaxConns); n >= limit {
		f.t.Fatalf("%d responders need more connections than the pool's %d", n, limit)
	}
	hold, err := f.pool.Begin(f.ctx)
	if err != nil {
		f.t.Fatal(err)
	}
	defer hold.Rollback(f.ctx)
	if _, err := hold.Exec(f.ctx, `SELECT 1 FROM settlements WHERE id = $1 FOR UPDATE`, settlementID); err != nil {
		f.t.Fatal(err)
	}
	var wg sync.WaitGroup
	for i := range n {
		wg.Go(func() { respond(i) })
	}
	deadline := time.Now().Add(10 * time.Second)
	for f.count(`SELECT count(*) FROM pg_stat_activity
		WHERE datname = current_database() AND wait_event_type = 'Lock'`) < n {
		if time.Now().After(deadline) {
			f.t.Fatal("responders never blocked on the settlement row")
		}
		time.Sleep(10 * time.Millisecond)
	}
	if err := hold.Rollback(f.ctx); err != nil {
		f.t.Fatal(err)
	}
	wg.Wait()
}

func TestConcurrentConfirmPostsOnce(t *testing.T) {
	f := newFixture(t)
	alice, bob := f.user("alice"), f.user("bob")
	f.friends(alice, bob)
	st, err := f.svc.CreateSettlement(f.ctx, alice, bob, "", usd(42), "")
	if err != nil {
		t.Fatal(err)
	}

	const n = 5
	errs := make([]error, n)
	f.confirmTogether(st.ID, n, func(i int) { _, errs[i] = f.svc.RespondSettlement(f.ctx, bob, st.ID, true) })

	var ok, conflict int
	for _, err := range errs {
		switch {
		case err == nil:
			ok++
		case errors.Is(err, ledger.ErrConflict):
			conflict++
		default:
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if ok != 1 || conflict != n-1 {
		t.Fatalf("%d confirmed, %d conflicts; want 1 and %d", ok, conflict, n-1)
	}
	if got := f.count(`SELECT count(*) FROM ledger_entries WHERE settlement_id = $1`, st.ID); got != 1 {
		t.Fatalf("ledger entries = %d, want 1", got)
	}
	if got := net(f.balances(alice), bob); got != 42 {
		t.Fatalf("alice's net = %d, want 42", got)
	}
}
