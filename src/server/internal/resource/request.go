package resource

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
	"unicode/utf8"

	"github.com/jackc/pgx/v5"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/management/api"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

const (
	requestPending   = "pending"
	requestCountered = "countered"
	requestAccepted  = "accepted"
	requestDeclined  = "declined"
	requestWithdrawn = "withdrawn"
)

type shareRequest struct {
	ID           string
	ProviderID   string
	ProviderName string
	GroupID      string
	GroupName    string
	Requester    userRef
	Owner        userRef
	Status       string
	Terms        shareTerms
	CounterTerms *shareTerms
	Message      string
	ShareID      string
	CreatedAt    time.Time
	UpdatedAt    time.Time
}

type shareRequestCreate struct {
	ProviderID string
	GroupID    string
	Terms      shareTerms
	Message    string
}

// termsJSON is stored in share_requests in the contract's ShareTerms shape.
type termsJSON struct {
	StartsAt        *time.Time `json:"starts_at,omitempty"`
	EndsAt          time.Time  `json:"ends_at"`
	USDLimit        *api.Money `json:"usd_limit,omitempty"`
	RequestLimit    *int       `json:"request_limit,omitempty"`
	MaxOutputTokens *int       `json:"max_output_tokens,omitempty"`
	Models          []string   `json:"models"`
}

func encodeTerms(t shareTerms) ([]byte, error) {
	j := termsJSON{StartsAt: t.StartsAt, EndsAt: t.EndsAt, RequestLimit: t.RequestLimit,
		MaxOutputTokens: t.MaxOutputTokens, Models: t.Models}
	if t.USDLimit != nil {
		m := api.MoneyOf(*t.USDLimit)
		j.USDLimit = &m
	}
	return json.Marshal(j)
}

func decodeTerms(b []byte) (shareTerms, error) {
	var j termsJSON
	if err := json.Unmarshal(b, &j); err != nil {
		return shareTerms{}, err
	}
	t := shareTerms{StartsAt: j.StartsAt, EndsAt: j.EndsAt, RequestLimit: j.RequestLimit,
		MaxOutputTokens: j.MaxOutputTokens, Models: j.Models}
	if j.USDLimit != nil {
		m, err := accounting.ParseUSD(j.USDLimit.Amount)
		if err != nil {
			return shareTerms{}, err
		}
		t.USDLimit = &m
	}
	return t, nil
}

const requestColumns = `r.id::text, r.provider_id::text, p.display_name, COALESCE(r.group_id::text, ''), COALESCE(g.name, ''),
	ru.id::text, ru.handle, ru.display_name, ou.id::text, ou.handle, ou.display_name,
	r.status, r.terms, r.counter_terms, r.message, COALESCE(r.share_id::text, ''), r.created_at, r.updated_at
	FROM share_requests r JOIN users ru ON ru.id = r.requester_id JOIN users ou ON ou.id = r.owner_id
	JOIN providers p ON p.id = r.provider_id LEFT JOIN groups g ON g.id = r.group_id `

func scanRequest(row pgx.Row) (shareRequest, error) {
	var (
		r              shareRequest
		terms, counter []byte
	)
	err := row.Scan(&r.ID, &r.ProviderID, &r.ProviderName, &r.GroupID, &r.GroupName, &r.Requester.ID, &r.Requester.Handle, &r.Requester.DisplayName,
		&r.Owner.ID, &r.Owner.Handle, &r.Owner.DisplayName, &r.Status, &terms, &counter, &r.Message, &r.ShareID,
		&r.CreatedAt, &r.UpdatedAt)
	if err != nil {
		return shareRequest{}, err
	}
	if r.Terms, err = decodeTerms(terms); err != nil {
		return shareRequest{}, fmt.Errorf("resource: stored terms: %w", err)
	}
	if counter != nil {
		ct, err := decodeTerms(counter)
		if err != nil {
			return shareRequest{}, fmt.Errorf("resource: stored counter terms: %w", err)
		}
		r.CounterTerms = &ct
	}
	return r, nil
}

func getRequest(ctx context.Context, q storage.Querier, userID, id string, lock bool) (shareRequest, error) {
	if !isID(id) {
		return shareRequest{}, ErrNotFound
	}
	sql := `SELECT ` + requestColumns + `WHERE r.id = $1 AND (r.requester_id = $2 OR r.owner_id = $2)`
	if lock {
		sql += ` FOR UPDATE OF r`
	}
	r, err := scanRequest(q.QueryRow(ctx, sql, id, userID))
	if errors.Is(err, pgx.ErrNoRows) {
		return shareRequest{}, ErrNotFound
	}
	if err != nil {
		return shareRequest{}, fmt.Errorf("resource: get share request: %w", err)
	}
	return r, nil
}

// createShareRequest: a personal request needs the two to be friends, because a direct share does.
func (s *Service) createShareRequest(ctx context.Context, requesterID string, in shareRequestCreate) (shareRequest, error) {
	if !isID(in.ProviderID) {
		return shareRequest{}, ErrNotFound
	}
	f := fieldErrors{}
	if in.GroupID != "" && !isID(in.GroupID) {
		f.add("group_id", "must be a group id")
	}
	if utf8.RuneCountInString(in.Message) > 500 || !utf8.ValidString(in.Message) {
		f.add("message", "must be at most 500 characters")
	}
	checkTerms(f, in.Terms, s.clock())
	if err := f.err(); err != nil {
		return shareRequest{}, err
	}
	terms, err := encodeTerms(in.Terms)
	if err != nil {
		return shareRequest{}, fmt.Errorf("resource: encode terms: %w", err)
	}

	var created shareRequest
	err = storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		var ownerID, id string
		var models []string
		err := tx.QueryRow(ctx, `SELECT p.owner_id::text, ARRAY(SELECT m.model FROM provider_models m WHERE m.provider_id = p.id)
			FROM providers p WHERE p.id = $3 AND `+visibleProvider+` FOR SHARE OF p`,
			requesterID, nil, in.ProviderID).Scan(&ownerID, &models)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return fmt.Errorf("resource: find provider: %w", err)
		}
		if in.GroupID != "" {
			if ok, err := isMember(ctx, tx, in.GroupID, requesterID); err != nil {
				return err
			} else if !ok {
				return ErrNotFound
			}
			if ok, err := isMember(ctx, tx, in.GroupID, ownerID); err != nil {
				return err
			} else if !ok {
				f.add("group_id", "the provider's owner is not a member of this group")
			}
		} else if ok, err := areFriends(ctx, tx, requesterID, ownerID); err != nil {
			return err
		} else if !ok {
			f.add("group_id", "required unless you are friends with the provider's owner")
		}
		checkModelSubset(f, in.Terms.Models, models)
		if err := f.err(); err != nil {
			return err
		}
		err = tx.QueryRow(ctx, `INSERT INTO share_requests (provider_id, requester_id, owner_id, group_id, terms, message)
			VALUES ($1, $2, $3, NULLIF($4, '')::uuid, $5, $6) RETURNING id::text`,
			in.ProviderID, requesterID, ownerID, in.GroupID, terms, in.Message).Scan(&id)
		if storage.IsUniqueViolation(err, "share_requests_one_open") {
			return conflict("You already have an open request for this provider.")
		}
		if err != nil {
			return fmt.Errorf("resource: insert share request: %w", err)
		}
		if created, err = getRequest(ctx, tx, requesterID, id, false); err != nil {
			return err
		}
		body := fmt.Sprintf("%s asked to use %s.", created.Requester.DisplayName, created.ProviderName)
		if created.GroupID != "" {
			body = fmt.Sprintf("%s asked to use %s for the group \"%s\". Accepting shares it with every member of that group.",
				created.Requester.DisplayName, created.ProviderName, created.GroupName)
		}
		return storage.InsertNotification(ctx, tx, storage.Notification{
			UserID: ownerID, Kind: "share_request", Title: "Share request",
			Body: body, SubjectType: "share_request", SubjectID: id,
		})
	})
	if err != nil {
		return shareRequest{}, err
	}
	return created, nil
}

func requestGroupSentence(groupName string) string {
	return fmt.Sprintf(" The request is for the group \"%s\".", groupName)
}

// notifyRequestParty tells userID that actor did something to r; did reads "accepted your request".
func notifyRequestParty(ctx context.Context, q storage.Querier, userID string, r shareRequest, actor userRef, did, title string) error {
	body := fmt.Sprintf("%s %s for %s.", actor.DisplayName, did, r.ProviderName)
	if r.GroupID != "" {
		body += requestGroupSentence(r.GroupName)
	}
	return storage.InsertNotification(ctx, q, storage.Notification{
		UserID: userID, Kind: "share_request_decided", Title: title, Body: body,
		SubjectType: "share_request", SubjectID: r.ID,
	})
}

// lockRequest locks the request's provider before the request, the order deleteProvider takes them
// in, and returns the provider's models. A deleted provider is errConflict.
func lockRequest(ctx context.Context, tx pgx.Tx, userID, id string) (shareRequest, []string, error) {
	r, err := getRequest(ctx, tx, userID, id, false)
	if err != nil {
		return shareRequest{}, nil, err
	}
	models, err := liveProviderModels(ctx, tx, r.ProviderID, r.Owner.ID)
	if errors.Is(err, ErrNotFound) {
		return shareRequest{}, nil, conflict("This provider was deleted.")
	}
	if err != nil {
		return shareRequest{}, nil, err
	}
	r, err = getRequest(ctx, tx, userID, id, true)
	return r, models, err
}

func isOpen(status string) bool { return status == requestPending || status == requestCountered }

func notYourTurn(status string) error {
	if isOpen(status) {
		return conflict("This request is waiting for the other person's answer.")
	}
	return conflict("This request was withdrawn or already answered.")
}

// acceptShareRequest re-checks the terms; ones that no longer hold are errConflict.
func (s *Service) acceptShareRequest(ctx context.Context, userID, id string) (shareRequest, error) {
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		r, models, err := lockRequest(ctx, tx, userID, id)
		if err != nil {
			return err
		}
		var terms shareTerms
		var other, did string
		var actor userRef
		switch {
		case userID == r.Owner.ID && r.Status == requestPending:
			terms, other, actor, did = r.Terms, r.Requester.ID, r.Owner, "accepted your request"
		case userID == r.Requester.ID && r.Status == requestCountered:
			terms, other, actor, did = *r.CounterTerms, r.Owner.ID, r.Requester, "accepted your counter-proposal"
		default:
			return notYourTurn(r.Status)
		}
		otherRole := "requester"
		if other == r.Owner.ID {
			otherRole = "provider's owner"
		}
		grantee := granteeRef{Type: granteeTypeUser, ID: r.Requester.ID}
		if r.GroupID != "" {
			grantee = granteeRef{Type: granteeTypeGroup, ID: r.GroupID}
			for _, u := range []string{userID, other} {
				if ok, err := isMember(ctx, tx, r.GroupID, u); err != nil {
					return err
				} else if !ok && u == userID {
					return conflict("You are no longer in the group.")
				} else if !ok {
					return conflict("The " + otherRole + " is no longer in the group.")
				}
			}
		} else if ok, err := areFriends(ctx, tx, r.Requester.ID, r.Owner.ID); err != nil {
			return err
		} else if !ok {
			return conflict("You are no longer friends with the " + otherRole + ".")
		}
		now := s.clock()
		f := fieldErrors{}
		starts := checkTerms(f, terms, now)
		checkModelSubset(f, terms.Models, models)
		if _, ok := f["ends_at"]; ok {
			return conflict("The requested end date has already passed.")
		}
		if f.err() != nil {
			return conflict("The requested terms no longer fit this provider.")
		}

		shareID, err := insertShare(ctx, tx, r.ProviderID, r.Owner.ID, grantee, approvalAuto, terms, starts, now)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE share_requests SET status = 'accepted', share_id = $2, updated_at = $3
			WHERE id = $1`, r.ID, shareID, now); err != nil {
			return fmt.Errorf("resource: accept share request: %w", err)
		}
		return notifyRequestParty(ctx, tx, other, r, actor, did, "Share request accepted")
	})
	if err != nil {
		return shareRequest{}, err
	}
	return getRequest(ctx, s.pool, userID, id, false)
}

func (s *Service) declineShareRequest(ctx context.Context, userID, id string) (shareRequest, error) {
	err := storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		r, err := getRequest(ctx, tx, userID, id, true)
		if err != nil {
			return err
		}
		var other, did, title string
		var actor userRef
		switch {
		case userID == r.Owner.ID && r.Status == requestPending:
			other, actor, did, title = r.Requester.ID, r.Owner, "declined your request", "Share request declined"
		case userID == r.Requester.ID && r.Status == requestCountered:
			other, actor, did, title = r.Owner.ID, r.Requester, "declined your counter-proposal", "Counter-proposal declined"
		default:
			return notYourTurn(r.Status)
		}
		if _, err := tx.Exec(ctx, `UPDATE share_requests SET status = 'declined', updated_at = $2 WHERE id = $1`,
			r.ID, s.clock()); err != nil {
			return fmt.Errorf("resource: decline share request: %w", err)
		}
		return notifyRequestParty(ctx, tx, other, r, actor, did, title)
	})
	if err != nil {
		return shareRequest{}, err
	}
	return getRequest(ctx, s.pool, userID, id, false)
}

func (s *Service) counterShareRequest(ctx context.Context, ownerID, id string, terms shareTerms) (shareRequest, error) {
	f := fieldErrors{}
	checkTerms(f, terms, s.clock())
	if err := f.err(); err != nil {
		return shareRequest{}, err
	}
	encoded, err := encodeTerms(terms)
	if err != nil {
		return shareRequest{}, fmt.Errorf("resource: encode terms: %w", err)
	}
	err = storage.WithTx(ctx, s.pool, func(tx pgx.Tx) error {
		r, models, err := lockRequest(ctx, tx, ownerID, id)
		if err != nil {
			return err
		}
		if ownerID != r.Owner.ID {
			return conflict("Only the provider's owner can counter this request.")
		}
		if !isOpen(r.Status) {
			return conflict("This request was withdrawn or already answered.")
		}
		checkModelSubset(f, terms.Models, models)
		if err := f.err(); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE share_requests SET status = 'countered', counter_terms = $2, updated_at = $3
			WHERE id = $1`, r.ID, encoded, s.clock()); err != nil {
			return fmt.Errorf("resource: counter share request: %w", err)
		}
		return notifyRequestParty(ctx, tx, r.Requester.ID, r, r.Owner, "proposed different terms for your request",
			"Share request countered")
	})
	if err != nil {
		return shareRequest{}, err
	}
	return getRequest(ctx, s.pool, ownerID, id, false)
}

func (s *Service) listShareRequests(ctx context.Context, userID, direction, status string, limit int, cursor string) ([]shareRequest, error) {
	f := fieldErrors{}
	column := "r.owner_id"
	switch direction {
	case "", "incoming":
	case "outgoing":
		column = "r.requester_id"
	default:
		f.add("direction", "must be incoming or outgoing")
	}
	switch status {
	case "", requestPending, requestCountered, requestAccepted, requestDeclined, requestWithdrawn:
	default:
		f.add("status", "unknown share request status")
	}
	if err := f.err(); err != nil {
		return nil, err
	}
	after, n := pageArgs(limit, cursor)
	rows, err := s.pool.Query(ctx, `SELECT `+requestColumns+`WHERE `+column+` = $1 AND ($2 = '' OR r.status = $2)
		AND ($3::uuid IS NULL OR r.id < $3::uuid) ORDER BY r.id DESC LIMIT $4`, userID, status, after, n)
	if err != nil {
		return nil, fmt.Errorf("resource: list share requests: %w", err)
	}
	out, err := pgx.CollectRows(rows, func(r pgx.CollectableRow) (shareRequest, error) { return scanRequest(r) })
	if err != nil {
		return nil, fmt.Errorf("resource: list share requests: %w", err)
	}
	return out, nil
}
