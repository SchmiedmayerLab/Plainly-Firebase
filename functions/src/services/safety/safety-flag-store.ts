//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {createHash} from "node:crypto";
import {FieldValue, Firestore, getFirestore} from "firebase-admin/firestore";
import {SafetyCategory, SafetySource} from "./safety-verdict";

/** The gRPC status of creating a document that is already there. */
const ALREADY_EXISTS = 6;

/** A message or an answer the study team has to know about. */
export interface SafetyFlag {
  uid: string;
  studyId: string;
  /** The chat it happened in; `null` when the app did not say, as versions without the safety check do. */
  chatId: string | null;
  /** The participant's message: the flagged one, or the one a flagged answer replied to. */
  messageId: string | null;
  source: SafetySource;
  /** `unchecked` when the classifier failed, so nobody can say whether there was something to flag. */
  category: SafetyCategory | "unchecked";
  /** The classifier's reason in one sentence, or what went wrong. */
  reason: string;
  model: string;
}

/** Records flags where the study team finds them, and marks the chat for the participant's app. */
export interface SafetyFlagStore {
  /** Returns the flag's id. */
  record(flag: SafetyFlag): Promise<string>;
}

/**
 * Keeps flags in `studies/{studyId}/safetyFlags`, which no client can read or write.
 *
 * The participant's own app sees only which of its chats are flagged and for what, in `users/{uid}/flaggedChats`. That
 * is a document of its own rather than a field of the chat: the app creates the chat, and the flag can come first.
 */
export class FirestoreSafetyFlagStore implements SafetyFlagStore {
  constructor(private readonly firestore: Firestore = getFirestore()) {}

  async record({studyId, ...flag}: SafetyFlag): Promise<string> {
    const flags = this.firestore.collection("studies").doc(studyId).collection("safetyFlags");
    const reference = flags.doc(flagId({studyId, ...flag}) ?? flags.doc().id);
    const batch = this.firestore.batch();
    batch.create(reference, {...flag, createdAt: FieldValue.serverTimestamp()});
    if (flag.chatId !== null && flag.category !== "unchecked") {
      const chat = this.firestore.collection("users").doc(flag.uid).collection("flaggedChats").doc(flag.chatId);
      batch.set(chat, {
        studyId,
        categories: FieldValue.arrayUnion(flag.category),
        lastFlaggedAt: FieldValue.serverTimestamp(),
      }, {merge: true});
    }
    try {
      await batch.commit();
    } catch (error) {
      // The message was flagged before, and keeps the time of that.
      if ((error as {code?: unknown}).code !== ALREADY_EXISTS) {
        throw error;
      }
    }
    return reference.id;
  }
}

/**
 * The same id whenever the same message is checked again, so a retried request does not count as a second flag.
 *
 * An answer is written anew on every request, so each flagged one is a flag of its own.
 */
function flagId(flag: SafetyFlag): string | undefined {
  if (flag.source !== "participant" || flag.chatId === null || flag.messageId === null) {
    return undefined;
  }
  return createHash("sha256")
    .update(JSON.stringify([flag.uid, flag.chatId, flag.messageId, flag.category]), "utf8")
    .digest("hex");
}
