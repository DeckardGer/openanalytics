import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTelegramConnect,
  type TelegramConnectLink,
  type TelegramConnectState,
} from "./telegram-connect";

/**
 * "Connect Telegram", as the settings screen drives it: one link is minted,
 * it is polled until the worker has seen `/start`, and an expired one is
 * renewed only when asked.
 */

const link = (id: string, expiresInMs = 15 * 60_000): TelegramConnectLink => ({
  id,
  url: `https://t.me/oa_bot?start=${id}`,
  group_url: `https://t.me/oa_bot?startgroup=${id}`,
  bot_username: "oa_bot",
  expires_at: new Date(Date.now() + expiresInMs).toISOString(),
});

function harness(options: {
  statuses?: ("pending" | "connected" | "expired")[];
  create?: () => Promise<TelegramConnectLink>;
} = {}) {
  let minted = 0;
  const polls: string[] = [];
  const states: TelegramConnectState["phase"][] = [];
  let connected = 0;
  const statuses = [...(options.statuses ?? [])];
  const connect = createTelegramConnect({
    create:
      options.create ??
      (async () => {
        minted += 1;
        return link(`link-${String(minted)}`);
      }),
    poll: async (id) => {
      polls.push(id);
      return { status: statuses.shift() ?? "pending" };
    },
    onConnected: () => {
      connected += 1;
    },
  });
  connect.subscribe(() => states.push(connect.getState().phase));
  return {
    connect,
    polls,
    states,
    minted: () => minted,
    connected: () => connected,
  };
}

describe("telegram connect", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00Z"));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("mints exactly one link, however often it is started", async () => {
    const h = harness();
    // What a component does: start in an effect. Re-renders re-run effects,
    // and React's strict mode mounts, unmounts and mounts again.
    h.connect.start();
    h.connect.start();
    h.connect.dispose();
    h.connect.start();
    await vi.advanceTimersByTimeAsync(0);
    h.connect.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.minted()).toBe(1);
    const state = h.connect.getState();
    expect(state.phase).toBe("pending");
    expect(state.phase === "pending" ? state.link.id : null).toBe("link-1");
  });

  it("polls the link until the worker has connected the chat, then stops", async () => {
    const h = harness({ statuses: ["pending", "pending", "connected"] });
    h.connect.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.polls).toEqual([]);
    await vi.advanceTimersByTimeAsync(2_500);
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.connect.getState().phase).toBe("pending");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.connect.getState().phase).toBe("connected");
    expect(h.connected()).toBe(1);
    // Nothing further is asked of the server, and the callback fires once.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.polls).toEqual(["link-1", "link-1", "link-1"]);
    expect(h.connected()).toBe(1);
    expect(h.minted()).toBe(1);
  });

  it("stops at an expired link and mints a new one only when asked", async () => {
    const h = harness({ statuses: ["pending", "expired"] });
    h.connect.start();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.connect.getState().phase).toBe("expired");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.polls).toHaveLength(2);
    expect(h.minted()).toBe(1);

    h.connect.renew();
    h.connect.renew();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.minted()).toBe(2);
    const state = h.connect.getState();
    expect(state.phase === "pending" ? state.link.id : null).toBe("link-2");
    await vi.advanceTimersByTimeAsync(2_500);
    expect(h.polls.at(-1)).toBe("link-2");
  });

  it("knows a link has expired from its own clock, without waiting to be told", async () => {
    let minted = 0;
    const h = harness({
      create: async () => {
        minted += 1;
        return link(`short-${String(minted)}`, 6_000);
      },
    });
    h.connect.start();
    await vi.advanceTimersByTimeAsync(7_500);
    expect(h.connect.getState().phase).toBe("expired");
    const asked = h.polls.length;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.polls).toHaveLength(asked);
  });

  it("never has two polls in flight, and survives one that fails", async () => {
    let inFlight = 0;
    let most = 0;
    let calls = 0;
    const connect = createTelegramConnect({
      create: async () => link("slow"),
      poll: async () => {
        calls += 1;
        inFlight += 1;
        most = Math.max(most, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 6_000));
        inFlight -= 1;
        if (calls === 1) throw new Error("network");
        return { status: "pending" as const };
      },
      onConnected: () => undefined,
    });
    connect.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(most).toBe(1);
    expect(calls).toBeGreaterThan(1);
    expect(connect.getState().phase).toBe("pending");
    connect.dispose();
  });

  it("calls whichever connected callback it was last handed, once", async () => {
    const h = harness({ statuses: ["connected"] });
    const calls: string[] = [];
    h.connect.start();
    // A component re-renders, and hands over a new function each time.
    h.connect.setOnConnected(() => calls.push("first render"));
    h.connect.setOnConnected(() => calls.push("latest render"));
    await vi.advanceTimersByTimeAsync(2_500);
    expect(calls).toEqual(["latest render"]);
    expect(h.minted()).toBe(1);
  });

  it("shows a failed mint, and tries again on renew", async () => {
    let attempts = 0;
    const h = harness({
      create: async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("rate limited");
        return link("after-retry");
      },
    });
    h.connect.start();
    await vi.advanceTimersByTimeAsync(0);
    const failed = h.connect.getState();
    expect(failed.phase).toBe("error");
    // Not retried on its own: no loop of POSTs behind a failing endpoint.
    await vi.advanceTimersByTimeAsync(60_000);
    h.connect.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(1);
    h.connect.renew();
    await vi.advanceTimersByTimeAsync(0);
    expect(attempts).toBe(2);
    expect(h.connect.getState().phase).toBe("pending");
  });

  it("stops polling once disposed, and ignores a mint that lands afterwards", async () => {
    let release: (value: TelegramConnectLink) => void = () => undefined;
    const h = harness({
      create: () =>
        new Promise<TelegramConnectLink>((resolve) => {
          release = resolve;
        }),
    });
    h.connect.start();
    h.connect.dispose();
    release(link("late"));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.polls).toEqual([]);
    expect(h.connected()).toBe(0);
  });
});
