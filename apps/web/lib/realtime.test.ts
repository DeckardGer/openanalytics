import { realtimeSnapshotFixture } from "@openanalytics/contracts";
import { expect, it } from "vitest";
import { toFrame } from "./realtime";

function privateFrame(row: object) {
  const data = JSON.stringify({ ...realtimeSnapshotFixture, present: [row] });
  return toFrame({ data }, "private");
}

it("keeps snapshots from older gateways and defaults missing location fields to null", () => {
  const row = { ...realtimeSnapshotFixture.present[0] };
  delete row.city;
  delete row.lat;
  delete row.lng;
  expect(privateFrame(row)).toMatchObject({
    type: "snapshot",
    data: { present: [{ ...row, city: null, lat: null, lng: null }] },
  });
});

it("ignores new present-row fields without dropping the snapshot", () => {
  const row = realtimeSnapshotFixture.present[0];
  expect(privateFrame({ ...row, future_field: true })).toEqual({
    type: "snapshot",
    data: { ...realtimeSnapshotFixture, present: [row] },
    id: null,
  });
});
