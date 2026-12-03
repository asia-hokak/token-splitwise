package proxy

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

// doAnthropic translates an OpenAI-shaped request to the Anthropic Messages API and
// the response back to the OpenAI shape.
func (u Upstream) doAnthropic(ctx context.Context, w http.ResponseWriter, req ChatRequest) (Result, error) {
	body, err := anthropicRequestBody(req)
	if err != nil {
		return Result{}, err
	}
	endpoint, err := u.endpoint("messages")
	if err != nil {
		return Result{}, err
	}
	resp, err := u.send(ctx, endpoint, body, func(h http.Header) {
		h.Set("x-api-key", string(u.Credential))
		h.Set("anthropic-version", anthropicVersion)
	})
	if err != nil {
		return failed(ctx, Result{}, err)
	}
	defer resp.Body.Close()

	if !req.Stream {
		raw, err := readBody(resp.Body)
		if err != nil {
			return failed(ctx, Result{}, err)
		}
		var msg anthropicMessage
		if json.Unmarshal(raw, &msg) != nil {
			return failed(ctx, Result{}, fmt.Errorf("%w: response is not a message", ErrUpstream))
		}
		var res Result
		res.Usage, res.UsageInconsistent = msg.Usage.tokenUsage()
		res.UnmodelledPricing = msg.pricingFlags.unmodelled() || (msg.Usage != nil && msg.Usage.pricingFlags.unmodelled())
		var text strings.Builder
		for _, block := range msg.Content {
			if block.Type == "text" {
				text.WriteString(block.Text)
			}
		}
		completion := map[string]any{
			"id":      msg.ID,
			"object":  "chat.completion",
			"created": time.Now().Unix(),
			"model":   req.Model,
			"choices": []map[string]any{{
				"index":         0,
				"message":       map[string]string{"role": "assistant", "content": text.String()},
				"finish_reason": finishReason(msg.StopReason),
			}},
		}
		if msg.Usage != nil && res.Usage != nil {
			completion["usage"] = msg.Usage.openAIShape()
		}
		writeJSON(w, mustJSON(completion))
		res.Outcome, res.WroteResponse = OutcomeCompleted, true
		return res, nil
	}

	var (
		res     Result
		id      string
		usage   *anthropicUsage
		flags   pricingFlags
		stop    string
		created = time.Now().Unix()
		out     = newSSEWriter(w)
	)
	chunk := func(delta map[string]string, finish any) []byte {
		return mustJSON(map[string]any{
			"id": id, "object": "chat.completion.chunk", "created": created, "model": req.Model,
			"choices": []map[string]any{{"index": 0, "delta": delta, "finish_reason": finish}},
		})
	}
	res.Outcome, err = pump(ctx, newSSEReader(resp.Body), out, func(data []byte) (bool, error) {
		var ev struct {
			Type    string            `json:"type"`
			Message *anthropicMessage `json:"message"`
			Delta   struct {
				Type       string `json:"type"`
				Text       string `json:"text"`
				StopReason string `json:"stop_reason"`
			} `json:"delta"`
			Usage *anthropicUsage `json:"usage"`
		}
		if json.Unmarshal(data, &ev) != nil {
			return false, fmt.Errorf("%w: stream event is not a JSON object", ErrUpstream)
		}
		switch ev.Type {
		case "message_start":
			if ev.Message == nil {
				return false, fmt.Errorf("%w: message_start without message", ErrUpstream)
			}
			id, usage, flags = ev.Message.ID, ev.Message.Usage, ev.Message.pricingFlags
			return false, out.send(chunk(map[string]string{"role": "assistant", "content": ""}, nil))
		case "content_block_delta":
			if ev.Delta.Type != "text_delta" {
				return false, nil // thinking and signature deltas are not forwarded
			}
			return false, out.send(chunk(map[string]string{"content": ev.Delta.Text}, nil))
		case "message_delta":
			stop = ev.Delta.StopReason
			usage = usage.merge(ev.Usage)
			return false, nil
		case "message_stop":
			if err := out.send(chunk(map[string]string{}, finishReason(stop))); err != nil {
				return false, err
			}
			if usage != nil {
				if u, _ := usage.tokenUsage(); u != nil {
					final := map[string]any{
						"id": id, "object": "chat.completion.chunk", "created": created, "model": req.Model,
						"choices": []any{}, "usage": usage.openAIShape(),
					}
					if err := out.send(mustJSON(final)); err != nil {
						return false, err
					}
				}
			}
			return true, out.send([]byte("[DONE]"))
		case "error":
			return false, errStreamEvent
		default:
			return false, nil // ping, content_block_start/stop, future event types
		}
	})
	res.WroteResponse = out.started
	res.Usage, res.UsageInconsistent = usage.tokenUsage()
	res.UnmodelledPricing = flags.unmodelled() || (usage != nil && usage.pricingFlags.unmodelled())
	return res, err
}

// anthropicMessage is the part of a Messages API response (or message_start
// payload) the adapter reads.
type anthropicMessage struct {
	ID      string `json:"id"`
	Content []struct {
		Type string `json:"type"`
		Text string `json:"text"`
	} `json:"content"`
	StopReason string          `json:"stop_reason"`
	Usage      *anthropicUsage `json:"usage"`
	pricingFlags
}

// pricingFlags are the response fields that select a non-standard price. They are
// documented inside usage; they are also read at the message level in case a
// response places them there.
type pricingFlags struct {
	ServiceTier  *string `json:"service_tier"`
	InferenceGeo *string `json:"inference_geo"`
	Speed        *string `json:"speed"`
}

// unmodelled reports a price the standard rate cards do not cover: priority or
// batch tier, US-only (or other regional) inference, or fast mode.
func (p pricingFlags) unmodelled() bool {
	is := func(v *string, ok ...string) bool {
		if v == nil || *v == "" {
			return true
		}
		for _, o := range ok {
			if *v == o {
				return true
			}
		}
		return false
	}
	return !is(p.ServiceTier, "standard") || !is(p.InferenceGeo, "global", "not_available") || !is(p.Speed, "standard")
}

type anthropicUsage struct {
	InputTokens              *int64 `json:"input_tokens"`
	OutputTokens             *int64 `json:"output_tokens"`
	CacheReadInputTokens     *int64 `json:"cache_read_input_tokens"`
	CacheCreationInputTokens *int64 `json:"cache_creation_input_tokens"`
	CacheCreation            *struct {
		Ephemeral5m *int64 `json:"ephemeral_5m_input_tokens"`
		Ephemeral1h *int64 `json:"ephemeral_1h_input_tokens"`
	} `json:"cache_creation"`
	ServerToolUse *struct {
		WebSearchRequests *int64 `json:"web_search_requests"`
	} `json:"server_tool_use"`
	pricingFlags
}

// merge overlays the fields set in later onto u. message_delta usage is cumulative,
// so a later value replaces an earlier one rather than adding to it.
func (u *anthropicUsage) merge(later *anthropicUsage) *anthropicUsage {
	if later == nil {
		return u
	}
	if u == nil {
		return later
	}
	m := *u
	set := func(dst **int64, src *int64) {
		if src != nil {
			*dst = src
		}
	}
	set(&m.InputTokens, later.InputTokens)
	set(&m.OutputTokens, later.OutputTokens)
	set(&m.CacheReadInputTokens, later.CacheReadInputTokens)
	set(&m.CacheCreationInputTokens, later.CacheCreationInputTokens)
	if later.CacheCreation != nil {
		m.CacheCreation = later.CacheCreation
	}
	if later.ServerToolUse != nil {
		m.ServerToolUse = later.ServerToolUse
	}
	if later.ServiceTier != nil {
		m.ServiceTier = later.ServiceTier
	}
	if later.InferenceGeo != nil {
		m.InferenceGeo = later.InferenceGeo
	}
	if later.Speed != nil {
		m.Speed = later.Speed
	}
	return &m
}

// cacheWrites splits cache-write tokens into 5-minute and 1-hour writes. Without the
// per-TTL breakdown every write is a 5-minute write, the API default.
func (u *anthropicUsage) cacheWrites() (fiveMin, oneHour int64) {
	if c := u.CacheCreation; c != nil && (c.Ephemeral5m != nil || c.Ephemeral1h != nil) {
		return deref(c.Ephemeral5m), deref(c.Ephemeral1h)
	}
	return deref(u.CacheCreationInputTokens), 0
}

// tokenUsage maps Anthropic usage to disjoint categories. Anthropic's input_tokens
// already excludes cache reads and writes, and thinking is billed as output, so
// Reasoning stays 0. Missing input or output counts mean no usage (nil).
func (u *anthropicUsage) tokenUsage() (*accounting.TokenUsage, bool) {
	if u == nil || u.InputTokens == nil || u.OutputTokens == nil {
		return nil, false
	}
	consistent := true
	clamp := func(n int64) int64 {
		if n < 0 {
			consistent = false
			return 0
		}
		return n
	}
	fiveMin, oneHour := u.cacheWrites()
	t := &accounting.TokenUsage{
		Input:      clamp(*u.InputTokens),
		Output:     clamp(*u.OutputTokens),
		CacheRead:  clamp(deref(u.CacheReadInputTokens)),
		CacheWrite: clamp(fiveMin),
	}
	other := map[string]int64{}
	if n := clamp(oneHour); n > 0 {
		other[accounting.OtherCacheWrite1h] = n
	}
	if u.ServerToolUse != nil {
		if n := clamp(deref(u.ServerToolUse.WebSearchRequests)); n > 0 {
			other[accounting.OtherWebSearchRequests] = n
		}
	}
	if len(other) > 0 {
		t.Other = other
	}
	return t, !consistent
}

// openAIShape reports usage to the client as OpenAI does: prompt_tokens includes
// cached and cache-write tokens.
func (u *anthropicUsage) openAIShape() map[string]any {
	fiveMin, oneHour := u.cacheWrites()
	cached := deref(u.CacheReadInputTokens)
	prompt := deref(u.InputTokens) + cached + fiveMin + oneHour
	completion := deref(u.OutputTokens)
	return map[string]any{
		"prompt_tokens":         prompt,
		"completion_tokens":     completion,
		"total_tokens":          prompt + completion,
		"prompt_tokens_details": map[string]int64{"cached_tokens": cached},
	}
}

func deref(p *int64) int64 {
	if p == nil {
		return 0
	}
	return *p
}

// finishReason maps an Anthropic stop_reason to an OpenAI finish_reason.
func finishReason(stop string) string {
	switch stop {
	case "max_tokens", "model_context_window_exceeded":
		return "length"
	case "tool_use":
		return "tool_calls"
	case "refusal":
		return "content_filter"
	default: // end_turn, stop_sequence, pause_turn, unknown
		return "stop"
	}
}

// anthropicTextBlock is the only content block the adapter sends.
type anthropicTextBlock struct {
	Type string `json:"type"`
	Text string `json:"text"`
}

type anthropicTurn struct {
	Role    string               `json:"role"`
	Content []anthropicTextBlock `json:"content"`
}

// anthropicRequestBody translates the OpenAI request. Only text conversations are
// supported; tools, images, audio and structured output are rejected rather than
// silently dropped. Sampling parameters Anthropic lacks (penalties, seed, logit
// bias) are ignored.
func anthropicRequestBody(req ChatRequest) ([]byte, error) {
	for _, name := range []string{"tools", "tool_choice", "functions", "function_call", "response_format", "audio", "modalities", "logprobs", "top_logprobs", "prediction"} {
		if present(req.Fields, name) {
			return nil, invalid(name, "not supported for Anthropic providers")
		}
	}
	var messages []struct {
		Role         string          `json:"role"`
		Content      json.RawMessage `json:"content"`
		ToolCalls    json.RawMessage `json:"tool_calls"`
		FunctionCall json.RawMessage `json:"function_call"`
	}
	if err := json.Unmarshal(req.Fields["messages"], &messages); err != nil {
		return nil, invalid("messages", "must be an array of messages")
	}

	var system []anthropicTextBlock
	var turns []anthropicTurn
	for _, m := range messages {
		if len(m.ToolCalls) > 0 && string(m.ToolCalls) != "null" || len(m.FunctionCall) > 0 && string(m.FunctionCall) != "null" {
			return nil, invalid("messages", "tool calls are not supported for Anthropic providers")
		}
		blocks, err := textBlocks(m.Content)
		if err != nil {
			return nil, err
		}
		switch m.Role {
		case "system", "developer":
			// Anthropic takes one top-level system prompt; system messages are hoisted
			// in order.
			system = append(system, blocks...)
		case "user", "assistant":
			if n := len(turns); n > 0 && turns[n-1].Role == m.Role {
				turns[n-1].Content = append(turns[n-1].Content, blocks...)
			} else {
				turns = append(turns, anthropicTurn{Role: m.Role, Content: blocks})
			}
		default:
			return nil, invalid("messages", fmt.Sprintf("role %q is not supported for Anthropic providers", m.Role))
		}
	}
	if len(turns) == 0 {
		return nil, invalid("messages", "need at least one user or assistant message")
	}

	body := map[string]any{
		"model":      req.UpstreamModel,
		"max_tokens": req.MaxOutputTokens,
		"messages":   turns,
	}
	if len(system) > 0 {
		body["system"] = system
	}
	if req.Stream {
		body["stream"] = true
	}
	for _, name := range []string{"temperature", "top_p"} {
		if !present(req.Fields, name) {
			continue
		}
		var v float64
		if json.Unmarshal(req.Fields[name], &v) != nil || v < 0 || v > 1 {
			return nil, invalid(name, "must be a number between 0 and 1 for Anthropic providers")
		}
		body[name] = v
	}
	if present(req.Fields, "stop") {
		var one string
		var many []string
		switch {
		case json.Unmarshal(req.Fields["stop"], &one) == nil:
			body["stop_sequences"] = []string{one}
		case json.Unmarshal(req.Fields["stop"], &many) == nil:
			body["stop_sequences"] = many
		default:
			return nil, invalid("stop", "must be a string or an array of strings")
		}
	}
	return json.Marshal(body)
}

// textBlocks converts OpenAI message content (a string or an array of text parts)
// to Anthropic text blocks.
func textBlocks(raw json.RawMessage) ([]anthropicTextBlock, error) {
	var s string
	if json.Unmarshal(raw, &s) == nil && len(raw) > 0 && string(raw) != "null" {
		if s == "" {
			return nil, invalid("messages", "message content must not be empty")
		}
		return []anthropicTextBlock{{Type: "text", Text: s}}, nil
	}
	var parts []struct {
		Type string  `json:"type"`
		Text *string `json:"text"`
	}
	if json.Unmarshal(raw, &parts) != nil || len(parts) == 0 {
		return nil, invalid("messages", "message content must be a string or an array of text parts")
	}
	blocks := make([]anthropicTextBlock, 0, len(parts))
	for _, p := range parts {
		if p.Type != "text" || p.Text == nil {
			return nil, invalid("messages", fmt.Sprintf("content part %q is not supported for Anthropic providers", p.Type))
		}
		if *p.Text == "" {
			return nil, invalid("messages", "message content must not be empty")
		}
		blocks = append(blocks, anthropicTextBlock{Type: "text", Text: *p.Text})
	}
	return blocks, nil
}
