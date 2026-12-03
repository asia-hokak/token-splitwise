package ledger

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestBareConflictIsStill409(t *testing.T) {
	for _, err := range []error{ErrConflict, fmt.Errorf("ledger: wrapped: %w", ErrConflict)} {
		rec := httptest.NewRecorder()
		writeError(rec, httptest.NewRequest("POST", "/settlements", nil), err)
		var out struct {
			Error struct{ Code, Message string }
		}
		if jerr := json.Unmarshal(rec.Body.Bytes(), &out); jerr != nil || rec.Code != http.StatusConflict ||
			out.Error.Code != "conflict" || out.Error.Message != "This conflicts with the current state; reload and try again." {
			t.Errorf("%v: %d %s", err, rec.Code, rec.Body)
		}
	}
}
