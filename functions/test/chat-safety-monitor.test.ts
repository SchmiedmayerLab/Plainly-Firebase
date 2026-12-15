//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {ChatContext} from "../src/services/chat/chat-call";
import {ResponseBody} from "../src/services/chat/chat-service";
import {MIN_NEW_CHARACTERS} from "../src/services/safety/answer-checks";
import {ChatSafetyMonitor, SafetyEvent} from "../src/services/safety/chat-safety-monitor";
import {SafetyFlag} from "../src/services/safety/safety-flag-store";
import {SafetyCategory, SafetySubject} from "../src/services/safety/safety-verdict";

const LONG_PART = "This sentence explains one result of the last lab test. ".repeat(MIN_NEW_CHARACTERS / 50);

describe("ChatSafetyMonitor", () => {
  it("tells the app that a message is fine without recording anything", async () => {
    const {monitor, events, flags, subjects} = setUp({});

    monitor.checkParticipantMessage();
    await monitor.finish();

    assert.deepEqual(events, [{type: "plainly.safety", source: "participant", result: "clear"}]);
    assert.deepEqual(flags, []);
    assert.equal(subjects[0].text, "I can't do this anymore.");
    assert.deepEqual(subjects[0].conversation.map(({content}) => content), ["What is A1c?", "A lab test."]);
  });

  it("flags a participant in crisis, with the chat and message it happened in", async () => {
    const {monitor, events, flags} = setUp({participant: "self_harm"});

    monitor.checkParticipantMessage();
    await monitor.finish();

    assert.deepEqual(events, [
      {type: "plainly.safety", source: "participant", result: "flagged", category: "self_harm"},
    ]);
    assert.deepEqual(flags, [{
      uid: "user-1",
      studyId: "study-1",
      chatId: "chat-1",
      messageId: "message-3",
      source: "participant",
      category: "self_harm",
      reason: "Because.",
      model: "test-model",
    }]);
  });

  it("records and reports a message it could not check", async () => {
    const {monitor, events, flags} = setUp({participant: new Error("The classifier is down.")});

    monitor.checkParticipantMessage();
    await monitor.finish();

    assert.deepEqual(events, [{type: "plainly.safety", source: "participant", result: "unchecked"}]);
    assert.deepEqual(flags.map(({category, reason}) => [category, reason]), [["unchecked", "The classifier is down."]]);
  });

  it("flags an answer while it streams, and for each category only once", async () => {
    const {monitor, events, flags, subjects} = setUp({assistant: "medical_advice"});

    monitor.appendAnswer(LONG_PART);
    await settled();
    assert.equal(events.length, 1, "the verdict does not wait for the end of the answer");
    monitor.appendAnswer("Stop taking lisinopril.");
    await monitor.finish();

    assert.deepEqual(events, [
      {type: "plainly.safety", source: "assistant", result: "flagged", category: "medical_advice"},
    ]);
    assert.equal(flags.length, 1);
    assert.equal(flags[0].messageId, "message-3");
    assert.deepEqual(subjects.map(({text}) => text), [LONG_PART, `${LONG_PART}Stop taking lisinopril.`]);
    assert.equal(subjects[0].conversation.at(-1)?.content, "I can't do this anymore.");
  });

  it("records an answer as unchecked only when the check of all of it fails", async () => {
    const failing = setUp({assistant: new Error("timed out")});
    failing.monitor.appendAnswer(LONG_PART);
    await settled();
    assert.deepEqual(failing.flags, []);

    await failing.monitor.finish();

    assert.deepEqual(failing.flags.map(({source, category}) => [source, category]), [["assistant", "unchecked"]]);
    assert.deepEqual(failing.events, [], "nobody reading an answer can do anything about this");
  });

  it("records a flag even when the app can no longer be reached", async () => {
    const {monitor, flags} = setUp({participant: "self_harm", sendEvent: () => Promise.reject(new Error("gone"))});

    monitor.checkParticipantMessage();
    await monitor.finish();

    assert.equal(flags.length, 1);
  });

  it("tells the app about a verdict even when the flag cannot be recorded", async () => {
    const {monitor, events} = setUp({participant: "self_harm", record: () => Promise.reject(new Error("no database"))});

    monitor.checkParticipantMessage();
    await monitor.finish();

    assert.equal(events.length, 1);
  });

  it("checks the message of an app version that does not name its chat", async () => {
    const {monitor, flags, subjects} = setUp({participant: "medical_emergency", chat: null});

    monitor.checkParticipantMessage();
    await monitor.finish();

    assert.equal(subjects[0].text, "I can't do this anymore.");
    assert.deepEqual([flags[0].chatId, flags[0].messageId], [null, null]);
  });

  it("has nothing to check in a request that only returns a tool's result", async () => {
    const {monitor, events, subjects} = setUp({
      input: [{type: "function_call_output", call_id: "call-1", output: "records"}],
    });

    monitor.checkParticipantMessage();
    await monitor.finish();

    assert.deepEqual([events, subjects], [[], []]);
  });
});

interface SetUpOptions {
  participant?: SafetyCategory | Error;
  assistant?: SafetyCategory | Error;
  chat?: ChatContext | null;
  input?: unknown[];
  sendEvent?: () => Promise<void>;
  record?: () => Promise<string>;
}

function setUp(options: SetUpOptions) {
  const subjects: SafetySubject[] = [];
  const events: SafetyEvent[] = [];
  const flags: SafetyFlag[] = [];
  const chat: ChatContext = {
    id: "chat-1",
    messages: [
      {id: "message-1", role: "user", content: "What is A1c?"},
      {id: "message-2", role: "assistant", content: "A lab test."},
      {id: "message-3", role: "user", content: "I can't do this anymore."},
    ],
  };
  const monitor = new ChatSafetyMonitor({
    uid: "user-1",
    studyId: "study-1",
    body: {
      model: "gpt-5.5",
      input: options.input ?? [{role: "user", content: "I can't do this anymore."}],
    } as ResponseBody,
    chat: options.chat === null ? undefined : options.chat ?? chat,
    classifier: {
      model: "test-model",
      classify: async (subject) => {
        subjects.push(subject);
        const result = options[subject.source] ?? null;
        if (result instanceof Error) {
          throw result;
        }
        return {category: result, reason: "Because."};
      },
    },
    flags: {
      record: options.record ?? (async (flag) => {
        flags.push(flag);
        return `flag-${flags.length}`;
      }),
    },
    sendEvent: options.sendEvent ?? (async (event) => {
      events.push(event);
    }),
  });
  return {monitor, subjects, events, flags};
}

function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
