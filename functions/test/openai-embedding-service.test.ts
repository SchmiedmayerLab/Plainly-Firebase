//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import type {OpenAI} from "openai/client";
import {OpenAIEmbeddingService} from "../src/services/embedding/openai-embedding-service";

type EmbeddingRequest = {model: string; input: string[]};

function clientStub(respond: (request: EmbeddingRequest) => Promise<{data: {embedding: number[]}[]}>) {
  return {embeddings: {create: respond}} as unknown as Pick<OpenAI, "embeddings">;
}

describe("OpenAIEmbeddingService", () => {
  it("sends the unchanged text with the configured model", async () => {
    const requests: EmbeddingRequest[] = [];
    const service = new OpenAIEmbeddingService(clientStub(async (request) => {
      requests.push(request);
      return {data: [{embedding: [0.1, 0.2]}]};
    }), "test-model");

    assert.deepEqual(await service.embed(" First\nsecond "), [0.1, 0.2]);
    assert.deepEqual(requests, [{model: "test-model", input: [" First\nsecond "]}]);
  });

  for (const [name, data] of Object.entries({
    "no embedding": [],
    "an empty embedding": [{embedding: []}],
    "only zeros": [{embedding: [0, 0]}],
    "a value that is not a number": [{embedding: [0.1, NaN]}],
  })) {
    it(`rejects a response with ${name}`, async () => {
      const service = new OpenAIEmbeddingService(clientStub(async () => ({data})), "test-model");

      await assert.rejects(() => service.embed("Hello"), /no valid embedding/);
    });
  }

  it("preserves result order while limiting provider concurrency", async () => {
    let activeRequests = 0;
    let maximumActiveRequests = 0;
    const service = new OpenAIEmbeddingService(clientStub(async ({input}) => {
      activeRequests += 1;
      maximumActiveRequests = Math.max(maximumActiveRequests, activeRequests);
      await new Promise<void>((resolve) => setImmediate(resolve));
      activeRequests -= 1;
      return {data: [{embedding: [Number(input[0])]}]};
    }), "test-model");

    const result = await service.embedBatch(["1", "2", "3", "4", "5", "6", "7"]);

    assert.deepEqual(result, [[1], [2], [3], [4], [5], [6], [7]]);
    assert.equal(maximumActiveRequests, 5);
  });
});
