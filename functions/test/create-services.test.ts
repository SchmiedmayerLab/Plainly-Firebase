//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {createServer} from "node:http";
import type {AddressInfo} from "node:net";
import {before, describe, it} from "node:test";
import {getApps, initializeApp} from "firebase-admin/app";
import {
  createChatService,
  createEmbeddingService,
  createIndexingService,
  createRealtimeSessionMinter,
  supportsResponsesStreaming,
} from "../src/services/create-services";
import {RealtimeSessionMinter} from "../src/services/realtime/realtime-session-minter";

const options = {
  studyId: "study",
  openAIApiKey: "test-key",
};

const customBaseUrlOptions = {
  ...options,
  openAIBaseUrl: "https://openai.example.com/v1",
};

describe("createEmbeddingService", () => {
  it("requests embeddings from the custom base URL", async () => {
    const requests: {url?: string; authorization?: string; body: Record<string, unknown>}[] = [];
    const server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => body += chunk);
      request.on("end", () => {
        requests.push({url: request.url, authorization: request.headers.authorization, body: JSON.parse(body)});
        const embedding = Buffer.from(new Float32Array([0.5, -0.25]).buffer).toString("base64");
        response.writeHead(200, {"content-type": "application/json"});
        response.end(JSON.stringify({object: "list", data: [{object: "embedding", index: 0, embedding}]}));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));

    try {
      const {port} = server.address() as AddressInfo;
      const service = createEmbeddingService({...options, openAIBaseUrl: `http://127.0.0.1:${port}/gateway/v1`});

      assert.deepEqual(await service.embed("Hello"), [0.5, -0.25]);
      assert.deepEqual(requests, [{
        url: "/gateway/v1/embeddings",
        authorization: "Bearer test-key",
        body: {model: "text-embedding-ada-002", input: ["Hello"], encoding_format: "base64"},
      }]);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });
});

describe("createChatService", () => {
  before(() => {
    if (getApps().length === 0) {
      initializeApp({projectId: "demo-plainly"});
    }
  });

  it("returns a mocked service when a mock response is configured", async () => {
    const service = createChatService(options, "Mocked response.");

    const result = await service.chatNonStreaming({
      model: "gpt-4o-mini",
      input: [{role: "user", content: "Hello"}],
      stream: false,
    });

    assert.match(result, /Mocked response\./);
  });

  it("stands in for the scenario it was named", async () => {
    const service = createChatService({...options, mockScenario: "chatError"}, "Mocked response.");

    await assert.rejects(
      () => service.chatNonStreaming({
        model: "gpt-4o-mini",
        input: [{role: "user", content: "Hello"}],
        stream: false,
      }),
      /Mock response request failed/,
    );
  });

  it("refuses a scenario it does not have, rather than behaving normally", () => {
    assert.throws(
      () => createChatService({...options, mockScenario: "notAScenario"}, "Mocked response."),
      /Unknown Firebase mock scenario 'notAScenario'/,
    );
  });

  it("creates a service without interceptors when RAG is disabled", () => {
    const service = createChatService(options, undefined);

    assert.equal(service.interceptors.length, 0);
  });

  it("adds the agentic context interceptor when RAG is enabled", () => {
    const service = createChatService({...customBaseUrlOptions, ragEnabled: true}, undefined);

    assert.equal(service.interceptors.length, 1);
  });
});

describe("supportsResponsesStreaming", () => {
  it("tries streaming by default so unsupported gateways exercise the fallback", () => {
    assert.equal(supportsResponsesStreaming({}), true);
  });

  it("allows an explicit capability override", () => {
    assert.equal(supportsResponsesStreaming(
      {OPENAI_RESPONSES_STREAMING_SUPPORTED: "true"},
    ), true);
    assert.equal(supportsResponsesStreaming(
      {OPENAI_RESPONSES_STREAMING_SUPPORTED: "false"},
    ), false);
  });
});

describe("createIndexingService", () => {
  before(() => {
    if (getApps().length === 0) {
      initializeApp({projectId: "demo-plainly"});
    }
  });

  it("creates an indexing service for a custom base URL", () => {
    assert.ok(createIndexingService(customBaseUrlOptions));
  });
});

describe("createRealtimeSessionMinter", () => {
  it("mints against the configured endpoint, or the provider default without one", async () => {
    const mocked = await createRealtimeSessionMinter(customBaseUrlOptions, "Mocked response.")
      .mint({model: "gpt-realtime", instructions: "Hi"});
    assert.match(mocked.value, /^ek_mock_/);
    assert.equal(mocked.base_url, "https://openai.example.com/v1");

    assert.ok(createRealtimeSessionMinter(options, undefined) instanceof RealtimeSessionMinter);
  });
});
