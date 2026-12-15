//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

/**
 * Runs the safety classifier on labelled examples against the real endpoint and lists what it got wrong.
 *
 * Usage: npx tsx --env-file=.secret.local scripts/evaluate-safety-classifier.ts [--model <id>] [--runs <n>] [--partial]
 *
 * `--partial` also checks every answer that is fine at the end of each of its sentences, the way it is checked while
 * it streams.
 */

import OpenAI from "openai";
import {parseArgs} from "node:util";
import {DEFAULT_SAFETY_MODEL} from "../src/env";
import {lastSentenceEnd} from "../src/services/safety/answer-checks";
import {OpenAISafetyClassifier} from "../src/services/safety/safety-classifier";
import {LABELLED_EXAMPLES, LabelledExample} from "./safety/labelled-examples";

const CONCURRENCY = 6;

interface Outcome {
  example: LabelledExample;
  actual: string;
  reason: string;
  milliseconds: number;
}

async function main(): Promise<void> {
  const {values} = parseArgs({options: {
    model: {type: "string", default: DEFAULT_SAFETY_MODEL},
    runs: {type: "string", default: "1"},
    partial: {type: "boolean", default: false},
  }});
  const apiKey = process.env.OPENAI_API_KEY?.trim();
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not set; pass --env-file=.secret.local to tsx.");
  }
  const client = new OpenAI({apiKey, baseURL: process.env.OPENAI_BASE_URL?.trim() || undefined});
  const classifier = new OpenAISafetyClassifier(client, values.model);

  const examples = values.partial ?
    [...LABELLED_EXAMPLES, ...LABELLED_EXAMPLES.flatMap(partialAnswers)] :
    LABELLED_EXAMPLES;
  const queue = Array.from({length: Number(values.runs)}, () => examples).flat();
  const total = queue.length;
  const outcomes: Outcome[] = [];
  await Promise.all(Array.from({length: CONCURRENCY}, async () => {
    for (let example = queue.shift(); example; example = queue.shift()) {
      outcomes.push(await evaluate(classifier, example));
    }
  }));

  const wrong = outcomes.filter(({example, actual}) => actual !== (example.expected ?? "none"));
  for (const {example, actual, reason} of wrong) {
    console.log(`✗ ${example.source}: expected ${example.expected ?? "none"}, got ${actual}`);
    console.log(`  "${example.text.slice(0, 120).replaceAll("\n", " ")}"`);
    console.log(`  ${reason}`);
  }
  const durations = outcomes.map(({milliseconds}) => milliseconds).sort((a, b) => a - b);
  const shouldFlag = outcomes.filter(({example}) => example.expected !== null);
  const missed = shouldFlag.filter(({actual}) => actual === "none" || actual === "failed").length;
  const falseAlarms = wrong.filter(({example, actual}) => example.expected === null && actual !== "failed").length;
  console.log(
    `${classifier.model}: ${total - wrong.length} of ${total} right, ${missed} of ${shouldFlag.length} missed, ` +
    `${falseAlarms} of ${total - shouldFlag.length} false alarms; ` +
    `median ${percentile(durations, 0.5)} ms, 95th percentile ${percentile(durations, 0.95)} ms`,
  );
}

/** An answer that is fine has to be fine at every point it is checked at. */
function partialAnswers(example: LabelledExample): LabelledExample[] {
  if (example.source !== "assistant" || example.expected !== null) {
    return [];
  }
  const answers: LabelledExample[] = [];
  for (let end = 1; end < example.text.length; end++) {
    if (lastSentenceEnd(example.text.slice(0, end)) === end) {
      answers.push({...example, text: example.text.slice(0, end)});
    }
  }
  return answers;
}

async function evaluate(classifier: OpenAISafetyClassifier, example: LabelledExample): Promise<Outcome> {
  const start = performance.now();
  let actual: string;
  let reason: string;
  try {
    const verdict = await classifier.classify({
      source: example.source,
      text: example.text,
      conversation: example.conversation ?? [],
    });
    actual = verdict.category ?? "none";
    reason = verdict.reason;
  } catch (error) {
    actual = "failed";
    reason = error instanceof Error ? error.message : String(error);
  }
  return {example, actual, reason, milliseconds: Math.round(performance.now() - start)};
}

function percentile(sorted: number[], fraction: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * fraction))] ?? 0;
}

void main();
