//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import type {Firestore} from "firebase-admin/firestore";
import {FirestoreContextStore} from "../src/services/context/firestore-context-store";

function firestoreStub(documents: Record<string, unknown>[], queries: unknown[]) {
  return {
    collection: (collection: string) => ({
      findNearest: (query: object) => {
        queries.push({collection, ...query});
        return {get: async () => ({docs: documents.map((data) => ({get: (field: string) => data[field]}))})};
      },
    }),
  } as unknown as Firestore;
}

describe("FirestoreContextStore", () => {
  it("searches the study's embeddings with the embedding of the query", async () => {
    const queries: unknown[] = [];
    const embedded: string[] = [];
    const store = new FirestoreContextStore("study", {
      embed: async (text) => {
        embedded.push(text);
        return [0.1, 0.2];
      },
    }, firestoreStub([], queries));

    assert.deepEqual(await store.retrieve("How do I sleep better?", 10), []);
    assert.deepEqual(embedded, ["How do I sleep better?"]);
    assert.deepEqual(queries, [{
      collection: "studies/study/embeddings",
      vectorField: "embedding",
      queryVector: [0.1, 0.2],
      limit: 10,
      distanceMeasure: "COSINE",
      distanceResultField: "distance",
      distanceThreshold: 0.5,
    }]);
  });

  it("returns the documents in the order of the search", async () => {
    const store = new FirestoreContextStore("study", {embed: async () => [1]}, firestoreStub([
      {text: "First", file: "a.pdf", chunkId: 2, distance: 0.1, documentMetadata: {title: "Guide"}},
      {text: "Second", file: "b.txt", chunkId: 0, distance: 0},
      {},
    ], []));

    assert.deepEqual(await store.retrieve("query", 3), [
      {text: "First", file: "a.pdf", chunkId: 2, distance: 0.1, metadata: {title: "Guide"}},
      {text: "Second", file: "b.txt", chunkId: 0, distance: 0, metadata: undefined},
      {text: "", file: "Unknown", chunkId: -1, distance: null, metadata: undefined},
    ]);
  });

  it("requires an embedding service to retrieve documents", async () => {
    const store = new FirestoreContextStore("study", undefined, firestoreStub([], []));

    await assert.rejects(() => store.retrieve("query", 3), /requires an embedding service/);
  });
});
