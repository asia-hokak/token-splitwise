package accounting

import "testing"

func TestKnownCapabilities(t *testing.T) {
	tests := []struct {
		kind, model string
		want        ModelCapabilities
		ok          bool
	}{
		{"anthropic", "claude-opus-5-5", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000}, true},
		{"anthropic", "claude-haiku-4-5-20251001", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 200_000, MaxOutputTokens: 64_000}, true},
		{"anthropic", "claude-haiku-4-5", ModelCapabilities{}, false},
		{"anthropic", "unknown-model", ModelCapabilities{}, false},
		{"openai_compatible", "claude-opus-5-5", ModelCapabilities{}, false},
	}
	for _, tt := range tests {
		got, ok := KnownCapabilities(tt.kind, tt.model)
		if got != tt.want || ok != tt.ok {
			t.Errorf("KnownCapabilities(%q, %q) = %+v, %t; want %+v, %t", tt.kind, tt.model, got, ok, tt.want, tt.ok)
		}
	}
}

func TestKnownCapabilitiesCoverOnlySeededModels(t *testing.T) {
	seeded := map[capabilityKey]bool{}
	for _, c := range AnthropicRateCards() {
		seeded[capabilityKey{c.ProviderKind, c.Model}] = true
	}
	for k, c := range knownCapabilities {
		if !seeded[k] {
			t.Errorf("%v has capabilities but no seeded rate card", k)
		}
		if c.ContextTokens < 1 || c.MaxOutputTokens < 1 || c.MaxOutputTokens > c.ContextTokens {
			t.Errorf("%v: implausible limits %+v", k, c)
		}
	}
}
