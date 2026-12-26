//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {ResponseBody} from "./chat-service";
import {ConversationMessage} from "../safety/safety-verdict";

const CHAT_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const MAX_MESSAGES = 50;
/** The tool only the participant's own chat offers the model; summaries of single records go without it. */
const PARTICIPANT_CHAT_TOOL = "get_resources";

/** A message the app shows in the chat. */
export interface ChatMessage extends ConversationMessage {
  /** The id the app stores the message under. */
  id: string;
}

/**
 * The chat a request belongs to, as the app knows it.
 *
 * A continued conversation lives with the provider, so the request itself only carries what is new. This is what the
 * safety check understands a message by, and what a flag points back to.
 */
export interface ChatContext {
  id: string;
  /** The latest messages, oldest first, including the one being answered. */
  messages: ChatMessage[];
}

/** What the `chat` callable was given: the Responses API request, and the chat it is part of where the app says so. */
export interface ChatCall {
  request: unknown;
  chat?: ChatContext;
}

/**
 * Takes the callable's data apart.
 *
 * Released app versions send the Responses API request by itself, as a JSON string; newer ones wrap it in an object
 * together with the chat's context.
 */
export function parseChatCall(data: unknown): ChatCall {
  if (!isRecord(data)) {
    return {request: data};
  }
  return {request: data.request, chat: data.chat === undefined ? undefined : parseChatContext(data.chat)};
}

function parseChatContext(value: unknown): ChatContext {
  if (!isRecord(value) || typeof value.id !== "string" || !CHAT_ID_PATTERN.test(value.id)) {
    throw new Error("The chat context needs a valid chat identifier.");
  }
  if (!Array.isArray(value.messages) || value.messages.length > MAX_MESSAGES) {
    throw new Error(`The chat context needs a list of at most ${MAX_MESSAGES} messages.`);
  }
  return {id: value.id, messages: value.messages.map(parseChatMessage)};
}

function parseChatMessage(value: unknown): ChatMessage {
  if (
    !isRecord(value) ||
    typeof value.id !== "string" || !CHAT_ID_PATTERN.test(value.id) ||
    (value.role !== "user" && value.role !== "assistant") ||
    typeof value.content !== "string"
  ) {
    throw new Error("The chat context contains an invalid message.");
  }
  return {id: value.id, role: value.role, content: value.content};
}

/** Whether a request belongs to the participant's own chat rather than to one of the app's background summaries. */
export function isParticipantChat(body: ResponseBody): boolean {
  return body.tools?.some((tool) => tool.type === "function" && tool.name === PARTICIPANT_CHAT_TOOL) ?? false;
}

/**
 * What the participant wrote since the last answer, or `undefined` when the request carries none of it, for example
 * because it returns the result of a tool call.
 *
 * Usually one message. It is more than one when an earlier one was never answered, and may never have been checked.
 */
export function unansweredParticipantText(body: ResponseBody): string | undefined {
  if (typeof body.input === "string") {
    return body.input || undefined;
  }
  const texts: string[] = [];
  for (const item of [...body.input ?? []].reverse() as unknown[]) {
    if (!isRecord(item)) {
      continue;
    }
    if (item.role === "system" || item.role === "developer") {
      continue;
    }
    if (item.role !== "user") {
      break;
    }
    texts.unshift(messageText(item.content));
  }
  return texts.join("\n\n").trim() || undefined;
}

/** The conversation a request replays, for app versions that do not send the chat's context. */
export function replayedConversation(body: ResponseBody): ConversationMessage[] {
  if (!Array.isArray(body.input)) {
    return body.input ? [{role: "user", content: body.input}] : [];
  }
  return (body.input as unknown[]).flatMap((item): ConversationMessage[] => {
    if (!isRecord(item) || (item.role !== "user" && item.role !== "assistant")) {
      return [];
    }
    const content = messageText(item.content);
    return content ? [{role: item.role, content}] : [];
  });
}

function messageText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return (content as unknown[])
    .flatMap((part) => isRecord(part) && typeof part.text === "string" ? [part.text] : [])
    .join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
