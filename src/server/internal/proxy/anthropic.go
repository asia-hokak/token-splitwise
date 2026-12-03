package proxy

import (
	"bytes"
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
		var toolCalls []map[string]any
		for _, block := range msg.Content {
			switch block.Type {
			case "text":
				text.WriteString(block.Text)
			case "tool_use":
				toolCalls = append(toolCalls, map[string]any{
					"id": block.ID, "type": "function",
					"function": map[string]string{"name": block.Name, "arguments": toolArguments(block.Input)},
				})
			}
		}
		message := map[string]any{"role": "assistant", "content": text.String()}
		if len(toolCalls) > 0 {
			message["tool_calls"] = toolCalls
			if text.Len() == 0 {
				message["content"] = nil
			}
		}
		completion := map[string]any{
			"id":      msg.ID,
			"object":  "chat.completion",
			"created": time.Now().Unix(),
			"model":   req.Model,
			"choices": []map[string]any{{
				"index":         0,
				"message":       message,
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
		res                  Result
		id                   string
		usage                *anthropicUsage
		flags                pricingFlags
		stop                 string
		created              = time.Now().Unix()
		out                  = newSSEWriter(w)
		toolCallIndexByBlock = map[int]int{}
	)
	chunk := func(delta map[string]any, finish any) []byte {
		return mustJSON(map[string]any{
			"id": id, "object": "chat.completion.chunk", "created": created, "model": req.Model,
			"choices": []map[string]any{{"index": 0, "delta": delta, "finish_reason": finish}},
		})
	}
	res.Outcome, err = pump(ctx, newSSEReader(resp.Body), out, func(data []byte) (bool, error) {
		var ev struct {
			Type         string            `json:"type"`
			Message      *anthropicMessage `json:"message"`
			Index        int               `json:"index"`
			ContentBlock struct {
				Type string `json:"type"`
				ID   string `json:"id"`
				Name string `json:"name"`
			} `json:"content_block"`
			Delta struct {
				Type        string `json:"type"`
				Text        string `json:"text"`
				PartialJSON string `json:"partial_json"`
				StopReason  string `json:"stop_reason"`
			} `json:"delta"`
			Usage *anthropicUsage `json:"usage"`
		}
		toolDelta := func(call map[string]any) []byte {
			return chunk(map[string]any{"tool_calls": []map[string]any{call}}, nil)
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
			return false, out.send(chunk(map[string]any{"role": "assistant", "content": ""}, nil))
		case "content_block_start":
			if ev.ContentBlock.Type != "tool_use" {
				return false, nil
			}
			n := len(toolCallIndexByBlock)
			toolCallIndexByBlock[ev.Index] = n
			return false, out.send(toolDelta(map[string]any{
				"index": n, "id": ev.ContentBlock.ID, "type": "function",
				"function": map[string]string{"name": ev.ContentBlock.Name, "arguments": ""},
			}))
		case "content_block_delta":
			switch ev.Delta.Type {
			case "text_delta":
				return false, out.send(chunk(map[string]any{"content": ev.Delta.Text}, nil))
			case "input_json_delta":
				n, ok := toolCallIndexByBlock[ev.Index]
				if !ok {
					return false, fmt.Errorf("%w: input_json_delta outside a tool_use block", ErrUpstream)
				}
				if ev.Delta.PartialJSON == "" {
					return false, nil
				}
				return false, out.send(toolDelta(map[string]any{
					"index": n, "function": map[string]string{"arguments": ev.Delta.PartialJSON},
				}))
			default:
				return false, nil // thinking and signature deltas are not forwarded
			}
		case "message_delta":
			stop = ev.Delta.StopReason
			usage = usage.merge(ev.Usage)
			return false, nil
		case "message_stop":
			if err := out.send(chunk(map[string]any{}, finishReason(stop))); err != nil {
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
			return false, nil // ping, content_block_stop, future event types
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
		Type  string          `json:"type"`
		Text  string          `json:"text"`
		ID    string          `json:"id"`
		Name  string          `json:"name"`
		Input json.RawMessage `json:"input"`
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

type anthropicBlock struct {
	Type      string           `json:"type"`
	Text      string           `json:"text,omitempty"`
	Source    *imageSource     `json:"source,omitempty"`
	ID        string           `json:"id,omitempty"`
	Name      string           `json:"name,omitempty"`
	Input     json.RawMessage  `json:"input,omitempty"`
	ToolUseID string           `json:"tool_use_id,omitempty"`
	Content   []anthropicBlock `json:"content,omitempty"`
}

type imageSource struct {
	Type      string `json:"type"`
	MediaType string `json:"media_type"`
	Data      string `json:"data"`
}

type anthropicTurn struct {
	Role    string           `json:"role"`
	Content []anthropicBlock `json:"content"`
}

type openAIMessage struct {
	Role      string          `json:"role"`
	Content   json.RawMessage `json:"content"`
	ToolCalls []struct {
		ID       string `json:"id"`
		Type     string `json:"type"`
		Function struct {
			Name      string `json:"name"`
			Arguments string `json:"arguments"`
		} `json:"function"`
	} `json:"tool_calls"`
	ToolCallID   string          `json:"tool_call_id"`
	FunctionCall json.RawMessage `json:"function_call"`
}

// Content Anthropic cannot take is rejected, never silently dropped; sampling
// parameters it lacks (penalties, seed, logit bias) are ignored.
func anthropicRequestBody(req ChatRequest) ([]byte, error) {
	for _, name := range []string{"functions", "function_call", "response_format", "audio", "modalities", "logprobs", "top_logprobs", "prediction"} {
		if present(req.Fields, name) {
			return nil, invalid(name, "not supported for Anthropic providers")
		}
	}
	var messages []openAIMessage
	if err := json.Unmarshal(req.Fields["messages"], &messages); err != nil {
		return nil, invalid("messages", "must be an array of messages")
	}

	var system []anthropicBlock
	var turns []anthropicTurn
	appendTurn := func(role string, blocks []anthropicBlock) {
		// Anthropic requires alternating roles.
		if n := len(turns); n > 0 && turns[n-1].Role == role {
			turns[n-1].Content = append(turns[n-1].Content, blocks...)
		} else {
			turns = append(turns, anthropicTurn{Role: role, Content: blocks})
		}
	}
	for _, m := range messages {
		if hasContent(m.FunctionCall) {
			return nil, invalid("messages", "function_call is not supported; use tool_calls")
		}
		var blocks []anthropicBlock
		var err error
		switch m.Role {
		case "system", "developer":
			// Anthropic takes one top-level system prompt; system messages are hoisted
			// in order.
			blocks, err = contentBlocks(m.Content, false)
			system = append(system, blocks...)
		case "user":
			blocks, err = contentBlocks(m.Content, true)
			appendTurn("user", blocks)
		case "assistant":
			blocks, err = assistantBlocks(m)
			appendTurn("assistant", blocks)
		case "tool":
			blocks, err = toolResultBlock(m)
			appendTurn("user", blocks)
		default:
			err = invalid("messages", fmt.Sprintf("role %q is not supported for Anthropic providers", m.Role))
		}
		if err != nil {
			return nil, err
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
	tools, choice, err := anthropicTools(req.Fields)
	if err != nil {
		return nil, err
	}
	if tools != nil {
		body["tools"] = tools
		if choice != nil {
			body["tool_choice"] = choice
		}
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

func hasContent(raw json.RawMessage) bool {
	switch string(bytes.TrimSpace(raw)) {
	case "", "null", `""`:
		return false
	}
	return true
}

func assistantBlocks(m openAIMessage) ([]anthropicBlock, error) {
	var blocks []anthropicBlock
	if hasContent(m.Content) {
		var err error
		if blocks, err = contentBlocks(m.Content, false); err != nil {
			return nil, err
		}
	}
	for _, c := range m.ToolCalls {
		if c.Type != "" && c.Type != "function" {
			return nil, invalid("messages", "only function tool calls are supported")
		}
		if c.ID == "" || c.Function.Name == "" {
			return nil, invalid("messages", "a tool call needs an id and a function name")
		}
		args := strings.TrimSpace(c.Function.Arguments)
		if args == "" {
			args = "{}"
		}
		var input map[string]json.RawMessage
		if json.Unmarshal([]byte(args), &input) != nil || input == nil {
			return nil, invalid("messages", "tool call arguments must be a JSON object")
		}
		blocks = append(blocks, anthropicBlock{Type: "tool_use", ID: c.ID, Name: c.Function.Name, Input: json.RawMessage(args)})
	}
	if len(blocks) == 0 {
		return nil, invalid("messages", "an assistant message needs content or tool_calls")
	}
	return blocks, nil
}

func toolResultBlock(m openAIMessage) ([]anthropicBlock, error) {
	if m.ToolCallID == "" {
		return nil, invalid("messages", "a tool message needs tool_call_id")
	}
	block := anthropicBlock{Type: "tool_result", ToolUseID: m.ToolCallID}
	if hasContent(m.Content) {
		var err error
		if block.Content, err = contentBlocks(m.Content, false); err != nil {
			return nil, err
		}
	}
	return []anthropicBlock{block}, nil
}

func contentBlocks(raw json.RawMessage, images bool) ([]anthropicBlock, error) {
	var s string
	if json.Unmarshal(raw, &s) == nil && len(raw) > 0 && string(raw) != "null" {
		if s == "" {
			return nil, invalid("messages", "message content must not be empty")
		}
		return []anthropicBlock{{Type: "text", Text: s}}, nil
	}
	var parts []struct {
		Type     string  `json:"type"`
		Text     *string `json:"text"`
		ImageURL *struct {
			URL string `json:"url"`
		} `json:"image_url"`
	}
	if json.Unmarshal(raw, &parts) != nil || len(parts) == 0 {
		return nil, invalid("messages", "message content must be a string or an array of content parts")
	}
	blocks := make([]anthropicBlock, 0, len(parts))
	for _, p := range parts {
		switch {
		case p.Type == "text" && p.Text != nil:
			if *p.Text == "" {
				return nil, invalid("messages", "message content must not be empty")
			}
			blocks = append(blocks, anthropicBlock{Type: "text", Text: *p.Text})
		case p.Type == "image_url" && p.ImageURL != nil && images:
			block, err := imageBlock(p.ImageURL.URL)
			if err != nil {
				return nil, err
			}
			blocks = append(blocks, block)
		default:
			return nil, invalid("messages", fmt.Sprintf("content part %q is not supported here for Anthropic providers", p.Type))
		}
	}
	return blocks, nil
}

// Only data URLs: the server must never fetch a client-supplied URL.
func imageBlock(url string) (anthropicBlock, error) {
	rest, ok := strings.CutPrefix(url, "data:")
	if !ok {
		return anthropicBlock{}, invalid("messages", "images must be base64 data URLs; remote image URLs are not fetched")
	}
	mediaType, data, ok := strings.Cut(rest, ";base64,")
	if !ok || data == "" {
		return anthropicBlock{}, invalid("messages", "images must be base64 data URLs")
	}
	switch mediaType {
	case "image/jpeg", "image/png", "image/gif", "image/webp":
	default:
		return anthropicBlock{}, invalid("messages", "image type must be jpeg, png, gif or webp")
	}
	return anthropicBlock{Type: "image", Source: &imageSource{Type: "base64", MediaType: mediaType, Data: data}}, nil
}

func anthropicTools(fields map[string]json.RawMessage) (tools []map[string]any, choice map[string]any, err error) {
	if !present(fields, "tools") {
		if present(fields, "tool_choice") {
			var s string
			if json.Unmarshal(fields["tool_choice"], &s) != nil || (s != "auto" && s != "none") {
				return nil, nil, invalid("tool_choice", "requires tools")
			}
		}
		return nil, nil, nil
	}
	var defs []struct {
		Type     string `json:"type"`
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
		} `json:"function"`
	}
	if json.Unmarshal(fields["tools"], &defs) != nil || len(defs) == 0 {
		return nil, nil, invalid("tools", "must be a non-empty array of function tools")
	}
	for _, d := range defs {
		if d.Type != "function" || d.Function.Name == "" {
			return nil, nil, invalid("tools", "each tool must be a function with a name")
		}
		schema := d.Function.Parameters
		if !hasContent(schema) {
			schema = json.RawMessage(`{"type":"object","properties":{}}`)
		}
		var obj map[string]json.RawMessage
		if json.Unmarshal(schema, &obj) != nil || obj == nil {
			return nil, nil, invalid("tools", "function parameters must be a JSON schema object")
		}
		t := map[string]any{"name": d.Function.Name, "input_schema": schema}
		if d.Function.Description != "" {
			t["description"] = d.Function.Description
		}
		tools = append(tools, t)
	}

	if present(fields, "tool_choice") {
		var s string
		if json.Unmarshal(fields["tool_choice"], &s) == nil {
			kinds := map[string]string{"auto": "auto", "none": "none", "required": "any"}
			kind, ok := kinds[s]
			if !ok {
				return nil, nil, invalid("tool_choice", `must be "auto", "none", "required" or a function`)
			}
			choice = map[string]any{"type": kind}
		} else {
			var named struct {
				Type     string `json:"type"`
				Function struct {
					Name string `json:"name"`
				} `json:"function"`
			}
			if json.Unmarshal(fields["tool_choice"], &named) != nil || named.Type != "function" || named.Function.Name == "" {
				return nil, nil, invalid("tool_choice", `must be "auto", "none", "required" or a function`)
			}
			choice = map[string]any{"type": "tool", "name": named.Function.Name}
		}
	}
	if present(fields, "parallel_tool_calls") {
		var parallel bool
		if json.Unmarshal(fields["parallel_tool_calls"], &parallel) != nil {
			return nil, nil, invalid("parallel_tool_calls", "must be a boolean")
		}
		if !parallel {
			if choice == nil {
				choice = map[string]any{"type": "auto"}
			}
			if choice["type"] != "none" {
				choice["disable_parallel_tool_use"] = true
			}
		}
	}
	return tools, choice, nil
}

func toolArguments(input json.RawMessage) string {
	if !hasContent(input) {
		return "{}"
	}
	return string(input)
}
