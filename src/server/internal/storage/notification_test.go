package storage_test

import (
	"context"
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func newUserID(t *testing.T, pool *pgxpool.Pool, handle string) string {
	t.Helper()
	var id string
	if err := pool.QueryRow(context.Background(), insertUser+" RETURNING id", handle).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestInsertNotification(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	user := newUserID(t, pool, "notified")

	read := func(t *testing.T, title string) (body string, subjectType, subjectID *string) {
		t.Helper()
		err := pool.QueryRow(ctx, `SELECT body, subject_type, subject_id::text FROM notifications
			WHERE user_id = $1 AND title = $2`, user, title).Scan(&body, &subjectType, &subjectID)
		if err != nil {
			t.Fatal(err)
		}
		return body, subjectType, subjectID
	}

	t.Run("without a subject stores NULL subject columns", func(t *testing.T) {
		err := storage.InsertNotification(ctx, pool, storage.Notification{
			UserID: user, Kind: "share_changed", Title: "Share paused",
		})
		if err != nil {
			t.Fatal(err)
		}
		body, subjectType, subjectID := read(t, "Share paused")
		if body != "" || subjectType != nil || subjectID != nil {
			t.Fatalf("got body=%q subject=(%v, %v), want empty body and NULL subject", body, subjectType, subjectID)
		}
	})

	t.Run("with a subject stores it", func(t *testing.T) {
		const shareID = "01936f3e-0000-7000-8000-000000000001"
		err := storage.InsertNotification(ctx, pool, storage.Notification{
			UserID: user, Kind: "share_created", Title: "New share", Body: "bob shared a provider",
			SubjectType: "share", SubjectID: shareID,
		})
		if err != nil {
			t.Fatal(err)
		}
		body, subjectType, subjectID := read(t, "New share")
		if body != "bob shared a provider" || subjectType == nil || *subjectType != "share" ||
			subjectID == nil || *subjectID != shareID {
			t.Fatalf("got body=%q subject=(%v, %v), want the inserted values", body, subjectType, subjectID)
		}
	})
}

// nextNotification waits up to d for a notification on conn; nil, nil means none arrived.
func nextNotification(conn *pgxpool.Conn, d time.Duration) (*pgconn.Notification, error) {
	ctx, cancel := context.WithTimeout(context.Background(), d)
	defer cancel()
	n, err := conn.Conn().WaitForNotification(ctx)
	if errors.Is(err, context.DeadlineExceeded) {
		return nil, nil
	}
	return n, err
}

func TestNotificationSignalsListenersOnlyOnCommit(t *testing.T) {
	pool := storagetest.NewDB(t)
	ctx := context.Background()
	user := newUserID(t, pool, "listener")
	n := storage.Notification{UserID: user, Kind: "friend_request", Title: "Friend request", Body: "from bob"}

	listener, err := pool.Acquire(ctx)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Release()
	if _, err := listener.Exec(ctx, "LISTEN ts_notifications"); err != nil {
		t.Fatal(err)
	}

	t.Run("rolled back insert sends nothing", func(t *testing.T) {
		rollback := errors.New("rollback")
		err := storage.WithTx(ctx, pool, func(tx pgx.Tx) error {
			if err := storage.InsertNotification(ctx, tx, n); err != nil {
				return err
			}
			return rollback
		})
		if !errors.Is(err, rollback) {
			t.Fatalf("WithTx: %v", err)
		}
		if got, err := nextNotification(listener, 300*time.Millisecond); err != nil || got != nil {
			t.Fatalf("after rollback got %+v, %v; want nothing", got, err)
		}
	})

	t.Run("committed insert sends only the user id, after commit", func(t *testing.T) {
		err := storage.WithTx(ctx, pool, func(tx pgx.Tx) error {
			if err := storage.InsertNotification(ctx, tx, n); err != nil {
				return err
			}
			// Return instead of t.Fatal here: Goexit would leave the tx's connection checked
			// out and block the pool's Close in cleanup.
			if got, err := nextNotification(listener, 300*time.Millisecond); err != nil || got != nil {
				return fmt.Errorf("before commit got %+v, %v; want nothing", got, err)
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
		got, err := nextNotification(listener, 5*time.Second)
		if err != nil || got == nil {
			t.Fatalf("after commit got %+v, %v; want a notification", got, err)
		}
		if got.Channel != "ts_notifications" || got.Payload != user {
			t.Fatalf("got channel=%q payload=%q, want ts_notifications and the user id %q", got.Channel, got.Payload, user)
		}
	})
}
