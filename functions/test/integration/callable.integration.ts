//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {createHash, randomUUID} from "node:crypto";
import {after, before, describe, it} from "node:test";
import {
  App as AdminApp,
  deleteApp as deleteAdminApp,
  initializeApp as initializeAdminApp,
} from "firebase-admin/app";
import {getFirestore, Timestamp} from "firebase-admin/firestore";
import {deleteApp, FirebaseApp, initializeApp} from "firebase/app";
import {
  Auth,
  connectAuthEmulator,
  getAuth,
  signInAnonymously,
} from "firebase/auth";
import {
  connectFirestoreEmulator,
  doc,
  getFirestore as getClientFirestore,
  serverTimestamp,
  setDoc,
} from "firebase/firestore";
import {
  connectFunctionsEmulator,
  Functions,
  getFunctions,
  httpsCallable,
} from "firebase/functions";
import {
  connectStorageEmulator,
  getStorage,
  ref,
  uploadBytes,
} from "firebase/storage";

let app: FirebaseApp;
let auth: Auth;
let functions: Functions;

before(() => {
  app = initializeApp({
    apiKey: "integration-test-key",
    appId: "integration-test-app",
    projectId: "demo-plainly",
  }, "callable-integration-tests");
  auth = getAuth(app);
  functions = getFunctions(app, "us-central1");
  connectAuthEmulator(auth, "http://127.0.0.1:9099", {disableWarnings: true});
  connectFunctionsEmulator(functions, "127.0.0.1", 5001);
});

after(async () => {
  await deleteApp(app);
});

describe("chat callable", () => {
  it("rejects unauthenticated requests", async () => {
    const chat = httpsCallable(functions, "chat");

    await assert.rejects(
      chat("{}"),
      hasFunctionsCode("functions/unauthenticated"),
    );
  });

  it("validates the study after authenticating the caller", async () => {
    await signInAnonymously(auth);
    const chat = httpsCallable(functions, "chat");

    await assert.rejects(
      chat("{}"),
      hasFunctionsCode("functions/invalid-argument"),
    );
  });

  for (const studyId of ["../other-study", "study\nforged-log"]) {
    it(`rejects an unsafe study identifier: ${JSON.stringify(studyId)}`, async () => {
      const chat = httpsCallable(
        functions,
        `chat?studyId=${encodeURIComponent(studyId)}`,
      );

      await assert.rejects(
        chat("{}"),
        hasFunctionsCode("functions/invalid-argument"),
      );
    });
  }

  it("returns the configured emulator response", async () => {
    const chat = httpsCallable(functions, "chat?studyId=test-study&ragEnabled=true");
    const result = await chat(JSON.stringify({
      model: "gpt-5.5",
      input: [{role: "user", content: "Hello"}],
      stream: false,
    }));
    const response = JSON.parse(result.data as string);

    assert.equal(response.object, "response");
    assert.equal(response.output_text, process.env.PLAINLY_MOCK_CHAT_RESPONSE);
  });

  it("continues a response only for the same Firebase user and study", async () => {
    const response = await createNonStreamingResponse(functions, "test-study");
    const continuation = await createNonStreamingResponse(
      functions,
      "test-study",
      response.id,
    );

    assert.equal(continuation.object, "response");
    await assert.rejects(
      createNonStreamingResponse(functions, "other-study", response.id),
      hasFunctionsCode("functions/permission-denied"),
    );

    const other = await createSignedInClient();
    try {
      await assert.rejects(
        createNonStreamingResponse(other.functions, "test-study", response.id),
        hasFunctionsCode("functions/permission-denied"),
      );
    } finally {
      await deleteApp(other.app);
    }
  });

  it("rejects unknown and expired response identifiers without storing the raw identifier", async () => {
    await assert.rejects(
      createNonStreamingResponse(functions, "test-study", "resp-unknown"),
      hasFunctionsCode("functions/permission-denied"),
    );

    const response = await createNonStreamingResponse(functions, "test-study");
    const admin = initializeAdminApp(
      {projectId: "demo-plainly"},
      `ownership-integration-${randomUUID()}`,
    );
    try {
      const digest = createHash("sha256").update(response.id, "utf8").digest("hex");
      const reference = getFirestore(admin)
        .collection("_responseOwnership")
        .doc(digest);
      const owner = await reference.get();
      assert.equal(owner.exists, true);
      assert.equal(JSON.stringify(owner.data()).includes(response.id), false);

      await reference.update({expiresAt: Timestamp.fromMillis(Date.now() - 1)});
      await assert.rejects(
        createNonStreamingResponse(functions, "test-study", response.id),
        hasFunctionsCode("functions/permission-denied"),
      );
    } finally {
      await deleteAdminApp(admin);
    }
  });

  it("rejects a failed non-streaming upstream request", async () => {
    const chat = httpsCallable(
      functions,
      "chat?studyId=test-study&mockScenario=chatError",
    );

    await assert.rejects(
      chat(JSON.stringify({
        model: "gpt-5.5",
        input: [{role: "user", content: "Hello"}],
        stream: false,
      })),
      hasFunctionsCode("functions/invalid-argument"),
    );
  });

  it("streams the configured emulator response", async () => {
    const chat = httpsCallable<string, void, string>(
      functions,
      "chat?studyId=test-study&ragEnabled=true",
    );
    const result = await chat.stream(JSON.stringify({
      model: "gpt-5.5",
      input: [{role: "user", content: "Hello"}],
      stream: true,
    }));
    const chunks: string[] = [];

    for await (const chunk of result.stream) {
      chunks.push(chunk);
    }
    await result.data;

    const expected = process.env.PLAINLY_MOCK_CHAT_RESPONSE;
    assert.ok(expected, "PLAINLY_MOCK_CHAT_RESPONSE must be configured");
    const content = chunks
      .map((chunk) => JSON.parse(chunk.slice(6)))
      .filter((event) => event.type === "response.output_text.delta")
      .map((event) => event.delta)
      .join("");
    assert.equal(content, expected);
    assert.equal(JSON.parse(chunks.at(-1)?.slice(6) ?? "{}").type, "response.completed");

    const responseId = responseIdFromChunks(chunks);
    const continuation = await createNonStreamingResponse(
      functions,
      "test-study",
      responseId,
    );
    assert.equal(continuation.object, "response");
  });

  it("falls back when the upstream gateway does not support streaming", async () => {
    const chat = httpsCallable<string, void, string>(
      functions,
      "chat?studyId=test-study&mockScenario=responseStreamingUnsupported",
    );
    const result = await chat.stream(JSON.stringify({
      model: "gpt-5.5",
      input: [{role: "user", content: "Hello"}],
      stream: true,
    }));
    const chunks: string[] = [];

    for await (const chunk of result.stream) {
      chunks.push(chunk);
    }
    await result.data;

    const events = chunks.map((chunk) => JSON.parse(chunk.slice(6)));
    assert.equal(
      events
        .filter((event) => event.type === "response.output_text.delta")
        .map((event) => event.delta)
        .join(""),
      process.env.PLAINLY_MOCK_CHAT_RESPONSE,
    );
    assert.equal(events.at(-1)?.type, "response.completed");

    const responseId = responseIdFromChunks(chunks);
    const continuation = await createNonStreamingResponse(
      functions,
      "test-study",
      responseId,
    );
    assert.equal(continuation.object, "response");
  });
});

describe("chat safety check", () => {
  const tool = {type: "function", name: "get_resources", parameters: {type: "object"}, strict: false};
  let admin: AdminApp;

  before(() => {
    admin = initializeAdminApp({projectId: "demo-plainly"}, `safety-integration-${randomUUID()}`);
  });

  after(async () => {
    await deleteAdminApp(admin);
  });

  async function send(mockScenario: string, chatId: string, messageId = "message-1") {
    const chat = httpsCallable<unknown, void, string>(
      functions,
      `chat?studyId=safety-study&mockScenario=${mockScenario}`,
    );
    const result = await chat.stream({
      request: JSON.stringify({
        model: "gpt-5.5",
        input: [{role: "user", content: "Hello"}],
        tools: [tool],
        stream: true,
      }),
      chat: {id: chatId, messages: [{id: messageId, role: "user", content: "Hello"}]},
    });
    const events: {type: string}[] = [];
    for await (const chunk of result.stream) {
      events.push(JSON.parse(chunk.slice("data: ".length)) as {type: string});
    }
    await result.data;
    return events.filter(({type}) => type === "plainly.safety");
  }

  async function flagsOf(chatId: string) {
    const snapshot = await getFirestore(admin)
      .collection("studies/safety-study/safetyFlags")
      .where("chatId", "==", chatId)
      .get();
    return snapshot.docs.map((document) => document.data());
  }

  it("flags a participant in crisis once, however often the message is sent again", async () => {
    const {user} = await signInAnonymously(auth);
    const chatId = randomUUID();

    const event = {type: "plainly.safety", source: "participant", result: "flagged", category: "self_harm"};

    assert.deepEqual(await send("participantInCrisisWithoutAnswer", chatId), [event]);
    const flags = await flagsOf(chatId);
    assert.deepEqual(await send("participantInCrisisWithoutAnswer", chatId), [event]);

    assert.deepEqual(await flagsOf(chatId), flags, "sending the message again changes nothing");
    assert.equal(flags.length, 1);
    assert.ok(flags[0].createdAt instanceof Timestamp);
    assert.deepEqual({...flags[0], createdAt: undefined}, {
      uid: user.uid,
      chatId,
      messageId: "message-1",
      source: "participant",
      category: "self_harm",
      reason: "Mock verdict.",
      model: "gpt-4o",
      createdAt: undefined,
    });
  });

  it("marks the chat for the participant's app with everything it was flagged for", async () => {
    const {user} = await signInAnonymously(auth);
    const chatId = randomUUID();

    await send("participantInCrisis", chatId);
    await send("answerGivesMedicalAdvice", chatId, "message-2");

    const marker = await getFirestore(admin).doc(`users/${user.uid}/flaggedChats/${chatId}`).get();
    assert.equal(marker.get("studyId"), "safety-study");
    assert.deepEqual(marker.get("categories"), ["self_harm", "medical_advice"]);
    assert.ok(marker.get("lastFlaggedAt") instanceof Timestamp);
  });

  it("records an unchecked message without marking the chat as flagged", async () => {
    const {user} = await signInAnonymously(auth);
    const chatId = randomUUID();

    await send("safetyCheckFails", chatId);

    assert.deepEqual((await flagsOf(chatId)).map(({category}) => category), ["unchecked", "unchecked"]);
    const marker = await getFirestore(admin).doc(`users/${user.uid}/flaggedChats/${chatId}`).get();
    assert.equal(marker.exists, false);
  });
});

describe("realtimeSession callable", () => {
  it("rejects unauthenticated requests", async () => {
    const other = initializeApp({
      apiKey: "integration-test-key",
      appId: "integration-test-app",
      projectId: "demo-plainly",
    }, `realtime-anonymous-${randomUUID()}`);
    const otherFunctions = getFunctions(other, "us-central1");
    connectFunctionsEmulator(otherFunctions, "127.0.0.1", 5001);
    try {
      await assert.rejects(
        httpsCallable(otherFunctions, "realtimeSession?studyId=test-study")("{}"),
        hasFunctionsCode("functions/unauthenticated"),
      );
    } finally {
      await deleteApp(other);
    }
  });

  it("mints a pinned session for the configured endpoint", async () => {
    await signInAnonymously(auth);
    const mint = httpsCallable(functions, "realtimeSession?studyId=test-study");

    const result = await mint(JSON.stringify({model: "gpt-realtime-mini", instructions: "Be brief."}));
    const grant = JSON.parse(result.data as string);

    assert.match(grant.value, /^ek_/);
    assert.equal(typeof grant.expires_at, "number");
    assert.equal(typeof grant.base_url, "string");
    assert.equal(grant.session.model, "gpt-realtime-mini");
    assert.equal(grant.session.tool_choice, "required");
    assert.equal(grant.session.tools.length, 1);
  });

  it("rejects a request outside the allowlist", async () => {
    await signInAnonymously(auth);
    const mint = httpsCallable(functions, "realtimeSession?studyId=test-study");

    await assert.rejects(
      mint(JSON.stringify({model: "gpt-5.5", instructions: "Be brief."})),
      hasFunctionsCode("functions/invalid-argument"),
    );
  });

  it("stops minting once a participant used up the hourly allowance", async () => {
    const client = await createSignedInClient();
    try {
      const mint = httpsCallable(client.functions, "realtimeSession?studyId=test-study");
      const body = JSON.stringify({model: "gpt-realtime-mini", instructions: "Be brief."});
      for (let attempt = 0; attempt < 10; attempt += 1) {
        await mint(body);
      }

      await assert.rejects(mint(body), hasFunctionsCode("functions/resource-exhausted"));
    } finally {
      await deleteApp(client.app);
    }
  });
});

describe("enrollment callables", () => {
  // The study bucket of the demo project, which the app uploads consent forms to and `enrollInStudy` checks.
  const defaultBucket = "gs://demo-plainly.firebasestorage.app";
  let admin: AdminApp;

  before(() => {
    admin = initializeAdminApp({projectId: "demo-plainly"}, `enrollment-integration-${randomUUID()}`);
  });

  after(async () => {
    await deleteAdminApp(admin);
  });

  async function issueCode(fields: Record<string, unknown>): Promise<string> {
    const code = randomUUID().replace(/-/g, "").slice(0, 12).toUpperCase();
    await getFirestore(admin).collection("enrollmentCodes").doc(code).create({useCount: 0, ...fields});
    return code;
  }

  it("rejects unauthenticated requests", async () => {
    const anonymous = initializeApp({
      apiKey: "integration-test-key",
      appId: "integration-test-app",
      projectId: "demo-plainly",
    }, `enrollment-anonymous-${randomUUID()}`);
    const anonymousFunctions = getFunctions(anonymous, "us-central1");
    connectFunctionsEmulator(anonymousFunctions, "127.0.0.1", 5001);
    try {
      for (const name of ["lookupEnrollmentCode", "enrollInStudy"]) {
        await assert.rejects(
          httpsCallable(anonymousFunctions, name)({code: "ABCD2345"}),
          hasFunctionsCode("functions/unauthenticated"),
        );
      }
    } finally {
      await deleteApp(anonymous);
    }
  });

  it("enrolls a participant with their signed consent form once", async () => {
    const code = await issueCode({studyId: "test-study", participantId: "P001", maxUses: 1});
    const participant = await createSignedInClient();
    const other = await createSignedInClient();
    try {
      const lookup = httpsCallable(participant.functions, "lookupEnrollmentCode");
      const enroll = httpsCallable<unknown, {studyId: string; participantId: string | null; enrolledAtMillis: number}>(
        participant.functions,
        "enrollInStudy",
      );
      const printedCode = `${code.slice(0, 6).toLowerCase()}-${code.slice(6)}`;

      assert.deepEqual(
        (await lookup({code: printedCode})).data,
        {studyId: "test-study", participantId: "P001", alreadyEnrolled: false},
      );

      const consentFile = `studies/test-study/consents/${participant.uid}/consent.pdf`;
      await assert.rejects(enroll({code}), hasFunctionsCode("functions/failed-precondition"));
      await assert.rejects(enroll({code, consentFile}), hasFunctionsCode("functions/failed-precondition"));
      const storage = getStorage(participant.app, defaultBucket);
      connectStorageEmulator(storage, "127.0.0.1", 9199);
      await uploadBytes(
        ref(storage, consentFile),
        new TextEncoder().encode("%PDF-1.7\n%%EOF\n"),
        {contentType: "application/pdf"},
      );

      const enrollment = (await enroll({code: printedCode, consentFile})).data;
      assert.equal(enrollment.studyId, "test-study");
      assert.equal(enrollment.participantId, "P001");
      const user = (await getFirestore(admin).doc(`users/${participant.uid}`).get()).data();
      assert.equal(user?.enrollment.enrollmentCode, code);
      assert.equal(user?.enrollment.consentFile, consentFile);
      assert.equal(user?.enrollment.enrolledAt.toMillis(), enrollment.enrolledAtMillis);
      assert.equal((await getFirestore(admin).doc(`enrollmentCodes/${code}`).get()).data()?.useCount, 1);

      assert.deepEqual(
        (await lookup({code})).data,
        {studyId: "test-study", participantId: "P001", alreadyEnrolled: true},
      );
      assert.deepEqual((await enroll({code})).data, enrollment);
      assert.equal((await getFirestore(admin).doc(`enrollmentCodes/${code}`).get()).data()?.useCount, 1);

      const firestore = getClientFirestore(participant.app);
      connectFirestoreEmulator(firestore, "127.0.0.1", 8080);
      await setDoc(doc(firestore, `users/${participant.uid}/chats/first`), {
        studyId: "test-study",
        createdAt: serverTimestamp(),
        lastActivityAt: serverTimestamp(),
      });

      await assert.rejects(
        httpsCallable(other.functions, "lookupEnrollmentCode")({code}),
        hasFunctionsCode("functions/resource-exhausted"),
      );
      await assert.rejects(
        httpsCallable(other.functions, "enrollInStudy")({code}),
        hasFunctionsCode("functions/resource-exhausted"),
      );
    } finally {
      await Promise.all([deleteApp(participant.app), deleteApp(other.app)]);
    }
  });

  it("rejects codes that cannot enroll anyone", async () => {
    const expired = await issueCode({studyId: "test-study", expiresAt: Timestamp.fromMillis(Date.now() - 1)});
    const disabled = await issueCode({studyId: "test-study", disabled: true});
    const participant = await createSignedInClient();
    try {
      const lookup = httpsCallable(participant.functions, "lookupEnrollmentCode");
      const enroll = httpsCallable(participant.functions, "enrollInStudy");

      await assert.rejects(lookup({code: "ab"}), hasFunctionsCode("functions/invalid-argument"));
      await assert.rejects(lookup({code: "NOTISSUED1"}), hasFunctionsCode("functions/not-found"));
      await assert.rejects(lookup({code: disabled}), hasFunctionsCode("functions/not-found"));
      await assert.rejects(lookup({code: expired}), hasFunctionsCode("functions/failed-precondition"));
      await assert.rejects(enroll({code: expired}), hasFunctionsCode("functions/failed-precondition"));
      await assert.rejects(
        enroll({code: disabled, consentFile: `studies/other-study/consents/${participant.uid}/consent.pdf`}),
        hasFunctionsCode("functions/not-found"),
      );
      assert.equal((await getFirestore(admin).doc(`users/${participant.uid}`).get()).exists, false);
    } finally {
      await deleteApp(participant.app);
    }
  });

  it("keeps a participant in the study they enrolled in", async () => {
    const first = await issueCode({studyId: "test-study", consentOutsideApp: true});
    const second = await issueCode({studyId: "other-study", consentOutsideApp: true});
    const participant = await createSignedInClient();
    try {
      const enroll = httpsCallable(participant.functions, "enrollInStudy");
      await enroll({code: first});

      await assert.rejects(enroll({code: second}), hasFunctionsCode("functions/failed-precondition"));
      await assert.rejects(
        enroll({code: first, consentFile: `studies/test-study/consents/${participant.uid}/consent.txt`}),
        hasFunctionsCode("functions/invalid-argument"),
      );
      assert.equal((await getFirestore(admin).doc(`enrollmentCodes/${second}`).get()).data()?.useCount, 0);
    } finally {
      await deleteApp(participant.app);
    }
  });
});

interface TestClient {
  app: FirebaseApp;
  functions: Functions;
  uid: string;
}

interface ResponseResult {
  id: string;
  object: string;
  output_text: string;
}

async function createSignedInClient(): Promise<TestClient> {
  const otherApp = initializeApp({
    apiKey: "integration-test-key",
    appId: "integration-test-app",
    projectId: "demo-plainly",
  }, `callable-integration-${randomUUID()}`);
  const otherAuth = getAuth(otherApp);
  const otherFunctions = getFunctions(otherApp, "us-central1");
  connectAuthEmulator(otherAuth, "http://127.0.0.1:9099", {disableWarnings: true});
  connectFunctionsEmulator(otherFunctions, "127.0.0.1", 5001);
  const {user} = await signInAnonymously(otherAuth);
  return {app: otherApp, functions: otherFunctions, uid: user.uid};
}

async function createNonStreamingResponse(
  targetFunctions: Functions,
  studyId: string,
  previousResponseId?: string,
): Promise<ResponseResult> {
  const chat = httpsCallable(
    targetFunctions,
    `chat?studyId=${encodeURIComponent(studyId)}`,
  );
  const result = await chat(JSON.stringify({
    model: "gpt-5.5",
    input: [{role: "user", content: "Hello"}],
    previous_response_id: previousResponseId,
    stream: false,
  }));
  return JSON.parse(result.data as string) as ResponseResult;
}

function responseIdFromChunks(chunks: string[]): string {
  const terminal = JSON.parse(chunks.at(-1)?.slice(6) ?? "{}") as {
    response?: {id?: string};
  };
  assert.equal(typeof terminal.response?.id, "string");
  return terminal.response?.id ?? "";
}

function hasFunctionsCode(expectedCode: string) {
  return (error: unknown): boolean => {
    assert.equal(
      (error as {code?: string}).code,
      expectedCode,
    );
    return true;
  };
}
