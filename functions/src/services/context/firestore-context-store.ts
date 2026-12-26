//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {ChunkEmbedding, ContextStore, RetrievedDocument} from "./context-store";
import {FieldValue, Firestore, getFirestore} from "firebase-admin/firestore";
import {EmbeddingService} from "../embedding/embedding-service";

export class FirestoreContextStore implements ContextStore {
  private readonly collectionName: string;

  constructor(
    studyId: string,
    private readonly embeddingService?: Pick<EmbeddingService, "embed">,
    private readonly firestore: Firestore = getFirestore(),
  ) {
    this.collectionName = `studies/${studyId}/embeddings`;
    console.log(`[ContextStore] Using Firestore collection ${this.collectionName} for study ${studyId}`);
  }

  async retrieve(query: string, limit: number): Promise<RetrievedDocument[]> {
    if (!this.embeddingService) {
      throw new Error("Retrieving documents requires an embedding service.");
    }
    const snapshot = await this.firestore.collection(this.collectionName).findNearest({
      vectorField: "embedding",
      queryVector: await this.embeddingService.embed(query),
      limit,
      distanceMeasure: "COSINE",
      distanceResultField: "distance",
      distanceThreshold: 0.5,
    }).get();

    return snapshot.docs.map((doc) => {
      const distance = doc.get("distance") as number | undefined;
      const file = doc.get("file") as string | undefined;
      const chunkId = doc.get("chunkId") as number | undefined;
      console.log(
        `[ContextStore] chunk ${file}#${chunkId}` +
          (distance !== undefined ? ` similarity=${(1 - distance).toFixed(3)}` : ""),
      );
      return {
        text: doc.get("text") ?? "",
        distance: distance ?? null,
        file: file ?? "Unknown",
        chunkId: chunkId ?? -1,
        metadata: doc.get("documentMetadata"),
      };
    });
  }

  async store(filename: string, chunks: ChunkEmbedding[]): Promise<void> {
    const deleted = await this.deleteChunksByFilename(filename);
    console.log(
      `[ContextStore] Replacing ${deleted} existing chunks for ${filename}`,
    );

    console.log(
      `[ContextStore] Storing ${chunks.length} new chunks for ${filename}`,
    );
    const bulkWriter = this.firestore.bulkWriter();
    try {
      const collection = this.firestore.collection(this.collectionName);
      chunks.forEach((chunk, index) =>
        bulkWriter.create(collection.doc(), {
          text: chunk.text,
          embedding: FieldValue.vector(chunk.embedding ?? []),
          file: filename,
          chunkId: index,
          ...(chunk.metadata ? {documentMetadata: chunk.metadata} : {}),
        }),
      );
    } finally {
      await bulkWriter.close();
    }
  }

  async delete(filename: string): Promise<void> {
    const deleted = await this.deleteChunksByFilename(filename);
    console.log(`[ContextStore] Deleted ${deleted} chunks for ${filename}`);
  }

  private async deleteChunksByFilename(filename: string): Promise<number> {
    const snapshot = await this.firestore
      .collection(this.collectionName)
      .where("file", "==", filename)
      .get();

    const bulkWriter = this.firestore.bulkWriter();
    try {
      snapshot.docs.forEach((doc) => bulkWriter.delete(doc.ref));
    } finally {
      await bulkWriter.close();
    }
    return snapshot.size;
  }
}
