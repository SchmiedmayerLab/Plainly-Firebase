//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {CallableOptions, CallableRequest, FunctionsErrorCode, HttpsError, onCall} from "firebase-functions/https";
import {SERVICE_ACCOUNT} from "../env";
import {
  EnrollmentRejectedError,
  EnrollmentRejection,
  normalizeEnrollmentCode,
} from "../services/enrollment/enrollment-code";
import {EnrollmentCodeLookup, EnrollmentStore, EnrollmentStoreError} from "../services/enrollment/enrollment-store";

/** What the handlers reach for that a test replaces: the stored codes and enrollments. */
export interface EnrollmentHandlerServices {
  enrollments: Pick<EnrollmentStore, "lookup" | "enroll">;
}

/** The enrollment a participant has once `enrollInStudy` returns. */
export interface EnrollInStudyResponse {
  studyId: string;
  participantId: string | null;
  enrolledAtMillis: number;
}

const REJECTION_CODES: Record<EnrollmentRejection, FunctionsErrorCode> = {
  malformedCode: "invalid-argument",
  unknownCode: "not-found",
  expiredCode: "failed-precondition",
  exhaustedCode: "resource-exhausted",
  otherStudy: "failed-precondition",
  malformedConsentFile: "invalid-argument",
  missingConsentFile: "failed-precondition",
};

const OPTIONS: CallableOptions = {
  serviceAccount: SERVICE_ACCOUNT,
  timeoutSeconds: 30,
  memory: "256MiB",
};

/**
 * Tells a participant which study an enrollment code is for, so the app can show that study's consent before the code
 * is used.
 *
 * Looking a code up does not use it up. A participant who already enrolled with the code, as after a reinstall, is told
 * so even once the code has expired or been used up.
 */
export const lookupEnrollmentCode = onCall(
  OPTIONS,
  async (req): Promise<EnrollmentCodeLookup> => handleLookupEnrollmentCodeRequest(req),
);

/**
 * Enrolls a participant in the study of an enrollment code and records their signed consent form.
 *
 * A participant enrolls in one study. Enrolling again in the same study returns the enrollment as it is, without using
 * up the code or replacing the consent form.
 */
export const enrollInStudy = onCall(
  OPTIONS,
  async (req): Promise<EnrollInStudyResponse> => handleEnrollInStudyRequest(req),
);

export async function handleLookupEnrollmentCodeRequest(
  req: CallableRequest<unknown>,
  services: EnrollmentHandlerServices = {enrollments: new EnrollmentStore()},
): Promise<EnrollmentCodeLookup> {
  const uid = authenticatedUid(req);
  const fields = requestFields(req.data);
  try {
    return await services.enrollments.lookup(uid, normalizeEnrollmentCode(fields.code));
  } catch (error) {
    throw enrollmentError(error, uid);
  }
}

export async function handleEnrollInStudyRequest(
  req: CallableRequest<unknown>,
  services: EnrollmentHandlerServices = {enrollments: new EnrollmentStore()},
): Promise<EnrollInStudyResponse> {
  const uid = authenticatedUid(req);
  const fields = requestFields(req.data);
  const consentFile = fields.consentFile ?? null;
  if (consentFile !== null && typeof consentFile !== "string") {
    throw new HttpsError("invalid-argument", "The consent form must be a Storage path or null.");
  }
  try {
    const enrollment = await services.enrollments.enroll(uid, normalizeEnrollmentCode(fields.code), consentFile);
    console.info(`User ${uid} is enrolled in study ${enrollment.studyId}`);
    return {
      studyId: enrollment.studyId,
      participantId: enrollment.participantId,
      enrolledAtMillis: enrollment.enrolledAt.toMillis(),
    };
  } catch (error) {
    throw enrollmentError(error, uid);
  }
}

function authenticatedUid(req: CallableRequest<unknown>): string {
  if (!req.auth?.token) {
    throw new HttpsError("unauthenticated", "User must be authenticated");
  }
  return req.auth.uid;
}

function requestFields(data: unknown): Record<string, unknown> {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new HttpsError("invalid-argument", "The request must be an object.");
  }
  return data as Record<string, unknown>;
}

/** An enrollment failure as the participant sees it; anything unexpected is left for the callable to report. */
function enrollmentError(error: unknown, uid: string): unknown {
  if (error instanceof EnrollmentRejectedError) {
    // Logged so a participant whose code does not work can be helped without asking them for it.
    console.warn(`Rejected enrollment request of user ${uid}: ${error.rejection}`);
    return new HttpsError(REJECTION_CODES[error.rejection], error.message);
  }
  if (error instanceof EnrollmentStoreError) {
    console.error("Unable to check or record the enrollment:", error.cause);
    return new HttpsError("unavailable", error.message);
  }
  return error;
}
