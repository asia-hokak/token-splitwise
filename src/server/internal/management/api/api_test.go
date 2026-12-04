package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

func TestValidID(t *testing.T) {
	for _, ok := range []string{"a", "0190c4b2-7a3e-7cde-8f00-123456789abc", strings.Repeat("ab", 32), "Az09_-"} {
		if !ValidID(ok) {
			t.Errorf("ValidID(%q) = false", ok)
		}
	}
	for _, bad := range []string{"", strings.Repeat("a", 65), "../x", "a b", "a.b", "é"} {
		if ValidID(bad) {
			t.Errorf("ValidID(%q) = true", bad)
		}
	}
}

func TestHasBidiControl(t *testing.T) {
	for _, lo := range [][2]rune{{0x202a, 0x202e}, {0x2066, 0x2069}} {
		for r := lo[0]; r <= lo[1]; r++ {
			for _, s := range []string{string(r), "ab" + string(r) + "c"} {
				if !HasBidiControl(s) {
					t.Errorf("HasBidiControl(%q) = false", s)
				}
			}
		}
	}
	for _, ok := range []string{"", "plain", "a\u2029b", "a\u202fb", "a\u2065b", "a\u206ab", "a\u200eb", "a\u200fb", "שלום", "مرحبا", "😀 ok", "é"} {
		if HasBidiControl(ok) {
			t.Errorf("HasBidiControl(%q) = true", ok)
		}
	}
}

func TestParseID(t *testing.T) {
	tests := []struct {
		in   string
		want string
		ok   bool
	}{
		{"0190c4b2-7a3e-7cde-8f00-123456789abc", "0190c4b2-7a3e-7cde-8f00-123456789abc", true},
		{"0190C4B2-7A3E-7CDE-8F00-123456789ABC", "0190c4b2-7a3e-7cde-8f00-123456789abc", true},
		{"00000000-0000-0000-0000-000000000000", "00000000-0000-0000-0000-000000000000", true},
		{"", "", false},
		{"0190c4b27a3e7cde8f00123456789abc", "", false},
		{"{0190c4b2-7a3e-7cde-8f00-123456789abc}", "", false},
		{"urn:uuid:0190c4b2-7a3e-7cde-8f00-123456789abc", "", false},
		{"0190c4b2-7a3e-7cde-8f00-123456789abg", "", false},
		{"0190c4b2_7a3e-7cde-8f00-123456789abc", "", false},
		{"0190c4b2-7a3e-7cde-8f00-123456789ab", "", false},
		{"' OR 1=1 --                         ", "", false},
	}
	for _, tt := range tests {
		got, ok := ParseID(tt.in)
		if got != tt.want || ok != tt.ok {
			t.Errorf("ParseID(%q) = %q, %v; want %q, %v", tt.in, got, ok, tt.want, tt.ok)
		}
	}
}

func decodeEnvelope(t *testing.T, rec *httptest.ResponseRecorder) errorDetail {
	t.Helper()
	var b errorBody
	if err := json.Unmarshal(rec.Body.Bytes(), &b); err != nil {
		t.Fatalf("response is not an error envelope: %v: %s", err, rec.Body)
	}
	return b.Error
}

func TestDecode(t *testing.T) {
	type payload struct {
		Name  string `json:"name"`
		Count int    `json:"count"`
	}
	tests := []struct {
		name        string
		contentType string
		body        string
		ok          bool
		field       string
	}{
		{"valid", "application/json", `{"name":"a","count":2}`, true, ""},
		{"valid with charset", "application/json; charset=utf-8", `{"name":"a"}`, true, ""},
		{"wrong content type", "text/plain", `{"name":"a"}`, false, "body"},
		{"missing content type", "", `{"name":"a"}`, false, "body"},
		{"unknown field", "application/json", `{"name":"a","admin":true}`, false, "admin"},
		{"unknown field with unsafe name", "application/json", `{"<script>":1}`, false, "body"},
		{"trailing data", "application/json", `{"name":"a"}{"name":"b"}`, false, "body"},
		{"trailing garbage", "application/json", `{"name":"a"} x`, false, "body"},
		{"empty body", "application/json", ``, false, "body"},
		{"malformed", "application/json", `{"name":`, false, "body"},
		{"wrong type", "application/json", `{"count":"x"}`, false, "count"},
		{"oversized", "application/json", `{"name":"` + strings.Repeat("a", MaxBodyBytes) + `"}`, false, "body"},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/x", strings.NewReader(tt.body))
			if tt.contentType != "" {
				req.Header.Set("Content-Type", tt.contentType)
			}
			rec := httptest.NewRecorder()
			var dst payload
			if got := Decode(rec, req, &dst); got != tt.ok {
				t.Fatalf("Decode = %v, want %v (%s)", got, tt.ok, rec.Body)
			}
			if tt.ok {
				return
			}
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400", rec.Code)
			}
			e := decodeEnvelope(t, rec)
			if e.Code != "validation_failed" || e.Fields[tt.field] == "" {
				t.Fatalf("envelope = %+v, want validation_failed with field %q", e, tt.field)
			}
			if strings.Contains(rec.Body.String(), "script") || strings.Contains(rec.Body.String(), "aaaa") {
				t.Fatalf("error echoes the request body: %s", rec.Body)
			}
		})
	}
}

func TestInternalHidesError(t *testing.T) {
	req := httptest.NewRequest(http.MethodGet, "/x", nil)
	rec := httptest.NewRecorder()
	Internal(rec, req, errors.New("dial db.internal:5432 failed"))
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("status = %d", rec.Code)
	}
	if strings.Contains(rec.Body.String(), "db.internal") || decodeEnvelope(t, rec).Code != "internal" {
		t.Fatalf("internal error leaked or wrong code: %s", rec.Body)
	}
}

func TestConflictErrorTextOmitsMessage(t *testing.T) {
	kind := errors.New("auth: conflict")
	err := &ConflictError{Kind: kind, Message: "You are already friends with @mallory."}
	if strings.Contains(err.Error(), "mallory") || !errors.Is(err, kind) {
		t.Fatalf("Error() = %q, want only the kind and errors.Is to match it", err.Error())
	}
}

func TestServiceErrorConflictSendsMessage(t *testing.T) {
	kind := errors.New("auth: conflict")
	msg := "You are already friends with @mallory."
	rec := httptest.NewRecorder()
	ServiceError(rec, httptest.NewRequest(http.MethodPost, "/x", nil), &ConflictError{Kind: kind, Message: msg}, errors.New("nf"), kind)
	if got := decodeEnvelope(t, rec); rec.Code != http.StatusConflict || got.Code != "conflict" || got.Message != msg {
		t.Fatalf("ServiceError = %d %+v, want 409 conflict %q", rec.Code, got, msg)
	}
}

func TestBareConflictIsStill409(t *testing.T) {
	kind := errors.New("ledger: conflict")
	for _, err := range []error{kind, fmt.Errorf("ledger: wrapped: %w", kind)} {
		rec := httptest.NewRecorder()
		ServiceError(rec, httptest.NewRequest(http.MethodPost, "/settlements", nil), err, errors.New("nf"), kind)
		if got := decodeEnvelope(t, rec); rec.Code != http.StatusConflict || got.Code != "conflict" ||
			got.Message != "This changed in the meantime; check it and try again." {
			t.Errorf("%v: %d %s", err, rec.Code, rec.Body)
		}
	}
}

func TestInternalClientCancellation(t *testing.T) {
	var logs bytes.Buffer
	defer func(old *slog.Logger) { slog.SetDefault(old) }(slog.Default())
	slog.SetDefault(slog.New(slog.NewJSONHandler(&logs, nil)))

	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	req := httptest.NewRequest(http.MethodPost, "/x", nil).WithContext(ctx)
	rec := httptest.NewRecorder()
	Internal(rec, req, fmt.Errorf("storage: begin: %w", context.Canceled))
	if rec.Code != statusClientClosed || !strings.Contains(logs.String(), `"level":"INFO"`) || strings.Contains(logs.String(), "ERROR") {
		t.Fatalf("cancelled request: status %d, log %s", rec.Code, logs.String())
	}

	// The request is still live, so a cancellation from elsewhere is a server failure.
	logs.Reset()
	rec = httptest.NewRecorder()
	Internal(rec, httptest.NewRequest(http.MethodPost, "/x", nil), fmt.Errorf("storage: begin: %w", context.Canceled))
	if rec.Code != http.StatusInternalServerError || !strings.Contains(logs.String(), `"level":"ERROR"`) {
		t.Fatalf("live request: status %d, log %s", rec.Code, logs.String())
	}
}

func TestParsePage(t *testing.T) {
	tests := []struct {
		query string
		want  PageParams
		ok    bool
	}{
		{"", PageParams{Limit: 50}, true},
		{"limit=1", PageParams{Limit: 1}, true},
		{"limit=100&cursor=0190C4B2-7A3E-7CDE-8F00-123456789ABC", PageParams{Limit: 100, Cursor: "0190c4b2-7a3e-7cde-8f00-123456789abc"}, true},
		{"limit=0", PageParams{}, false},
		{"limit=101", PageParams{}, false},
		{"limit=abc", PageParams{}, false},
		{"cursor=not-a-uuid", PageParams{}, false},
	}
	for _, tt := range tests {
		rec := httptest.NewRecorder()
		got, ok := ParsePage(rec, httptest.NewRequest(http.MethodGet, "/x?"+tt.query, nil))
		if ok != tt.ok || got != tt.want {
			t.Errorf("ParsePage(%q) = %+v, %v; want %+v, %v", tt.query, got, ok, tt.want, tt.ok)
		}
		if !ok && rec.Code != http.StatusBadRequest {
			t.Errorf("ParsePage(%q) status = %d, want 400", tt.query, rec.Code)
		}
	}
}

func TestNewPage(t *testing.T) {
	id := func(s string) string { return s }

	empty, _ := json.Marshal(NewPage[string](nil, 2, id))
	if string(empty) != `{"items":[],"next_cursor":null}` {
		t.Errorf("empty page = %s", empty)
	}
	last, _ := json.Marshal(NewPage([]string{"c", "b"}, 2, id))
	if string(last) != `{"items":["c","b"],"next_cursor":null}` {
		t.Errorf("exactly limit rows = %s", last)
	}
	more, _ := json.Marshal(NewPage([]string{"c", "b", "a"}, 2, id))
	if string(more) != `{"items":["c","b"],"next_cursor":"b"}` {
		t.Errorf("limit+1 rows = %s", more)
	}
}

// responseAmount is the contract's Money pattern; ParseMoney enforces the narrower PositiveMoney.
var responseAmount = regexp.MustCompile(`^-?(0|[1-9][0-9]{0,9})(\.[0-9]{1,9})?$`)

func TestParseMoney(t *testing.T) {
	tests := []struct {
		amount, currency string
		positive         bool
		nanos            int64
		err              error
	}{
		{"0.004125", "USD", false, 4_125_000, nil},
		{"-12.50", "USD", false, -12_500_000_000, nil},
		{"0", "USD", false, 0, nil},
		{"999999999.999999999", "USD", false, 999_999_999_999_999_999, nil},
		{"1", "usd", false, 0, errMoneyCurrency},
		{"1", "", false, 0, errMoneyCurrency},
		{"1000000000", "USD", false, 0, errMoneyAmount}, // 10 integer digits
		{"1000000000", "USD", true, 0, errMoneyAmount},
		{"9223372036.854775807", "USD", true, 0, errMoneyAmount},
		{"0.0000000001", "USD", false, 0, errMoneyAmount},
		{"01", "USD", false, 0, errMoneyAmount},
		{"1.", "USD", false, 0, errMoneyAmount},
		{"+1", "USD", false, 0, errMoneyAmount},
		{"1e3", "USD", false, 0, errMoneyAmount},
		{" 1", "USD", false, 0, errMoneyAmount},
		{"", "USD", false, 0, errMoneyAmount},
		{"0", "USD", true, 0, errMoneyNotPositive},
		{"-0.01", "USD", true, 0, errMoneyNotPositive},
		{"0.000000001", "USD", true, 1, nil},
	}
	for _, tt := range tests {
		got, err := ParseMoney(Money{Amount: tt.amount, Currency: tt.currency}, tt.positive)
		if err != tt.err || (err == nil && got.Nanos() != tt.nanos) {
			t.Errorf("ParseMoney(%q, %q, %v) = %d, %v; want %d, %v", tt.amount, tt.currency, tt.positive, got.Nanos(), err, tt.nanos, tt.err)
		}
	}
}

func TestMoneyOf(t *testing.T) {
	for nanos, want := range map[int64]string{
		0: "0", 12_500_000_000: "12.5", -1: "-0.000000001",
		math.MaxInt64: "9223372036.854775807", math.MinInt64: "-9223372036.854775808",
		1_000_000_000_000_000_000: "1000000000",
	} {
		got := MoneyOf(accounting.FromNanos(nanos))
		if got != (Money{Amount: want, Currency: "USD"}) {
			t.Errorf("MoneyOf(%d) = %+v", nanos, got)
		}
		back, err := accounting.ParseUSD(got.Amount)
		if err != nil || back.Nanos() != nanos {
			t.Errorf("round trip %d = %d, %v", nanos, back.Nanos(), err)
		}
		if !responseAmount.MatchString(got.Amount) {
			t.Errorf("MoneyOf(%d) = %q breaks the response Money pattern", nanos, got.Amount)
		}
	}
}
