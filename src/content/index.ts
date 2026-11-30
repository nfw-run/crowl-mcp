import { createContentClient, type ContentClient } from "./client.js";
import type { DocumentName, Documents } from "./schemas.js";
import { requestSignal } from "../core/requestContext.js";

export { ContentUnavailable, createContentClient, type ContentClient } from "./client.js";
export type { DocumentName, Documents } from "./schemas.js";

/**
 * The server's one content client: every tool reads the website's documents
 * through it. `setContentClient` swaps it (the tests feed it fixtures).
 */
let client: ContentClient = createContentClient();

export function setContentClient(next: ContentClient): void {
  client = next;
}

export const content = {
  // A caller that is waiting stops when its request does (disconnected, or past its deadline); the fetch itself is shared and goes on.
  get: <N extends DocumentName>(name: N): Promise<Documents[N]> => client.get(name, requestSignal()),
  warm: (): Promise<DocumentName[]> => client.warm(),
};
