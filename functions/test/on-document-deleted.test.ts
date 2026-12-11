//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {handleDocumentDeletion} from "../src/functions/on-document-deleted";

function recordingStores(failure?: Error) {
  const deletions: {studyId: string; name: string}[] = [];
  const contextStoreFor = (studyId: string) => ({
    delete: async (name: string) => {
      if (failure) {
        throw failure;
      }
      deletions.push({studyId, name});
    },
  });
  return {deletions, contextStoreFor};
}

describe("document deletion handler", () => {
  it("removes a deleted document's chunks from its study", async () => {
    const recorder = recordingStores();

    await handleDocumentDeletion("studies/spineAI/rag_files/handbook.pdf", recorder.contextStoreFor);

    assert.deepEqual(recorder.deletions, [
      {studyId: "spineAI", name: "studies/spineAI/rag_files/handbook.pdf"},
    ]);
  });

  it("leaves every study alone for an object outside a study's context folder", async () => {
    const recorder = recordingStores();

    for (const name of [
      "studies/anything/users/attacker/studies/spineAI/rag_files/injected.pdf",
      "studies/spineAI/reports/report.json",
      "scratch/notes.pdf",
    ]) {
      await handleDocumentDeletion(name, recorder.contextStoreFor);
    }

    assert.deepEqual(recorder.deletions, []);
  });

  it("surfaces a failure so the deletion is retried", async () => {
    const recorder = recordingStores(new Error("firestore unavailable"));

    await assert.rejects(
      handleDocumentDeletion("studies/spineAI/rag_files/handbook.pdf", recorder.contextStoreFor),
      /firestore unavailable/,
    );
  });
});
