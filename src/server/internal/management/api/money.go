package api

import (
	"errors"
	"regexp"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

type Money struct {
	Amount   string `json:"amount"`
	Currency string `json:"currency"`
}

func MoneyOf(m accounting.Money) Money {
	return Money{Amount: m.String(), Currency: "USD"}
}

var moneyAmount = regexp.MustCompile(`^-?(0|[1-9][0-9]{0,8})(\.[0-9]{1,9})?$`)

var (
	errMoneyCurrency    = errors.New("currency must be USD")
	errMoneyAmount      = errors.New("amount must be a decimal string with at most 9 integer and 9 fractional digits")
	errMoneyNotPositive = errors.New("amount must be greater than zero")
)

// ParseMoney validates a request amount (USD only) against PositiveMoney's cap of 9 integer
// digits; response Money allows 10. With positive, amounts <= 0 are rejected. err.Error()
// is safe to return as a field message.
func ParseMoney(m Money, positive bool) (accounting.Money, error) {
	if m.Currency != "USD" {
		return accounting.Money{}, errMoneyCurrency
	}
	if !moneyAmount.MatchString(m.Amount) {
		return accounting.Money{}, errMoneyAmount
	}
	v, err := accounting.ParseUSD(m.Amount)
	if err != nil {
		return accounting.Money{}, errMoneyAmount
	}
	if positive && v.Nanos() <= 0 {
		return accounting.Money{}, errMoneyNotPositive
	}
	return v, nil
}

type UserRef struct {
	ID          string `json:"id"`
	Handle      string `json:"handle"`
	DisplayName string `json:"display_name"`
}
