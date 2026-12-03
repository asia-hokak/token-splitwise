package accounting

import (
	"errors"
	"math"
	"testing"
)

func TestParseUSDAccepts(t *testing.T) {
	tests := []struct {
		in        string
		nanos     int64
		canonical string
	}{
		{"0", 0, "0"},
		{"-0", 0, "0"},
		{"0.0", 0, "0"},
		{"-0.000000000", 0, "0"},
		{"1", NanosPerUSD, "1"},
		{"12.50", 12_500_000_000, "12.5"},
		{"-12.50", -12_500_000_000, "-12.5"},
		{"0.004125", 4_125_000, "0.004125"},
		{"0.000000001", 1, "0.000000001"},
		{"-0.000000001", -1, "-0.000000001"},
		{"0.1", 100_000_000, "0.1"},
		{"100", 100 * NanosPerUSD, "100"},
		{"9223372036.854775807", math.MaxInt64, "9223372036.854775807"},
		{"-9223372036.854775808", math.MinInt64, "-9223372036.854775808"},
	}
	for _, tt := range tests {
		t.Run(tt.in, func(t *testing.T) {
			got, err := ParseUSD(tt.in)
			if err != nil {
				t.Fatalf("ParseUSD(%q) error: %v", tt.in, err)
			}
			if got.Nanos() != tt.nanos {
				t.Fatalf("ParseUSD(%q) = %d nanos, want %d", tt.in, got.Nanos(), tt.nanos)
			}
			if s := got.String(); s != tt.canonical {
				t.Fatalf("String() = %q, want %q", s, tt.canonical)
			}
		})
	}
}

func TestParseUSDRejects(t *testing.T) {
	tests := []struct {
		in   string
		want error
	}{
		{"", ErrInvalidAmount},
		{"-", ErrInvalidAmount},
		{"+1", ErrInvalidAmount},
		{" 1", ErrInvalidAmount},
		{"1 ", ErrInvalidAmount},
		{"1e3", ErrInvalidAmount},
		{"1E3", ErrInvalidAmount},
		{"01", ErrInvalidAmount},
		{"00.5", ErrInvalidAmount},
		{"-01", ErrInvalidAmount},
		{".5", ErrInvalidAmount},
		{"1.", ErrInvalidAmount},
		{"1.2.3", ErrInvalidAmount},
		{"1,5", ErrInvalidAmount},
		{"0.0000000001", ErrInvalidAmount}, // 10 fraction digits: no silent rounding
		{"1.-5", ErrInvalidAmount},
		{"--1", ErrInvalidAmount},
		{"NaN", ErrInvalidAmount},
		{"Inf", ErrInvalidAmount},
		{"0x10", ErrInvalidAmount},
		{"1_000", ErrInvalidAmount},
		{"１", ErrInvalidAmount},                    // full-width digit
		{"1000000000000000", ErrInvalidAmount},     // 16 integer digits breaks the API pattern
		{"9223372036.854775808", ErrOverflow},      // MaxInt64 + 1 nano
		{"-9223372036.854775809", ErrOverflow},     // MinInt64 - 1 nano
		{"9223372037", ErrOverflow},                // whole dollars past the limit
		{"999999999999999.999999999", ErrOverflow}, // pattern maximum
	}
	for _, tt := range tests {
		t.Run(tt.in, func(t *testing.T) {
			got, err := ParseUSD(tt.in)
			if !errors.Is(err, tt.want) {
				t.Fatalf("ParseUSD(%q) = %v, %v; want error %v", tt.in, got, err, tt.want)
			}
		})
	}
}

func TestMoneyStringRoundTrips(t *testing.T) {
	values := []int64{
		0, 1, -1, 9, 10, 100_000_000, 999_999_999, NanosPerUSD, NanosPerUSD + 1,
		-NanosPerUSD - 1, 123_456_789_012, math.MaxInt64, math.MinInt64, math.MinInt64 + 1,
	}
	for _, n := range values {
		m := FromNanos(n)
		back, err := ParseUSD(m.String())
		if err != nil || back != m {
			t.Errorf("ParseUSD(%q) = %v, %v; want %d nanos", m.String(), back.Nanos(), err, n)
		}
	}
}

func TestMoneyAddSub(t *testing.T) {
	maxM, minM := FromNanos(math.MaxInt64), FromNanos(math.MinInt64)
	one, minusOne := FromNanos(1), FromNanos(-1)

	tests := []struct {
		name    string
		op      func() (Money, error)
		want    int64
		wantErr bool
	}{
		{"add", func() (Money, error) { return FromNanos(5).Add(FromNanos(7)) }, 12, false},
		{"add negative", func() (Money, error) { return FromNanos(5).Add(FromNanos(-7)) }, -2, false},
		{"add to max", func() (Money, error) { return FromNanos(math.MaxInt64 - 1).Add(one) }, math.MaxInt64, false},
		{"add past max", func() (Money, error) { return maxM.Add(one) }, 0, true},
		{"add past min", func() (Money, error) { return minM.Add(minusOne) }, 0, true},
		{"max plus min", func() (Money, error) { return maxM.Add(minM) }, -1, false},
		{"sub", func() (Money, error) { return FromNanos(5).Sub(FromNanos(7)) }, -2, false},
		{"sub to min", func() (Money, error) { return FromNanos(math.MinInt64 + 1).Sub(one) }, math.MinInt64, false},
		{"sub past min", func() (Money, error) { return minM.Sub(one) }, 0, true},
		{"sub past max", func() (Money, error) { return maxM.Sub(minusOne) }, 0, true},
		{"zero minus min", func() (Money, error) { return Money{}.Sub(minM) }, 0, true},
		{"minus one minus min", func() (Money, error) { return minusOne.Sub(minM) }, math.MaxInt64, false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := tt.op()
			if tt.wantErr {
				if !errors.Is(err, ErrOverflow) {
					t.Fatalf("got %d, %v; want ErrOverflow", got.Nanos(), err)
				}
				return
			}
			if err != nil || got.Nanos() != tt.want {
				t.Fatalf("got %d, %v; want %d", got.Nanos(), err, tt.want)
			}
		})
	}
}
