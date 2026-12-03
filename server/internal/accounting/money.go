// Package accounting values LLM requests in exact USD.
//
// It is pure: no database, no HTTP, no clock. Money is an int64 count of nano-USD
// (1 USD = 1_000_000_000 nano-USD); floats never touch an amount.
package accounting

import (
	"errors"
	"strconv"
	"strings"
)

// NanosPerUSD is the number of storage units in one US dollar.
const NanosPerUSD = 1_000_000_000

var (
	// ErrInvalidAmount means a string is not an exact USD decimal in the API form.
	ErrInvalidAmount = errors.New("accounting: invalid USD amount")
	// ErrOverflow means a result does not fit in int64 nano-USD.
	ErrOverflow = errors.New("accounting: USD amount out of range")
)

// Money is an exact USD amount stored as int64 nano-USD. The zero value is 0 USD.
// It is a struct so that callers cannot use unchecked + and -; use Add and Sub.
type Money struct{ nanos int64 }

// FromNanos returns the Money for n nano-USD.
func FromNanos(n int64) Money { return Money{nanos: n} }

// Nanos returns the amount in nano-USD, the storage unit.
func (m Money) Nanos() int64 { return m.nanos }

// Add returns m+o, or ErrOverflow if the sum leaves the int64 range.
func (m Money) Add(o Money) (Money, error) {
	sum := m.nanos + o.nanos
	if (o.nanos > 0 && sum < m.nanos) || (o.nanos < 0 && sum > m.nanos) {
		return Money{}, ErrOverflow
	}
	return Money{nanos: sum}, nil
}

// Sub returns m-o, or ErrOverflow if the difference leaves the int64 range.
func (m Money) Sub(o Money) (Money, error) {
	diff := m.nanos - o.nanos
	if (o.nanos > 0 && diff > m.nanos) || (o.nanos < 0 && diff < m.nanos) {
		return Money{}, ErrOverflow
	}
	return Money{nanos: diff}, nil
}

// String returns the canonical decimal form: an optional "-", the integer dollars
// without leading zeros, then "." and the fraction with trailing zeros removed. The
// "." is omitted when the fraction is zero, and zero is always "0", never "-0".
// Examples: "0", "12.5", "-0.000000001". ParseUSD(m.String()) == m for every m.
func (m Money) String() string {
	// Work on the magnitude as uint64 so that math.MinInt64 negates safely.
	mag := uint64(m.nanos)
	neg := m.nanos < 0
	if neg {
		mag = -mag
	}
	out := strconv.FormatUint(mag/NanosPerUSD, 10)
	if frac := mag % NanosPerUSD; frac != 0 {
		digits := strconv.FormatUint(frac+NanosPerUSD, 10)[1:] // left-pad to 9 digits
		for digits[len(digits)-1] == '0' {
			digits = digits[:len(digits)-1]
		}
		out += "." + digits
	}
	if neg {
		out = "-" + out
	}
	return out
}

// ParseUSD parses the API decimal form ^-?(0|[1-9][0-9]{0,14})(\.[0-9]{1,9})?$.
// It rejects exponents, "+", whitespace, leading zeros, a bare or trailing ".", more
// than 9 fraction digits (no silent rounding), and values outside int64 nano-USD,
// which is about ±9.22 billion USD and narrower than the pattern allows. "-0" parses
// as zero.
func ParseUSD(s string) (Money, error) {
	rest := s
	neg := false
	if len(rest) > 0 && rest[0] == '-' {
		neg = true
		rest = rest[1:]
	}

	intPart, fracPart, hasDot := strings.Cut(rest, ".")
	if !isDigits(intPart) || len(intPart) > 15 || (len(intPart) > 1 && intPart[0] == '0') {
		return Money{}, ErrInvalidAmount
	}
	if hasDot && (!isDigits(fracPart) || len(fracPart) > 9) {
		return Money{}, ErrInvalidAmount
	}

	// 15 digits fit in uint64, so these conversions cannot fail after the checks above.
	dollars, _ := strconv.ParseUint(intPart, 10, 64)
	var frac uint64
	if hasDot {
		frac, _ = strconv.ParseUint(fracPart, 10, 64)
		for i := len(fracPart); i < 9; i++ {
			frac *= 10
		}
	}

	limit := uint64(1<<63 - 1) // largest positive magnitude
	if neg {
		limit = 1 << 63 // magnitude of math.MinInt64
	}
	if dollars > limit/NanosPerUSD {
		return Money{}, ErrOverflow
	}
	mag := dollars*NanosPerUSD + frac // no wrap: dollars*1e9 <= limit and frac < 1e9
	if mag > limit {
		return Money{}, ErrOverflow
	}
	if neg {
		return Money{nanos: int64(-mag)}, nil // -(1<<63) wraps to math.MinInt64, as intended
	}
	return Money{nanos: int64(mag)}, nil
}

// isDigits reports whether s is non-empty and only ASCII 0-9.
func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}
