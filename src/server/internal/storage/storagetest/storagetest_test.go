package storagetest_test

import (
	"context"
	"os"
	"testing"

	"github.com/asia-hokak/token-splitwise/server/internal/storage"
	"github.com/asia-hokak/token-splitwise/server/internal/storage/storagetest"
)

func TestNewDBIsIsolatedAndDropped(t *testing.T) {
	base := os.Getenv("TS_TEST_DATABASE_URL")
	if base == "" {
		t.Skip("TS_TEST_DATABASE_URL is not set; skipping PostgreSQL integration test")
	}
	ctx := context.Background()
	var names []string

	t.Run("each call gets its own migrated database", func(t *testing.T) {
		a, b := storagetest.NewDB(t), storagetest.NewDB(t)
		var nameA, nameB string
		if err := a.QueryRow(ctx, "SELECT current_database()").Scan(&nameA); err != nil {
			t.Fatal(err)
		}
		if err := b.QueryRow(ctx, "SELECT current_database()").Scan(&nameB); err != nil {
			t.Fatal(err)
		}
		names = []string{nameA, nameB}
		if nameA == nameB {
			t.Fatalf("both pools use database %q", nameA)
		}

		const insert = "INSERT INTO users (handle, display_name, password_hash) VALUES ('isolated', 'x', 'x')"
		if _, err := a.Exec(ctx, insert); err != nil {
			t.Fatalf("insert into migrated database: %v", err)
		}
		var inB int
		if err := b.QueryRow(ctx, "SELECT count(*) FROM users").Scan(&inB); err != nil {
			t.Fatal(err)
		}
		if inB != 0 {
			t.Fatalf("users in the second database = %d, want 0", inB)
		}
	})

	admin, err := storage.Open(ctx, base)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	var left int
	if err := admin.QueryRow(ctx, "SELECT count(*) FROM pg_database WHERE datname = ANY($1)", names).Scan(&left); err != nil {
		t.Fatal(err)
	}
	if len(names) != 2 || left != 0 {
		t.Fatalf("databases %v: %d still exist after the test ended, want 0", names, left)
	}
}
