//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {readFile} from "node:fs/promises";
import {resolve} from "node:path";
import {after, before, beforeEach, describe, it} from "node:test";
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";

const projectId = "demo-plainly";
const bucketUrl = `gs://${projectId}.firebasestorage.app`;
let testEnvironment: RulesTestEnvironment;

before(async () => {
  const [firestoreRules, storageRules] = await Promise.all([
    readFile(resolve("../firestore.rules"), "utf8"),
    readFile(resolve("../storage.rules"), "utf8"),
  ]);
  testEnvironment = await initializeTestEnvironment({
    projectId,
    firestore: {host: "127.0.0.1", port: 8080, rules: firestoreRules},
    storage: {host: "127.0.0.1", port: 9199, rules: storageRules},
  });
});

beforeEach(async () => {
  await Promise.all([
    testEnvironment.clearFirestore(),
    // Reset preserves rules and avoids the emulator SDK deletion endpoint's double decoding of %2F.
    fetch("http://127.0.0.1:9199/internal/reset", {method: "POST"}).then((response) => {
      if (!response.ok) {
        throw new Error(`Failed to reset Storage emulator: ${response.status}`);
      }
    }),
  ]);
});

after(async () => {
  await testEnvironment.cleanup();
});

describe("Firebase Security Rules", () => {
  it("allows study reports with the authenticated user's metadata", async () => {
    for (const {userId, filename} of [
      {userId: "owner", filename: "study_pid-participant-1_2026-09-08T14-30-22.123Z_a1b2c3d4.json"},
      {userId: "other-user", filename: "study_2026-09-08T14-30-22.123Z_a1b2c3d4.json"},
      {userId: "owner", filename: "study_pid-site%2Fparticipant-1_2026-09-08T14-30-22.123Z_a1b2c3d4.json"},
    ]) {
      const user = testEnvironment.authenticatedContext(userId);
      await assertSucceeds(
        user.storage(bucketUrl).ref(`studies/study/reports/${filename}`).putString(
          "{}",
          "raw",
          {contentType: "application/octet-stream", customMetadata: {userId}},
        ),
      );
    }
  });

  it("rejects reports with missing or mismatched user metadata", async () => {
    const owner = testEnvironment.authenticatedContext("owner");
    const path = "studies/study/reports/study_2026-09-08T14-30-22.123Z_a1b2c3d4.json";

    await assertFails(owner.storage(bucketUrl).ref(path).putString(
      "{}",
      "raw",
      {contentType: "application/octet-stream"},
    ));
    await assertFails(owner.storage(bucketUrl).ref(path).putString(
      "{}",
      "raw",
      {contentType: "application/octet-stream", customMetadata: {userId: "other-user"}},
    ));
    await assertFails(
      testEnvironment.authenticatedContext("other-user").storage(bucketUrl).ref(path).putString(
        "{}",
        "raw",
        {contentType: "application/octet-stream", customMetadata: {userId: "owner"}},
      ),
    );
  });

  it("rejects unauthenticated report uploads even with user metadata", async () => {
    await assertFails(
      testEnvironment.unauthenticatedContext().storage(bucketUrl)
        .ref("studies/study/reports/study_2026-09-08T14-30-22.123Z_a1b2c3d4.json").putString(
          "{}",
          "raw",
          {contentType: "application/octet-stream", customMetadata: {userId: "owner"}},
        ),
    );
  });

  it("limits the report rule to JSON files in the reports folder", async () => {
    const owner = testEnvironment.authenticatedContext("owner");
    for (const path of [
      "studies/study/reports/report.txt",
      "studies/study/report.json",
      "studies/study/rag_files/injected.json",
      "studies/study/rag_files/injected.txt",
      "studies/study/users/other-user/report.json",
    ]) {
      await assertFails(owner.storage(bucketUrl).ref(path).putString(
        "{}",
        "raw",
        {contentType: "application/octet-stream", customMetadata: {userId: "owner"}},
      ));
    }
  });

  it("prevents clients from reading, replacing, or deleting reports", async () => {
    const owner = testEnvironment.authenticatedContext("owner");
    const file = owner.storage(bucketUrl)
      .ref("studies/study/reports/study_2026-09-08T14-30-22.123Z_a1b2c3d4.json");
    const metadata = {contentType: "application/octet-stream", customMetadata: {userId: "owner"}};
    await assertSucceeds(file.putString("{}", "raw", metadata));

    await assertFails(file.getMetadata());
    await assertFails(file.putString("{\"replacement\":true}", "raw", metadata));
    await assertFails(file.updateMetadata({customMetadata: {userId: "other-user"}}));
    await assertFails(file.delete());
    await assertFails(owner.storage(bucketUrl).ref("studies/study").listAll());
  });

  it("keeps legacy uploads restricted to the authenticated user's study path", async () => {
    const owner = testEnvironment.authenticatedContext("owner");
    const otherUser = testEnvironment.authenticatedContext("other-user");
    const anonymous = testEnvironment.unauthenticatedContext();
    const path = "studies/study/users/owner/records/report.json";

    await assertSucceeds(
      owner.storage(bucketUrl).ref(path).putString(
        "allowed",
        "raw",
        {contentType: "application/octet-stream"},
      ),
    );
    await assertFails(
      otherUser.storage(bucketUrl).ref("studies/study/users/owner/another.json").putString("denied"),
    );
    await assertFails(
      anonymous.storage(bucketUrl).ref("studies/study/users/owner/anonymous.json").putString("denied"),
    );
    await assertFails(
      owner.storage(bucketUrl)
        .ref("studies/study/rag_files/injected.txt")
        .putString("denied"),
    );
  });

  it("prevents clients from reading, replacing, or deleting legacy files", async () => {
    const owner = testEnvironment.authenticatedContext("owner");
    const file = owner.storage(bucketUrl)
      .ref("studies/study/users/owner/report.json");
    await assertSucceeds(file.putString(
      "original",
      "raw",
      {contentType: "application/octet-stream"},
    ));

    await assertFails(file.getMetadata());
    await assertFails(file.putString("replacement"));
    await assertFails(file.delete());
  });

  it("prevents all client access to indexed Firestore documents", async () => {
    const authenticated = testEnvironment.authenticatedContext("owner")
      .firestore().doc("studies/study/embeddings/chunk");
    const anonymous = testEnvironment.unauthenticatedContext()
      .firestore().doc("studies/study/embeddings/chunk");

    await assertFails(authenticated.get());
    await assertFails(authenticated.set({text: "private context"}));
    await assertFails(anonymous.get());
  });
});

describe("Consent form uploads", () => {
  const path = "studies/study/consents/owner/consent-2026-12-11.pdf";
  const pdf = {contentType: "application/pdf"};

  it("accepts a participant's own signed consent form once and keeps it from clients", async () => {
    const file = testEnvironment.authenticatedContext("owner").storage(bucketUrl).ref(path);

    await assertSucceeds(file.putString("%PDF-1.7", "raw", pdf));

    await assertFails(file.putString("%PDF-1.7 replacement", "raw", pdf));
    await assertFails(file.getMetadata());
    await assertFails(file.getDownloadURL());
    await assertFails(file.delete());
    await assertFails(
      testEnvironment.authenticatedContext("owner").storage(bucketUrl).ref("studies/study/consents/owner").listAll(),
    );
  });

  it("refuses consent forms of other participants, other types, or too large a size", async () => {
    const owner = testEnvironment.authenticatedContext("owner").storage(bucketUrl);

    await assertFails(owner.ref("studies/study/consents/other-user/consent.pdf").putString("%PDF-1.7", "raw", pdf));
    await assertFails(
      testEnvironment.unauthenticatedContext().storage(bucketUrl).ref(path).putString("%PDF-1.7", "raw", pdf),
    );
    await assertFails(owner.ref("studies/study/consents/owner/consent.txt").putString("%PDF-1.7", "raw", pdf));
    await assertFails(owner.ref("studies/study/consents/owner/consent.PDF").putString("%PDF-1.7", "raw", pdf));
    await assertFails(owner.ref(path).putString("%PDF-1.7", "raw", {contentType: "application/octet-stream"}));
    await assertFails(owner.ref("studies/study/consents/owner/nested/consent.pdf").putString("%PDF-1.7", "raw", pdf));
    await assertFails(owner.ref(path).put(new Uint8Array(20 * 1024 * 1024), pdf));
    await assertSucceeds(owner.ref(path).put(new Uint8Array(20 * 1024 * 1024 - 1), pdf));
  });
});

describe("Study data rules", () => {
  const now = new Date("2026-12-11T12:00:00Z");
  const chat = {studyId: "study", createdAt: now, lastActivityAt: now};
  const message = {role: "user", content: "What does my lab result mean?", createdAt: now};
  const surveyResponse = {
    studyId: "study",
    surveyId: "weekly",
    occurrence: 2,
    startedAt: now,
    completedAt: now,
    answers: [{linkId: "q1", value: 3}],
  };

  async function seed(documents: Record<string, Record<string, unknown>>): Promise<void> {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      for (const [path, data] of Object.entries(documents)) {
        await context.firestore().doc(path).set(data);
      }
    });
  }

  function enrolled(studyId = "study"): Record<string, unknown> {
    return {
      enrollment: {
        studyId,
        participantId: "P001",
        enrollmentCode: "ABCD2345",
        enrolledAt: now,
        consentFile: null,
      },
    };
  }

  function firestore(uid?: string) {
    return uid ?
      testEnvironment.authenticatedContext(uid).firestore() :
      testEnvironment.unauthenticatedContext().firestore();
  }

  it("lets a participant read but never write their own user document", async () => {
    await seed({"users/owner": enrolled()});

    await assertSucceeds(firestore("owner").doc("users/owner").get());
    await assertFails(firestore("other-user").doc("users/owner").get());
    await assertFails(firestore().doc("users/owner").get());
    await assertFails(firestore("owner").collection("users").get());

    await assertFails(firestore("owner").doc("users/owner").set(enrolled("other-study")));
    await assertFails(firestore("owner").doc("users/owner").update({"enrollment.studyId": "other-study"}));
    await assertFails(firestore("owner").doc("users/owner").delete());
    await assertFails(firestore("new-user").doc("users/new-user").set(enrolled()));
  });

  it("lets only an enrolled participant create chats, and only in their study", async () => {
    await seed({"users/owner": enrolled(), "users/unenrolled": {}});
    const chats = firestore("owner").collection("users/owner/chats");

    await assertSucceeds(chats.doc("minimal").set(chat));
    await assertSucceeds(chats.doc("summarized").set({...chat, title: "Lab results", preview: "What does my…"}));
    await assertSucceeds(chats.doc("untitled").set({...chat, title: null, preview: null}));

    await assertFails(firestore("unenrolled").doc("users/unenrolled/chats/chat").set(chat));
    await assertFails(firestore("not-signed-up").doc("users/not-signed-up/chats/chat").set(chat));
    await assertFails(firestore("other-user").doc("users/owner/chats/intruder").set(chat));
    await assertFails(firestore().doc("users/owner/chats/anonymous").set(chat));
    for (const invalid of [
      {...chat, studyId: "other-study"},
      {...chat, unexpected: true},
      {studyId: "study", createdAt: now},
      {studyId: "study", lastActivityAt: now},
      {...chat, createdAt: "2026-12-11"},
      {...chat, lastActivityAt: 1},
      {...chat, title: "x".repeat(201)},
      {...chat, preview: "x".repeat(501)},
      {...chat, title: 1},
    ]) {
      await assertFails(chats.doc("invalid").set(invalid));
    }

    await assertSucceeds(chats.doc("minimal").get());
    await assertSucceeds(chats.get());
    await assertFails(firestore("other-user").doc("users/owner/chats/minimal").get());
  });

  it("lets a participant change only a chat's activity, title, and preview", async () => {
    await seed({"users/owner": enrolled(), "users/owner/chats/chat": chat});
    const document = firestore("owner").doc("users/owner/chats/chat");

    await assertSucceeds(document.update({lastActivityAt: new Date(), title: "Lab results", preview: "Thanks"}));
    await assertSucceeds(document.update({title: null}));

    await assertFails(document.update({studyId: "other-study"}));
    await assertFails(document.update({createdAt: new Date()}));
    await assertFails(document.update({unexpected: true}));
    await assertFails(document.update({lastActivityAt: "now"}));
    await assertFails(document.update({title: "x".repeat(201)}));
    await assertFails(document.update({preview: "x".repeat(501)}));
    await assertFails(document.delete());
    await assertFails(firestore("other-user").doc("users/owner/chats/chat").update({title: "Hijacked"}));
  });

  it("keeps chat messages create-only and well-formed", async () => {
    await seed({"users/owner": enrolled(), "users/owner/chats/chat": chat});
    const messages = firestore("owner").collection("users/owner/chats/chat/messages");

    await assertSucceeds(messages.doc("question").set(message));
    await assertSucceeds(messages.doc("answer").set({...message, role: "assistant", content: "x".repeat(100_000)}));

    await assertFails(firestore("owner").doc("users/owner/chats/missing/messages/message").set(message));
    await assertFails(firestore("other-user").doc("users/owner/chats/chat/messages/intruder").set(message));
    for (const invalid of [
      {...message, role: "system"},
      {...message, content: 1},
      {...message, content: "x".repeat(100_001)},
      {...message, createdAt: "now"},
      {...message, unexpected: true},
      {role: "user", content: "Hello"},
    ]) {
      await assertFails(messages.doc("invalid").set(invalid));
    }

    await assertFails(messages.doc("question").update({content: "Edited"}));
    await assertFails(messages.doc("question").set({...message, content: "Replaced"}));
    await assertFails(messages.doc("question").delete());
    await assertSucceeds(messages.doc("question").get());
    await assertSucceeds(messages.get());
    await assertFails(firestore("other-user").doc("users/owner/chats/chat/messages/question").get());
  });

  it("files survey responses under their survey and occurrence, once", async () => {
    await seed({"users/owner": enrolled(), "users/unenrolled": {}});
    const responses = firestore("owner").collection("users/owner/surveyResponses");

    await assertSucceeds(responses.doc("weekly-2").set(surveyResponse));
    await assertSucceeds(responses.doc("weekly-0").set({
      ...surveyResponse,
      occurrence: 0,
      answers: [],
      questionnaireResponse: "{\"resourceType\":\"QuestionnaireResponse\"}",
    }));

    await assertFails(responses.doc("weekly-3").set(surveyResponse));
    await assertFails(responses.doc("weekly").set(surveyResponse));
    await assertFails(responses.doc("daily-2").set(surveyResponse));
    await assertFails(responses.doc("weekly--1").set({...surveyResponse, occurrence: -1}));
    await assertFails(responses.doc("weekly-1.5").set({...surveyResponse, occurrence: 1.5}));
    await assertFails(responses.doc("weekly-2").set({...surveyResponse, occurrence: "2"}));
    for (const invalid of [
      {...surveyResponse, studyId: "other-study"},
      {...surveyResponse, answers: {q1: 3}},
      {...surveyResponse, startedAt: "yesterday"},
      {...surveyResponse, completedAt: 1},
      {...surveyResponse, questionnaireResponse: {resourceType: "QuestionnaireResponse"}},
      {...surveyResponse, questionnaireResponse: null},
      {...surveyResponse, unexpected: true},
      {studyId: "study", surveyId: "weekly", occurrence: 2, startedAt: now, answers: []},
    ]) {
      await assertFails(responses.doc("weekly-2").set(invalid));
    }
    await assertFails(firestore("unenrolled").doc("users/unenrolled/surveyResponses/weekly-2").set(surveyResponse));
    await assertFails(firestore("other-user").doc("users/owner/surveyResponses/weekly-1").set({
      ...surveyResponse,
      occurrence: 1,
    }));

    await assertFails(responses.doc("weekly-2").update({answers: []}));
    await assertFails(responses.doc("weekly-2").set(surveyResponse));
    await assertFails(responses.doc("weekly-2").delete());
    await assertSucceeds(responses.doc("weekly-2").get());
    await assertFails(firestore("other-user").doc("users/owner/surveyResponses/weekly-2").get());
  });

  it("lets a participant see which of their chats are flagged, and nothing about the flags", async () => {
    await seed({
      "users/owner": enrolled(),
      "users/owner/flaggedChats/chat": {studyId: "study", categories: ["self_harm"], lastFlaggedAt: now},
      "studies/study/safetyFlags/flag": {uid: "owner", chatId: "chat", category: "self_harm", reason: "Because."},
    });
    const owner = firestore("owner");

    await assertSucceeds(owner.doc("users/owner/flaggedChats/chat").get());
    await assertSucceeds(owner.collection("users/owner/flaggedChats").where("studyId", "==", "study").get());
    await assertFails(firestore("other-user").doc("users/owner/flaggedChats/chat").get());
    await assertFails(firestore().doc("users/owner/flaggedChats/chat").get());

    await assertFails(owner.doc("users/owner/flaggedChats/chat").delete());
    await assertFails(owner.doc("users/owner/flaggedChats/chat").update({categories: []}));
    await assertFails(owner.doc("users/owner/flaggedChats/new").set({studyId: "study", categories: []}));

    await assertFails(owner.doc("studies/study/safetyFlags/flag").get());
    await assertFails(owner.collection("studies/study/safetyFlags").where("uid", "==", "owner").get());
    await assertFails(owner.doc("studies/study/safetyFlags/flag").delete());
    await assertFails(owner.doc("studies/study/safetyFlags/new").set({uid: "owner"}));
  });

  it("keeps enrollment codes and the functions' own records from clients", async () => {
    await seed({
      "enrollmentCodes/ABCD2345": {studyId: "study", maxUses: 1, useCount: 0},
      "_responseOwnership/digest": {uid: "owner", studyId: "study"},
      "_realtimeSessions/owner": {sessions: []},
    });

    for (const client of [firestore("owner"), firestore()]) {
      await assertFails(client.doc("enrollmentCodes/ABCD2345").get());
      await assertFails(client.collection("enrollmentCodes").get());
      await assertFails(client.doc("enrollmentCodes/ABCD2345").update({useCount: 0}));
      await assertFails(client.doc("enrollmentCodes/NEWCODE1").set({studyId: "study"}));
      await assertFails(client.doc("_responseOwnership/digest").get());
      await assertFails(client.doc("_realtimeSessions/owner").get());
      await assertFails(client.doc("users/owner/other/document").set({}));
    }
  });
});
