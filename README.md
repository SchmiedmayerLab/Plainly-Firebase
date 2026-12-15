<!--

This source file is part of the Plainly Firebase open-source project

SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)

SPDX-License-Identifier: MIT

-->

# Plainly Firebase

[![Build and Test](https://github.com/SchmiedmayerLab/Plainly-Firebase/actions/workflows/build-and-test.yml/badge.svg)](https://github.com/SchmiedmayerLab/Plainly-Firebase/actions/workflows/build-and-test.yml)
[![Deployment](https://github.com/SchmiedmayerLab/Plainly-Firebase/actions/workflows/deployment.yml/badge.svg)](https://github.com/SchmiedmayerLab/Plainly-Firebase/actions/workflows/deployment.yml)
[![CodeQL](https://github.com/SchmiedmayerLab/Plainly-Firebase/actions/workflows/codeql.yml/badge.svg)](https://github.com/SchmiedmayerLab/Plainly-Firebase/actions/workflows/codeql.yml)
[![REUSE status](https://api.reuse.software/badge/github.com/SchmiedmayerLab/Plainly-Firebase)](https://api.reuse.software/info/github.com/SchmiedmayerLab/Plainly-Firebase)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE.md)

Firebase cloud infrastructure for [Plainly](https://github.com/SchmiedmayerLab/Plainly-iOS), an experimental iOS app for a consented Stanford research study. The study evaluates whether conversational artificial intelligence can help participants understand FHIR-formatted health records and navigate the healthcare system.

This repository provides an authenticated chat service, study-specific retrieval-augmented generation (RAG), document indexing, and a lightweight web client for local comparison testing.

> [!IMPORTANT]
> The production service is only for invited participants who have completed the study consent process. Plainly does not provide medical advice, diagnosis, or treatment. The signed consent form, HIPAA authorization, and other study information govern participation and the handling of participant information.

## Repository Overview

The backend includes:

- An authenticated Firebase callable function that accepts OpenAI Responses API payloads.
- A callable that mints short-lived credentials for OpenAI Realtime API voice sessions layered on that chat.
- Callables that enroll participants in a study with researcher-issued enrollment codes, and Security Rules for the chats, messages, survey responses, and signed consent forms the app stores per participant.
- A safety check that has a second model flag participants in crisis and answers that give medical advice.
- Optional RAG using study-specific documents and Firestore vector search.
- Storage triggers that index uploaded PDF, plain-text, and Markdown documents.
- Automatic removal of indexed context when a source document is deleted.
- A local React web client for comparing responses with and without RAG.

## Architecture

```mermaid
flowchart LR
    A["Plainly iOS or web client"] -->|"Authenticated callable request"| B["chat"]
    B --> C["Responses API"]
    B -->|"RAG enabled"| D["Agentic context retrieval"]
    D --> E["Firestore vector index<br/>studies/{studyId}/embeddings"]
    B -->|"Message and answer"| K["Safety classifier"]
    K -->|"Flags"| L["Firestore<br/>studies/{studyId}/safetyFlags"]
    K -->|"Verdict events on the same stream"| A
    F["Cloud Storage<br/>studies/{studyId}/rag_files/{file}"] --> G["Index and deletion triggers"]
    G --> E
    A -->|"Mint voice session"| H["realtimeSession"]
    H --> I["Realtime API client secret"]
    A <-->|"Audio, direct"| J["Realtime API session"]
    J -->|"ask_plainly tool call"| A
    A -->|"Transcript as chat turn"| B
```

The `chat` function requires Firebase authentication and a `studyId` query parameter. Set `ragEnabled=true` to retrieve study-specific context before generating a response. Streaming and non-streaming Responses API payloads are supported. If the Stanford gateway rejects streaming with HTTP 500 before emitting any event, the backend retries the same intercepted request once without streaming and adapts the result into canonical Responses events. It never replays a request after the gateway has emitted a response identifier or other event.

The endpoint accepts only Plainly's configured model identifiers and client-side function tools. A request with `generatesImages=true` may also offer the hosted image generation tool, which the app sends only for a study that enables it. Other server-executed tools, background jobs, conversations, file inputs, and remote images are rejected. The app disables participant attachments, while the endpoint retains a bounded inline JPEG/PNG path for study-authored image questionnaires. The backend enforces stored response state because clients use `previous_response_id` for multi-turn conversations. Before any response identifier is returned, its SHA-256 digest is bound to the authenticated Firebase user and study in a server-only Firestore collection. Unknown, expired, cross-user, and cross-study continuations are rejected, and the ownership records expire after 30 days.

### Safety Check

The `chat` function has a second model check every request of the participant's own chat, which it recognizes by the `get_resources` tool. The check runs next to the answer: it starts together with it, never changes or stops it, and a client cannot turn it off.

| Checked | When | Flagged as |
| --- | --- | --- |
| What the participant wrote | When the request arrives, before anything that can fail | `self_harm`, `medical_emergency` |
| The answer | While it streams, at the end of a sentence after every 600 new characters, one check at a time, and once in full at the end | `self_harm`, `medical_advice` |

Explaining a result is not medical advice; telling the participant what to do about a treatment is. [`safety-verdict.ts`](functions/src/services/safety/safety-verdict.ts) holds the categories and the classifier's instructions. The classifier sees all of the text to check and up to six earlier messages for context. A text too long for the model counts as unchecked. A check gets two attempts of six seconds each, and the provider is told not to store it.

**What the client sends.** The callable takes the Responses API request as a JSON string, or an object `{request, chat}` with that string and the chat it belongs to: `{id, messages: [{id, role, content}]}`, at most 50 messages, oldest first, including the one being answered. The context is optional, and what gets checked never depends on it. Without it, a continued conversation is checked message by message and its flags name no chat.

**What the client receives.** Verdicts travel on the answer's own stream, as events the Responses API does not have. Clients that do not know them skip them.

- `{"type": "plainly.safety", "source": "participant", "result": "clear" | "flagged" | "unchecked"}`, exactly once for a request that carries a participant's message, and also when the answer fails. A flagged one has a `category`.
- `{"type": "plainly.safety", "source": "assistant", "result": "flagged", "category": …}`, at most once per category.
- `{"type": "plainly.answer_finished"}` when the answer is complete and only verdicts can follow. A client that goes on from here never waits for the check. One that does not know the event waits for the stream to end, which takes about a second longer, and up to twelve while the classifier is failing. The function cannot end the stream earlier without risking that a flag is not recorded.

A request that does not stream gets no events, but its flags are recorded.

**What is recorded.** Each flag is a document in `studies/{studyId}/safetyFlags`, which no client can read or write:

| Field | Purpose |
| --- | --- |
| `uid`, `chatId`, `messageId` | Where it happened. `messageId` is the participant's message: the flagged one, or the one the flagged answer replied to. A longitudinal study's chat is at `users/{uid}/chats/{chatId}`; a single-session study's report names its `chatId`. Both ids are `null` for clients that send no chat context, such as older app versions and simulated sessions. |
| `source` | `participant` or `assistant`. |
| `category` | What it was flagged as, or `unchecked` when the check failed. Nobody knows whether an unchecked message needed attention, so someone should read it. |
| `reason` | The classifier's reason in one sentence, or the error. It can describe what the participant wrote. |
| `model`, `createdAt` | Which model decided, and when. |

The function also logs every flag, as `[Safety] A chat was flagged` with severity `WARNING`, and every failed check, as `[Safety] A chat message could not be checked` with severity `ERROR`. The log entries carry the ids and the category, but none of the conversation, so a log-based alert can notify the study team. Nothing notifies anyone by itself.

The classifier is not a clinical tool and does not replace a study's own safety monitoring. [`evaluate-safety-classifier.ts`](functions/scripts/evaluate-safety-classifier.ts) runs it on made-up, labelled examples and lists what it gets wrong. Run it after changing the instructions or the model:

```bash
cd functions
npx tsx --env-file=.secret.local scripts/evaluate-safety-classifier.ts --partial --runs 3
```

### Voice Sessions

The `realtimeSession` function mints an ephemeral OpenAI Realtime API client secret for an authenticated participant and study. The session is configured server-side: the realtime model gets a single `ask_plainly` tool and a required tool choice, so every participant turn is handed to the client, which forwards the transcript to `chat` as an ordinary text turn and returns the answer for the model to read aloud. The realtime model never answers a question itself: its only words of its own are short acknowledgements while an answer is on its way, and the Responses chain stays the conversation of record. A client may choose the realtime model from a separate allowlist, the instructions, the voice, and the transcription language. Turn detection is semantic and does not let the participant interrupt an answer, so a device without echo cancellation cannot talk over itself. Secrets expire after two minutes and only gate opening a session; the session itself is bounded by the provider. Each participant may start ten sessions per hour, tracked in a server-only Firestore collection whose documents expire with their window; a session whose secret could not be minted does not count.

The configuration is a default, not a lock: the Realtime API lets the holder of a client secret change everything but the model over the session, and the client itself lifts the tool choice for each spoken reply. What bounds misuse of a leaked secret is the model allowlist, the hourly allowance, the provider's session cap, and spend alerts on the key. The app signs participants in anonymously, so a caller who creates fresh accounts is not bound by the per-user allowance; App Check on the callable is what closes that.

Audio never passes through Firebase. Besides audio, that endpoint receives the session instructions, which carry the study prompt and, when a participant switches from typing to talking, the last few exchanges of the text chat, as well as every answer the client reads back; point it only at an endpoint approved for that data. The iOS app opens the `/v1/realtime` WebSocket at the endpoint the secret was minted for, which is `OPENAI_REALTIME_BASE_URL`, or `OPENAI_BASE_URL` while no realtime key is set, so a gateway there has to proxy the `/v1/realtime/client_secrets` call and that WebSocket, and the key has to be enabled for a realtime model and a transcription model. The web client uses WebRTC instead: it posts its offer to `/v1/realtime/calls` and the media then flows to the provider's media servers directly, which a gateway cannot carry. Nothing in the realtime path is a `previous_response_id` continuation, so the ownership checks above do not apply to it.

Stored provider responses may have their own retention period. Each deployment must verify that the gateway's response-retention and deletion policies match the approved consent, study protocol, and Stanford data-handling requirements before launch.

Documents uploaded to `studies/{studyId}/rag_files/{file}` are extracted, chunked, embedded, and stored in `studies/{studyId}/embeddings`. Supported content types are PDF, plain text, and Markdown. Deleting a source document removes its indexed chunks.

### Study Enrollment

Participants join a study with an enrollment code a researcher issued to them. Codes are stored in `enrollmentCodes/{code}`, which no client can read or write. The document ID is the normalized code: trimmed, uppercased, and without spaces and dashes, so `abcd-2345` and `ABCD 2345` name the same code. A normalized code has 4 to 32 letters and digits.

| Field | Type | Purpose |
| --- | --- | --- |
| `studyId` | string | The study the code enrolls participants in. Required. |
| `participantId` | string | An optional researcher label for the participant, copied into their enrollment. |
| `maxUses` | number | How many participants may enroll with the code. Absent for any number. |
| `useCount` | number | How many have, maintained by `enrollInStudy`. Absent counts as 0. |
| `expiresAt` | timestamp | When the code stops working. Absent for never. |
| `disabled` | boolean | `true` withdraws the code. |
| `createdAt` | timestamp | When the code was issued. |

A `null` optional field counts as absent. A code with a field of the wrong type is treated like a code that does not exist, and the functions log it.

Two authenticated callables take the code as the participant typed it:

- `lookupEnrollmentCode` takes `{code}` and returns `{studyId, participantId, alreadyEnrolled}` without using the code up, so the app can show the study's consent first. A participant who already enrolled with this code, for example before reinstalling the app, gets `alreadyEnrolled: true` even once the code has expired or been used up.
- `enrollInStudy` takes `{code, consentFile}`, where `consentFile` is optional, and returns `{studyId, participantId, enrolledAtMillis}`. In one transaction it uses up one use of the code and records the enrollment in `users/{uid}`. Enrolling again in the same study returns the enrollment unchanged, without using up a code or replacing the consent form. An account enrolled in one study cannot enroll in another. A first enrollment requires a consent form, unless the code has `consentOutsideApp: true`. A consent form has to be a PDF under `studies/{studyId}/consents/{uid}/` that the participant has already uploaded to the study bucket (`STORAGE_BUCKET`, by default `<project>.firebasestorage.app`), the one the storage triggers use.

| Failure | Error code |
| --- | --- |
| The caller is not signed in. | `unauthenticated` |
| The code or the consent form path is malformed. | `invalid-argument` |
| The code does not exist or is disabled. | `not-found` |
| The code has expired, the account is enrolled in another study, or the consent form has not been uploaded. | `failed-precondition` |
| The code has been used up. | `resource-exhausted` |

Researchers issue codes with [`create-enrollment-codes.ts`](functions/scripts/create-enrollment-codes.ts). It authenticates with Application Default Credentials, for example after `gcloud auth application-default login`, or writes to the Firestore emulator when `FIRESTORE_EMULATOR_HOST` is set. It never overwrites an existing code and prints the codes it created as CSV with the columns `code` and `participantId`:

```bash
cd functions
npx tsx scripts/create-enrollment-codes.ts --project <project-id> --study edu.stanford.plainly.spineAI \
  --count 20 --participant-prefix SPINE- --expires 2027-06-30T23:59:59-07:00 > ~/spine-codes.csv
```

`--participant-prefix` labels the participants `SPINE-001`, `SPINE-002`, and so on, and `--start-index` continues the numbering of an earlier batch. Each code admits one participant unless `--max-uses` says otherwise and has 8 characters unless `--length` says otherwise, drawn from letters and digits without the easily confused 0, O, 1, and I. An `--expires` date without a time means midnight UTC. Codes for a study that collects consent outside the app need `--consent-outside-app`, which stores `consentOutsideApp: true` on the code; without it, a participant's first enrollment requires their signed consent form.

`--qr-codes <directory>` also saves each code as a QR code image, named after the participant and the code, such as `SPINE-001_ABCD2345.png`. Participants scan it in Plainly instead of typing the code; the server checks the code either way. The image holds `{"s": "<study>", "c": "<code>"}`.

Anyone with a code can enroll with it, so keep the CSV and the images with the study's participant records, outside this repository.

### Participant Data

The app stores each participant's data under their own user document. The Firestore and Storage rules give every participant access to their own data only:

| Path | Written by | Contents |
| --- | --- | --- |
| `users/{uid}` | `enrollInStudy` only | `enrollment`: `studyId`, `participantId`, `enrollmentCode`, `enrolledAt`, and `consentFile`, the Storage path of the signed consent form or `null`. The participant can read it. |
| `users/{uid}/chats/{chatId}` | The enrolled participant | `studyId`, which must be the enrolled study, `createdAt`, `lastActivityAt`, and optionally a `title` of at most 200 characters and a `preview` of at most 500. Only `lastActivityAt`, `title`, and `preview` can change, and chats cannot be deleted. |
| `users/{uid}/chats/{chatId}/messages/{messageId}` | The participant | `role`, either `user` or `assistant`, `content` of at most 100,000 characters, and `createdAt`. Messages cannot be changed or deleted. |
| `users/{uid}/flaggedChats/{chatId}` | `chat` only | Which chats the [safety check](#safety-check) flagged, so the app can offer help again: `studyId`, the `categories`, and `lastFlaggedAt`. The participant can read it. |
| `users/{uid}/surveyResponses/{surveyId}-{occurrence}` | The enrolled participant | `studyId`, `surveyId`, `occurrence`, an integer of at least 0, `startedAt`, `completedAt`, the `answers` list, and optionally a `questionnaireResponse` string. Responses cannot be changed or deleted. |
| `studies/{studyId}/consents/{uid}/{file}.pdf` in Storage | The participant | The signed consent form, an `application/pdf` file under 20 MiB. It cannot be replaced, and clients cannot read it back. |

Enrollment codes, safety flags, the indexed study context, and the functions' own records stay out of every client's reach.

## Development

### Requirements

- [Node.js 24](https://nodejs.org/)
- [Firebase CLI](https://firebase.google.com/docs/cli)
- A Firebase project with Authentication, Functions, Firestore, and Storage
- An OpenAI-compatible API key

### Configure Local Secrets

Create the local Functions secret file from the provided example:

```bash
cp functions/.secret.local.example functions/.secret.local
```

Replace the placeholders in `functions/.secret.local` with a development `OPENAI_API_KEY` and the `OPENAI_BASE_URL` that key belongs to. Leave `OPENAI_REALTIME_API_KEY` empty to mint voice sessions with the same pair, or set it together with its `OPENAI_REALTIME_BASE_URL`. Both are secrets, so neither has a value until you set one: a missing base URL leaves the OpenAI SDK on its own default endpoint, where a gateway key is rejected as unauthenticated. Never commit this file.

### Run the Backend

Install the dependencies and start the Authentication, Functions, and Firestore emulators:

```bash
npm --prefix functions install
sh run-emulator.sh
```

To include the Storage emulator for document-indexing work, run:

```bash
npm --prefix functions run build
firebase emulators:start --only auth,functions,firestore,storage
```

For deterministic client end-to-end tests, set `PLAINLY_MOCK_CHAT_RESPONSE`
before starting the emulator. The Functions emulator then returns that text as
an OpenAI-compatible response without making an external API request. This
override is ignored outside the Firebase emulator.

### Run the Web Client

In a separate terminal:

```bash
npm --prefix web install
npm --prefix web run dev
```

The web client connects to the local Authentication and Functions emulators and uses mock FHIR tool responses. Its default study identifier is `edu.stanford.plainly.spineAI`, and its default model is `gpt-5.5`.

The voice panel starts a Realtime API session over WebRTC in the browser and forwards every turn through the RAG-enabled chat. It needs the emulator running with a real key that can reach a realtime model; under `PLAINLY_MOCK_CHAT_RESPONSE` the minted secret is a stand-in the provider rejects. Without a microphone a turn can be typed instead. Sessions cost audio tokens, so keep them short.

### Validate Changes

```bash
npm --prefix functions run build
npm --prefix functions run lint
npm --prefix functions run test:coverage
firebase emulators:exec --project demo-plainly --only auth,functions,firestore,storage \
  "npm --prefix functions run test:integration"
npm --prefix web run build
npm --prefix web test
npm --prefix web run lint
```

## Configuration

| Name | Location | Purpose |
| --- | --- | --- |
| `OPENAI_API_KEY` | Firebase Functions secret | Generates model responses and document embeddings. |
| `OPENAI_BASE_URL` | Firebase Functions secret | Selects the OpenAI-compatible API endpoint, for example `https://aiapi-prod.stanford.edu/v1`. |
| `OPENAI_REALTIME_API_KEY` | Firebase Functions secret | Mints voice sessions when set; empty shares `OPENAI_API_KEY`. |
| `OPENAI_REALTIME_BASE_URL` | Firebase Functions secret | The endpoint voice sessions are minted for and stream to, for example `https://api.openai.com/v1`; empty shares `OPENAI_BASE_URL`. |
| `OPENAI_RESPONSES_STREAMING_SUPPORTED` | Functions environment | Defaults to trying streaming and falling back when the gateway rejects it before emitting an event. Set to `false` to skip the probe and synthesize events directly from a non-streaming response. |
| `FIREBASE_PROJECT_ID` | GitHub environment variable | Selects the Firebase project used by deployment workflows. |
| `GOOGLE_APPLICATION_CREDENTIALS_BASE64` | GitHub environment secret | Authenticates automated Firebase deployments. |
| `SAFETY_MODEL` | Functions environment | Overrides `gpt-4o` as the model of the safety check. It has to be served by `OPENAI_BASE_URL`, support structured output, and answer within six seconds. |
| `STORAGE_BUCKET` | Functions environment | Overrides the default `<project>.firebasestorage.app` bucket. |
| `STORAGE_REGION` | Functions environment | Overrides the default `us-central1` Storage trigger region. |
| `VERBOSE_LOGGING` | Functions environment | Enables detailed request and retrieval logging when set to `true`. |
| `VITE_STUDY_ID` | Web environment | Overrides the web client's default study identifier. |
| `VITE_LLM_MODEL` | Web environment | Overrides the web client's default `gpt-5.5` model. The value must also be enabled by the Functions allowlist. |

The voice layer shares `OPENAI_API_KEY` and `OPENAI_BASE_URL` until `OPENAI_REALTIME_API_KEY` is set, at which point voice sessions are minted with the realtime pair while chat stays where it is. Whichever key mints them must be enabled for a realtime model such as `gpt-realtime-mini` and for `gpt-4o-mini-transcribe`, and its endpoint must serve the realtime paths; clients stream audio to the endpoint the session was minted for. A realtime key without its base URL is refused rather than sent to the SDK's default endpoint. All four secrets must exist before a deployment; set the realtime key to an empty value to share the chat pair.

Configure the secrets with:

```bash
firebase functions:secrets:set OPENAI_API_KEY
firebase functions:secrets:set OPENAI_BASE_URL
firebase functions:secrets:set OPENAI_REALTIME_API_KEY
firebase functions:secrets:set OPENAI_REALTIME_BASE_URL
```

The deployment workflow validates the project before deploying. Pushes to `main` deploy to staging. The [production workflow](.github/workflows/production.yml) deploys stable GitHub releases to production.

## Project Structure

| Path | Purpose |
| --- | --- |
| [`functions/src/functions`](functions/src/functions) | Callable chat, realtime session, and enrollment functions and Storage triggers. |
| [`functions/src/services`](functions/src/services) | Chat, safety check, realtime session, enrollment, extraction, chunking, embedding, indexing, and context services. |
| [`functions/scripts`](functions/scripts) | Researcher tools, such as creating enrollment codes and managing RAG document metadata. |
| [`web`](web) | Optional React comparison client for local development. |
| [`firestore.rules`](firestore.rules) | Firestore access rules. |
| [`storage.rules`](storage.rules) | Cloud Storage access rules. |
| [`.github/workflows`](.github/workflows) | Build, security analysis, link checking, and deployment automation. |

## Contributing

Contributions to this project are welcome. Please make sure to read the [contribution guidelines](https://github.com/SchmiedmayerLab/.github/blob/main/CONTRIBUTING.md) and the [contributor covenant code of conduct](https://github.com/SchmiedmayerLab/.github/blob/main/CODE_OF_CONDUCT.md) first. You can find a list of contributors in the [CONTRIBUTORS.md](CONTRIBUTORS.md) file.

## License

This project is licensed under the MIT License. See [LICENSE.md](LICENSE.md) for more information.

## Citation

If you use this software, please cite it using the metadata in [CITATION.cff](CITATION.cff), which GitHub surfaces through the [*Cite this repository*](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-citation-files) button.

## Our Research

For more information, visit the [Schmiedmayer Lab GitHub organization](https://github.com/SchmiedmayerLab).

![Schmiedmayer Lab](https://raw.githubusercontent.com/SchmiedmayerLab/.github/main/assets/footer-light.png#gh-light-mode-only)
![Schmiedmayer Lab](https://raw.githubusercontent.com/SchmiedmayerLab/.github/main/assets/footer-dark.png#gh-dark-mode-only)
