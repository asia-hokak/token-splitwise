package accounting

// ModelCapabilities is static display metadata, not priced: unlike a rate card it has no
// effective date or history, so it lives in code rather than the database.
type ModelCapabilities struct {
	Tools           bool
	ImageInput      bool
	ContextTokens   int64
	MaxOutputTokens int64
}

type capabilityKey struct{ kind, model string }

// The Anthropic rows are the first-party models in the anthropic cards, read from
// https://platform.claude.com/docs/en/about-claude/models/overview and each model's page on
// 2026-12-04. Tool use is from the per-model table at
// https://platform.claude.com/docs/en/agents-and-tools/tool-use/overview, and for
// claude-fable-5-2 from the overview's "all current models support ... tool use". The pages
// write K and M in decimal (the batch page spells 300K as 300,000). Max output is the
// synchronous Messages API limit, not the Batch API beta.
var knownCapabilities = map[capabilityKey]ModelCapabilities{
	{"anthropic", "claude-fable-5-2"}:          {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	{"anthropic", "claude-opus-5-5"}:           {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	{"anthropic", "claude-sonnet-5-5"}:         {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	{"anthropic", "claude-sonnet-4-6"}:         {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	{"anthropic", "claude-haiku-4-5-20251001"}: {Tools: true, ImageInput: true, ContextTokens: 200_000, MaxOutputTokens: 64_000},
}

// KnownCapabilities matches (kind, model) exactly, as rate cards do.
func KnownCapabilities(kind, model string) (ModelCapabilities, bool) {
	c, ok := knownCapabilities[capabilityKey{kind, model}]
	return c, ok
}
