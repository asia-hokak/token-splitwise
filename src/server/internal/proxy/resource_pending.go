package proxy

import (
	"context"
	"errors"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/asia-hokak/token-splitwise/server/internal/storage"
)

// Stand-ins under the resource package's names. Once it merges, this file alone changes: to
// aliases (type Admission = resource.Admission) and vars (ErrNotFound = resource.ErrNotFound).

type AdmitRequest struct {
	MaxOutputTokens int
	Estimate        func(ctx context.Context, q storage.Querier, kind string, maxOutputTokens int) (reserve accounting.Money, priced bool)
}

type Admission struct {
	ShareID         string
	ProviderID      string
	ProviderKind    string
	BaseURL         string
	Model           string
	LenderID        string
	GroupID         string
	Credential      []byte
	MaxOutputTokens int
	ReservedNano    int64
}

type UsableModel struct {
	ID         string
	ShareID    string
	ProviderID string
	Model      string
	OwnedBy    string
}

var (
	ErrNotFound              = errors.New("resource: not found")
	ErrSharePaused           = errors.New("resource: share paused")
	ErrShareRevoked          = errors.New("resource: share revoked")
	ErrShareExpired          = errors.New("resource: share expired")
	ErrShareScheduled        = errors.New("resource: share scheduled")
	ErrShareRequiresApproval = errors.New("resource: share requires approval")
	ErrModelNotAllowed       = errors.New("resource: model not allowed")
	ErrLimitExhausted        = errors.New("resource: limit exhausted")
	ErrPricingUnavailable    = errors.New("resource: pricing unavailable")
)
