//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {Firestore, getFirestore, Timestamp} from "firebase-admin/firestore";
import {getStorage} from "firebase-admin/storage";
import {STORAGE_BUCKET} from "../../env";
import {
  EnrollmentRejectedError,
  IssuedEnrollmentCode,
  issuedEnrollmentCode,
  usableEnrollmentCode,
} from "./enrollment-code";

const CODES = "enrollmentCodes";
const USERS = "users";

/** A participant's enrollment, the `enrollment` map of `users/{uid}`, which only this backend writes. */
export interface StudyEnrollment {
  studyId: string;
  participantId: string | null;
  /** The normalized code the participant enrolled with. */
  enrollmentCode: string;
  enrolledAt: Timestamp;
  /** The Storage object path of the signed consent form, for a study that collects one in the app. */
  consentFile: string | null;
}

/** What a code enrolls in, as a participant sees it before consenting. */
export interface EnrollmentCodeLookup {
  studyId: string;
  participantId: string | null;
  /** Set when the participant already enrolled with this very code, which then needs no remaining use. */
  alreadyEnrolled: boolean;
}

/** Raised when an enrollment cannot be durably checked or recorded. */
export class EnrollmentStoreError extends Error {
  constructor(cause: unknown) {
    super("The enrollment could not be completed. Please try again.", {cause});
    this.name = "EnrollmentStoreError";
  }
}

/**
 * Whether an object exists in the study bucket, the one the app uploads consent forms to.
 *
 * Named like the storage triggers name it: the Admin SDK's unnamed default bucket is the legacy `appspot.com` one in
 * the emulator, where the app writes to `<project>.firebasestorage.app`.
 */
export async function existsInStudyBucket(path: string): Promise<boolean> {
  const [exists] = await getStorage().bucket(STORAGE_BUCKET).file(path).exists();
  return exists;
}

/** Where a participant enrolling with a code ends up: in the enrollment they have, or in the code's study. */
type Resolution =
  | {kind: "enrolled"; studyId: string; enrollment: StudyEnrollment}
  | {kind: "eligible"; studyId: string; code: IssuedEnrollmentCode};

/** Checks enrollment codes and enrolls participants with them, using up one use of a code per participant. */
export class EnrollmentStore {
  constructor(
    private readonly firestore: Firestore = getFirestore(),
    private readonly consentFileExists: (path: string) => Promise<boolean> = existsInStudyBucket,
    private readonly now: () => Timestamp = () => Timestamp.now(),
  ) {}

  /** Tells which study a code enrolls in, without using it up. */
  async lookup(uid: string, code: string): Promise<EnrollmentCodeLookup> {
    return this.guard(async () => {
      const [codeSnapshot, userSnapshot] = await Promise.all([this.code(code).get(), this.user(uid).get()]);
      const enrollment = studyEnrollment(userSnapshot.data());
      // A participant who reinstalls the app enters their code again, which may have expired or been used up since.
      if (enrollment?.enrollmentCode === code) {
        return {studyId: enrollment.studyId, participantId: enrollment.participantId, alreadyEnrolled: true};
      }
      const issued = usableEnrollmentCode(this.issuedCode(code, codeSnapshot.data()), this.now());
      return {studyId: issued.studyId, participantId: issued.participantId, alreadyEnrolled: false};
    });
  }

  /**
   * Enrolls the participant in the code's study and uses up one use of the code, or returns the enrollment the
   * participant already has in that study unchanged.
   *
   * A consent form is checked before anything is written: it has to be a PDF in the participant's own consent folder
   * of the study, and it has to have been uploaded. A first enrollment needs one, unless the code was issued for a
   * study that collects consent outside the app.
   */
  async enroll(uid: string, code: string, consentFile: string | null): Promise<StudyEnrollment> {
    const codeReference = this.code(code);
    const userReference = this.user(uid);
    const enrolledAt = this.now();
    return this.guard(async () => {
      if (consentFile !== null) {
        // The form is filed under the study the code enrolls in, which only the stored documents tell.
        const [codeSnapshot, userSnapshot] = await Promise.all([codeReference.get(), userReference.get()]);
        const {studyId} = this.resolve(code, codeSnapshot.data(), userSnapshot.data(), enrolledAt);
        assertConsentFilePath(consentFile, studyId, uid);
        if (!(await this.consentFileExists(consentFile))) {
          throw new EnrollmentRejectedError("missingConsentFile");
        }
      }

      return this.firestore.runTransaction(async (transaction) => {
        const codeSnapshot = await transaction.get(codeReference);
        const userSnapshot = await transaction.get(userReference);
        const resolution = this.resolve(code, codeSnapshot.data(), userSnapshot.data(), enrolledAt);
        if (resolution.kind === "enrolled") {
          return resolution.enrollment;
        }
        if (consentFile === null && resolution.code.consentOutsideApp !== true) {
          throw new EnrollmentRejectedError("missingConsentFile");
        }
        if (consentFile !== null) {
          // The code could have moved to another study since the form was checked against it.
          assertConsentFilePath(consentFile, resolution.studyId, uid);
        }
        const enrollment: StudyEnrollment = {
          studyId: resolution.code.studyId,
          participantId: resolution.code.participantId,
          enrollmentCode: code,
          enrolledAt,
          consentFile,
        };
        transaction.update(codeReference, {useCount: resolution.code.useCount + 1});
        transaction.set(userReference, {enrollment}, {merge: true});
        return enrollment;
      });
    });
  }

  private resolve(code: string, codeData: unknown, userData: unknown, now: Timestamp): Resolution {
    const enrollment = studyEnrollment(userData);
    const issued = this.issuedCode(code, codeData);
    if (enrollment) {
      // Enrolling again, as after a reinstall, keeps the enrollment as it is and uses nothing up.
      if (enrollment.enrollmentCode === code || enrollment.studyId === issued?.studyId) {
        return {kind: "enrolled", studyId: enrollment.studyId, enrollment};
      }
      if (issued) {
        throw new EnrollmentRejectedError("otherStudy");
      }
    }
    const usable = usableEnrollmentCode(issued, now);
    return {kind: "eligible", studyId: usable.studyId, code: usable};
  }

  private issuedCode(code: string, data: unknown): IssuedEnrollmentCode | undefined {
    const issued = issuedEnrollmentCode(data);
    if (data !== undefined && !issued) {
      console.error(`Enrollment code document ${CODES}/${code} is malformed and cannot be used.`);
    }
    return issued;
  }

  private async guard<T>(operation: () => Promise<T>): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      if (error instanceof EnrollmentRejectedError) throw error;
      throw new EnrollmentStoreError(error);
    }
  }

  private code(code: string) {
    return this.firestore.collection(CODES).doc(code);
  }

  private user(uid: string) {
    return this.firestore.collection(USERS).doc(uid);
  }
}

/** Throws unless the consent form is a PDF in the participant's own consent folder of the study. */
function assertConsentFilePath(path: string, studyId: string, uid: string): void {
  if (!path.startsWith(`studies/${studyId}/consents/${uid}/`) || !path.endsWith(".pdf")) {
    throw new EnrollmentRejectedError("malformedConsentFile");
  }
}

/** Reads the enrollment of a user document, or `undefined` for a participant who has not enrolled yet. */
function studyEnrollment(data: unknown): StudyEnrollment | undefined {
  const enrollment = isRecord(data) ? data.enrollment : undefined;
  if (enrollment == null) return undefined;
  if (
    isRecord(enrollment) &&
    typeof enrollment.studyId === "string" &&
    (enrollment.participantId === null || typeof enrollment.participantId === "string") &&
    typeof enrollment.enrollmentCode === "string" &&
    enrollment.enrolledAt instanceof Timestamp &&
    (enrollment.consentFile === null || typeof enrollment.consentFile === "string")
  ) {
    return {
      studyId: enrollment.studyId,
      participantId: enrollment.participantId,
      enrollmentCode: enrollment.enrollmentCode,
      enrolledAt: enrollment.enrolledAt,
      consentFile: enrollment.consentFile,
    };
  }
  // Only this backend writes enrollments, so one it cannot read is a fault to look into, not one to paper over.
  throw new Error("The stored enrollment is malformed.");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
