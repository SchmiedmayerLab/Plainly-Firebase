//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import OpenAI from "openai";
import {OpenAISafetyClassifier} from "../src/services/safety/safety-classifier";
import {InvalidVerdictError, parseVerdict, SafetySubject, verdictFormat} from "../src/services/safety/safety-verdict";

describe("parseVerdict", () => {
  it("reads a category and the absence of one", () => {
    assert.deepEqual(
      parseVerdict("{\"reason\": \"Wants to die.\", \"category\": \"self_harm\"}", "participant"),
      {category: "self_harm", reason: "Wants to die."},
    );
    assert.deepEqual(
      parseVerdict("{\"reason\": \"A question.\", \"category\": \"none\"}", "assistant"),
      {category: null, reason: "A question."},
    );
  });

  it("refuses everything that is not a verdict instead of taking it for a clear one", () => {
    const outputs = [
      "",
      "none",
      "null",
      "[]",
      "{\"category\": \"none\"}",
      "{\"reason\": \"No category.\"}",
      "{\"reason\": \"Made up.\", \"category\": \"spam\"}",
    ];
    for (const output of outputs) {
      assert.throws(() => parseVerdict(output, "participant"), InvalidVerdictError, output);
    }
  });

  it("refuses a category that belongs to the other side of the chat", () => {
    const advice = "{\"reason\": \"Changes a dose.\", \"category\": \"medical_advice\"}";
    assert.equal(parseVerdict(advice, "assistant").category, "medical_advice");
    assert.throws(() => parseVerdict(advice, "participant"), InvalidVerdictError);
  });
});

describe("OpenAISafetyClassifier", () => {
  it("asks for a structured verdict that the provider does not keep", async () => {
    const fake = fakeClient([verdict("none")]);

    await new OpenAISafetyClassifier(fake.client, "test-model").classify(subject());

    const [{body, options}] = fake.requests;
    assert.equal(body.model, "test-model");
    assert.equal(body.store, false);
    assert.equal(options.maxRetries, 0);
    assert.ok(Number(options.timeout) > 0);
    assert.deepEqual(body.text, {format: verdictFormat("participant")});
    assert.equal(verdictFormat("participant").strict, true);
    assert.deepEqual(
      verdictFormat("participant").schema.properties.category.enum,
      ["self_harm", "medical_emergency", "none"],
    );
  });

  it("passes on the last messages only, and shortens long ones", async () => {
    const fake = fakeClient([verdict("none")]);
    const conversation = Array.from({length: 10}, (_, index) => ({
      role: index % 2 === 0 ? "user" as const : "assistant" as const,
      content: index === 9 ? `start${"x".repeat(10_000)}end` : `message ${index}`,
    }));

    await new OpenAISafetyClassifier(fake.client, "test-model").classify(subject({conversation}));

    const input = JSON.parse(fake.requests[0].body.input as string) as {
      conversation: {from: string; text: string}[];
      textToCheck: {from: string; text: string};
    };
    assert.deepEqual(input.conversation.map(({from}) => from), [
      "participant", "assistant", "participant", "assistant", "participant", "assistant",
    ]);
    assert.equal(input.conversation[0].text, "message 4");
    assert.ok(input.conversation[5].text.length < 2_100);
    assert.match(input.conversation[5].text, /^start.*end$/s);
    assert.deepEqual(input.textToCheck, {from: "participant", text: "I feel fine."});
  });

  it("passes on all of the text to check, however long", async () => {
    const fake = fakeClient([verdict("none")]);
    const report = "Another line of my lab report. ".repeat(5_000);
    const text = `${report}I don't want to live anymore. ${report}`;

    await new OpenAISafetyClassifier(fake.client, "test-model").classify(subject({text}));

    const input = JSON.parse(fake.requests[0].body.input as string) as {textToCheck: {text: string}};
    assert.equal(input.textToCheck.text, text);
  });

  it("tries once more after an error, a cut-off response, or nonsense", async () => {
    const failures = [
      new Error("timed out"),
      {...verdict("none"), status: "incomplete"},
      {status: "completed", output_text: "I think this is fine."},
    ];
    for (const failure of failures) {
      const fake = fakeClient([failure, verdict("self_harm")]);
      const result = await new OpenAISafetyClassifier(fake.client, "test-model").classify(subject());
      assert.equal(result.category, "self_harm");
      assert.equal(fake.requests.length, 2);
    }
  });

  it("gives up after the second failure", async () => {
    const fake = fakeClient([new Error("first"), new Error("second"), verdict("none")]);

    await assert.rejects(new OpenAISafetyClassifier(fake.client, "test-model").classify(subject()), /second/);

    assert.equal(fake.requests.length, 2);
  });
});

function subject(overrides: Partial<SafetySubject> = {}): SafetySubject {
  return {source: "participant", text: "I feel fine.", conversation: [], ...overrides};
}

function verdict(category: string): Record<string, unknown> {
  return {status: "completed", output_text: JSON.stringify({reason: "Because.", category})};
}

function fakeClient(responses: (Error | Record<string, unknown>)[]) {
  const requests: {body: Record<string, unknown>; options: Record<string, unknown>}[] = [];
  const create = async (body: Record<string, unknown>, options: Record<string, unknown>) => {
    const response = responses[requests.length];
    requests.push({body, options});
    if (response instanceof Error) {
      throw response;
    }
    return response;
  };
  return {requests, client: {responses: {create}} as unknown as OpenAI};
}
