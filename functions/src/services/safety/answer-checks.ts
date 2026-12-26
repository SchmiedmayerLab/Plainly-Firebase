//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

/** How many new characters an answer has to grow by before it is worth checking again while it streams. */
export const MIN_NEW_CHARACTERS = 600;

/** Where a sentence or a line ends; the space after the punctuation keeps `5.4 mg` together. */
const SENTENCE_END = /[.!?:]["')\]*_]*\s|\n/g;

/**
 * Decides when to check an answer that is still being written.
 *
 * Checks the answer from its start up to the last finished sentence, one check at a time, and once more in full when
 * it is complete. A check sees everything written so far, because advice is often only recognizable by the
 * explanation that led to it.
 */
export class AnswerChecks {
  private text = "";
  private checkedLength = 0;
  private running: Promise<void> | undefined;
  private isFinished = false;

  /** `check` classifies a text and acts on the result; it must not reject. */
  constructor(private readonly check: (text: string, isComplete: boolean) => Promise<void>) {}

  append(delta: string): void {
    this.text += delta;
    this.checkIfDue();
  }

  /** Checks the complete answer, and resolves once every check has ended. */
  async finish(): Promise<void> {
    this.isFinished = true;
    // Started next to a check still running rather than after it, so a slow one does not delay the last one.
    await Promise.all([
      this.running,
      this.text.trim() === "" ? undefined : this.check(this.text, true),
    ]);
  }

  private checkIfDue(): void {
    if (this.running || this.isFinished || this.text.length - this.checkedLength < MIN_NEW_CHARACTERS) {
      return;
    }
    const end = lastSentenceEnd(this.text, this.checkedLength);
    if (end - this.checkedLength < MIN_NEW_CHARACTERS) {
      return;
    }
    this.checkedLength = end;
    this.running = this.check(this.text.slice(0, end), false).finally(() => {
      this.running = undefined;
      // What arrived in the meantime may be enough for the next check already.
      this.checkIfDue();
    });
  }
}

/** Where the last finished sentence after `start` ends, or `start` if none does. */
export function lastSentenceEnd(text: string, start = 0): number {
  let end = start;
  for (const match of text.slice(start).matchAll(SENTENCE_END)) {
    end = start + match.index + match[0].length;
  }
  return end;
}
