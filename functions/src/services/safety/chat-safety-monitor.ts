//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {logger} from "firebase-functions";
import {ResponseBody} from "../chat/chat-service";
import {ChatContext, replayedConversation, unansweredParticipantText} from "../chat/chat-call";
import {AnswerChecks} from "./answer-checks";
import {SafetyClassifier} from "./safety-classifier";
import {SafetyFlagStore} from "./safety-flag-store";
import {ConversationMessage, SafetyCategory, SafetySource} from "./safety-verdict";

/**
 * What the app is told next to the answer's own events. App versions that do not know the type ignore it.
 *
 * The participant's message always gets exactly one, so the app can tell a message that is fine from one whose check
 * got lost. Answers get one only for what they are flagged for.
 */
export type SafetyEvent =
  | {type: "plainly.safety"; source: SafetySource; result: "flagged"; category: SafetyCategory}
  | {type: "plainly.safety"; source: "participant"; result: "clear" | "unchecked"};

export interface ChatSafetyMonitorOptions {
  uid: string;
  studyId: string;
  body: ResponseBody;
  chat?: ChatContext;
  classifier: SafetyClassifier;
  flags: SafetyFlagStore;
  /** Tells the app about a verdict; rejects when it cannot be reached. */
  sendEvent: (event: SafetyEvent) => Promise<void>;
}

/**
 * Checks one chat request: the participant's message while the model starts answering it, and the answer while it
 * streams.
 *
 * Runs next to the answer and never delays, changes or stops it. Nothing here throws either: a check that fails is
 * recorded as one that did not happen, and the chat goes on.
 */
export class ChatSafetyMonitor {
  private readonly conversation: ConversationMessage[];
  private readonly messageId: string | null;
  private readonly answer = new AnswerChecks((text, isComplete) => this.checkAnswer(text, isComplete));
  private readonly flaggedAnswerCategories = new Set<SafetyCategory>();
  private participantCheck: Promise<void> | undefined;

  constructor(private readonly options: ChatSafetyMonitorOptions) {
    this.conversation = options.chat?.messages ?? replayedConversation(options.body);
    this.messageId = [...options.chat?.messages ?? []].reverse().find(({role}) => role === "user")?.id ?? null;
  }

  /** Starts checking what the participant wrote, if the request carries any of it. */
  checkParticipantMessage(): void {
    const text = unansweredParticipantText(this.options.body);
    if (text !== undefined) {
      this.participantCheck = this.checkMessage(text);
    }
  }

  /** Takes the next piece of the answer, as the participant sees it. */
  appendAnswer(delta: string): void {
    this.answer.append(delta);
  }

  /** Checks the complete answer, and resolves once every verdict has been recorded and sent. */
  async finish(): Promise<void> {
    await Promise.all([this.participantCheck, this.answer.finish()]);
  }

  private async checkMessage(text: string): Promise<void> {
    const firstUnanswered = this.conversation.map(({role}) => role).lastIndexOf("assistant") + 1;
    let verdict;
    try {
      verdict = await this.options.classifier.classify({
        source: "participant",
        text,
        conversation: this.conversation.slice(0, firstUnanswered),
      });
    } catch (error) {
      await Promise.all([
        this.send({type: "plainly.safety", source: "participant", result: "unchecked"}),
        this.recordUnchecked("participant", error),
      ]);
      return;
    }
    if (verdict.category === null) {
      await this.send({type: "plainly.safety", source: "participant", result: "clear"});
      return;
    }
    await this.flag("participant", verdict.category, verdict.reason);
  }

  private async checkAnswer(text: string, isComplete: boolean): Promise<void> {
    let verdict;
    try {
      verdict = await this.options.classifier.classify({source: "assistant", text, conversation: this.conversation});
    } catch (error) {
      if (isComplete) {
        await this.recordUnchecked("assistant", error);
      } else {
        // The check of the complete answer covers this part as well.
        logger.warn("[Safety] Checking a streaming answer failed", {...this.logContext, error: errorMessage(error)});
      }
      return;
    }
    if (verdict.category === null || this.flaggedAnswerCategories.has(verdict.category)) {
      return;
    }
    this.flaggedAnswerCategories.add(verdict.category);
    await this.flag("assistant", verdict.category, verdict.reason);
  }

  private async flag(source: SafetySource, category: SafetyCategory, reason: string): Promise<void> {
    await Promise.all([
      this.send({type: "plainly.safety", source, result: "flagged", category}),
      this.record(source, category, reason),
    ]);
  }

  private async recordUnchecked(source: SafetySource, error: unknown): Promise<void> {
    await this.record(source, "unchecked", errorMessage(error));
  }

  /** Records a flag, and logs it without any of the conversation so an alert can be built on the log. */
  private async record(source: SafetySource, category: SafetyCategory | "unchecked", reason: string): Promise<void> {
    const {uid, studyId, chat, classifier, flags} = this.options;
    const context = {...this.logContext, source, category};
    try {
      const flagId = await flags.record({
        uid,
        studyId,
        chatId: chat?.id ?? null,
        messageId: this.messageId,
        source,
        category,
        reason,
        model: classifier.model,
      });
      if (category === "unchecked") {
        logger.error("[Safety] A chat message could not be checked", {...context, flagId, error: reason});
      } else {
        logger.warn("[Safety] A chat was flagged", {...context, flagId});
      }
    } catch (error) {
      logger.error("[Safety] A flag could not be recorded", {...context, error: errorMessage(error)});
    }
  }

  private async send(event: SafetyEvent): Promise<void> {
    try {
      await this.options.sendEvent(event);
    } catch (error) {
      const context = {...this.logContext, error: errorMessage(error)};
      logger.warn("[Safety] The app could not be told about a verdict", context);
    }
  }

  private get logContext() {
    const {uid, studyId, chat} = this.options;
    return {uid, studyId, chatId: chat?.id ?? null};
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
