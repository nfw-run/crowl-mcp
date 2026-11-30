import type { PostHog } from "posthog-node";

/**
 * A `posthog-node` module whose client is the real class, so `@posthog/mcp`
 * sees everything it expects of one, with nothing sent over the network: every
 * `capture` and `captureImmediate` is handed to `onCapture` instead, `flush` and
 * `shutdown` do nothing.
 *
 * `vi.mock("posthog-node", async (original) => (await import("./helpers/posthog.js")).fakePostHog(onCapture, await original()))`
 */
export function fakePostHog(onCapture: (message: Record<string, unknown>) => void, real: typeof import("posthog-node")) {
  class FakePostHog extends real.PostHog {
    // Instance fields, not methods: the real client may define these as fields of its own.
    override capture = ((message: Parameters<PostHog["capture"]>[0]) => void onCapture(message as unknown as Record<string, unknown>)) as PostHog["capture"];
    override captureImmediate = (async (message: Parameters<PostHog["captureImmediate"]>[0]) => void onCapture(message as unknown as Record<string, unknown>)) as PostHog["captureImmediate"];
    override flush = (async () => {}) as PostHog["flush"];
    override shutdown = (async () => {}) as PostHog["shutdown"];
  }
  return { ...real, PostHog: FakePostHog };
}
