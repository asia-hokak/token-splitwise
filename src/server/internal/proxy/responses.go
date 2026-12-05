package proxy

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"slices"
	"strings"
	"time"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
	"github.com/klauspost/compress/zstd"
)

// Every Codex body is zstd-encoded, as OpenCode does with no size threshold
// (packages/ai/src/protocols/shared.ts:516-545, v2.4.1), because the backend rejects
// uncompressed bodies over about 1 MiB (packages/core/src/plugin/provider/openai.ts:280-281,
// v2.4.4). OpenCode skips a custom base, which may not decode zstd; a stored base here is
// always on chatgpt.com.
//
// Up to 4 bodies encode at once, so one user's large bodies don't hold up every other Codex
// request. A fixed count rather than one per CPU, as the container's memory limit doesn't grow
// with the host's CPUs: an encoder that has seen a body over 128 KiB keeps about 17.6 MiB, so 4
// keep about 70 MiB.
var zstdEncoder = func() *zstd.Encoder {
	e, err := zstd.NewWriter(nil, zstd.WithEncoderConcurrency(4))
	if err != nil {
		panic(err)
	}
	return e
}()

func (u upstream) doResponses(ctx context.Context, w http.ResponseWriter, req parsedRequest, endpoint string) (result, error) {
	codex := u.Kind == kindChatGPTCodex
	body, err := responsesRequestBody(req, codex)
	if err != nil {
		return result{}, err
	}
	var res result
	resp, err := u.sendResponses(ctx, &res, endpoint, body)
	if err != nil {
		return failed(ctx, res, err)
	}
	defer resp.Body.Close()

	if !req.Stream {
		var r responsesResponse
		if codex {
			r, err = collectResponse(newSSEReader(resp.Body))
		} else {
			r, err = readResponse(resp.Body)
		}
		if err != nil {
			return failed(ctx, res, err)
		}
		if r.Status != "completed" && r.Status != "incomplete" {
			return failed(ctx, res, fmt.Errorf("%w: response did not finish", errUpstream))
		}
		res.Usage, res.UsageInconsistent = r.Usage.tokenUsage()
		res.UnmodelledPricing = openAITierUnmodelled(r.ServiceTier)
		message, toolCalls := r.message()
		completion := map[string]any{
			"id":      r.ID,
			"object":  "chat.completion",
			"created": time.Now().Unix(),
			"model":   req.Model,
			"choices": []map[string]any{{
				"index":         0,
				"message":       message,
				"finish_reason": r.finishReason(toolCalls),
			}},
		}
		if res.Usage != nil {
			completion["usage"] = r.Usage.openAIShape()
		}
		writeJSON(w, mustJSON(completion))
		res.Outcome, res.WroteResponse = outcomeCompleted, true
		return res, nil
	}

	type streamedCall struct {
		index    int
		streamed bool
	}
	var (
		id            string
		final         *responsesResponse
		created       = time.Now().Unix()
		out           = newSSEWriter(w)
		callsByOutput = map[int]*streamedCall{}
	)
	chunk := func(delta map[string]any, finish any) []byte {
		return mustJSON(map[string]any{
			"id": id, "object": "chat.completion.chunk", "created": created, "model": req.Model,
			"choices": []map[string]any{{"index": 0, "delta": delta, "finish_reason": finish}},
		})
	}
	toolDelta := func(call map[string]any) []byte {
		return chunk(map[string]any{"tool_calls": []map[string]any{call}}, nil)
	}
	res.Outcome, err = pump(ctx, newSSEReader(resp.Body), out, func(data []byte) (bool, error) {
		var ev responsesEvent
		if json.Unmarshal(data, &ev) != nil {
			return false, fmt.Errorf("%w: stream event is not a JSON object", errUpstream)
		}
		switch ev.Type {
		case "response.created":
			if ev.Response == nil {
				return false, fmt.Errorf("%w: response.created without response", errUpstream)
			}
			id = ev.Response.ID
			return false, out.send(chunk(map[string]any{"role": "assistant", "content": ""}, nil))
		case "response.output_text.delta":
			return false, out.send(chunk(map[string]any{"content": ev.Delta}, nil))
		case "response.refusal.delta":
			return false, out.send(chunk(map[string]any{"refusal": ev.Delta}, nil))
		case "response.output_item.added", "response.output_item.done":
			if ev.Item.Type != "function_call" {
				return false, nil
			}
			call, ok := callsByOutput[ev.OutputIndex]
			if !ok {
				call = &streamedCall{index: len(callsByOutput)}
				callsByOutput[ev.OutputIndex] = call
				if err := out.send(toolDelta(map[string]any{
					"index": call.index, "id": ev.Item.CallID, "type": "function",
					"function": map[string]string{"name": ev.Item.Name, "arguments": ""},
				})); err != nil {
					return false, err
				}
			}
			// The done item carries the whole arguments string; send it only if no delta did.
			if ev.Type == "response.output_item.done" && !call.streamed && ev.Item.Arguments != "" {
				call.streamed = true
				return false, out.send(toolDelta(map[string]any{
					"index": call.index, "function": map[string]string{"arguments": ev.Item.Arguments},
				}))
			}
			return false, nil
		case "response.function_call_arguments.delta":
			call, ok := callsByOutput[ev.OutputIndex]
			if !ok {
				return false, fmt.Errorf("%w: arguments delta outside a function_call item", errUpstream)
			}
			if ev.Delta == "" {
				return false, nil
			}
			call.streamed = true
			return false, out.send(toolDelta(map[string]any{
				"index": call.index, "function": map[string]string{"arguments": ev.Delta},
			}))
		case "response.completed", "response.incomplete":
			if ev.Response == nil {
				return false, fmt.Errorf("%w: %s without response", errUpstream, ev.Type)
			}
			final = ev.Response
			if err := out.send(chunk(map[string]any{}, final.finishReason(len(callsByOutput) > 0))); err != nil {
				return false, err
			}
			if u, _ := final.Usage.tokenUsage(); u != nil {
				usage := map[string]any{
					"id": id, "object": "chat.completion.chunk", "created": created, "model": req.Model,
					"choices": []any{}, "usage": final.Usage.openAIShape(),
				}
				if err := out.send(mustJSON(usage)); err != nil {
					return false, err
				}
			}
			return true, out.send([]byte("[DONE]"))
		case "response.failed", "error":
			return false, errStreamEvent
		default:
			return false, nil
		}
	})
	res.WroteResponse = out.started
	if final != nil {
		res.Usage, res.UsageInconsistent = final.Usage.tokenUsage()
		res.UnmodelledPricing = openAITierUnmodelled(final.ServiceTier)
	}
	return res, err
}

func (u upstream) sendResponses(ctx context.Context, res *result, endpoint string, body []byte) (*http.Response, error) {
	codex := u.Kind == kindChatGPTCodex
	if codex {
		body = zstdEncoder.EncodeAll(body, nil)
	}
	return u.send(ctx, res, endpoint, body, func(h http.Header) {
		h.Set("Authorization", "Bearer "+string(u.Credential))
		if codex {
			h.Set("Content-Encoding", "zstd")
		}
	})
}

type responsesEvent struct {
	Type        string             `json:"type"`
	Response    *responsesResponse `json:"response"`
	OutputIndex int                `json:"output_index"`
	Item        responsesItem      `json:"item"`
	Delta       string             `json:"delta"`
}

func readResponse(body io.Reader) (responsesResponse, error) {
	var r responsesResponse
	raw, err := readBody(body)
	if err != nil {
		return r, err
	}
	if json.Unmarshal(raw, &r) != nil {
		return r, fmt.Errorf("%w: response is not a response object", errUpstream)
	}
	return r, nil
}

// collectResponse rebuilds from a stream the response object a non-stream request returns. The
// output_item.done items, when any arrived, replace the terminal event's output, which a
// stream need not repeat.
func collectResponse(in *sseReader) (responsesResponse, error) {
	items := map[int]responsesItem{}
	kept := 0
	for {
		data, err := in.next()
		if errors.Is(err, io.EOF) {
			return responsesResponse{}, fmt.Errorf("%w: stream ended early", errUpstream)
		}
		if err != nil {
			return responsesResponse{}, err
		}
		var ev responsesEvent
		if json.Unmarshal(data, &ev) != nil {
			return responsesResponse{}, fmt.Errorf("%w: stream event is not a JSON object", errUpstream)
		}
		// Only the events kept count against the cap: one delta per token passes it on a long
		// answer, and each dropped event is bounded by maxEventBytes, all of them by the
		// stream's idle and maximum-duration timeouts.
		switch ev.Type {
		case "response.output_item.done", "response.completed", "response.incomplete":
			if kept += len(data); kept > maxResponseBytes {
				return responsesResponse{}, fmt.Errorf("%w: response too large", errUpstream)
			}
		}
		switch ev.Type {
		case "response.output_item.done":
			items[ev.OutputIndex] = ev.Item
		case "response.completed", "response.incomplete":
			if ev.Response == nil {
				return responsesResponse{}, fmt.Errorf("%w: %s without response", errUpstream, ev.Type)
			}
			r := *ev.Response
			if len(items) > 0 {
				r.Output = make([]responsesItem, 0, len(items))
				for _, i := range slices.Sorted(maps.Keys(items)) {
					r.Output = append(r.Output, items[i])
				}
			}
			return r, nil
		case "response.failed", "error":
			return responsesResponse{}, errStreamEvent
		}
	}
}

type responsesResponse struct {
	ID                string `json:"id"`
	Status            string `json:"status"`
	IncompleteDetails *struct {
		Reason string `json:"reason"`
	} `json:"incomplete_details"`
	Output      []responsesItem `json:"output"`
	Usage       *responsesUsage `json:"usage"`
	ServiceTier json.RawMessage `json:"service_tier"`
}

type responsesItem struct {
	Type      string `json:"type"`
	CallID    string `json:"call_id"`
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
	Content   []struct {
		Type    string `json:"type"`
		Text    string `json:"text"`
		Refusal string `json:"refusal"`
	} `json:"content"`
}

// Reasoning items are not returned: chat completions has no field for them.
func (r responsesResponse) message() (message map[string]any, hasToolCalls bool) {
	var text, refusal strings.Builder
	var toolCalls []map[string]any
	for _, item := range r.Output {
		switch item.Type {
		case "message":
			for _, c := range item.Content {
				switch c.Type {
				case "output_text":
					text.WriteString(c.Text)
				case "refusal":
					refusal.WriteString(c.Refusal)
				}
			}
		case "function_call":
			toolCalls = append(toolCalls, map[string]any{
				"id": item.CallID, "type": "function",
				"function": map[string]string{"name": item.Name, "arguments": item.Arguments},
			})
		}
	}
	message = map[string]any{"role": "assistant", "content": text.String()}
	if refusal.Len() > 0 {
		message["refusal"] = refusal.String()
	}
	if len(toolCalls) > 0 {
		message["tool_calls"] = toolCalls
	}
	if text.Len() == 0 && (refusal.Len() > 0 || len(toolCalls) > 0) {
		message["content"] = nil
	}
	return message, len(toolCalls) > 0
}

func (r responsesResponse) finishReason(hasToolCalls bool) string {
	switch {
	case r.Status == "incomplete" && r.IncompleteDetails != nil && r.IncompleteDetails.Reason == "content_filter":
		return "content_filter"
	case r.Status == "incomplete":
		return "length"
	case hasToolCalls:
		return "tool_calls"
	default:
		return "stop"
	}
}

type responsesUsage struct {
	InputTokens        *int64 `json:"input_tokens"`
	OutputTokens       *int64 `json:"output_tokens"`
	InputTokensDetails struct {
		CachedTokens int64 `json:"cached_tokens"`
	} `json:"input_tokens_details"`
	OutputTokensDetails struct {
		ReasoningTokens int64 `json:"reasoning_tokens"`
	} `json:"output_tokens_details"`
}

// As openAIUsage: cached tokens leave input, reasoning tokens leave output.
func (u *responsesUsage) tokenUsage() (*accounting.TokenUsage, bool) {
	if u == nil || u.InputTokens == nil || u.OutputTokens == nil {
		return nil, false
	}
	input, cached, okIn := split(*u.InputTokens, u.InputTokensDetails.CachedTokens)
	output, reasoning, okOut := split(*u.OutputTokens, u.OutputTokensDetails.ReasoningTokens)
	return &accounting.TokenUsage{Input: input, CacheRead: cached, Output: output, Reasoning: reasoning}, !(okIn && okOut)
}

func (u *responsesUsage) openAIShape() map[string]any {
	prompt, completion := deref(u.InputTokens), deref(u.OutputTokens)
	return map[string]any{
		"prompt_tokens":             prompt,
		"completion_tokens":         completion,
		"total_tokens":              prompt + completion,
		"prompt_tokens_details":     map[string]int64{"cached_tokens": u.InputTokensDetails.CachedTokens},
		"completion_tokens_details": map[string]int64{"reasoning_tokens": u.OutputTokensDetails.ReasoningTokens},
	}
}

// Every other field is rejected: none may be silently dropped.
var responsesFields = []string{
	"model", "messages", "stream", "stream_options", "n", "max_tokens", "max_completion_tokens",
	"service_tier", "temperature", "top_p", "tools", "tool_choice", "parallel_tool_calls",
}

const responsesMinOutputTokens = 16

// The ChatGPT Codex backend rejects any output limit, so it gets none, and it is always asked
// to stream, as OpenCode always asks it.
func responsesRequestBody(req parsedRequest, codex bool) ([]byte, error) {
	outputLimit := !codex
	for _, name := range slices.Sorted(maps.Keys(req.Fields)) {
		if present(req.Fields, name) && !slices.Contains(responsesFields, name) {
			return nil, invalid(name, "not supported for Responses API providers")
		}
	}
	if outputLimit && req.MaxOutputTokens < responsesMinOutputTokens {
		return nil, invalid("max_tokens", "must be at least 16 for Responses API providers")
	}
	var messages []openAIMessage
	if err := json.Unmarshal(req.Fields["messages"], &messages); err != nil {
		return nil, invalid("messages", "must be an array of messages")
	}
	var input []map[string]any
	for _, m := range messages {
		if hasContent(m.FunctionCall) {
			return nil, invalid("messages", "function_call is not supported; use tool_calls")
		}
		switch m.Role {
		case "system", "developer", "user":
			content, err := responsesContent(m.Content, m.Role == "user")
			if err != nil {
				return nil, err
			}
			input = append(input, map[string]any{"type": "message", "role": m.Role, "content": content})
		case "assistant":
			items, err := responsesAssistantItems(m)
			if err != nil {
				return nil, err
			}
			input = append(input, items...)
		case "tool":
			if m.ToolCallID == "" {
				return nil, invalid("messages", "a tool message needs tool_call_id")
			}
			var output any = ""
			if hasContent(m.Content) {
				var err error
				if output, err = responsesContent(m.Content, false); err != nil {
					return nil, err
				}
			}
			input = append(input, map[string]any{"type": "function_call_output", "call_id": m.ToolCallID, "output": output})
		default:
			return nil, invalid("messages", fmt.Sprintf("role %q is not supported for Responses API providers", m.Role))
		}
	}

	body := map[string]any{
		"model": req.UpstreamModel,
		"input": input,
		"store": false,
	}
	if outputLimit {
		body["max_output_tokens"] = req.MaxOutputTokens
	}
	if req.Stream || codex {
		body["stream"] = true
	}
	if present(req.Fields, "service_tier") {
		body["service_tier"] = req.Fields["service_tier"] // parseChatRequest allows only auto and default
	}
	for name, limit := range map[string]float64{"temperature": 2, "top_p": 1} {
		if !present(req.Fields, name) {
			continue
		}
		var v float64
		if json.Unmarshal(req.Fields[name], &v) != nil || v < 0 || v > limit {
			return nil, invalid(name, fmt.Sprintf("must be a number between 0 and %g", limit))
		}
		body[name] = v
	}
	if err := responsesTools(req.Fields, body); err != nil {
		return nil, err
	}
	return json.Marshal(body)
}

func responsesContent(raw json.RawMessage, images bool) (any, error) {
	var s string
	if json.Unmarshal(raw, &s) == nil {
		if s == "" {
			return nil, invalid("messages", "message content must not be empty")
		}
		return s, nil
	}
	var parts []struct {
		Type     string  `json:"type"`
		Text     *string `json:"text"`
		ImageURL *struct {
			URL    string `json:"url"`
			Detail string `json:"detail"`
		} `json:"image_url"`
	}
	if json.Unmarshal(raw, &parts) != nil || len(parts) == 0 {
		return nil, invalid("messages", "message content must be a string or an array of content parts")
	}
	out := make([]map[string]any, 0, len(parts))
	for _, p := range parts {
		switch {
		case p.Type == "text" && p.Text != nil:
			if *p.Text == "" {
				return nil, invalid("messages", "message content must not be empty")
			}
			out = append(out, map[string]any{"type": "input_text", "text": *p.Text})
		case p.Type == "image_url" && p.ImageURL != nil && p.ImageURL.URL != "" && images:
			detail := p.ImageURL.Detail
			if detail == "" {
				detail = "auto"
			}
			out = append(out, map[string]any{"type": "input_image", "image_url": p.ImageURL.URL, "detail": detail})
		default:
			return nil, invalid("messages", fmt.Sprintf("content part %q is not supported here for Responses API providers", p.Type))
		}
	}
	return out, nil
}

// Assistant text is sent as one string, the form the docs leave unambiguous for that role.
func responsesAssistantItems(m openAIMessage) ([]map[string]any, error) {
	var items []map[string]any
	if hasContent(m.Content) {
		content, err := responsesContent(m.Content, false)
		if err != nil {
			return nil, err
		}
		if parts, ok := content.([]map[string]any); ok {
			var text strings.Builder
			for _, p := range parts {
				text.WriteString(p["text"].(string)) // images=false leaves only input_text parts
			}
			content = text.String()
		}
		items = append(items, map[string]any{"type": "message", "role": "assistant", "content": content})
	}
	for _, c := range m.ToolCalls {
		if c.Type != "" && c.Type != "function" {
			return nil, invalid("messages", "only function tool calls are supported")
		}
		if c.ID == "" || c.Function.Name == "" {
			return nil, invalid("messages", "a tool call needs an id and a function name")
		}
		items = append(items, map[string]any{"type": "function_call", "call_id": c.ID, "name": c.Function.Name, "arguments": c.Function.Arguments})
	}
	if len(items) == 0 {
		return nil, invalid("messages", "an assistant message needs content or tool_calls")
	}
	return items, nil
}

// An empty tools array is no tools: OpenCode sends one when tool history remains but no tool is
// active.
func responsesTools(fields map[string]json.RawMessage, body map[string]any) error {
	if present(fields, "parallel_tool_calls") {
		var parallel bool
		if json.Unmarshal(fields["parallel_tool_calls"], &parallel) != nil {
			return invalid("parallel_tool_calls", "must be a boolean")
		}
		body["parallel_tool_calls"] = parallel
	}
	var defs []struct {
		Type     string `json:"type"`
		Function struct {
			Name        string          `json:"name"`
			Description string          `json:"description"`
			Parameters  json.RawMessage `json:"parameters"`
			Strict      bool            `json:"strict"`
		} `json:"function"`
	}
	if present(fields, "tools") && json.Unmarshal(fields["tools"], &defs) != nil {
		return invalid("tools", "must be an array of function tools")
	}
	if len(defs) == 0 {
		var s string
		if present(fields, "tool_choice") && (json.Unmarshal(fields["tool_choice"], &s) != nil || s != "auto" && s != "none") {
			return invalid("tool_choice", "requires tools")
		}
		return nil
	}
	tools := make([]map[string]any, 0, len(defs))
	for _, d := range defs {
		if d.Type != "function" || d.Function.Name == "" {
			return invalid("tools", "each tool must be a function with a name")
		}
		schema := d.Function.Parameters
		if !hasContent(schema) {
			schema = json.RawMessage(`{"type":"object","properties":{}}`)
		}
		var obj map[string]json.RawMessage
		if json.Unmarshal(schema, &obj) != nil || obj == nil {
			return invalid("tools", "function parameters must be a JSON schema object")
		}
		// Sent even when false: Responses makes omitted strict strict where it can; chat does not.
		t := map[string]any{"type": "function", "name": d.Function.Name, "parameters": schema, "strict": d.Function.Strict}
		if d.Function.Description != "" {
			t["description"] = d.Function.Description
		}
		tools = append(tools, t)
	}
	body["tools"] = tools
	if !present(fields, "tool_choice") {
		return nil
	}
	var s string
	if json.Unmarshal(fields["tool_choice"], &s) == nil {
		if s != "auto" && s != "none" && s != "required" {
			return invalid("tool_choice", `must be "auto", "none", "required" or a function`)
		}
		body["tool_choice"] = s
		return nil
	}
	var named struct {
		Type     string `json:"type"`
		Function struct {
			Name string `json:"name"`
		} `json:"function"`
	}
	if json.Unmarshal(fields["tool_choice"], &named) != nil || named.Type != "function" || named.Function.Name == "" {
		return invalid("tool_choice", `must be "auto", "none", "required" or a function`)
	}
	body["tool_choice"] = map[string]string{"type": "function", "name": named.Function.Name}
	return nil
}
