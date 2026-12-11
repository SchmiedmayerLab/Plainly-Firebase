//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {Firestore, Timestamp} from "firebase-admin/firestore";
import {CallableRequest, HttpsError} from "firebase-functions/https";
import {
  EnrollmentHandlerServices,
  handleEnrollInStudyRequest,
  handleLookupEnrollmentCodeRequest,
} from "../src/functions/enrollment";
import {EnrollmentStore} from "../src/services/enrollment/enrollment-store";

const NOW = Timestamp.fromMillis(1_800_000_000_000);
const EARLIER = Timestamp.fromMillis(1_700_000_000_000);
const CONSENT = "studies/study-1/consents/user-1/consent-2026.pdf";

describe("lookupEnrollmentCode handler", () => {
  it("rejects an unauthenticated request", async () => {
    const {services} = setup();

    await assert.rejects(
      handleLookupEnrollmentCodeRequest(request({code: "ABCD2345"}, null), services),
      httpsError("unauthenticated"),
    );
  });

  it("rejects a request without a well-formed code", async () => {
    const {services} = setup();

    for (const data of ["ABCD2345", null, [], {}, {code: 1234}, {code: "abc"}, {code: "ABCD_2345"}]) {
      await assert.rejects(handleLookupEnrollmentCodeRequest(request(data), services), httpsError("invalid-argument"));
    }
  });

  it("tells which study an open code is for without using it up", async () => {
    const {services, documents} = setup({
      "enrollmentCodes/ABCD2345": {studyId: "study-1", participantId: "P001", maxUses: 1, useCount: 0},
      "enrollmentCodes/WXYZ6789": {studyId: "study-2", expiresAt: Timestamp.fromMillis(NOW.toMillis() + 1)},
    });

    assert.deepEqual(
      await handleLookupEnrollmentCodeRequest(request({code: " abcd-2345 "}), services),
      {studyId: "study-1", participantId: "P001", alreadyEnrolled: false},
    );
    assert.deepEqual(
      await handleLookupEnrollmentCodeRequest(request({code: "wxyz6789"}), services),
      {studyId: "study-2", participantId: null, alreadyEnrolled: false},
    );
    assert.equal(documents.get("enrollmentCodes/ABCD2345")?.useCount, 0);
    assert.equal(documents.has("users/user-1"), false);
  });

  it("rejects a missing or disabled code as not valid", async () => {
    const {services} = setup({
      "enrollmentCodes/DISABLED": {studyId: "study-1", disabled: true},
      "enrollmentCodes/MALFORMED": {studyId: "study-1", maxUses: "1"},
    });

    for (const code of ["MISSING1", "DISABLED", "MALFORMED"]) {
      await assert.rejects(
        handleLookupEnrollmentCodeRequest(request({code}), services),
        httpsError("not-found", "This enrollment code is not valid."),
      );
    }
  });

  it("rejects an expired code", async () => {
    const {services} = setup({"enrollmentCodes/ABCD2345": {studyId: "study-1", expiresAt: NOW}});

    await assert.rejects(
      handleLookupEnrollmentCodeRequest(request({code: "ABCD2345"}), services),
      httpsError("failed-precondition", "This enrollment code has expired."),
    );
  });

  it("rejects a used-up code", async () => {
    const {services} = setup({"enrollmentCodes/ABCD2345": {studyId: "study-1", maxUses: 2, useCount: 2}});

    await assert.rejects(
      handleLookupEnrollmentCodeRequest(request({code: "ABCD2345"}), services),
      httpsError("resource-exhausted", "This enrollment code has already been used."),
    );
  });

  it("lets a participant who enrolled with the code look it up again however the code changed", async () => {
    for (const code of [
      {studyId: "study-1", participantId: "P001", maxUses: 1, useCount: 1, expiresAt: EARLIER},
      {studyId: "study-1", disabled: true},
      undefined,
    ]) {
      const {services} = setup({
        ...(code && {"enrollmentCodes/ABCD2345": code}),
        "users/user-1": {enrollment: enrollment()},
      });

      assert.deepEqual(
        await handleLookupEnrollmentCodeRequest(request({code: "abcd-2345"}), services),
        {studyId: "study-1", participantId: "P001", alreadyEnrolled: true},
      );
    }
  });

  it("checks a code the participant did not enroll with like any other", async () => {
    const {services} = setup({
      "enrollmentCodes/WXYZ6789": {studyId: "study-1", maxUses: 1, useCount: 1},
      "users/user-1": {enrollment: enrollment()},
    });

    await assert.rejects(
      handleLookupEnrollmentCodeRequest(request({code: "WXYZ6789"}), services),
      httpsError("resource-exhausted"),
    );
  });

  it("reports storage failures as unavailable", async () => {
    const {services} = setup({}, {failReads: true});

    await assert.rejects(
      handleLookupEnrollmentCodeRequest(request({code: "ABCD2345"}), services),
      httpsError("unavailable"),
    );
  });
});

describe("enrollInStudy handler", () => {
  it("rejects an unauthenticated request", async () => {
    const {services} = setup();

    await assert.rejects(
      handleEnrollInStudyRequest(request({code: "ABCD2345"}, null), services),
      httpsError("unauthenticated"),
    );
  });

  it("rejects a malformed request before reading anything", async () => {
    const {services} = setup({}, {failReads: true});

    for (const data of [
      "ABCD2345",
      {code: "abc"},
      {code: "ABCD2345", consentFile: 7},
      {code: "ABCD2345", consentFile: {}},
    ]) {
      await assert.rejects(handleEnrollInStudyRequest(request(data), services), httpsError("invalid-argument"));
    }
  });

  it("enrolls the participant, records the consent form, and uses up one use", async () => {
    const {services, documents, checked} = setup(
      {
        "enrollmentCodes/ABCD2345": {studyId: "study-1", participantId: "P001", maxUses: 1},
        "users/user-1": {createdBy: "test"},
      },
      {consentFiles: [CONSENT]},
    );

    const response = await handleEnrollInStudyRequest(
      request({code: "abcd-2345", consentFile: CONSENT}),
      services,
    );

    assert.deepEqual(response, {studyId: "study-1", participantId: "P001", enrolledAtMillis: NOW.toMillis()});
    assert.deepEqual(checked, [CONSENT]);
    assert.deepEqual(documents.get("enrollmentCodes/ABCD2345"), {
      studyId: "study-1",
      participantId: "P001",
      maxUses: 1,
      useCount: 1,
    });
    assert.deepEqual(documents.get("users/user-1"), {
      createdBy: "test",
      enrollment: {
        studyId: "study-1",
        participantId: "P001",
        enrollmentCode: "ABCD2345",
        enrolledAt: NOW,
        consentFile: CONSENT,
      },
    });
  });

  it("requires a consent form to enroll for the first time", async () => {
    for (const data of [{code: "ABCD2345"}, {code: "ABCD2345", consentFile: null}]) {
      const {services, documents} = setup({"enrollmentCodes/ABCD2345": {studyId: "study-1", useCount: 0}});

      await assert.rejects(
        handleEnrollInStudyRequest(request(data), services),
        httpsError("failed-precondition", "The signed consent form has not been uploaded."),
      );
      assert.equal(documents.get("enrollmentCodes/ABCD2345")?.useCount, 0);
      assert.equal(documents.has("users/user-1"), false);
    }
  });

  it("enrolls without a consent form and without a participant label for consent outside the app", async () => {
    for (const data of [{code: "ABCD2345"}, {code: "ABCD2345", consentFile: null}]) {
      const {services, documents, checked} = setup({
        "enrollmentCodes/ABCD2345": {studyId: "study-1", consentOutsideApp: true},
      });

      assert.deepEqual(
        await handleEnrollInStudyRequest(request(data), services),
        {studyId: "study-1", participantId: null, enrolledAtMillis: NOW.toMillis()},
      );
      assert.deepEqual(checked, []);
      assert.equal(documents.get("enrollmentCodes/ABCD2345")?.useCount, 1);
      assert.deepEqual(documents.get("users/user-1"), {
        enrollment: {
          studyId: "study-1",
          participantId: null,
          enrollmentCode: "ABCD2345",
          enrolledAt: NOW,
          consentFile: null,
        },
      });
    }
  });

  it("uses up one use per participant until none are left", async () => {
    const {services, documents} = setup({
      "enrollmentCodes/ABCD2345": {studyId: "study-1", maxUses: 2, useCount: 0, consentOutsideApp: true},
    });

    await handleEnrollInStudyRequest(request({code: "ABCD2345"}, auth("user-1")), services);
    await handleEnrollInStudyRequest(request({code: "ABCD2345"}, auth("user-2")), services);
    await assert.rejects(
      handleEnrollInStudyRequest(request({code: "ABCD2345"}, auth("user-3")), services),
      httpsError("resource-exhausted", "This enrollment code has already been used."),
    );

    assert.equal(documents.get("enrollmentCodes/ABCD2345")?.useCount, 2);
    assert.equal(documents.has("users/user-3"), false);
  });

  it("returns the existing enrollment in the same study unchanged", async () => {
    const consentFiles = [
      CONSENT,
      "studies/study-1/consents/user-1/second.pdf",
    ];
    const {services, documents} = setup(
      {
        "enrollmentCodes/ABCD2345": {studyId: "study-1", participantId: "P001", maxUses: 1, useCount: 1},
        "enrollmentCodes/WXYZ6789": {studyId: "study-1", participantId: "P002", maxUses: 1, useCount: 0},
        "users/user-1": {enrollment: enrollment({consentFile: CONSENT})},
      },
      {consentFiles},
    );

    for (const data of [
      {code: "ABCD2345"},
      {code: "ABCD2345", consentFile: "studies/study-1/consents/user-1/second.pdf"},
      {code: "WXYZ6789", consentFile: "studies/study-1/consents/user-1/second.pdf"},
    ]) {
      assert.deepEqual(
        await handleEnrollInStudyRequest(request(data), services),
        {studyId: "study-1", participantId: "P001", enrolledAtMillis: EARLIER.toMillis()},
      );
    }
    assert.deepEqual(documents.get("users/user-1"), {enrollment: enrollment({consentFile: CONSENT})});
    assert.equal(documents.get("enrollmentCodes/ABCD2345")?.useCount, 1);
    assert.equal(documents.get("enrollmentCodes/WXYZ6789")?.useCount, 0);
  });

  it("returns the existing enrollment for the code it was made with even once the code is gone", async () => {
    const {services} = setup({"users/user-1": {enrollment: enrollment()}});

    assert.deepEqual(
      await handleEnrollInStudyRequest(request({code: "ABCD2345"}), services),
      {studyId: "study-1", participantId: "P001", enrolledAtMillis: EARLIER.toMillis()},
    );
  });

  it("refuses to enroll a participant in a second study", async () => {
    const {services, documents} = setup({
      "enrollmentCodes/WXYZ6789": {studyId: "study-2"},
      "users/user-1": {enrollment: enrollment()},
    });

    await assert.rejects(
      handleEnrollInStudyRequest(request({code: "WXYZ6789"}), services),
      httpsError("failed-precondition", "This account is already enrolled in another study."),
    );
    assert.deepEqual(documents.get("users/user-1"), {enrollment: enrollment()});
    assert.equal(documents.get("enrollmentCodes/WXYZ6789")?.useCount, undefined);
  });

  it("checks the code like a lookup does", async () => {
    const {services, documents} = setup({
      "enrollmentCodes/DISABLED": {studyId: "study-1", disabled: true},
      "enrollmentCodes/EXPIRED1": {studyId: "study-1", expiresAt: EARLIER},
    });

    await assert.rejects(handleEnrollInStudyRequest(request({code: "MISSING1"}), services), httpsError("not-found"));
    await assert.rejects(handleEnrollInStudyRequest(request({code: "DISABLED"}), services), httpsError("not-found"));
    await assert.rejects(
      handleEnrollInStudyRequest(request({code: "EXPIRED1"}), services),
      httpsError("failed-precondition", "This enrollment code has expired."),
    );
    assert.equal(documents.has("users/user-1"), false);
  });

  it("refuses a consent form outside the participant's consent folder of the study", async () => {
    const {services, documents, checked} = setup(
      {"enrollmentCodes/ABCD2345": {studyId: "study-1"}},
      {consentFiles: ["studies/study-2/consents/user-1/consent.pdf"]},
    );

    for (const consentFile of [
      "",
      "consent.pdf",
      "studies/study-2/consents/user-1/consent.pdf",
      "studies/study-1/consents/user-2/consent.pdf",
      "studies/study-1/users/user-1/consent.pdf",
      "studies/study-1/consents/user-1/consent.json",
      "studies/study-1/consents/user-1/consent.PDF",
      "/studies/study-1/consents/user-1/consent.pdf",
    ]) {
      await assert.rejects(
        handleEnrollInStudyRequest(request({code: "ABCD2345", consentFile}), services),
        httpsError("invalid-argument"),
      );
    }
    assert.deepEqual(checked, []);
    assert.equal(documents.has("users/user-1"), false);
    assert.equal(documents.get("enrollmentCodes/ABCD2345")?.useCount, undefined);
  });

  it("refuses a consent form that was not uploaded", async () => {
    const {services, documents, checked} = setup({"enrollmentCodes/ABCD2345": {studyId: "study-1"}});

    await assert.rejects(
      handleEnrollInStudyRequest(request({code: "ABCD2345", consentFile: CONSENT}), services),
      httpsError("failed-precondition", "The signed consent form has not been uploaded."),
    );
    assert.deepEqual(checked, [CONSENT]);
    assert.equal(documents.has("users/user-1"), false);
    assert.equal(documents.get("enrollmentCodes/ABCD2345")?.useCount, undefined);
  });

  it("checks the code before the consent form", async () => {
    const {services, checked} = setup({}, {consentFiles: [CONSENT]});

    await assert.rejects(
      handleEnrollInStudyRequest(request({code: "ABCD2345", consentFile: CONSENT}), services),
      httpsError("not-found"),
    );
    assert.deepEqual(checked, []);
  });

  it("refuses a consent form for a study the code no longer enrolls in", async () => {
    const fake = setup({"enrollmentCodes/ABCD2345": {studyId: "study-1"}});
    const store = new EnrollmentStore(fake.firestore, async () => {
      // A researcher moves the code to another study while the form is being checked.
      fake.documents.set("enrollmentCodes/ABCD2345", {studyId: "study-2"});
      return true;
    }, () => NOW);

    await assert.rejects(
      handleEnrollInStudyRequest(request({code: "ABCD2345", consentFile: CONSENT}), {enrollments: store}),
      httpsError("invalid-argument"),
    );
    assert.equal(fake.documents.has("users/user-1"), false);
  });

  it("reports storage failures as unavailable", async () => {
    await assert.rejects(
      handleEnrollInStudyRequest(request({code: "ABCD2345"}), setup({}, {failTransactions: true}).services),
      httpsError("unavailable"),
    );

    const {firestore} = setup({"enrollmentCodes/ABCD2345": {studyId: "study-1"}});
    const offline = new EnrollmentStore(firestore, () => Promise.reject(new Error("offline")), () => NOW);
    await assert.rejects(
      handleEnrollInStudyRequest(request({code: "ABCD2345", consentFile: CONSENT}), {enrollments: offline}),
      httpsError("unavailable"),
    );
  });

  it("does not paper over an enrollment it cannot read", async () => {
    const {services} = setup({
      "enrollmentCodes/ABCD2345": {studyId: "study-1"},
      "users/user-1": {enrollment: {studyId: "study-1"}},
    });

    await assert.rejects(handleEnrollInStudyRequest(request({code: "ABCD2345"}), services), httpsError("unavailable"));
    await assert.rejects(
      handleLookupEnrollmentCodeRequest(request({code: "ABCD2345"}), services),
      httpsError("unavailable"),
    );
  });

  it("leaves unexpected failures to the callable", async () => {
    const services: EnrollmentHandlerServices = {
      enrollments: {
        lookup: () => Promise.reject(new Error("odd")),
        enroll: () => Promise.reject(new Error("odd")),
      },
    };

    for (const handler of [handleLookupEnrollmentCodeRequest, handleEnrollInStudyRequest]) {
      await assert.rejects(
        handler(request({code: "ABCD2345"}), services),
        (error: unknown) => !(error instanceof HttpsError) && error instanceof Error && error.message === "odd",
      );
    }
  });
});

interface Auth {
  uid: string;
  token: object;
}

function auth(uid: string): Auth {
  return {uid, token: {}};
}

function request(data: unknown, requestAuth: Auth | null = auth("user-1")): CallableRequest<unknown> {
  return {auth: requestAuth ?? undefined, data, rawRequest: {}} as unknown as CallableRequest<unknown>;
}

function enrollment(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    studyId: "study-1",
    participantId: "P001",
    enrollmentCode: "ABCD2345",
    enrolledAt: EARLIER,
    consentFile: null,
    ...overrides,
  };
}

interface SetupOptions {
  consentFiles?: string[];
  failReads?: boolean;
  failTransactions?: boolean;
}

type Document = Record<string, unknown>;

interface Setup {
  firestore: Firestore;
  documents: Map<string, Document>;
  checked: string[];
  services: EnrollmentHandlerServices;
}

/** A store over an in-memory Firestore whose transactions apply their writes only once they succeed. */
function setup(initial: Record<string, Document> = {}, options: SetupOptions = {}): Setup {
  const documents = new Map<string, Document>(Object.entries(initial));
  const snapshot = async (path: string) => {
    if (options.failReads) throw new Error("offline");
    const data = documents.get(path);
    return {exists: data !== undefined, data: () => data};
  };
  const firestore = {
    collection: (collection: string) => ({
      doc: (id: string) => {
        const path = `${collection}/${id}`;
        return {path, get: () => snapshot(path)};
      },
    }),
    runTransaction: async (operation: (transaction: unknown) => Promise<unknown>) => {
      if (options.failTransactions) throw new Error("aborted");
      const writes: (() => void)[] = [];
      const result = await operation({
        get: (document: {path: string}) => snapshot(document.path),
        set: (document: {path: string}, value: Document, setOptions?: {merge?: boolean}) => {
          writes.push(() => documents.set(
            document.path,
            setOptions?.merge ? {...documents.get(document.path), ...value} : value,
          ));
        },
        update: (document: {path: string}, value: Document) => {
          writes.push(() => {
            const existing = documents.get(document.path);
            assert.ok(existing, `Cannot update missing document ${document.path}`);
            documents.set(document.path, {...existing, ...value});
          });
        },
      });
      writes.forEach((write) => write());
      return result;
    },
  } as unknown as Firestore;

  const checked: string[] = [];
  const consentFiles = new Set(options.consentFiles ?? []);
  const store = new EnrollmentStore(firestore, async (path) => {
    checked.push(path);
    return consentFiles.has(path);
  }, () => NOW);
  return {firestore, documents, checked, services: {enrollments: store}};
}

function httpsError(code: string, message?: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof HttpsError && error.code === code &&
    (message === undefined || error.message === message);
}
