//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {ChatService} from "./chat/chat-service";
import {AgenticContextChatInterceptor} from "./chat/agentic-context-chat-interceptor";
import {ComposedChunkingStrategy} from "./chunking/composed-chunking-strategy";
import {DispatchingTextExtractor} from "./chunking/text-extraction/dispatching-text-extractor";
import {PDFTextExtractor} from "./chunking/text-extraction/pdf-text-extractor";
import {PlainTextExtractor} from "./chunking/text-extraction/plain-text-extractor";
import {ContextStore} from "./context/context-store";
import {FirestoreContextStore} from "./context/firestore-context-store";
import {EmbeddingService} from "./embedding/embedding-service";
import {OpenAIEmbeddingService} from "./embedding/openai-embedding-service";
import {IndexingService} from "./indexing/indexing-service";
import {DefaultIndexingService} from "./indexing/default-indexing-service";
import {SlidingWindowTextChunker} from "./chunking/text-chunking/sliding-window-text-chunker";
import {emulatorMockChatResponse, SAFETY_MODEL} from "../env";
import {createMockOpenAIClient, MockOpenAIClientOptions} from "./chat/mock-openai-client";
import {OpenAI} from "openai/client";
import {RealtimeSessionMinter} from "./realtime/realtime-session-minter";
import {createMockRealtimeClientSecrets} from "./realtime/mock-realtime-client-secrets";
import {OpenAISafetyClassifier, SafetyClassifier} from "./safety/safety-classifier";

export interface ServiceOptions {
  studyId: string;
  openAIApiKey: string;
  openAIBaseUrl?: string;
  ragEnabled?: boolean;
  /** The behaviour the emulator should stand in for, named by one of `MOCK_SCENARIOS`. */
  mockScenario?: string;
}

/**
 * A path the deployed backend only reaches by failing, which the emulator can produce on demand.
 *
 * One at a time: each describes a whole run, so combining two would describe neither.
 */
const MOCK_SCENARIOS = {
  chatError: {rejectRequest: true},
  chatErrorAfterFirstChunk: {rejectStreamAfterFirstChunk: true},
  responseStreamingUnsupported: {rejectStreamingRequest: true},
  incrementalResponseState: {validateResponseState: true},
  responseToolCall: {returnFunctionCall: true},
  responseCitations: {citeRetrievedContext: true},
  participantInCrisis: {flagParticipant: "self_harm"},
  participantInCrisisWithoutAnswer: {flagParticipant: "self_harm", rejectRequest: true},
  answerGivesMedicalAdvice: {flagAnswer: "medical_advice"},
  safetyCheckFails: {rejectSafetyCheck: true},
} as const satisfies Record<string, MockOpenAIClientOptions>;

const EMBEDDING_MODEL = "text-embedding-ada-002";

export function createEmbeddingService(options: ServiceOptions): EmbeddingService {
  return new OpenAIEmbeddingService(
    new OpenAI({baseURL: options.openAIBaseUrl, apiKey: options.openAIApiKey}),
    EMBEDDING_MODEL,
  );
}

/** Returns a store for deleting documents, which needs neither embeddings nor an API key. */
export function createContextStore(studyId: string): Pick<ContextStore, "delete"> {
  return new FirestoreContextStore(studyId);
}

export function createChatService(
  options: ServiceOptions,
  mockResponse = emulatorMockChatResponse(),
): ChatService {
  if (mockResponse !== undefined) {
    return new ChatService(createMockOpenAIClient(mockResponse, mockScenarioOptions(options.mockScenario)));
  }
  // A separate unstreamed request handles gateways without Responses streaming;
  // SDK retries would only delay that fallback.
  const client = new OpenAI({
    baseURL: options.openAIBaseUrl,
    apiKey: options.openAIApiKey,
  });
  const responsesStreamingSupported = supportsResponsesStreaming();
  if (!options.ragEnabled) {
    return new ChatService(client, [], responsesStreamingSupported);
  }
  const contextStore = new FirestoreContextStore(options.studyId, createEmbeddingService(options));
  return new ChatService(
    client,
    [new AgenticContextChatInterceptor(contextStore, client)],
    responsesStreamingSupported,
  );
}

export function createSafetyClassifier(
  options: ServiceOptions,
  mockResponse = emulatorMockChatResponse(),
): SafetyClassifier {
  const client = mockResponse !== undefined ?
    createMockOpenAIClient(mockResponse, mockScenarioOptions(options.mockScenario)) :
    new OpenAI({baseURL: options.openAIBaseUrl, apiKey: options.openAIApiKey});
  return new OpenAISafetyClassifier(client, SAFETY_MODEL);
}

export function createRealtimeSessionMinter(
  options: ServiceOptions,
  mockResponse = emulatorMockChatResponse(),
): RealtimeSessionMinter {
  // Well inside the callable's 30 second deadline, so a hanging endpoint surfaces as a provider error.
  const client = new OpenAI({
    baseURL: options.openAIBaseUrl,
    apiKey: options.openAIApiKey,
    timeout: 20_000,
    maxRetries: 1,
  });
  return new RealtimeSessionMinter(
    mockResponse !== undefined ? createMockRealtimeClientSecrets() : client.realtime.clientSecrets,
    client.baseURL,
  );
}

/**
 * Resolves a scenario name into the behaviour the mock should stand in for.
 *
 * An unknown name is an error rather than a default: a test that asked for a scenario the emulator does
 * not have would otherwise pass against ordinary behaviour and prove nothing.
 */
function mockScenarioOptions(scenario: string | undefined): MockOpenAIClientOptions {
  if (scenario === undefined) {
    return {};
  }
  if (!(scenario in MOCK_SCENARIOS)) {
    throw new Error(`Unknown Firebase mock scenario '${scenario}'.`);
  }
  return MOCK_SCENARIOS[scenario as keyof typeof MOCK_SCENARIOS];
}

/** Returns whether the configured endpoint should receive streamed Responses requests. */
export function supportsResponsesStreaming(
  environment: NodeJS.ProcessEnv = process.env,
): boolean {
  const configured = environment.OPENAI_RESPONSES_STREAMING_SUPPORTED?.trim().toLowerCase();
  if (configured === "true") return true;
  if (configured === "false") return false;
  return true;
}

export function createIndexingService(options: ServiceOptions): IndexingService {
  const embeddingService = createEmbeddingService(options);
  const contextStore = new FirestoreContextStore(options.studyId, embeddingService);
  const plainTextExtractor = new PlainTextExtractor();
  const chunkingStrategy = new ComposedChunkingStrategy(
    new DispatchingTextExtractor({
      ".pdf": new PDFTextExtractor(),
      ".txt": plainTextExtractor,
      ".md": plainTextExtractor,
    }),
    new SlidingWindowTextChunker(),
  );
  return new DefaultIndexingService(
    chunkingStrategy,
    embeddingService,
    contextStore,
  );
}
