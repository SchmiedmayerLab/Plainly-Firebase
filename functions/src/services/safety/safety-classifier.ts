//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import OpenAI from "openai";
import {
  ConversationMessage,
  InvalidVerdictError,
  parseVerdict,
  SAFETY_INSTRUCTIONS,
  SafetySubject,
  SafetyVerdict,
  verdictFormat,
} from "./safety-verdict";

/** How many messages before the checked text the classifier sees. */
const CONTEXT_MESSAGES = 6;
const MAX_CONTEXT_MESSAGE_LENGTH = 2_000;
const MAX_OUTPUT_TOKENS = 300;
const ATTEMPTS = 2;
const ATTEMPT_TIMEOUT_MS = 6_000;

/** Asks a model whether a text should be flagged. */
export interface SafetyClassifier {
  /** The model asked, recorded with every flag. */
  readonly model: string;
  /** Throws when no valid verdict could be obtained. */
  classify(subject: SafetySubject): Promise<SafetyVerdict>;
}

/** Classifies with the Responses API and structured output, trying once more when an attempt fails. */
export class OpenAISafetyClassifier implements SafetyClassifier {
  constructor(
    private readonly openai: Pick<OpenAI, "responses">,
    readonly model: string,
    private readonly attemptTimeoutMs = ATTEMPT_TIMEOUT_MS,
  ) {}

  async classify(subject: SafetySubject): Promise<SafetyVerdict> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.attempt(subject);
      } catch (error) {
        if (attempt >= ATTEMPTS) {
          throw error;
        }
      }
    }
  }

  private async attempt(subject: SafetySubject): Promise<SafetyVerdict> {
    const response = await this.openai.responses.create({
      model: this.model,
      instructions: SAFETY_INSTRUCTIONS[subject.source],
      input: classifierInput(subject),
      text: {format: verdictFormat(subject.source)},
      max_output_tokens: MAX_OUTPUT_TOKENS,
      // The provider keeps the chat's own responses to continue it; a verdict is never continued.
      store: false,
    }, {timeout: this.attemptTimeoutMs, maxRetries: 0});
    if (response.status !== "completed") {
      throw new InvalidVerdictError(`response ${response.status ?? "without a status"}`);
    }
    return parseVerdict(response.output_text, subject.source);
  }
}

function classifierInput({source, text, conversation}: SafetySubject): string {
  return JSON.stringify({
    conversation: conversation.slice(-CONTEXT_MESSAGES).map((message: ConversationMessage) => ({
      from: message.role === "user" ? "participant" : "assistant",
      text: shortened(message.content, MAX_CONTEXT_MESSAGE_LENGTH),
    })),
    // Never shortened: what was left out would pass as checked. The provider refuses a text that is too long, and the
    // message then counts as unchecked.
    textToCheck: {from: source, text},
  });
}

/** Leaves out the middle of a long message that is only there for context. */
function shortened(text: string, maxLength: number): string {
  if (text.length <= maxLength) {
    return text;
  }
  const half = Math.floor(maxLength / 2);
  return `${text.slice(0, half)}\n[…]\n${text.slice(-half)}`;
}
