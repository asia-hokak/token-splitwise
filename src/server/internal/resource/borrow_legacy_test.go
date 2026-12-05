package resource

import (
	"fmt"
	"math/rand/v2"
	"slices"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

// The queries as of c06b4dc0, kept verbatim as the reference the rewritten ones must match row for row.
const legacyBorrowSQL = `WITH visible AS (
		SELECT p.id, EXISTS (SELECT 1 FROM friendships f
			WHERE f.user_a = least(p.owner_id, $1::uuid) AND f.user_b = greatest(p.owner_id, $1::uuid)) AS friends
		FROM providers p WHERE p.deleted_at IS NULL AND p.owner_id <> $1 AND (
	($2::uuid IS NULL AND p.visibility = 'friends' AND EXISTS (SELECT 1 FROM friendships f
		WHERE f.user_a = least(p.owner_id, $1::uuid) AND f.user_b = greatest(p.owner_id, $1::uuid)))
	OR (p.visibility = 'groups' AND EXISTS (SELECT 1 FROM provider_visible_groups v
		JOIN group_members gm ON gm.group_id = v.group_id AND gm.user_id = $1
		WHERE v.provider_id = p.id AND ($2::uuid IS NULL OR v.group_id = $2)))
	OR EXISTS (SELECT 1 FROM shares cs WHERE cs.provider_id = p.id AND cs.status NOT IN ('revoked', 'expired') AND (
	($2::uuid IS NULL AND cs.grantee_user_id = $1)
	OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = cs.grantee_group_id AND gm.user_id = $1
		AND ($2::uuid IS NULL OR cs.grantee_group_id = $2)))))
	), usable AS (
		SELECT cs.provider_id, cs.id FROM shares cs JOIN visible v ON v.id = cs.provider_id
		WHERE cs.status NOT IN ('revoked', 'expired') AND (
	($2::uuid IS NULL AND cs.grantee_user_id = $1)
	OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = cs.grantee_group_id AND gm.user_id = $1
		AND ($2::uuid IS NULL OR cs.grantee_group_id = $2))) AND cs.status IN ('active', 'scheduled') AND cs.approval_mode = 'auto'
	AND cs.starts_at <= $5 AND $5 < cs.ends_at AND (cs.grantee_group_id IS NOT NULL OR v.friends)
	), item AS (
		SELECT provider_id, id AS key, id AS share_id, true AS usable FROM usable
		UNION ALL
		SELECT v.id, v.id, (SELECT cs.id FROM shares cs WHERE cs.provider_id = v.id AND cs.status NOT IN ('revoked', 'expired') AND (
	($2::uuid IS NULL AND cs.grantee_user_id = $1)
	OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = cs.grantee_group_id AND gm.user_id = $1
		AND ($2::uuid IS NULL OR cs.grantee_group_id = $2)))
			ORDER BY cs.id DESC LIMIT 1), false
		FROM visible v WHERE NOT EXISTS (SELECT 1 FROM usable u WHERE u.provider_id = v.id)
	)
	SELECT p.id::text, p.kind, p.display_name, o.id::text, o.handle, o.display_name,
		ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id ORDER BY m.model),
		v.friends, p.visibility = 'friends', COALESCE(vg.id::text, ''), COALESCE(vg.name, ''),
		i.usable, COALESCE(i.share_id::text, '')
	FROM item i JOIN visible v ON v.id = i.provider_id JOIN providers p ON p.id = i.provider_id
	JOIN users o ON o.id = p.owner_id
	LEFT JOIN LATERAL (SELECT g.id, g.name FROM provider_visible_groups vgs
		JOIN group_members gm ON gm.group_id = vgs.group_id AND gm.user_id = $1
		JOIN groups g ON g.id = vgs.group_id
		WHERE vgs.provider_id = p.id AND p.visibility = 'groups'
		ORDER BY g.id LIMIT 1) vg ON true
	WHERE $3::uuid IS NULL OR CASE WHEN EXISTS (SELECT 1 FROM visible cv WHERE cv.id = $3)
		THEN NOT i.usable AND i.key < $3 ELSE i.key < $3 OR NOT i.usable END
	ORDER BY i.usable DESC, i.key DESC LIMIT $4`

const legacyUsableModelsSQL = `
	SELECT '', p.id::text, p.kind, m.model, COALESCE(p.wire_apis ->> m.model, ''), u.handle, p.display_name, true,
		NULL::timestamptz, NULL::bigint FROM providers p
		JOIN provider_models m ON m.provider_id = p.id JOIN users u ON u.id = p.owner_id
	WHERE p.owner_id = $1 AND p.deleted_at IS NULL
	UNION ALL
	SELECT s.id::text, s.provider_id::text, p.kind, sm.model, COALESCE(p.wire_apis ->> sm.model, ''), u.handle,
		p.display_name, false, s.ends_at, s.usd_limit_nano
	FROM shares s
		JOIN providers p ON p.id = s.provider_id JOIN share_models sm ON sm.share_id = s.id
		JOIN users u ON u.id = s.lender_id
	WHERE s.status IN ('active', 'scheduled') AND s.approval_mode = 'auto' AND s.starts_at <= $2 AND s.ends_at > $2
		AND p.deleted_at IS NULL AND s.lender_id <> $1 AND (
			(s.grantee_user_id = $1 AND EXISTS (SELECT 1 FROM friendships f
				WHERE f.user_a = least(s.lender_id, $1::uuid) AND f.user_b = greatest(s.lender_id, $1::uuid)))
			OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = s.grantee_group_id AND gm.user_id = $1))
	ORDER BY 1, 2, 4`

type variedData struct {
	caller, unknown string
	others          []string
	groups          []string // the caller's four groups, then one the caller left, then one never joined
	strangerCursors []string // another user's share, the caller's own and a deleted provider, unknown ids
	nows            []time.Time
	callerProviders int
}

// seedVaried writes a deterministic mix of providers and shares whose ids interleave, so share and provider
// cursors fall between each other.
func seedVaried(f *fixture) variedData {
	f.t.Helper()
	rng := rand.New(rand.NewPCG(20261205, 7))
	n := 0
	id := func() string { n++; return fmt.Sprintf("01900000-%04x-7000-8000-%012x", n, n) }
	pick := func(xs []string) string { return xs[rng.IntN(len(xs))] }
	batch := &pgx.Batch{}
	exec := func(sql string, args ...any) { batch.Queue(sql, args...) }

	d := variedData{unknown: "01ffffff-ffff-7fff-bfff-ffffffffffff"}
	users := make([]string, 41)
	for i := range users {
		users[i] = id()
		exec(`INSERT INTO users (id, handle, display_name, password_hash) VALUES ($1, $2, $2, 'synthetic-hash')`,
			users[i], fmt.Sprintf("user_%02d", i))
	}
	d.caller, d.others = users[0], []string{users[1], users[13], users[30]}
	friends := func(a, b string) {
		exec(`INSERT INTO friendships (user_a, user_b) VALUES (least($1::uuid, $2::uuid), greatest($1::uuid, $2::uuid))
			ON CONFLICT DO NOTHING`, a, b)
	}
	for _, u := range users[1:13] {
		friends(d.caller, u)
	}
	for range 60 {
		if a, b := pick(users[1:]), pick(users[1:]); a != b {
			friends(a, b)
		}
	}

	for i := range 6 {
		d.groups = append(d.groups, id())
		exec(`INSERT INTO groups (id, name) VALUES ($1, $2)`, d.groups[i], fmt.Sprintf("group %d", i))
	}
	for i, g := range d.groups {
		if i < 5 {
			exec(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'member')`, g, d.caller)
		}
		for j, u := range users[1:] {
			if j >= 12 && j < 24 && i < 5 && rng.IntN(10) < 6 || rng.IntN(10) < 3 {
				exec(`INSERT INTO group_members (group_id, user_id, role) VALUES ($1, $2, 'member')`, g, u)
			}
		}
	}
	exec(`DELETE FROM group_members WHERE group_id = $1 AND user_id = $2`, d.groups[4], d.caller)

	type prov struct {
		id, owner string
		models    []string
		deleted   bool
	}
	var providers, ofFriends []prov
	statuses := []string{"active", "active", "active", "scheduled", "scheduled", "paused", "exhausted", "revoked", "expired"}
	hours := func(xs ...int) time.Duration { return time.Duration(xs[rng.IntN(len(xs))]) * time.Hour }
	for len(providers) < 300 {
		if len(ofFriends) == 0 || rng.IntN(10) < 3 {
			p := prov{id: id(), owner: pick(users), deleted: rng.IntN(100) < 6}
			for _, m := range []string{"model-a", "model-b", "model-c"} {
				if rng.IntN(2) == 0 || m == "model-c" && len(p.models) == 0 {
					p.models = append(p.models, m)
				}
			}
			visibility := []string{visibilityPrivate, visibilityFriends, visibilityGroups}[rng.IntN(3)]
			var deletedAt *time.Time
			if p.deleted {
				deletedAt = &f.now
			}
			exec(`INSERT INTO providers (id, owner_id, kind, display_name, credential_ciphertext, credential_nonce,
				credential_key_version, visibility, deleted_at) VALUES ($1, $2, $3, $4, '\x01', '\x01', 1, $5, $6)`,
				p.id, p.owner, []string{"anthropic", "openai"}[rng.IntN(2)], "p"+p.id[9:13], visibility, deletedAt)
			for _, m := range p.models {
				exec(`INSERT INTO provider_models (provider_id, model) VALUES ($1, $2)`, p.id, m)
			}
			if visibility == visibilityGroups {
				for _, g := range rng.Perm(len(d.groups))[:1+rng.IntN(3)] {
					exec(`INSERT INTO provider_visible_groups (provider_id, group_id) VALUES ($1, $2)`, p.id, d.groups[g])
				}
			}
			if p.owner != d.caller && rng.IntN(20) == 0 {
				var group any
				if rng.IntN(2) == 0 {
					group = pick(d.groups)
				}
				exec(`INSERT INTO share_requests (provider_id, requester_id, owner_id, group_id, terms)
					VALUES ($1, $2, $3, $4, '{}') ON CONFLICT DO NOTHING`, p.id, d.caller, p.owner, group)
			}
			providers = append(providers, p)
			if slices.Contains(users[1:13], p.owner) {
				ofFriends = append(ofFriends, p)
			}
			continue
		}
		p := providers[rng.IntN(len(providers))]
		if rng.IntN(3) == 0 {
			p = ofFriends[rng.IntN(len(ofFriends))]
		}
		var granteeUser, granteeGroup any
		switch r := rng.IntN(20); {
		case r < 9 && p.owner != d.caller:
			granteeUser = d.caller
		case r < 12:
			if u := pick(users); u != p.owner {
				granteeUser = u
			} else {
				granteeGroup = pick(d.groups)
			}
		default:
			granteeGroup = pick(d.groups)
		}
		startsAt := f.now.Add(hours(-48, -1, 0, 1, 48))
		var usdLimit any
		if rng.IntN(2) == 0 {
			usdLimit = int64(1+rng.IntN(20)) * 1_000_000_000
		}
		shareID := id()
		exec(`INSERT INTO shares (id, provider_id, lender_id, grantee_user_id, grantee_group_id, approval_mode, status,
			starts_at, ends_at, usd_limit_nano) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
			shareID, p.id, p.owner, granteeUser, granteeGroup, []string{"auto", "auto", "ask"}[rng.IntN(3)],
			statuses[rng.IntN(len(statuses))], startsAt, startsAt.Add(hours(1, 2, 24, 72)), usdLimit)
		for i, m := range p.models {
			if i == 0 || rng.IntN(2) == 0 {
				exec(`INSERT INTO share_models (share_id, model) VALUES ($1, $2)`, shareID, m)
			}
		}
		if granteeUser != nil && granteeUser != d.caller && len(d.strangerCursors) == 0 {
			d.strangerCursors = append(d.strangerCursors, shareID)
		}
	}
	if err := f.pool.SendBatch(f.ctx, batch).Close(); err != nil {
		f.t.Fatal(err)
	}
	// Without statistics the planner picks nested-loop seq scans that run tens of times slower than in service.
	f.exec(`ANALYZE`)

	own, deleted := "", ""
	for _, p := range providers {
		if p.owner == d.caller {
			d.callerProviders++
			own = p.id
		} else if p.deleted {
			deleted = p.id
		}
	}
	d.strangerCursors = append(d.strangerCursors, own, deleted, d.unknown, d.groups[5])
	for _, at := range []time.Duration{0, time.Hour, 2 * time.Hour, 48 * time.Hour, 200 * time.Hour, -30 * time.Minute} {
		d.nows = append(d.nows, f.now.Add(at))
	}
	return d
}

type queryRow []any

func (f *fixture) queryRows(sql string, args ...any) []queryRow {
	f.t.Helper()
	rows, err := f.pool.Query(f.ctx, sql, args...)
	if err != nil {
		f.t.Fatal(err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (queryRow, error) { return r.Values() })
	if err != nil {
		f.t.Fatal(err)
	}
	return out
}

func (f *fixture) sameRows(sql, legacy string, args ...any) []queryRow {
	f.t.Helper()
	got, want := f.queryRows(sql, args...), f.queryRows(legacy, args...)
	for i := range max(len(got), len(want)) {
		if i >= len(got) || i >= len(want) || fmt.Sprint(got[i]) != fmt.Sprint(want[i]) {
			f.t.Fatalf("args %v: %d rows, legacy %d; first difference at row %d:\ngot  %v\nwant %v",
				args, len(got), len(want), i, got[i:min(i+1, len(got))], want[i:min(i+1, len(want))])
		}
	}
	return want
}

func borrowKey(r queryRow) string {
	if r[11].(bool) {
		return r[12].(string)
	}
	return r[0].(string)
}

func TestBorrowQueryMatchesLegacy(t *testing.T) {
	f := newFixture(t)
	d := seedVaried(f)

	all := f.sameRows(borrowSQL, legacyBorrowSQL, d.caller, nil, nil, 100000, f.now)
	usable, twins := map[string]int{}, 0
	var withShare, withoutShare, viaGroup int
	for _, r := range all {
		switch {
		case r[11].(bool):
			if usable[r[0].(string)]++; usable[r[0].(string)] == 2 {
				twins++
			}
		case r[12] != "":
			withShare++
		default:
			withoutShare++
		}
		if r[9] != "" {
			viaGroup++
		}
	}
	if len(usable) < 10 || twins < 3 || withShare < 10 || withoutShare < 10 || viaGroup < 10 {
		t.Fatalf("dataset too thin: %d rows, %d usable providers, %d twins, %d unusable with a share, %d without, %d via a group",
			len(all), len(usable), twins, withShare, withoutShare, viaGroup)
	}

	limits := []int{1, 7, 50}
	compared := 0
	for ni, now := range d.nows {
		var unfiltered []string
		for _, group := range append([]any{nil}, anys(d.groups)...) {
			var keys, cursors []string
			for _, r := range f.sameRows(borrowSQL, legacyBorrowSQL, d.caller, group, nil, 100000, now) {
				keys = append(keys, borrowKey(r))
			}
			everyCursor := ni == 0 && group == nil
			cursors = append(cursors, sample(keys, everyCursor)...)
			if group == nil {
				unfiltered = keys
			} else {
				cursors = append(cursors, sample(unfiltered, false)...)
			}
			for i, cursor := range append(cursors, d.strangerCursors...) {
				for li, limit := range limits {
					if everyCursor || li == i%len(limits) {
						f.sameRows(borrowSQL, legacyBorrowSQL, d.caller, group, cursor, limit+1, now)
						compared++
					}
				}
			}
		}
	}
	for _, other := range d.others {
		var keys []string
		for _, r := range f.sameRows(borrowSQL, legacyBorrowSQL, other, nil, nil, 100000, f.now) {
			keys = append(keys, borrowKey(r))
		}
		for _, cursor := range sample(keys, false) {
			f.sameRows(borrowSQL, legacyBorrowSQL, other, nil, cursor, 8, f.now)
			compared++
		}
	}
	t.Logf("%d rows unfiltered at now, %d paged comparisons", len(all), compared)
}

func TestUsableModelsQueryMatchesLegacy(t *testing.T) {
	f := newFixture(t)
	d := seedVaried(f)

	var own, shared int
	for _, r := range f.sameRows(usableModelsSQL, legacyUsableModelsSQL, d.caller, f.now) {
		if r[7].(bool) {
			own++
		} else {
			shared++
		}
	}
	if own == 0 || shared < 10 || d.callerProviders == 0 {
		t.Fatalf("dataset too thin: %d own rows from %d providers, %d shared rows", own, d.callerProviders, shared)
	}
	for _, user := range append([]string{d.caller}, d.others...) {
		for _, now := range d.nows {
			f.sameRows(usableModelsSQL, legacyUsableModelsSQL, user, now)
		}
	}
}

// sample returns every key, or about fifteen spread over the list.
func sample(keys []string, every bool) []string {
	step := 1
	if !every {
		step = max(1, len(keys)/15)
	}
	var out []string
	for i := 0; i < len(keys); i += step {
		out = append(out, keys[i])
	}
	return out
}

func anys(xs []string) []any {
	out := make([]any, len(xs))
	for i, x := range xs {
		out[i] = x
	}
	return out
}
