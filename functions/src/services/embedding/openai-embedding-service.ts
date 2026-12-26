//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import type {OpenAI} from "openai/client";
import {EmbeddingService} from "./embedding-service";

/** Embedding service backed by an OpenAI-compatible endpoint. */
export class OpenAIEmbeddingService implements EmbeddingService {
  constructor(
    private readonly client: Pick<OpenAI, "embeddings">,
    private readonly model: string,
  ) {}

  async embed(text: string): Promise<number[]> {
    const response = await this.client.embeddings.create({model: this.model, input: [text]});
    return response.data.at(0)?.embedding ?? [];
  }

  async embedBatch(texts: string[]): Promise<number[][]> {
    const results: number[][] = [];
    const concurrency = 5;
    for (let i = 0; i < texts.length; i += concurrency) {
      const slice = texts.slice(i, i + concurrency);
      results.push(...await Promise.all(slice.map((t) => this.embed(t))));
    }
    return results;
  }
}
