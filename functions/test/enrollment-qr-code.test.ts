//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {mkdtemp, readFile, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {describe, it} from "node:test";
import {
  enrollmentQRCodeFileName,
  enrollmentQRCodePayload,
  writeEnrollmentQRCode,
} from "../scripts/enrollment-qr-code";

describe("enrollment QR codes", () => {
  it("hold the study and the code the way Plainly-iOS reads them", () => {
    assert.equal(
      enrollmentQRCodePayload("edu.stanford.plainly.longitudinalDemo", "ABCD2345"),
      '{"s":"edu.stanford.plainly.longitudinalDemo","c":"ABCD2345"}',
    );
  });

  it("are named after the participant and the code, without leaving the directory", () => {
    assert.equal(enrollmentQRCodeFileName("ABCD2345", "SPINE-001"), "SPINE-001_ABCD2345.png");
    assert.equal(enrollmentQRCodeFileName("ABCD2345", undefined), "ABCD2345.png");
    assert.equal(enrollmentQRCodeFileName("ABCD2345", "../Site A/001"), "..-Site-A-001_ABCD2345.png");
  });

  it("are saved as PNG images", async () => {
    const directory = await mkdtemp(join(tmpdir(), "enrollment-qr-codes-"));
    try {
      const path = await writeEnrollmentQRCode(directory, {
        studyId: "edu.stanford.plainly.longitudinalDemo",
        code: "ABCD2345",
        participantId: "SPINE-001",
      });
      assert.equal(basename(path), "SPINE-001_ABCD2345.png");
      const image = await readFile(path);
      assert.deepEqual([...image.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
    } finally {
      await rm(directory, {recursive: true});
    }
  });
});
