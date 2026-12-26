//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {join} from "node:path";
import {toFile} from "qrcode";

/**
 * What the QR code of an enrollment code holds: the study and the code, under the short keys that Plainly-iOS's
 * `StudyQRCodePayload` reads. Printed QR codes outlive the app versions that read them, so this must not change.
 */
export function enrollmentQRCodePayload(studyId: string, code: string): string {
  return JSON.stringify({s: studyId, c: code});
}

/** The image's file name, e.g. `SPINE-001_ABCD2345.png`; the code in it keeps the images of two participants apart. */
export function enrollmentQRCodeFileName(code: string, participantId: string | undefined): string {
  const label = participantId?.replace(/[^\p{L}\p{N}._-]/gu, "-");
  return label ? `${label}_${code}.png` : `${code}.png`;
}

/** Saves the QR code of an enrollment code as a PNG image in the directory. */
export async function writeEnrollmentQRCode(
  directory: string,
  {studyId, code, participantId}: {studyId: string; code: string; participantId?: string},
): Promise<string> {
  const path = join(directory, enrollmentQRCodeFileName(code, participantId));
  await toFile(path, enrollmentQRCodePayload(studyId, code), {errorCorrectionLevel: "Q", width: 1024});
  return path;
}
