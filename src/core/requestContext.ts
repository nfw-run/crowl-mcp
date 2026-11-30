import { AsyncLocalStorage } from "node:async_hooks";

/**
 * What a request carries down to every call it makes: who it is for, the moment
 * it must be answered by and the signal that says the caller went away. Kept in
 * one place so that the dashboard calls, the backend calls, the content reads
 * and the opt out check all stop when the request does (`route.ts` sets it,
 * `tools.ts` and the `core/` modules read it).
 */

/**
 * The request is answered by this long after it arrived: 120 seconds, with
 * nothing but the reverse proxy in front (whose read timeout must be longer:
 * 135 seconds in our nginx). Our JSON answers send nothing until they are
 * complete, so the answer must be written before the proxy gives up.
 * Every per call budget (the dashboard calls, the long poll of `run_check`, the
 * backend, the content reads) is a share of what is left of it, never a number
 * of its own.
 */
export const DEADLINE_MS = 120_000;

/**
 * Who a tool call is for, as the backend's introspection of the bearer says
 * (`auth.ts`): `relayAs` is exactly what goes in `X-NFW-Client-IP` for the audit
 * service (`key:<id>` or `user:<id>`), `subject` is who the caller is. The
 * caller is the person as far as limits go; no IP address is read.
 */
export type ToolContext = {
  relayAs: string;
  subject?: string;
  kind?: "oauth" | "apiKey";
  /** When the request must be answered by (epoch milliseconds): every outgoing call is cut short before it. Unset in direct calls. */
  deadline?: number;
  /** Aborted when the caller disconnects or the deadline fires: every outgoing call is cancelled with it. */
  signal?: AbortSignal;
};

/**
 * The context of the call being answered, for the helpers that are not handed
 * it (`server.ts` runs every tool inside it), so a call deep in a helper still
 * honours the request's deadline and cancellation.
 */
const activeContext = new AsyncLocalStorage<ToolContext>();

/** Runs `run` with `context` as the context of every outgoing call it makes. */
export function withToolContext<T>(context: ToolContext, run: () => T): T {
  return activeContext.run(context, run);
}

export const currentContext = (): ToolContext | undefined => activeContext.getStore();

/** Milliseconds left until the request's deadline, `Infinity` when there is none. */
export function timeLeft(context: ToolContext | undefined = currentContext()): number {
  return context?.deadline === undefined ? Infinity : context.deadline - Date.now();
}

/** The share of the time left that is never spent waiting on another service, so the answer can still be written. */
const DEADLINE_MARGIN_MS = 300;
const MIN_LIMIT_MS = 50;

/**
 * A signal that aborts after `limitMs`, or sooner when the request's deadline is
 * near, or when the request itself is cancelled (`context.signal`) or `extra` aborts.
 */
export function boundedSignal(limitMs: number, context: ToolContext | undefined = currentContext(), extra?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(Math.max(MIN_LIMIT_MS, Math.min(limitMs, timeLeft(context) - DEADLINE_MARGIN_MS)));
  const signals = [timeout, context?.signal, extra].filter((signal): signal is AbortSignal => signal !== undefined);
  return signals.length === 1 ? timeout : AbortSignal.any(signals);
}

/** A signal for a shared wait (a read other callers also wait on): the request's cancellation and its deadline, never a limit of its own; `undefined` when it has neither. */
export function requestSignal(context: ToolContext | undefined = currentContext()): AbortSignal | undefined {
  if (!context) return undefined;
  const signals = [context.signal, context.deadline === undefined ? undefined : AbortSignal.timeout(Math.max(MIN_LIMIT_MS, timeLeft(context) - DEADLINE_MARGIN_MS))].filter(
    (signal): signal is AbortSignal => signal !== undefined,
  );
  return signals.length === 0 ? undefined : signals.length === 1 ? signals[0] : AbortSignal.any(signals);
}

/**
 * Waits for `promise`, or rejects with the signal's reason as soon as it aborts.
 * The promise itself keeps running (it may be shared with other callers), so a
 * waiter that leaves never cancels what others wait on.
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(signal.reason);
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}
