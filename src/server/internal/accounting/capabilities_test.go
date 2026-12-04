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
		{"github_copilot", "claude-opus-5.5", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000}, true},
		{"github_copilot", "claude-haiku-4.5", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 200_000, MaxOutputTokens: 64_000}, true},
		{"github_copilot", "claude-fable-5", ModelCapabilities{}, false},
		{"github_copilot", "gemini-4-neon", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 1_048_576, MaxOutputTokens: 65_536}, true},
		{"github_copilot", "grok-4.7", ModelCapabilities{}, false},
		{"opencode_go", "gpt-6-luna", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000}, true},
		{"opencode_go", "kimi-k3", ModelCapabilities{}, false},
		{"chatgpt_codex", "gpt-6.1-sol", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 500_000, MaxOutputTokens: 128_000}, true},
		{"chatgpt_codex", "gpt-6.2-astra", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 272_000, MaxOutputTokens: 128_000}, true},
		{"chatgpt_codex", "gpt-6.2-sol", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 500_000, MaxOutputTokens: 128_000}, true},
		{"chatgpt_codex", "gpt-6-luna", ModelCapabilities{Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000}, true},
		{"openai", "gpt-6-luna", ModelCapabilities{}, false},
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
	for _, c := range SeedRateCards() {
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
