//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {Timestamp} from "firebase-admin/firestore";

/** The form an enrollment code is stored under and compared in. */
export const NORMALIZED_ENROLLMENT_CODE_PATTERN = /^[A-Z0-9]{4,32}$/;

/** Why a participant cannot enroll, each of which the callables report under its own error code. */
export type EnrollmentRejection =
  | "malformedCode"
  | "unknownCode"
  | "expiredCode"
  | "exhaustedCode"
  | "otherStudy"
  | "malformedConsentFile"
  | "missingConsentFile";

const REJECTION_MESSAGES: Record<EnrollmentRejection, string> = {
  malformedCode: "An enrollment code has 4 to 32 letters and digits.",
  unknownCode: "This enrollment code is not valid.",
  expiredCode: "This enrollment code has expired.",
  exhaustedCode: "This enrollment code has already been used.",
  otherStudy: "This account is already enrolled in another study.",
  malformedConsentFile: "The signed consent form must be a PDF in the participant's consent folder of the study.",
  missingConsentFile: "The signed consent form has not been uploaded.",
};

/** Raised when an enrollment code or a consent form does not let the participant enroll. */
export class EnrollmentRejectedError extends Error {
  constructor(readonly rejection: EnrollmentRejection) {
    super(REJECTION_MESSAGES[rejection]);
    this.name = "EnrollmentRejectedError";
  }
}

/** An enrollment code as a researcher issued it, stored at `enrollmentCodes/{normalizedCode}`. */
export interface IssuedEnrollmentCode {
  studyId: string;
  /** The researcher's label for the participant the code was made for, if any. */
  participantId: string | null;
  /** How many participants may enroll with the code; absent for any number. */
  maxUses?: number;
  useCount: number;
  expiresAt?: Timestamp;
  disabled: boolean;
  /** Set for a study that collects consent outside the app, whose participants enroll without a consent form. */
  consentOutsideApp?: boolean;
}

/**
 * Brings a code into the form it is stored under: trimmed, uppercased, and without the spaces and dashes a printed code
 * is grouped with, so `abcd-efgh` and `ABCD EFGH` name the same code.
 */
export function normalizeEnrollmentCode(code: unknown): string {
  if (typeof code !== "string") {
    throw new EnrollmentRejectedError("malformedCode");
  }
  const normalized = code.trim().toUpperCase().replace(/[\s-]/g, "");
  if (!NORMALIZED_ENROLLMENT_CODE_PATTERN.test(normalized)) {
    throw new EnrollmentRejectedError("malformedCode");
  }
  return normalized;
}

/**
 * Reads a code document, or `undefined` when there is none or a researcher stored one this backend cannot honor.
 *
 * A malformed code fails closed: a participant cannot tell it apart from a code that does not exist. A `null` optional
 * field counts as an absent one, which is what clearing a field in the console leaves behind.
 */
export function issuedEnrollmentCode(data: unknown): IssuedEnrollmentCode | undefined {
  if (!isRecord(data)) return undefined;
  const {studyId, participantId, maxUses, useCount, expiresAt, disabled, consentOutsideApp} = data;
  if (typeof studyId !== "string" || studyId.length === 0) return undefined;
  const code: IssuedEnrollmentCode = {studyId, participantId: null, useCount: 0, disabled: false};
  if (participantId != null) {
    if (typeof participantId !== "string") return undefined;
    code.participantId = participantId;
  }
  if (maxUses != null) {
    if (!isCount(maxUses)) return undefined;
    code.maxUses = maxUses;
  }
  if (useCount != null) {
    if (!isCount(useCount)) return undefined;
    code.useCount = useCount;
  }
  if (expiresAt != null) {
    if (!(expiresAt instanceof Timestamp)) return undefined;
    code.expiresAt = expiresAt;
  }
  if (disabled != null) {
    if (typeof disabled !== "boolean") return undefined;
    code.disabled = disabled;
  }
  if (consentOutsideApp != null) {
    if (typeof consentOutsideApp !== "boolean") return undefined;
    code.consentOutsideApp = consentOutsideApp;
  }
  return code;
}

/** Returns the code if a participant may still enroll with it, or throws why they may not. */
export function usableEnrollmentCode(code: IssuedEnrollmentCode | undefined, now: Timestamp): IssuedEnrollmentCode {
  if (!code || code.disabled) {
    throw new EnrollmentRejectedError("unknownCode");
  }
  if (code.expiresAt && code.expiresAt.toMillis() <= now.toMillis()) {
    throw new EnrollmentRejectedError("expiredCode");
  }
  if (code.maxUses !== undefined && code.useCount >= code.maxUses) {
    throw new EnrollmentRejectedError("exhaustedCode");
  }
  return code;
}

function isCount(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
