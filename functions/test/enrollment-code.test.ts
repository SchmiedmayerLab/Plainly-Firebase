//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {Timestamp} from "firebase-admin/firestore";
import {
  EnrollmentRejectedError,
  issuedEnrollmentCode,
  normalizeEnrollmentCode,
  usableEnrollmentCode,
} from "../src/services/enrollment/enrollment-code";

describe("normalizeEnrollmentCode", () => {
  it("drops surrounding space, grouping, and case", () => {
    assert.equal(normalizeEnrollmentCode("abcd-2345"), "ABCD2345");
    assert.equal(normalizeEnrollmentCode("  AbCd 2345 \n"), "ABCD2345");
    assert.equal(normalizeEnrollmentCode("ab\tcd--23 45"), "ABCD2345");
    assert.equal(normalizeEnrollmentCode("ABCD2345"), "ABCD2345");
  });

  it("accepts codes of 4 to 32 letters and digits", () => {
    assert.equal(normalizeEnrollmentCode("a1b2"), "A1B2");
    assert.equal(normalizeEnrollmentCode("x".repeat(32)), "X".repeat(32));
  });

  it("rejects anything that cannot be a code", () => {
    for (const code of [
      "",
      "   ",
      "----",
      "abc",
      "ab-c",
      "x".repeat(33),
      "ABCD_2345",
      "ABCD.2345",
      "ABCD/2345",
      "ÄBCD2345",
      1234,
      null,
      undefined,
      {code: "ABCD2345"},
    ]) {
      assert.throws(
        () => normalizeEnrollmentCode(code),
        (error: unknown) => error instanceof EnrollmentRejectedError && error.rejection === "malformedCode",
        `Expected ${JSON.stringify(code)} to be rejected`,
      );
    }
  });
});

describe("issuedEnrollmentCode", () => {
  it("fills in the defaults of a minimal code", () => {
    assert.deepEqual(issuedEnrollmentCode({studyId: "study-1"}), {
      studyId: "study-1",
      participantId: null,
      useCount: 0,
      disabled: false,
    });
  });

  it("reads every field and treats null optional fields as absent", () => {
    const expiresAt = Timestamp.fromMillis(2_000);
    assert.deepEqual(
      issuedEnrollmentCode({
        studyId: "study-1",
        participantId: "P001",
        maxUses: 3,
        useCount: 1,
        expiresAt,
        disabled: true,
        consentOutsideApp: true,
        createdAt: Timestamp.fromMillis(1_000),
      }),
      {
        studyId: "study-1",
        participantId: "P001",
        maxUses: 3,
        useCount: 1,
        expiresAt,
        disabled: true,
        consentOutsideApp: true,
      },
    );
    assert.deepEqual(
      issuedEnrollmentCode({
        studyId: "study-1",
        participantId: null,
        maxUses: null,
        useCount: null,
        expiresAt: null,
        disabled: null,
        consentOutsideApp: null,
      }),
      {studyId: "study-1", participantId: null, useCount: 0, disabled: false},
    );
  });

  it("fails closed on a document it cannot honor", () => {
    for (const data of [
      undefined,
      null,
      [],
      {},
      {studyId: ""},
      {studyId: 7},
      {studyId: "study-1", participantId: 1},
      {studyId: "study-1", maxUses: "1"},
      {studyId: "study-1", maxUses: -1},
      {studyId: "study-1", maxUses: 1.5},
      {studyId: "study-1", useCount: "0"},
      {studyId: "study-1", expiresAt: "2026-01-01"},
      {studyId: "study-1", expiresAt: 1_000},
      {studyId: "study-1", disabled: "true"},
      {studyId: "study-1", consentOutsideApp: "true"},
    ]) {
      assert.equal(issuedEnrollmentCode(data), undefined, `Expected ${JSON.stringify(data)} to be refused`);
    }
  });
});

describe("usableEnrollmentCode", () => {
  const now = Timestamp.fromMillis(10_000);

  it("returns a code that is still open", () => {
    const code = {
      studyId: "study-1",
      participantId: null,
      maxUses: 2,
      useCount: 1,
      expiresAt: Timestamp.fromMillis(10_001),
      disabled: false,
    };
    assert.equal(usableEnrollmentCode(code, now), code);
  });

  it("says why a code is not open", () => {
    const open = {studyId: "study-1", participantId: null, useCount: 0, disabled: false};
    for (const [code, rejection] of [
      [undefined, "unknownCode"],
      [{...open, disabled: true}, "unknownCode"],
      [{...open, expiresAt: Timestamp.fromMillis(10_000)}, "expiredCode"],
      [{...open, maxUses: 1, useCount: 1}, "exhaustedCode"],
      [{...open, maxUses: 0}, "exhaustedCode"],
    ] as const) {
      assert.throws(
        () => usableEnrollmentCode(code, now),
        (error: unknown) => error instanceof EnrollmentRejectedError && error.rejection === rejection,
      );
    }
  });
});
