package accounting

import "slices"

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

// makerCapabilities is per maker model, for the subscription kinds that send it, read on
// 2026-12-04 from the same Anthropic pages as above (claude-opus-4-8 and claude-sonnet-5 are in
// the per-model tool table; claude-fable-5 and -5-1 are not, so they are left out); from
// https://developers.openai.com/api/docs/models/<id>, whose "context window", "max output
// tokens", "function_calling" and "image_input" lines give each row; and from
// https://aistudio.google.com/docs/models/<id>, whose "Context window", "Max output" (the default
// synchronous limit, not long decode), Inputs and Function calling give each row. Other makers
// do not publish both limits.
var makerCapabilities = map[string]ModelCapabilities{
	"claude-fable-5-2":          {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	"claude-opus-5-5":           {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	"claude-opus-4-8":           {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	"claude-sonnet-5-5":         {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	"claude-sonnet-5":           {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	"claude-sonnet-4-6":         {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	"claude-haiku-5-5":          {Tools: true, ImageInput: true, ContextTokens: 1_000_000, MaxOutputTokens: 128_000},
	"claude-haiku-4-5-20251001": {Tools: true, ImageInput: true, ContextTokens: 200_000, MaxOutputTokens: 64_000},
	"gpt-5.3-codex":             {Tools: true, ImageInput: true, ContextTokens: 400_000, MaxOutputTokens: 128_000},
	"gpt-5.4-nano":              {Tools: true, ImageInput: true, ContextTokens: 400_000, MaxOutputTokens: 128_000},
	"gpt-5.6-luna":              {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gpt-5.6-sol":               {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gpt-5.6-terra":             {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gpt-6-astra":               {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gpt-6-luna":                {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gpt-6-sol":                 {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gpt-6.1-sol":               {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gpt-6.1-terra":             {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gpt-6.2-astra":             {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gpt-6.2-sol":               {Tools: true, ImageInput: true, ContextTokens: 1_050_000, MaxOutputTokens: 128_000},
	"gemini-3.8-flash":          {Tools: true, ImageInput: true, ContextTokens: 1_048_576, MaxOutputTokens: 65_536},
	"gemini-4-argon":            {Tools: true, ImageInput: true, ContextTokens: 1_048_576, MaxOutputTokens: 65_536},
	"gemini-4-carbon":           {Tools: true, ImageInput: true, ContextTokens: 1_048_576, MaxOutputTokens: 65_536},
	"gemini-4-hydrogen":         {Tools: true, ImageInput: true, ContextTokens: 1_048_576, MaxOutputTokens: 65_536},
	"gemini-4-neon":             {Tools: true, ImageInput: true, ContextTokens: 1_048_576, MaxOutputTokens: 65_536},
}

func init() {
	for kind, aliases := range providerModels {
		if !slices.Contains([]string{"github_copilot", "chatgpt_codex", "opencode_go"}, kind) {
			continue
		}
		for _, a := range aliases {
			if c, ok := makerCapabilities[a.maker]; ok {
				knownCapabilities[capabilityKey{kind, a.model}] = c
			}
		}
	}
	// "GPT-6.1 Sol uses a default context window of 500K tokens in Codex and ChatGPT Work."
	// (https://developers.openai.com/api/docs/models/gpt-6.1-sol)
	codex := capabilityKey{"chatgpt_codex", "gpt-6.1-sol"}
	c := knownCapabilities[codex]
	c.ContextTokens = 500_000
	knownCapabilities[codex] = c
}

// KnownCapabilities matches (kind, model) exactly, as rate cards do.
func KnownCapabilities(kind, model string) (ModelCapabilities, bool) {
	c, ok := knownCapabilities[capabilityKey{kind, model}]
	return c, ok
}
