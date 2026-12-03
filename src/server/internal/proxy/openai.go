package proxy

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"net/http"

	"github.com/asia-hokak/token-splitwise/server/internal/accounting"
)

// doOpenAI forwards to an OpenAI or OpenAI-compatible chat completions endpoint.
// Responses pass through with only "model" rewritten to the client-facing id.
func (u Upstream) doOpenAI(ctx context.Context, w http.ResponseWriter, req ChatRequest) (Result, error) {
	body, err := openAIRequestBody(u.Kind, req)
	if err != nil {
		return Result{}, err
	}
	endpoint, err := u.endpoint("chat/completions")
	if err != nil {
		return Result{}, err
	}
	resp, err := u.send(ctx, endpoint, body, func(h http.Header) {
		h.Set("Authorization", "Bearer "+string(u.Credential))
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
		var obj map[string]json.RawMessage
		if json.Unmarshal(raw, &obj) != nil || obj == nil {
			return failed(ctx, Result{}, fmt.Errorf("%w: response is not a JSON object", ErrUpstream))
		}
		var res Result
		res.Usage, res.UsageInconsistent = openAIUsage(obj["usage"])
		res.UnmodelledPricing = openAITierUnmodelled(obj["service_tier"])
		obj["model"] = mustJSON(req.Model)
		writeJSON(w, mustJSON(obj))
		res.Outcome, res.WroteResponse = OutcomeCompleted, true
		return res, nil
	}

	var res Result
	out := newSSEWriter(w)
	res.Outcome, err = pump(ctx, newSSEReader(resp.Body), out, func(data []byte) (bool, error) {
		if string(data) == "[DONE]" {
			return true, out.send(data)
		}
		var obj map[string]json.RawMessage
		if json.Unmarshal(data, &obj) != nil || obj == nil {
			return false, fmt.Errorf("%w: stream event is not a JSON object", ErrUpstream)
		}
		if present(obj, "error") {
			return false, errStreamEvent
		}
		if present(obj, "usage") {
			res.Usage, res.UsageInconsistent = openAIUsage(obj["usage"])
		}
		res.UnmodelledPricing = res.UnmodelledPricing || openAITierUnmodelled(obj["service_tier"])
		obj["model"] = mustJSON(req.Model)
		return false, out.send(mustJSON(obj))
	})
	res.WroteResponse = out.started
	return res, err
}

// openAIRequestBody is the client's object with the upstream model, the enforced
// output cap and, for streams, usage reporting switched on.
func openAIRequestBody(kind string, req ChatRequest) ([]byte, error) {
	fields := maps.Clone(req.Fields)
	fields["model"] = mustJSON(req.UpstreamModel)
	limit := mustJSON(req.MaxOutputTokens)
	if kind == KindOpenAI {
		// OpenAI deprecated max_tokens; reasoning models reject it.
		delete(fields, "max_tokens")
		fields["max_completion_tokens"] = limit
	} else {
		// Compatible servers commonly know only max_tokens; drop the other spelling so
		// it cannot raise the cap.
		delete(fields, "max_completion_tokens")
		fields["max_tokens"] = limit
	}
	if req.Stream {
		opts := map[string]json.RawMessage{}
		if present(fields, "stream_options") {
			if err := json.Unmarshal(fields["stream_options"], &opts); err != nil {
				return nil, invalid("stream_options", "must be an object")
			}
		}
		opts["include_usage"] = json.RawMessage("true")
		fields["stream_options"] = mustJSON(opts)
	}
	return json.Marshal(fields)
}

// openAIUsage maps an OpenAI usage object to disjoint categories: cached prompt
// tokens leave input, reasoning tokens leave output. It returns nil when usage or
// either total is missing; inconsistent counts are clamped and reported.
func openAIUsage(raw json.RawMessage) (*accounting.TokenUsage, bool) {
	var u struct {
		PromptTokens        *int64 `json:"prompt_tokens"`
		CompletionTokens    *int64 `json:"completion_tokens"`
		PromptTokensDetails struct {
			CachedTokens int64 `json:"cached_tokens"`
		} `json:"prompt_tokens_details"`
		CompletionTokensDetails struct {
			ReasoningTokens int64 `json:"reasoning_tokens"`
		} `json:"completion_tokens_details"`
	}
	if json.Unmarshal(raw, &u) != nil || u.PromptTokens == nil || u.CompletionTokens == nil {
		return nil, false
	}
	input, cached, okIn := split(*u.PromptTokens, u.PromptTokensDetails.CachedTokens)
	output, reasoning, okOut := split(*u.CompletionTokens, u.CompletionTokensDetails.ReasoningTokens)
	return &accounting.TokenUsage{Input: input, CacheRead: cached, Output: output, Reasoning: reasoning}, !(okIn && okOut)
}

// openAITierUnmodelled reports a service tier the standard rate cards do not price
// (flex, priority, scale, ...).
func openAITierUnmodelled(raw json.RawMessage) bool {
	if len(raw) == 0 || string(raw) == "null" {
		return false
	}
	var tier string
	if json.Unmarshal(raw, &tier) != nil {
		return true
	}
	return tier != "" && tier != "default" && tier != "auto"
}

// mustJSON marshals values that cannot fail to marshal (strings, ints, maps of raw
// JSON that was already parsed).
func mustJSON(v any) json.RawMessage {
	b, err := json.Marshal(v)
	if err != nil {
		panic("proxy: marshal: " + err.Error())
	}
	return b
}
