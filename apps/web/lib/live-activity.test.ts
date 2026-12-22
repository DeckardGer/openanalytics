import { realtimeSnapshotFixture } from "@openanalytics/contracts";
import { describe, expect, it } from "vitest";
import { liveActivity, newActivity } from "./live-activity";
import { toFrame } from "./realtime";

const view = (id: string, visitor: string, second: number, path = "/") => ({
  event_id: id,
  visitor,
  occurred_at: `2026-07-20T10:00:${String(second).padStart(2, "0")}.000Z`,
  path,
});
const action = (id: string, visitor: string, second: number, name: string) => ({
  ...view(id, visitor, second),
  name,
  path: null,
});

describe("live activity", () => {
  it("puts views and events in the order they happened, newest first", () => {
    const list = liveActivity({
      events: [view("v2", "a", 30, "/pricing"), view("v1", "a", 10)],
      actions: [action("a1", "b", 20, "signup"), action("a2", "a", 40, "oa:outbound_link")],
    });
    expect(list.map((item) => [item.id, item.kind, item.label])).toEqual([
      ["a2", "action", "Outbound link click"],
      ["v2", "view", "/pricing"],
      ["a1", "action", "signup"],
      ["v1", "view", "/"],
    ]);
    expect(liveActivity(null)).toEqual([]);
    // A gateway from before events were on the stream.
    expect(liveActivity({ events: [view("v1", "a", 10)] })).toHaveLength(1);
  });

  it("announces nothing already there, then the newest thing per person", () => {
    const before = liveActivity({ events: [view("v1", "a", 10)] });
    expect(newActivity(before, null).size).toBe(0);

    const seen = new Set(before.map((item) => item.id));
    const after = liveActivity({
      events: [view("v3", "a", 30, "/new"), view("v2", "a", 20), view("v1", "a", 10)],
      actions: [action("a1", "b", 25, "signup")],
    });
    expect([...newActivity(after, seen)].map(([who, item]) => [who, item.id])).toEqual([
      ["a", "v3"],
      ["b", "a1"],
    ]);
  });
});

describe("a private snapshot from another version", () => {
  const frame = (data: unknown) =>
    toFrame({ data: JSON.stringify(data) }, "private");

  it("is read when it lacks the newest field", () => {
    const { actions: _newest, ...older } = realtimeSnapshotFixture;
    expect(frame(older)).toMatchObject({ type: "snapshot", data: { actions: [] } });
  });

  it("is read when it carries a field this build does not know", () => {
    const read = frame({ ...realtimeSnapshotFixture, later: [1] });
    expect(read).toMatchObject({ type: "snapshot", data: { active_visitors: 128 } });
    expect(read).not.toHaveProperty("data.later");
  });
});
