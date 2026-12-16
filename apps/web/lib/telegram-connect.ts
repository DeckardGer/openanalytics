/**
 * "Connect Telegram" (alerts, migration 0056), as one small state machine the
 * settings screen subscribes to.
 *
 * It exists because of a loop. The screen used to mint the connect link from a
 * React effect whose dependency was a callback rebuilt on every render: each
 * render re-ran the effect, each run POSTed a new link, and each response
 * re-rendered. Nothing about minting a link belongs to rendering. So the
 * sequence lives here, outside React, with the two properties the screen needs
 * guaranteed rather than hoped for:
 *
 * - **One link per ask.** `start()` mints only if there is no link and no mint
 *   in flight, so it is safe to call from an effect that runs again (and from
 *   React's strict mode, which mounts, unmounts and mounts). A new link is
 *   minted by `renew()` and by nothing else — not by a re-render, and not by a
 *   mint that failed: an endpoint answering 429 is not retried in a loop.
 * - **One poll at a time, and it stops.** The link is polled while it is
 *   pending, never with two requests in flight, and not at all once it is
 *   connected, expired or the screen is gone. An expiry is noticed from the
 *   link's own `expires_at`, without waiting for the server to say so.
 *
 * Framework-free on purpose: the tests drive it with a fake clock.
 */

export interface TelegramConnectLink {
  readonly id: string;
  readonly url: string;
  readonly group_url: string;
  readonly bot_username: string;
  readonly expires_at: string;
}

export type TelegramConnectState =
  | { readonly phase: "creating" }
  | { readonly phase: "pending"; readonly link: TelegramConnectLink }
  | { readonly phase: "connected"; readonly link: TelegramConnectLink }
  | { readonly phase: "expired"; readonly link: TelegramConnectLink }
  | { readonly phase: "error"; readonly error: unknown };

export interface TelegramConnectDeps {
  /** Mints a link (`POST …/alerts/telegram/links`). */
  readonly create: () => Promise<TelegramConnectLink>;
  /** Reads a link's status (`GET …/alerts/telegram/links/{id}`). */
  readonly poll: (
    linkId: string
  ) => Promise<{ readonly status: "pending" | "connected" | "expired" }>;
  /** Called once, when the worker has attached the chat. */
  readonly onConnected: () => void;
  /** Milliseconds between polls; 2.5 seconds unless told otherwise. */
  readonly pollMs?: number;
}

export interface TelegramConnect {
  /** Begins, or resumes after `dispose()`. Mints at most one link. */
  start(): void;
  /** Mints a fresh link, from `expired` or `error` only. */
  renew(): void;
  /** Stops polling. A later `start()` picks up where this left off. */
  dispose(): void;
  /**
   * Replaces the connected callback. A component's callback is a new function
   * on every render; it hands the latest one here from an effect, and the flow
   * itself never restarts because of it.
   */
  setOnConnected(listener: () => void): void;
  getState(): TelegramConnectState;
  subscribe(listener: () => void): () => void;
}

const DEFAULT_POLL_MS = 2_500;

export function createTelegramConnect(deps: TelegramConnectDeps): TelegramConnect {
  const pollMs = deps.pollMs ?? DEFAULT_POLL_MS;
  const listeners = new Set<() => void>();
  let state: TelegramConnectState = { phase: "creating" };
  let active = false;
  let minting = false;
  let polling = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  let notified = false;
  let onConnected = deps.onConnected;

  const set = (next: TelegramConnectState) => {
    state = next;
    for (const listener of listeners) listener();
  };

  const stopPolling = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };

  const tick = () => {
    if (state.phase !== "pending") {
      stopPolling();
      return;
    }
    const link = state.link;
    if (Date.parse(link.expires_at) <= Date.now()) {
      stopPolling();
      set({ phase: "expired", link });
      return;
    }
    if (polling) return;
    polling = true;
    deps.poll(link.id).then(
      (result) => {
        polling = false;
        // The screen closed, or the link was renewed, while this was in flight.
        if (!active || state.phase !== "pending" || state.link.id !== link.id) return;
        if (result.status === "connected") {
          stopPolling();
          set({ phase: "connected", link });
          if (!notified) {
            notified = true;
            onConnected();
          }
        } else if (result.status === "expired") {
          stopPolling();
          set({ phase: "expired", link });
        }
      },
      () => {
        // A poll that failed is simply asked again on the next beat.
        polling = false;
      }
    );
  };

  const startPolling = () => {
    if (!active || timer !== null || state.phase !== "pending") return;
    timer = setInterval(tick, pollMs);
  };

  const mint = () => {
    if (minting) return;
    minting = true;
    set({ phase: "creating" });
    deps.create().then(
      (link) => {
        minting = false;
        set({ phase: "pending", link });
        startPolling();
      },
      (error: unknown) => {
        minting = false;
        set({ phase: "error", error });
      }
    );
  };

  return {
    start() {
      active = true;
      // Only the very first start mints. A failed mint waits for `renew()`.
      if (state.phase === "creating" && !minting) mint();
      else startPolling();
    },
    renew() {
      if (state.phase !== "expired" && state.phase !== "error") return;
      stopPolling();
      notified = false;
      mint();
    },
    dispose() {
      active = false;
      stopPolling();
    },
    setOnConnected(listener) {
      onConnected = listener;
    },
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
