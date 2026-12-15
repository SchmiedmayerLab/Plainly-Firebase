//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {randomInt} from "node:crypto";
import {mkdir} from "node:fs/promises";
import {parseArgs} from "node:util";
import {initializeApp} from "firebase-admin/app";
import {FieldValue, Firestore, getFirestore, Timestamp} from "firebase-admin/firestore";
import {STUDY_ID_PATTERN} from "../src/functions/callable-request";
import {NORMALIZED_ENROLLMENT_CODE_PATTERN} from "../src/services/enrollment/enrollment-code";
import {writeEnrollmentQRCode} from "./enrollment-qr-code";

/** Letters and digits without the 0, O, 1, and I a participant could mistake for one another. */
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_COUNT = 10_000;
/** How often a code is drawn again when the one drawn is already taken. */
const MAX_ATTEMPTS = 5;
/** gRPC's ALREADY_EXISTS, which `create()` fails with for a document that exists. */
const ALREADY_EXISTS = 6;

const USAGE = `Usage: npx tsx scripts/create-enrollment-codes.ts --project <id> --study <id> --count <n>
         [--participant-prefix <prefix>] [--start-index <n>] [--max-uses <n>] [--expires <ISO date>] [--length <n>]
         [--consent-outside-app] [--qr-codes <directory>]

Creates <count> enrollment codes for the study and prints them as CSV (code,participantId) to stdout.

  --project             Firebase project to write to; with FIRESTORE_EMULATOR_HOST set, the emulator's project.
  --study               Study the codes enroll participants in.
  --count               How many codes to create, at most ${MAX_COUNT}.
  --participant-prefix  Labels each code's participant as the prefix and a zero-padded index, e.g. SPINE-001.
  --start-index         First index of those labels, to continue an earlier batch (default 1).
  --max-uses            How many participants may enroll with each code (default 1).
  --expires             When the codes stop working, e.g. 2027-06-30 or 2027-06-30T23:59:59-07:00.
  --length              Characters per code, 4 to 32 (default 8).
  --consent-outside-app For a study that collects consent outside the app: lets participants enroll without
                        uploading a signed consent form.
  --qr-codes            Also saves each code as a QR code image (PNG) in this directory, for participants to scan in
                        Plainly instead of typing the code.`;

interface Options {
  project: string;
  studyId: string;
  count: number;
  participantPrefix?: string;
  startIndex: number;
  maxUses: number;
  expiresAt?: Timestamp;
  length: number;
  consentOutsideApp: boolean;
  qrCodeDirectory?: string;
}

interface EnrollmentCodeDocument {
  studyId: string;
  participantId?: string;
  maxUses: number;
  useCount: number;
  expiresAt?: Timestamp;
  consentOutsideApp?: true;
  createdAt: FieldValue;
}

function fail(message: string): never {
  console.error(`${message}\n\n${USAGE}`);
  process.exit(1);
}

function integer(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  const parsed = /^\d+$/.test(value) ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    fail(`--${name} must be a whole number from ${min} to ${max}.`);
  }
  return parsed;
}

function parseOptions(): Options {
  let values;
  try {
    ({values} = parseArgs({
      options: {
        "project": {type: "string"},
        "study": {type: "string"},
        "count": {type: "string"},
        "participant-prefix": {type: "string"},
        "start-index": {type: "string"},
        "max-uses": {type: "string"},
        "expires": {type: "string"},
        "consent-outside-app": {type: "boolean"},
        "length": {type: "string"},
        "qr-codes": {type: "string"},
        "help": {type: "boolean", short: "h"},
      },
      strict: true,
      allowPositionals: false,
    }));
  } catch (error) {
    fail(error instanceof Error ? error.message : String(error));
  }
  if (values.help) {
    console.log(USAGE);
    process.exit(0);
  }
  if (!values.project) fail("--project is required.");
  if (!values.study || !STUDY_ID_PATTERN.test(values.study)) {
    fail("--study is required and may only contain letters, digits, '.', '_', and '-'.");
  }
  if (values.count === undefined) fail("--count is required.");
  if (values["qr-codes"] === "") fail("--qr-codes must name a directory.");

  let expiresAt: Timestamp | undefined;
  if (values.expires !== undefined) {
    const millis = Date.parse(values.expires);
    if (Number.isNaN(millis)) fail("--expires must be an ISO 8601 date, e.g. 2027-06-30.");
    if (millis <= Date.now()) fail("--expires must lie in the future.");
    expiresAt = Timestamp.fromMillis(millis);
  }

  const length = integer("length", values.length, 8, 1, 64);
  // The codes have to be ones the enrollment callables accept.
  if (!NORMALIZED_ENROLLMENT_CODE_PATTERN.test(ALPHABET[0].repeat(length))) {
    fail("--length must be from 4 to 32.");
  }

  return {
    project: values.project,
    studyId: values.study,
    count: integer("count", values.count, 0, 1, MAX_COUNT),
    participantPrefix: values["participant-prefix"],
    startIndex: integer("start-index", values["start-index"], 1, 0, Number.MAX_SAFE_INTEGER),
    maxUses: integer("max-uses", values["max-uses"], 1, 1, Number.MAX_SAFE_INTEGER),
    expiresAt,
    length,
    consentOutsideApp: values["consent-outside-app"] === true,
    qrCodeDirectory: values["qr-codes"],
  };
}

function randomCode(length: number): string {
  return Array.from({length}, () => ALPHABET[randomInt(ALPHABET.length)]).join("");
}

/** Stores a fresh code, drawing another one when it is taken: an existing code is never overwritten. */
async function createCode(firestore: Firestore, length: number, document: EnrollmentCodeDocument): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    const code = randomCode(length);
    try {
      await firestore.collection("enrollmentCodes").doc(code).create(document);
      return code;
    } catch (error) {
      if ((error as {code?: unknown}).code !== ALREADY_EXISTS || attempt >= MAX_ATTEMPTS) {
        throw error;
      }
    }
  }
}

function csvCell(value: string | undefined): string {
  if (value === undefined) return "";
  return /[",\n\r]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

async function main() {
  const options = parseOptions();
  // Before the first code is stored, so a directory that cannot be created leaves none without its image.
  if (options.qrCodeDirectory !== undefined) {
    await mkdir(options.qrCodeDirectory, {recursive: true});
  }
  const firestore = getFirestore(initializeApp({projectId: options.project}));
  const emulator = process.env.FIRESTORE_EMULATOR_HOST;
  console.error(
    `Creating ${options.count} enrollment code(s) for study ${options.studyId} in ` +
    (emulator ? `the Firestore emulator at ${emulator}` : `project ${options.project}`) + ".",
  );

  const lastIndex = options.startIndex + options.count - 1;
  const width = Math.max(3, String(lastIndex).length);
  process.stdout.write("code,participantId\n");
  for (let index = options.startIndex; index <= lastIndex; index += 1) {
    const participantId = options.participantPrefix === undefined ?
      undefined :
      `${options.participantPrefix}${String(index).padStart(width, "0")}`;
    const code = await createCode(firestore, options.length, {
      studyId: options.studyId,
      ...(participantId !== undefined && {participantId}),
      maxUses: options.maxUses,
      useCount: 0,
      ...(options.expiresAt && {expiresAt: options.expiresAt}),
      ...(options.consentOutsideApp && {consentOutsideApp: true}),
      createdAt: FieldValue.serverTimestamp(),
    });
    // Printed as each code is stored, so the codes of a batch that fails partway are not lost.
    process.stdout.write(`${code},${csvCell(participantId)}\n`);
    if (options.qrCodeDirectory !== undefined) {
      await writeEnrollmentQRCode(options.qrCodeDirectory, {studyId: options.studyId, code, participantId});
    }
  }
  if (options.qrCodeDirectory !== undefined) {
    console.error(`Saved ${options.count} QR code(s) in ${options.qrCodeDirectory}.`);
  }
}

main().catch((error: unknown) => {
  console.error("Failed to create enrollment codes:", error instanceof Error ? error.message : error);
  process.exit(1);
});
