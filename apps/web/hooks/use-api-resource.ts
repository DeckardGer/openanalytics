"use client";

import { useRouter } from "next/navigation";
import * as React from "react";
import { isUnauthenticated, presentError, type ErrorPresentation } from "@/lib/api";
import { useRefreshEpoch } from "@/lib/refresh";

/**
 * One `/v1` read, with the three states every screen has to design for.
 *
 * `401 UNAUTHENTICATED` is not one of them: it means the session is gone, so
 * the hook routes to `/login` instead of rendering an error. That redirect is
 * UX only — the api re-authorizes every request server-side.
 */
export type ApiResource<T> =
  | { status: "loading" }
  | { status: "ready"; data: T }
  | { status: "error"; error: ErrorPresentation; retry: () => void };

type Settled<T> =
  | { status: "ready"; data: T }
  | { status: "error"; error: ErrorPresentation };

/** How long a retryable failure waits before its one automatic second ask. */
export const AUTO_RETRY_DELAY_MS = 1_500;

export type ApiResourceOptions = {
  /**
   * Ask once more, after `AUTO_RETRY_DELAY_MS`, when a read fails with an
   * error the contract calls retryable (a shed `503`, a rate limit), before
   * the failure is shown. Once per request, never a loop: a gateway shedding
   * load is not helped by every card asking again and again. The state stays
   * `loading` while it waits, so a failure the second ask cures never shows.
   */
  autoRetry?: boolean;
};

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        reject(signal.reason);
      },
      { once: true }
    );
  });
}

/**
 * `load` must be stable — wrap it in `useCallback` at the call site, or the
 * request refires on every render.
 */
export function useApiResource<T>(
  load: (signal: AbortSignal) => Promise<T>,
  options: ApiResourceOptions = {}
): ApiResource<T> {
  const autoRetry = options.autoRetry === true;
  const router = useRouter();
  const [attempt, setAttempt] = React.useState(0);
  // The dashboard-wide refresh pulse: part of the request identity, so a
  // bump re-runs this read the way `retry()` does, for every mounted hook.
  const epoch = useRefreshEpoch();

  // One identity per in-flight request. Results are tagged with the token they
  // were fetched under, so a stale answer cannot paint over a newer request and
  // "loading" is derived rather than assigned — no setState in the effect body.
  const token = React.useMemo(
    () => ({ load, attempt, epoch }),
    [load, attempt, epoch]
  );
  const [settled, setSettled] = React.useState<{
    token: unknown;
    result: Settled<T>;
  } | null>(null);

  React.useEffect(() => {
    const controller = new AbortController();

    const first = token.load(controller.signal);
    const answer = autoRetry
      ? first.catch(async (error: unknown) => {
          if (controller.signal.aborted || !presentError(error).retryable) throw error;
          await wait(AUTO_RETRY_DELAY_MS, controller.signal);
          return token.load(controller.signal);
        })
      : first;

    answer.then(
      (data) => {
        if (controller.signal.aborted) return;
        setSettled({ token, result: { status: "ready", data } });
      },
      (error: unknown) => {
        if (controller.signal.aborted) return;
        if (isUnauthenticated(error)) {
          router.replace("/login");
          return;
        }
        setSettled({
          token,
          result: { status: "error", error: presentError(error) },
        });
      }
    );

    return () => controller.abort();
  }, [token, router, autoRetry]);

  const retry = React.useCallback(() => setAttempt((n) => n + 1), []);

  const current = settled?.token === token ? settled.result : null;
  if (current === null) return { status: "loading" };
  return current.status === "error" ? { ...current, retry } : current;
}
