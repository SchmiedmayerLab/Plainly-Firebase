//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import assert from "node:assert/strict";
import {afterEach, describe, it} from "node:test";
import {realtimeCredentials, STORAGE_FILE_PATH_PATTERN} from "../src/env";

const NAMES = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "OPENAI_REALTIME_API_KEY", "OPENAI_REALTIME_BASE_URL"];

describe("realtimeCredentials", () => {
  afterEach(() => {
    for (const name of NAMES) {
      delete process.env[name];
    }
  });

  it("shares the chat pair while no realtime key is set", () => {
    process.env.OPENAI_API_KEY = "chat-key";
    process.env.OPENAI_BASE_URL = "https://gateway/v1";
    process.env.OPENAI_REALTIME_API_KEY = " ";

    assert.deepEqual(realtimeCredentials(), {apiKey: "chat-key", baseUrl: "https://gateway/v1"});
  });

  it("uses the realtime pair once a realtime key is set", () => {
    process.env.OPENAI_API_KEY = "chat-key";
    process.env.OPENAI_BASE_URL = "https://gateway/v1";
    process.env.OPENAI_REALTIME_API_KEY = "voice-key";

    assert.throws(realtimeCredentials, /OPENAI_REALTIME_BASE_URL/);

    process.env.OPENAI_REALTIME_BASE_URL = "https://api.openai.com/v1";
    assert.deepEqual(realtimeCredentials(), {apiKey: "voice-key", baseUrl: "https://api.openai.com/v1"});
  });
});

describe("STORAGE_FILE_PATH_PATTERN", () => {
  it("matches a document in a study's context folder", () => {
    const match = "studies/edu.stanford.plainly.spineAI/rag_files/handbook v2.pdf"
      .match(STORAGE_FILE_PATH_PATTERN);

    assert.deepEqual({...match?.groups}, {studyId: "edu.stanford.plainly.spineAI", fileName: "handbook v2.pdf"});
  });

  it("rejects a context folder nested below another object path", () => {
    for (const name of [
      "studies/anything/users/attacker/studies/victim/rag_files/injected.txt",
      "studies/victim/reports/studies/victim/rag_files/injected.txt",
      "prefix/studies/victim/rag_files/injected.txt",
      "/studies/victim/rag_files/injected.txt",
    ]) {
      assert.equal(name.match(STORAGE_FILE_PATH_PATTERN), null, name);
    }
  });

  it("rejects paths that are not a single file directly in the context folder", () => {
    for (const name of [
      "studies/victim/rag_files/nested/injected.txt",
      "studies/victim/rag_files/",
      "studies//rag_files/injected.txt",
      "studies/victim/users/attacker/rag_files/injected.txt",
    ]) {
      assert.equal(name.match(STORAGE_FILE_PATH_PATTERN), null, name);
    }
  });
});
