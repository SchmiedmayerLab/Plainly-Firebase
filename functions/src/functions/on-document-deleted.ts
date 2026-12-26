//
// This source file is part of the Plainly Firebase open-source project
//
// SPDX-FileCopyrightText: 2026 Stanford University and the project authors (see CONTRIBUTORS.md)
//
// SPDX-License-Identifier: MIT
//

import {onObjectDeleted} from "firebase-functions/v2/storage";
import {SERVICE_ACCOUNT, STORAGE_BUCKET, STORAGE_FILE_PATH_PATTERN, STORAGE_REGION} from "../env";
import {ContextStore} from "../services/context/context-store";
import {createContextStore} from "../services/create-services";

export const onDocumentDeleted = onObjectDeleted(
  {
    bucket: STORAGE_BUCKET,
    region: STORAGE_REGION,
    serviceAccount: SERVICE_ACCOUNT,
  },
  async (event) => handleDocumentDeletion(event.data.name),
);

export async function handleDocumentDeletion(
  name: string,
  contextStoreFor: (studyId: string) => Pick<ContextStore, "delete"> = createContextStore,
): Promise<void> {
  const match = name.match(STORAGE_FILE_PATH_PATTERN);
  const studyId = match?.groups?.studyId;

  if (!match || !studyId) {
    console.log(`[Storage] Skipping unmatched path: ${name}`);
    return;
  }

  console.log(
    `[Storage] Removing embeddings for deleted file ${name}`,
  );

  try {
    const contextStore = contextStoreFor(studyId);
    await contextStore.delete(name);
    console.log(
      `[Storage] Embeddings removed for ${name}`,
    );
  } catch (error) {
    console.error(
      `[Storage] Error removing embeddings for ${name}:`,
      error,
    );
    throw error;
  }
}
