//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {after, before, describe, it} from "node:test";
import {
  initializeTestEnvironment,
  RulesTestEnvironment,
} from "@firebase/rules-unit-testing";

const projectId = "demo-plainly";
const bucketUrl = `gs://${projectId}.firebasestorage.app`;
let testEnvironment: RulesTestEnvironment;

before(async () => {
  testEnvironment = await initializeTestEnvironment({
    projectId,
    firestore: {host: "127.0.0.1", port: 8080},
    storage: {host: "127.0.0.1", port: 9199},
  });
  await Promise.all([
    testEnvironment.clearFirestore(),
    testEnvironment.clearStorage(),
  ]);
});

after(async () => {
  await testEnvironment.cleanup();
});

describe("document deletion trigger", () => {
  it("removes only the deleted document's indexed chunks", async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const objectName = "studies/study/rag_files/context.txt";
      const embeddings = context.firestore()
        .collection("studies/study/embeddings");
      await Promise.all([
        embeddings.doc("target-1").set({file: objectName, text: "first"}),
        embeddings.doc("target-2").set({file: objectName, text: "second"}),
        embeddings.doc("other").set({file: "other.txt", text: "keep"}),
      ]);
      const file = context.storage(bucketUrl).ref(objectName);
      await file.putString(
        "ignored",
        "raw",
        {contentType: "application/octet-stream"},
      );

      await file.delete();

      await waitFor(async () => (await embeddings
        .where("file", "==", objectName).get()).empty);
      assert.equal((await embeddings.doc("other").get()).exists, true);
    });
  });

  it("ignores a context folder nested in a participant's upload folder", async () => {
    await testEnvironment.withSecurityRulesDisabled(async (context) => {
      const nestedName = "studies/anything/users/attacker/studies/study/rag_files/nested.txt";
      const realName = "studies/study/rag_files/real.txt";
      const embeddings = context.firestore()
        .collection("studies/study/embeddings");
      await Promise.all([
        embeddings.doc("nested").set({file: nestedName, text: "keep"}),
        embeddings.doc("real").set({file: realName, text: "remove"}),
      ]);
      const metadata = {contentType: "application/octet-stream"};
      const nested = context.storage(bucketUrl).ref(nestedName);
      const real = context.storage(bucketUrl).ref(realName);
      await nested.putString("ignored", "raw", metadata);
      await real.putString("ignored", "raw", metadata);

      await nested.delete();
      await real.delete();

      // The emulator handles deletions concurrently, so the nested object's event may still be running once
      // the real document's chunks are gone: keep checking for a while before trusting that it was ignored.
      await waitFor(async () => !(await embeddings.doc("real").get()).exists);
      await holdsFor(async () => (await embeddings.doc("nested").get()).exists);
    });
  });
});

async function holdsFor(
  condition: () => Promise<boolean>,
  durationMilliseconds = 2_000,
): Promise<void> {
  const deadline = Date.now() + durationMilliseconds;
  while (Date.now() < deadline) {
    assert.ok(await condition(), "The condition stopped holding");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function waitFor(
  condition: () => Promise<boolean>,
  timeoutMilliseconds = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Timed out waiting for the storage trigger");
}
