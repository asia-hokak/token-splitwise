// Package accounting is pure (no database, HTTP or clock), and floats never touch an amount.
package accounting

import (
	"errors"
	"strconv"
	"strings"
)

const NanosPerUSD = 1_000_000_000

var (
	ErrInvalidAmount = errors.New("accounting: invalid USD amount")
	ErrOverflow      = errors.New("accounting: USD amount out of range")
)

// Money is a struct so callers cannot use unchecked + and -; use Add and Sub.
type Money struct{ nanos int64 }

func FromNanos(n int64) Money { return Money{nanos: n} }

func (m Money) Nanos() int64 { return m.nanos }

func (m Money) Add(o Money) (Money, error) {
	sum := m.nanos + o.nanos
	if (o.nanos > 0 && sum < m.nanos) || (o.nanos < 0 && sum > m.nanos) {
		return Money{}, ErrOverflow
	}
	return Money{nanos: sum}, nil
}

func (m Money) Sub(o Money) (Money, error) {
	diff := m.nanos - o.nanos
	if (o.nanos > 0 && diff > m.nanos) || (o.nanos < 0 && diff < m.nanos) {
		return Money{}, ErrOverflow
	}
	return Money{nanos: diff}, nil
}

// String is canonical ("0", "12.5", "-0.000000001"; never "-0" or trailing zeros), and
// ParseUSD(m.String()) == m for every m.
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

// ParseUSD accepts only ^-?(0|[1-9][0-9]{0,14})(\.[0-9]{1,9})?$, never rounds, and rejects
// values outside int64 nano-USD (about ±9.22 billion USD, narrower than the pattern).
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

	limit := uint64(1<<63 - 1)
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
