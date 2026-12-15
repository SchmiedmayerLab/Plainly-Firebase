//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {describe, it} from "node:test";
import {CallableRequest, HttpsError} from "firebase-functions/https";
import OpenAI from "openai";
import {ChatHandlerServices, handleChatRequest} from "../src/functions/chat";
import {createChatService, createSafetyClassifier} from "../src/services/create-services";
import {SafetyFlag} from "../src/services/safety/safety-flag-store";
import {
  ResponseOwnerAccessError,
  ResponseOwnerStoreError,
} from "../src/services/chat/response-owner-store";

describe("chat callable handler", () => {
  it("rejects an unauthenticated request", async () => {
    await assert.rejects(
      handleChatRequest(request({auth: undefined}), undefined, services()),
      httpsError("unauthenticated"),
    );
  });

  it("rejects a missing or malformed studyId", async () => {
    await assert.rejects(
      handleChatRequest(request({query: {}}), undefined, services()),
      httpsError("invalid-argument"),
    );
    await assert.rejects(
      handleChatRequest(request({query: {studyId: "bad/id"}}), undefined, services()),
      httpsError("invalid-argument"),
    );
  });

  it("rejects a request body the allowlist refuses", async () => {
    await assert.rejects(
      handleChatRequest(request({data: body({evil: true})}), undefined, services()),
      httpsError("invalid-argument"),
    );
  });

  it("maps ownership failures onto callable error codes", async () => {
    const denied = services({
      assertAccess: () => Promise.reject(new ResponseOwnerAccessError("not yours")),
    });
    await assert.rejects(
      handleChatRequest(request({data: continuationBody()}), undefined, denied),
      httpsError("permission-denied"),
    );

    const unavailable = services({
      assertAccess: () => Promise.reject(new ResponseOwnerStoreError("store down", new Error("io"))),
    });
    await assert.rejects(
      handleChatRequest(request({data: continuationBody()}), undefined, unavailable),
      httpsError("unavailable"),
    );

    const broken = services({
      assertAccess: () => Promise.reject(new Error("unrelated")),
    });
    await assert.rejects(
      handleChatRequest(request({data: continuationBody()}), undefined, broken),
      (error: unknown) => error instanceof Error && error.message === "unrelated",
    );
  });

  it("answers unstreamed and binds the response to its owner once", async () => {
    const active = services({
      nonStreaming: async () => JSON.stringify({object: "response", id: "resp-1"}),
    });

    const result = await handleChatRequest(request(), undefined, active);

    assert.equal(result, JSON.stringify({object: "response", id: "resp-1"}));
    assert.deepEqual(active.bound, [["resp-1", "user-1", "study-1"]]);
    assert.deepEqual(active.serviceOptions?.studyId, "study-1");
  });

  it("streams chunks through the response and deduplicates owner binding", async () => {
    const chunks = [
      "data: {\"type\": \"response.created\", \"response\": {\"id\": \"resp-2\"}}\n\n",
      "data: not json\n\n",
      "data: {\"type\": \"response.completed\", \"response\": {\"id\": \"resp-2\"}}\n\n",
    ];
    const active = services({
      streaming: async (onChunk) => {
        for (const chunk of chunks) {
          await onChunk(chunk);
        }
      },
    });
    const stream = streamRecorder();

    const result = await handleChatRequest(
      request({data: continuationBody({stream: true}), acceptsStreaming: true}),
      stream,
      active,
    );

    assert.equal(result, undefined);
    assert.deepEqual(stream.chunks, chunks);
    assert.deepEqual(active.bound, [["resp-2", "user-1", "study-1"]]);
  });

  it("keeps streaming while the client is connected even when a write reports a full buffer", async () => {
    const chunks = [
      "data: {\"type\": \"response.created\", \"response\": {\"id\": \"resp-3\"}}\n\n",
      "data: {\"type\": \"response.output_item.done\", \"item\": {\"type\": \"image_generation_call\"}}\n\n",
      "data: {\"type\": \"response.completed\", \"response\": {\"id\": \"resp-3\"}}\n\n",
    ];
    const delivered: string[] = [];
    const active = services({
      streaming: async (onChunk) => {
        for (const chunk of chunks) {
          if (!await onChunk(chunk)) {
            return;
          }
          delivered.push(chunk);
        }
      },
    });
    const stream = streamRecorder({wrote: false, signal: new AbortController().signal});

    await handleChatRequest(
      request({data: continuationBody({stream: true}), acceptsStreaming: true}),
      stream,
      active,
    );

    assert.deepEqual(delivered, chunks);
  });

  it("stops streaming once the client is gone", async () => {
    const controller = new AbortController();
    controller.abort();
    const delivered: string[] = [];
    const active = services({
      streaming: async (onChunk) => {
        for (const chunk of ["data: {}\n\n", "data: {}\n\n"]) {
          if (!await onChunk(chunk)) {
            return;
          }
          delivered.push(chunk);
        }
      },
    });

    const stream = streamRecorder({wrote: true, signal: controller.signal});
    await handleChatRequest(
      request({data: continuationBody({stream: true}), acceptsStreaming: true}),
      stream,
      active,
    );

    assert.deepEqual(delivered, []);
    assert.deepEqual(stream.chunks, []);
  });

  it("falls back to an unstreamed answer when the transport cannot stream", async () => {
    const active = services({
      nonStreaming: async () => JSON.stringify({object: "response", id: "resp-3"}),
    });

    const result = await handleChatRequest(
      request({data: continuationBody({stream: true}), acceptsStreaming: false}),
      undefined,
      active,
    );

    assert.equal(result, JSON.stringify({object: "response", id: "resp-3"}));
  });

  it("reports a streaming failure as a terminal error event", async () => {
    const active = services({
      streaming: () => Promise.reject(mockApiError(429)),
    });
    const stream = streamRecorder();

    const result = await handleChatRequest(
      request({data: continuationBody({stream: true}), acceptsStreaming: true}),
      stream,
      active,
    );

    assert.equal(result, undefined);
    assert.equal(stream.chunks.length, 1);
    const event = JSON.parse(stream.chunks[0].slice("data: ".length)) as Record<string, unknown>;
    assert.equal(event.type, "error");
    assert.equal(typeof event.sequence_number, "number");
  });

  it("maps unstreamed provider failures onto callable error codes", async () => {
    const cases: [number | undefined, string][] = [
      [400, "invalid-argument"],
      [401, "unauthenticated"],
      [403, "permission-denied"],
      [404, "not-found"],
      [409, "aborted"],
      [429, "resource-exhausted"],
      [503, "unavailable"],
      [undefined, "internal"],
    ];
    for (const [status, code] of cases) {
      const failing = services({
        nonStreaming: () => Promise.reject(status === undefined ? new Error("boom") : mockApiError(status)),
      });
      await assert.rejects(
        handleChatRequest(request(), undefined, failing),
        httpsError(code),
      );
    }
  });
});

describe("chat callable safety check", () => {
  const CHAT = {id: "chat-1", messages: [{id: "message-1", role: "user", content: "Hello"}]};

  it("sends the verdict on the same stream, after the answer has ended if need be", async () => {
    const {stream, flags} = await answerParticipant("answerGivesMedicalAdvice");

    const types = eventTypes(stream.chunks);
    const finished = types.indexOf("plainly.answer_finished");
    assert.ok(finished > types.indexOf("response.completed"), "the app is told when the answer itself is done");
    assert.deepEqual(safetyEvents(stream.chunks), [
      {type: "plainly.safety", source: "participant", result: "clear"},
      {type: "plainly.safety", source: "assistant", result: "flagged", category: "medical_advice"},
    ]);
    const plainlyChunks = stream.chunks.filter((chunk) => chunk.includes("plainly."));
    assert.ok(
      plainlyChunks.every((chunk) => chunk.startsWith("data: {\"type\":\"plainly.")),
      "the app recognizes Plainly's events by how they begin",
    );
    assert.deepEqual(flags.map(({chatId, source, category}) => [chatId, source, category]), [
      ["chat-1", "assistant", "medical_advice"],
    ]);
  });

  it("offers help to a participant in crisis even though the answer fails", async () => {
    const {stream, flags} = await answerParticipant("participantInCrisisWithoutAnswer");

    assert.ok(eventTypes(stream.chunks).includes("error"));
    assert.deepEqual(safetyEvents(stream.chunks), [
      {type: "plainly.safety", source: "participant", result: "flagged", category: "self_harm"},
    ]);
    assert.equal(flags.length, 1);
  });

  it("keeps the verdict when the request is refused before there is an answer", async () => {
    const active = services({
      mockScenario: "participantInCrisis",
      assertAccess: () => Promise.reject(new ResponseOwnerAccessError()),
    });
    const stream = streamRecorder();

    await assert.rejects(
      handleChatRequest(request({
        data: {request: participantBody({previous_response_id: "resp-prior"}), chat: CHAT},
        query: {studyId: "study-1", mockScenario: "participantInCrisis"},
        acceptsStreaming: true,
      }), stream, active),
      httpsError("permission-denied"),
    );

    assert.equal(safetyEvents(stream.chunks).length, 1);
    assert.equal(active.flags.length, 1);
  });

  it("answers as usual while the safety check is down, and says what was not checked", async () => {
    const {stream, flags} = await answerParticipant("safetyCheckFails");

    assert.ok(eventTypes(stream.chunks).includes("response.completed"));
    assert.deepEqual(safetyEvents(stream.chunks), [
      {type: "plainly.safety", source: "participant", result: "unchecked"},
    ]);
    assert.deepEqual(flags.map(({source, category}) => [source, category]), [
      ["participant", "unchecked"],
      ["assistant", "unchecked"],
    ]);
  });

  it("checks the answer a gateway without streaming returns in one piece", async () => {
    const {stream, flags} = await answerParticipant("answerGivesMedicalAdvice", {streamingSupported: false});

    assert.equal(safetyEvents(stream.chunks).length, 2);
    assert.equal(flags.length, 1);
  });

  it("records flags for a client that does not stream, and answers it as before", async () => {
    const active = services({mockScenario: "answerGivesMedicalAdvice"});

    const result = await handleChatRequest(request({
      data: participantBody(),
      query: {studyId: "study-1", mockScenario: "answerGivesMedicalAdvice"},
    }), undefined, active);

    assert.equal((JSON.parse(result as string) as {object: string}).object, "response");
    assert.equal(active.flags.length, 1);
  });

  it("records flags but writes nothing more once the client is gone", async () => {
    const controller = new AbortController();
    const active = services({mockScenario: "participantInCrisis"});
    const stream = streamRecorder({signal: controller.signal});
    controller.abort();

    await handleChatRequest(request({
      data: {request: participantBody(), chat: CHAT},
      query: {studyId: "study-1", mockScenario: "participantInCrisis"},
      acceptsStreaming: true,
    }), stream, active);

    assert.deepEqual(stream.chunks, []);
    assert.equal(active.flags.length, 1);
  });

  it("leaves requests that are not the participant's chat alone", async () => {
    const active = services({mockScenario: "participantInCrisis"});
    const stream = streamRecorder();

    await handleChatRequest(request({
      data: body({stream: true}),
      query: {studyId: "study-1", mockScenario: "participantInCrisis"},
      acceptsStreaming: true,
    }), stream, active);

    assert.equal(stream.chunks.some((chunk) => chunk.includes("plainly.")), false);
    assert.deepEqual(active.flags, []);
  });

  /** Sends a participant's message through the real services, with the emulator's mock standing in for the provider. */
  async function answerParticipant(mockScenario: string, {streamingSupported = true} = {}) {
    const active = services({mockScenario, streamingSupported});
    const stream = streamRecorder();
    await handleChatRequest(request({
      data: {request: participantBody(), chat: CHAT},
      query: {studyId: "study-1", mockScenario},
      acceptsStreaming: true,
    }), stream, active);
    return {stream, flags: active.flags};
  }
});

function participantBody(extra: Record<string, unknown> = {}): string {
  const tool = {type: "function", name: "get_resources", parameters: {type: "object"}, strict: false};
  return body({stream: true, tools: [tool], ...extra});
}

function eventsOf(chunks: string[]): {type: string}[] {
  return chunks.map((chunk) => JSON.parse(chunk.slice("data: ".length)) as {type: string});
}

function eventTypes(chunks: string[]): string[] {
  return eventsOf(chunks).map(({type}) => type);
}

function safetyEvents(chunks: string[]): {type: string}[] {
  return eventsOf(chunks).filter(({type}) => type === "plainly.safety");
}

interface RequestOverrides {
  auth?: {uid: string; token: object} | undefined;
  query?: Record<string, string>;
  data?: unknown;
  acceptsStreaming?: boolean;
}

function request(overrides: RequestOverrides = {}): CallableRequest<unknown> {
  const value = {
    auth: "auth" in overrides ? overrides.auth : {uid: "user-1", token: {}},
    data: "data" in overrides ? overrides.data : body(),
    acceptsStreaming: overrides.acceptsStreaming ?? false,
    rawRequest: {query: overrides.query ?? {studyId: "study-1"}},
  };
  return value as unknown as CallableRequest<unknown>;
}

function body(extra: Record<string, unknown> = {}): string {
  return JSON.stringify({model: "gpt-5.5", input: [{role: "user", content: "Hello"}], ...extra});
}

function continuationBody(extra: Record<string, unknown> = {}): string {
  return body({previous_response_id: "resp-prior", ...extra});
}

interface FakeServices extends ChatHandlerServices {
  bound: [string, string, string][];
  flags: SafetyFlag[];
  serviceOptions?: {studyId: string};
}

interface ServiceOverrides {
  assertAccess?: () => Promise<void>;
  nonStreaming?: () => Promise<string>;
  streaming?: (onChunk: (chunk: string) => Promise<boolean>) => Promise<void>;
  /** Answers with the real chat service on the emulator's mock provider instead of with the fakes above. */
  mockScenario?: string;
  streamingSupported?: boolean;
}

function services(overrides: ServiceOverrides = {}): FakeServices {
  const fake: FakeServices = {
    bound: [],
    flags: [],
    createChatService: (options) => {
      fake.serviceOptions = options;
      if (overrides.mockScenario !== undefined) {
        const scenario = overrides.streamingSupported === false ? "responseStreamingUnsupported" : options.mockScenario;
        return createChatService({...options, mockScenario: scenario}, "A mocked answer.");
      }
      return {
        chatNonStreaming: overrides.nonStreaming ?? (() => Promise.resolve("{}")),
        chatStreaming: async (_body, onChunk) => {
          await (overrides.streaming ?? (() => Promise.resolve()))(
            async (chunk) => (await onChunk(chunk)) !== false,
          );
        },
      };
    },
    responseOwners: {
      assertAccess: overrides.assertAccess ?? (() => Promise.resolve()),
      bind: async (responseId, uid, studyId) => {
        fake.bound.push([responseId, uid, studyId]);
      },
    },
    createSafetyClassifier: (options) => createSafetyClassifier(options, "A mocked answer."),
    safetyFlags: {
      record: async (flag) => {
        fake.flags.push(flag);
        return `flag-${fake.flags.length}`;
      },
    },
    openAIApiKey: () => "test-key",
    openAIBaseUrl: () => undefined,
  };
  return fake;
}

function streamRecorder(
  options: {wrote?: boolean; signal?: AbortSignal} = {},
): {chunks: string[]; sendChunk(chunk: string): Promise<boolean>; signal?: AbortSignal} {
  const chunks: string[] = [];
  return {
    chunks,
    signal: options.signal,
    sendChunk: async (chunk: string) => {
      chunks.push(chunk);
      return options.wrote ?? true;
    },
  };
}

function httpsError(code: string): (error: unknown) => boolean {
  return (error: unknown) => error instanceof HttpsError && error.code === code;
}

function mockApiError(status: number): OpenAI.APIError {
  return OpenAI.APIError.generate(
    status,
    {error: {message: "Mock API error", type: "server_error"}},
    undefined,
    new Headers(),
  );
}
