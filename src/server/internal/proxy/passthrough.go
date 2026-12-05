package proxy

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"
	"slices"
	"strings"
)

// POST /v1/responses forwards the client's Responses API body with only the contract's edits,
// and returns the upstream's answer as it was sent.

// Each would reach the lender's account state beyond one stateless call.
var statefulFields = []string{"previous_response_id", "conversation", "background", "prompt", "user"}

var allowedIncludes = []string{"reasoning.encrypted_content", "message.output_text.logprobs"}

func parseResponsesRequest(body []byte) (parsedRequest, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(body, &fields); err != nil || fields == nil {
		return parsedRequest{}, invalid("body", "must be a JSON object")
	}
	req := parsedRequest{Fields: fields, Passthrough: true}
	var err error
	if req.Model, err = parseModel(fields); err != nil {
		return parsedRequest{}, err
	}
	if present(fields, "stream") && json.Unmarshal(fields["stream"], &req.Stream) != nil {
		return parsedRequest{}, invalid("stream", "must be a boolean")
	}
	if present(fields, "max_output_tokens") &&
		(json.Unmarshal(fields["max_output_tokens"], &req.MaxTokens) != nil || req.MaxTokens < 1 || req.MaxTokens > maxOutputTokens) {
		return parsedRequest{}, invalid("max_output_tokens", "must be an integer from 1 to 1000000")
	}
	for _, name := range statefulFields {
		if present(fields, name) {
			return parsedRequest{}, invalid(name, "not supported, as it would use the lender's stored state")
		}
	}
	if present(fields, "store") {
		var store bool
		if json.Unmarshal(fields["store"], &store) != nil || store {
			return parsedRequest{}, invalid("store", "only false is supported")
		}
	}
	if present(fields, "include") {
		var include []string
		if json.Unmarshal(fields["include"], &include) != nil ||
			slices.ContainsFunc(include, func(v string) bool { return !slices.Contains(allowedIncludes, v) }) {
			return parsedRequest{}, invalid("include", `only "reasoning.encrypted_content" and "message.output_text.logprobs" are supported`)
		}
	}
	if err := checkTools(fields); err != nil {
		return parsedRequest{}, err
	}
	if req.Attachments, err = checkInput(fields["input"]); err != nil {
		return parsedRequest{}, err
	}
	return req, nil
}

type toolType struct {
	Type string `json:"type"`
}

func clientTool(t toolType) bool { return t.Type == "function" || t.Type == "custom" }

// Other tools run on the lender's account: its files, vector stores, containers or connectors.
func checkTools(fields map[string]json.RawMessage) error {
	var tools []toolType
	if present(fields, "tools") && (json.Unmarshal(fields["tools"], &tools) != nil || !all(tools, clientTool)) {
		return invalid("tools", "only function and custom tools are supported")
	}
	var choice struct {
		toolType
		Tools json.RawMessage `json:"tools"`
	}
	if json.Unmarshal(fields["tool_choice"], &choice) != nil || choice.Type == "" {
		return nil // a string mode names no tool
	}
	if choice.Type == "allowed_tools" {
		if json.Unmarshal(choice.Tools, &tools) == nil && all(tools, clientTool) {
			return nil
		}
	} else if clientTool(choice.toolType) {
		return nil
	}
	return invalid("tool_choice", "only function and custom tools can be named")
}

func all[T any](s []T, ok func(T) bool) bool {
	return !slices.ContainsFunc(s, func(v T) bool { return !ok(v) })
}

// checkInput decodes one item at a time, so a body over the cap is rejected before the rest of it
// is decoded, and counts the attachments, which promptTokenBound cannot see in bytes.
func checkInput(raw json.RawMessage) (attachments int, err error) {
	if bytes.HasPrefix(raw, []byte(`"`)) {
		var s string
		if json.Unmarshal(raw, &s) != nil || s == "" {
			return 0, invalid("input", "must not be empty")
		}
		return 0, nil
	}
	if !bytes.HasPrefix(raw, []byte("[")) {
		return 0, invalid("input", "must be a string or an array of items")
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	_, _ = dec.Token()
	for n := 0; dec.More(); n++ {
		if n == maxMessages {
			return 0, invalid("input", "must have at most 10000 items")
		}
		var item map[string]any
		if dec.Decode(&item) != nil || item == nil {
			return 0, invalid("input", "each item must be an object")
		}
		// An item with neither type nor role can only be an item reference.
		if item["type"] == "item_reference" || item["type"] == nil && item["role"] == nil {
			return 0, invalid("input", "item references are not supported")
		}
		k, err := checkInputValue(item)
		if err != nil {
			return 0, err
		}
		attachments += k
	}
	return attachments, nil
}

// A file_id, or a URL the upstream would fetch from anywhere but the public web, reaches the
// lender's account: its files, or whatever its network can see.
func checkInputValue(v any) (attachments int, err error) {
	var children []any
	switch v := v.(type) {
	case map[string]any:
		if id, ok := v["file_id"]; ok && id != nil {
			return 0, invalid("input", "file_id is not supported; send the file's content inline")
		}
		for _, key := range []string{"image_url", "file_url"} {
			if u, ok := v[key].(string); ok && !httpsOrData(u) {
				return 0, invalid("input", key+" must be an https or a data: URL")
			}
		}
		if t := v["type"]; t == "input_image" || t == "input_file" {
			attachments++
		}
		children = slices.Collect(maps.Values(v))
	case []any:
		children = v
	}
	for _, c := range children {
		n, err := checkInputValue(c)
		if err != nil {
			return 0, err
		}
		attachments += n
	}
	return attachments, nil
}

func httpsOrData(u string) bool {
	scheme, _, ok := strings.Cut(u, ":")
	return ok && (strings.EqualFold(scheme, "https") || strings.EqualFold(scheme, "data"))
}

// promptCacheKey is keyed by caller, so two callers of one lender's account never share, or
// probe, each other's prompt cache. The caller's length comes first so no two pairs collide.
func promptCacheKey(callerID string, raw json.RawMessage) string {
	key := []byte(raw)
	var s string
	if json.Unmarshal(raw, &s) == nil {
		key = []byte(s)
	}
	h := sha256.New()
	h.Write(binary.BigEndian.AppendUint64(nil, uint64(len(callerID))))
	h.Write([]byte(callerID))
	h.Write(key)
	return hex.EncodeToString(h.Sum(nil))
}

// passthroughBody writes every value the server does not change as the client sent it, byte for
// byte; only the top-level object is rebuilt.
func passthroughBody(req parsedRequest, codex bool) []byte {
	fields := maps.Clone(req.Fields)
	fields["model"] = mustJSON(req.UpstreamModel)
	if codex {
		delete(fields, "max_output_tokens") // the Codex backend rejects any output limit
	} else {
		fields["max_output_tokens"] = mustJSON(req.MaxOutputTokens)
	}
	if !present(fields, "store") {
		fields["store"] = json.RawMessage("false")
	}
	if present(fields, "prompt_cache_key") {
		fields["prompt_cache_key"] = mustJSON(promptCacheKey(req.CallerID, fields["prompt_cache_key"]))
	}
	delete(fields, "metadata")
	delete(fields, "safety_identifier")

	var b bytes.Buffer
	b.WriteByte('{')
	for i, name := range slices.Sorted(maps.Keys(fields)) {
		if i > 0 {
			b.WriteByte(',')
		}
		b.Write(mustJSON(name))
		b.WriteByte(':')
		b.Write(fields[name])
	}
	b.WriteByte('}')
	return b.Bytes()
}

func (u upstream) doPassthrough(ctx context.Context, w http.ResponseWriter, req parsedRequest, endpoint string) (result, error) {
	codex := u.Kind == kindChatGPTCodex
	if codex && !req.Stream {
		return result{}, invalid("stream", "must be true for ChatGPT Codex models")
	}
	var res result
	resp, err := u.sendResponses(ctx, &res, endpoint, passthroughBody(req, codex))
	if err != nil {
		return failed(ctx, res, err)
	}
	defer resp.Body.Close()

	if !req.Stream {
		raw, err := readBody(resp.Body)
		if err != nil {
			return failed(ctx, res, err)
		}
		var r responsesResponse
		if json.Unmarshal(raw, &r) != nil {
			return failed(ctx, res, fmt.Errorf("%w: response is not a response object", errUpstream))
		}
		res.Usage, res.UsageInconsistent = r.Usage.tokenUsage()
		res.UnmodelledPricing = openAITierUnmodelled(r.ServiceTier)
		writeJSON(w, raw)
		res.Outcome, res.WroteResponse = outcomeCompleted, true
		return res, nil
	}

	in := newSSEReader(resp.Body)
	in.keepRaw = true
	out := newSSEWriter(w)
	out.responsesErrors = true
	var final *responsesResponse
	res.Outcome, err = pump(ctx, in, out, func(data []byte) (bool, error) {
		if len(data) == 0 {
			return false, out.write(in.raw)
		}
		var ev struct {
			Type     string             `json:"type"`
			Response *responsesResponse `json:"response"`
		}
		if json.Unmarshal(data, &ev) != nil {
			return false, fmt.Errorf("%w: stream event is not a JSON object", errUpstream)
		}
		switch ev.Type {
		case "error", "response.failed":
			// Its message may describe the lender's account; the client gets the server's own.
			return false, errStreamEvent
		case "response.completed", "response.incomplete":
			if ev.Response == nil {
				return false, fmt.Errorf("%w: %s without response", errUpstream, ev.Type)
			}
			final = ev.Response
			return true, out.write(in.raw)
		}
		return false, out.write(in.raw)
	})
	res.WroteResponse = out.started
	if final != nil {
		res.Usage, res.UsageInconsistent = final.Usage.tokenUsage()
		res.UnmodelledPricing = openAITierUnmodelled(final.ServiceTier)
	}
	return res, err
}
