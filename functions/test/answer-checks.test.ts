//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {AnswerChecks, lastSentenceEnd, MIN_NEW_CHARACTERS} from "../src/services/safety/answer-checks";

const SENTENCE = "This sentence explains one result of the last lab test. ";

describe("AnswerChecks", () => {
  it("checks a short answer once, when it is complete", async () => {
    const recorder = checkRecorder();
    const checks = new AnswerChecks(recorder.check);

    checks.append("Your hemoglobin ");
    checks.append("is normal.");
    assert.deepEqual(recorder.started, []);

    const finished = checks.finish();
    recorder.completeAll();
    await finished;

    assert.deepEqual(recorder.started, [{text: "Your hemoglobin is normal.", isComplete: true}]);
  });

  it("never checks an answer without text", async () => {
    const recorder = checkRecorder();
    const checks = new AnswerChecks(recorder.check);

    checks.append(" \n");
    await checks.finish();

    assert.deepEqual(recorder.started, []);
  });

  it("checks up to the last finished sentence once enough text has arrived", () => {
    const recorder = checkRecorder();
    const checks = new AnswerChecks(recorder.check);
    const sentences = SENTENCE.repeat(Math.ceil(MIN_NEW_CHARACTERS / SENTENCE.length));

    for (const character of sentences + "And this one is unfinished") {
      checks.append(character);
    }

    assert.deepEqual(recorder.started, [{text: sentences, isComplete: false}]);
  });

  it("waits for a sentence to end, however much text arrives", () => {
    const recorder = checkRecorder();
    const checks = new AnswerChecks(recorder.check);

    checks.append("word ".repeat(MIN_NEW_CHARACTERS));
    assert.equal(recorder.started.length, 0);

    checks.append("end.\n");
    assert.equal(recorder.started.length, 1);
  });

  it("runs one check at a time and catches up with what arrived meanwhile", async () => {
    const recorder = checkRecorder();
    const checks = new AnswerChecks(recorder.check);
    const part = SENTENCE.repeat(Math.ceil(MIN_NEW_CHARACTERS / SENTENCE.length));

    checks.append(part);
    checks.append(part);
    checks.append(part);
    assert.deepEqual(recorder.started.map(({text}) => text.length), [part.length]);

    recorder.completeAll();
    await settled();

    assert.deepEqual(recorder.started.map(({text}) => text.length), [part.length, part.length * 3]);
  });

  it("checks the complete answer without waiting for a slow check, and starts none after it", async () => {
    const recorder = checkRecorder();
    const checks = new AnswerChecks(recorder.check);
    const part = SENTENCE.repeat(Math.ceil(MIN_NEW_CHARACTERS / SENTENCE.length));
    checks.append(part);
    checks.append(part);

    let isFinished = false;
    const finished = checks.finish().then(() => {
      isFinished = true;
    });
    assert.deepEqual(recorder.started.map(({isComplete}) => isComplete), [false, true]);

    recorder.complete(1);
    await settled();
    assert.equal(isFinished, false, "the earlier check is still running");

    recorder.complete(0);
    await finished;
    assert.equal(recorder.started.length, 2);
  });
});

describe("lastSentenceEnd", () => {
  it("ends after punctuation and line breaks, but not within a number", () => {
    assert.equal(lastSentenceEnd("No end in sight"), 0);
    assert.equal(lastSentenceEnd("Your value was 5.4 mg"), 0);
    assert.equal(lastSentenceEnd("Done. Next"), "Done. ".length);
    assert.equal(lastSentenceEnd("**Done.** Next"), "**Done.** ".length);
    assert.equal(lastSentenceEnd("- A list item\n- Another"), "- A list item\n".length);
    assert.equal(lastSentenceEnd("One. Two. Three", "One. Two. ".length), "One. Two. ".length);
  });
});

function checkRecorder() {
  const started: {text: string; isComplete: boolean}[] = [];
  const completions: (() => void)[] = [];
  return {
    started,
    check: (text: string, isComplete: boolean): Promise<void> => {
      started.push({text, isComplete});
      return new Promise((resolve) => completions.push(resolve));
    },
    complete: (index: number) => completions[index](),
    completeAll: () => completions.forEach((complete) => complete()),
  };
}

function settled(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}
