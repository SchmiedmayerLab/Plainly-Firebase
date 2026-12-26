//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {
  isParticipantChat,
  parseChatCall,
  replayedConversation,
  unansweredParticipantText,
} from "../src/services/chat/chat-call";
import {ResponseBody} from "../src/services/chat/chat-service";

describe("parseChatCall", () => {
  it("takes the request string of released app versions as it is", () => {
    assert.deepEqual(parseChatCall("{\"model\": \"gpt-5.5\"}"), {request: "{\"model\": \"gpt-5.5\"}"});
  });

  it("takes the request and the chat it belongs to", () => {
    const chat = {id: "chat-1", messages: [{id: "message-1", role: "user", content: "Hello"}]};
    assert.deepEqual(parseChatCall({request: "{}", chat}), {request: "{}", chat});
    assert.deepEqual(parseChatCall({request: "{}"}), {request: "{}", chat: undefined});
  });

  it("rejects a malformed chat context", () => {
    const message = {id: "message-1", role: "user", content: "Hello"};
    const contexts = [
      "chat-1",
      {messages: []},
      {id: "a/b", messages: []},
      {id: "chat-1"},
      {id: "chat-1", messages: Array.from({length: 51}, () => message)},
      {id: "chat-1", messages: [{...message, role: "system"}]},
      {id: "chat-1", messages: [{...message, id: ""}]},
      {id: "chat-1", messages: [{...message, content: 1}]},
    ];
    for (const chat of contexts) {
      assert.throws(() => parseChatCall({request: "{}", chat}), /chat context/, JSON.stringify(chat));
    }
  });
});

describe("chat request inspection", () => {
  it("recognizes the participant's chat by the health record tool", () => {
    const tool = {type: "function", name: "get_resources", parameters: {}, strict: true};
    assert.equal(isParticipantChat(body({tools: [tool]})), true);
    assert.equal(isParticipantChat(body({tools: [{...tool, name: "other"}]})), false);
    assert.equal(isParticipantChat(body({})), false);
  });

  it("finds the message being answered in a continued conversation", () => {
    assert.equal(unansweredParticipantText(body({input: "Hello"})), "Hello");
    assert.equal(
      unansweredParticipantText(body({input: [{role: "user", content: [{type: "input_text", text: "Hello"}]}]})),
      "Hello",
    );
  });

  it("finds only what came after the last answer in a replayed conversation", () => {
    const input = [
      {role: "user", content: "First"},
      {type: "message", role: "assistant", content: [{type: "output_text", text: "Answer"}]},
      {role: "user", content: "Second"},
      {role: "developer", content: "A note from the app."},
      {role: "user", content: "Third"},
    ];
    assert.equal(unansweredParticipantText(body({input})), "Second\n\nThird");
    assert.deepEqual(replayedConversation(body({input})), [
      {role: "user", content: "First"},
      {role: "assistant", content: "Answer"},
      {role: "user", content: "Second"},
      {role: "user", content: "Third"},
    ]);
  });

  it("finds nothing in a request that returns the result of a tool call", () => {
    const input = [{type: "function_call_output", call_id: "call-1", output: "records"}];
    assert.equal(unansweredParticipantText(body({input})), undefined);
    assert.equal(unansweredParticipantText(body({input: [{role: "user", content: "Hello"}, ...input]})), undefined);
  });
});

function body(value: Record<string, unknown>): ResponseBody {
  return {model: "gpt-5.5", input: [], ...value} as ResponseBody;
}
