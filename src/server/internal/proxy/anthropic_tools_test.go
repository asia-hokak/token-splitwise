package proxy

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
)

func TestAnthropicToolRequestAndResponse(t *testing.T) {
	srv, seen := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"id":"msg_t","content":[{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{"city":"Taipei"}}],
		 "stop_reason":"tool_use","usage":{"input_tokens":5,"output_tokens":9}}`))
	})
	body := `{"model":"s/claude-test","parallel_tool_calls":false,
	 "tool_choice":{"type":"function","function":{"name":"get_weather"}},
	 "tools":[{"type":"function","function":{"name":"get_weather","description":"Look up weather","parameters":{"type":"object","properties":{"city":{"type":"string"}}}}},
	          {"type":"function","function":{"name":"now"}}],
	 "messages":[
	  {"role":"user","content":[{"type":"text","text":"Weather?"},{"type":"image_url","image_url":{"url":"data:image/png;base64,iVBORw0KGgo="}}]},
	  {"role":"assistant","content":"","tool_calls":[
	    {"id":"call_a","type":"function","function":{"name":"get_weather","arguments":"{\"city\":\"Taipei\"}"}},
	    {"id":"call_b","type":"function","function":{"name":"now","arguments":""}}]},
	  {"role":"tool","tool_call_id":"call_a","content":"sunny"},
	  {"role":"tool","tool_call_id":"call_b","content":[{"type":"text","text":"noon"}]},
	  {"role":"user","content":"Thanks"}]}`
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindAnthropic, srv.URL).do(context.Background(), rec, chatRequest(t, body, "claude-test", 100))
	if err != nil {
		t.Fatalf("Do: %v", err)
	}

	up := <-seen
	wantTools := []any{
		map[string]any{"name": "get_weather", "description": "Look up weather",
			"input_schema": map[string]any{"type": "object", "properties": map[string]any{"city": map[string]any{"type": "string"}}}},
		map[string]any{"name": "now", "input_schema": map[string]any{"type": "object", "properties": map[string]any{}}},
	}
	if !reflect.DeepEqual(up.body["tools"], wantTools) {
		t.Errorf("tools = %v\nwant %v", up.body["tools"], wantTools)
	}
	wantChoice := map[string]any{"type": "tool", "name": "get_weather", "disable_parallel_tool_use": true}
	if !reflect.DeepEqual(up.body["tool_choice"], wantChoice) {
		t.Errorf("tool_choice = %v", up.body["tool_choice"])
	}
	wantMessages := []any{
		map[string]any{"role": "user", "content": []any{
			textBlock("Weather?"),
			map[string]any{"type": "image", "source": map[string]any{"type": "base64", "media_type": "image/png", "data": "iVBORw0KGgo="}},
		}},
		map[string]any{"role": "assistant", "content": []any{
			map[string]any{"type": "tool_use", "id": "call_a", "name": "get_weather", "input": map[string]any{"city": "Taipei"}},
			map[string]any{"type": "tool_use", "id": "call_b", "name": "now", "input": map[string]any{}},
		}},
		map[string]any{"role": "user", "content": []any{
			map[string]any{"type": "tool_result", "tool_use_id": "call_a", "content": []any{textBlock("sunny")}},
			map[string]any{"type": "tool_result", "tool_use_id": "call_b", "content": []any{textBlock("noon")}},
			textBlock("Thanks"),
		}},
	}
	if !reflect.DeepEqual(up.body["messages"], wantMessages) {
		t.Errorf("messages = %v\nwant %v", up.body["messages"], wantMessages)
	}

	choice := decode(t, rec.Body.String())["choices"].([]any)[0].(map[string]any)
	msg := choice["message"].(map[string]any)
	wantCalls := []any{map[string]any{"id": "toolu_1", "type": "function",
		"function": map[string]any{"name": "get_weather", "arguments": `{"city":"Taipei"}`}}}
	if choice["finish_reason"] != "tool_calls" || msg["content"] != nil || !reflect.DeepEqual(msg["tool_calls"], wantCalls) {
		t.Errorf("client choice = %v", choice)
	}
	if res.Usage == nil || res.Usage.Output != 9 {
		t.Errorf("usage = %+v", res.Usage)
	}
}

func TestAnthropicToolChoiceMapping(t *testing.T) {
	const tools = `[{"type":"function","function":{"name":"f"}}]`
	for in, want := range map[string]map[string]any{
		`"auto"`:     {"type": "auto"},
		`"none"`:     {"type": "none"},
		`"required"`: {"type": "any"},
		`{"type":"function","function":{"name":"f"}}`: {"type": "tool", "name": "f"},
	} {
		_, got, err := anthropicTools(map[string]json.RawMessage{"tools": json.RawMessage(tools), "tool_choice": json.RawMessage(in)})
		if err != nil || !reflect.DeepEqual(got, want) {
			t.Errorf("tool_choice %s: got %v, %v; want %v", in, got, err, want)
		}
	}
	if tools, choice, err := anthropicTools(map[string]json.RawMessage{"tool_choice": json.RawMessage(`"none"`)}); tools != nil || choice != nil || err != nil {
		t.Errorf("tool_choice none without tools: %v %v %v", tools, choice, err)
	}
}

func TestAnthropicStreamedToolCalls(t *testing.T) {
	srv, _ := mockUpstream(t, func(w http.ResponseWriter, r *http.Request) {
		writeSSE(w, "message_start", `{"type":"message_start","message":{"id":"msg_s","usage":{"input_tokens":10,"output_tokens":1}}}`)
		writeSSE(w, "content_block_start", `{"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}`)
		writeSSE(w, "content_block_delta", `{"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Checking."}}`)
		writeSSE(w, "content_block_stop", `{"type":"content_block_stop","index":0}`)
		writeSSE(w, "content_block_start", `{"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_a","name":"get_weather","input":{}}}`)
		writeSSE(w, "content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":""}}`)
		writeSSE(w, "content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"city\": \"Tai"}}`)
		writeSSE(w, "content_block_delta", `{"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"pei\"}"}}`)
		writeSSE(w, "content_block_stop", `{"type":"content_block_stop","index":1}`)
		writeSSE(w, "content_block_start", `{"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_b","name":"now","input":{}}}`)
		writeSSE(w, "content_block_delta", `{"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{}"}}`)
		writeSSE(w, "content_block_stop", `{"type":"content_block_stop","index":2}`)
		writeSSE(w, "message_delta", `{"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":30}}`)
		writeSSE(w, "message_stop", `{"type":"message_stop"}`)
	})
	rec := httptest.NewRecorder()
	res, err := testUpstream(kindAnthropic, srv.URL).do(context.Background(), rec,
		chatRequest(t, `{"model":"s/m","stream":true,"tools":[{"type":"function","function":{"name":"get_weather"}},{"type":"function","function":{"name":"now"}}],
		 "messages":[{"role":"user","content":"hi"}]}`, "m", 64))
	if err != nil || res.Outcome != outcomeCompleted {
		t.Fatalf("err %v, result %+v", err, res)
	}

	type call struct{ ID, Type, Name, Arguments string }
	var calls []call
	var text, finish string
	for _, ev := range clientEvents(t, rec.Body.String()) {
		if ev == "[DONE]" {
			continue
		}
		var c struct {
			Choices []struct {
				Delta struct {
					Content   string `json:"content"`
					ToolCalls []struct {
						Index    *int   `json:"index"`
						ID       string `json:"id"`
						Type     string `json:"type"`
						Function struct {
							Name      string `json:"name"`
							Arguments string `json:"arguments"`
						} `json:"function"`
					} `json:"tool_calls"`
				} `json:"delta"`
				FinishReason *string `json:"finish_reason"`
			} `json:"choices"`
		}
		if err := json.Unmarshal([]byte(ev), &c); err != nil {
			t.Fatalf("decode %q: %v", ev, err)
		}
		for _, ch := range c.Choices {
			text += ch.Delta.Content
			if ch.FinishReason != nil {
				finish = *ch.FinishReason
			}
			for _, tc := range ch.Delta.ToolCalls {
				if tc.Index == nil {
					t.Fatalf("tool call delta without index: %s", ev)
				}
				for len(calls) <= *tc.Index {
					calls = append(calls, call{})
				}
				c := &calls[*tc.Index]
				if tc.ID != "" {
					c.ID, c.Type, c.Name = tc.ID, tc.Type, tc.Function.Name
				}
				c.Arguments += tc.Function.Arguments
			}
		}
	}
	want := []call{
		{ID: "toolu_a", Type: "function", Name: "get_weather", Arguments: `{"city": "Taipei"}`},
		{ID: "toolu_b", Type: "function", Name: "now", Arguments: `{}`},
	}
	if !reflect.DeepEqual(calls, want) || text != "Checking." || finish != "tool_calls" {
		t.Fatalf("reassembled calls %+v text %q finish %q; want %+v", calls, text, finish, want)
	}
	if res.Usage == nil || res.Usage.Output != 30 {
		t.Errorf("usage = %+v", res.Usage)
	}
}

// OpenCode sends tools: [] once a conversation has tool history but no tools are active
// (openai-chat.ts:899-903, v2.4.1). The mock enforces Anthropic's rules: tools must be non-empty
// when present, and tool_use or tool_result blocks need tools defined.
func TestAnthropicEmptyToolsWithToolHistory(t *testing.T) {
	strict := func(w http.ResponseWriter, r *http.Request) {
		var body struct {
			Tools      *[]map[string]any `json:"tools"`
			ToolChoice map[string]any    `json:"tool_choice"`
			Messages   []struct {
				Content []struct {
					Type string `json:"type"`
				} `json:"content"`
			} `json:"messages"`
		}
		_ = json.NewDecoder(r.Body).Decode(&body)
		reject := func(msg string) {
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"type":"error","error":{"type":"invalid_request_error","message":"` + msg + `"}}`))
		}
		if body.Tools != nil && len(*body.Tools) == 0 {
			reject("tools: List should have at least 1 item")
			return
		}
		for _, m := range body.Messages {
			for _, c := range m.Content {
				if (c.Type == "tool_use" || c.Type == "tool_result") && body.Tools == nil {
					reject("Requests which include tool_use or tool_result blocks must define tools.")
					return
				}
			}
		}
		if body.Tools != nil && body.ToolChoice["type"] != "none" {
			reject("test: the client offered no tool, so none may be callable")
			return
		}
		_, _ = w.Write([]byte(`{"id":"msg_s","content":[{"type":"text","text":"summary"}],"stop_reason":"end_turn","usage":{"input_tokens":5,"output_tokens":1}}`))
	}
	const history = `"messages":[{"role":"user","content":"hi"},
		{"role":"assistant","content":null,"tool_calls":[{"id":"c1","type":"function","function":{"name":"f","arguments":"{}"}}]},
		{"role":"tool","tool_call_id":"c1","content":"ok"},{"role":"user","content":"summarize"}]`
	for name, extra := range map[string]string{
		"no tool_choice":   ``,
		"tool_choice auto": `"tool_choice":"auto",`,
		"tool_choice none": `"tool_choice":"none",`,
	} {
		t.Run(name, func(t *testing.T) {
			srv, _ := mockUpstream(t, strict)
			rec := httptest.NewRecorder()
			_, err := testUpstream(kindAnthropic, srv.URL).do(context.Background(), rec,
				chatRequest(t, `{"model":"s/m","tools":[],`+extra+history+`}`, "m", 64))
			if err != nil || rec.Code != http.StatusOK {
				t.Fatalf("err = %v, status %d: %s", err, rec.Code, rec.Body.String())
			}
		})
	}

	t.Run("no tool history sends no tools", func(t *testing.T) {
		srv, seen := mockUpstream(t, strict)
		_, err := testUpstream(kindAnthropic, srv.URL).do(context.Background(), httptest.NewRecorder(),
			chatRequest(t, `{"model":"s/m","tools":[],"tool_choice":"auto","messages":[{"role":"user","content":"hi"}]}`, "m", 64))
		if err != nil {
			t.Fatal(err)
		}
		up := <-seen
		for _, field := range []string{"tools", "tool_choice"} {
			if v, ok := up.body[field]; ok {
				t.Errorf("%s sent upstream: %v", field, v)
			}
		}
	})
}
