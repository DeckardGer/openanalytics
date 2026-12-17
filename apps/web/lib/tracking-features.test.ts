import {
  MAX_HEARTBEAT_INTERVAL_SECONDS,
  MIN_HEARTBEAT_INTERVAL_SECONDS,
} from "@openanalytics/contracts";
import { describe, expect, it } from "vitest";

import {
  HEARTBEAT_CHOICES,
  SAMPLING_CHOICES,
  featurePatch,
  heartbeatChoices,
  samplingChoices,
} from "./tracking-features";

describe("tracking feature choices", () => {
  it("offers 15, 30 and 60 seconds, every one inside the published bounds", () => {
    expect(HEARTBEAT_CHOICES).toEqual([15, 30, 60]);
    for (const seconds of HEARTBEAT_CHOICES) {
      expect(Number.isInteger(seconds)).toBe(true);
      expect(seconds).toBeGreaterThanOrEqual(MIN_HEARTBEAT_INTERVAL_SECONDS);
      expect(seconds).toBeLessThanOrEqual(MAX_HEARTBEAT_INTERVAL_SECONDS);
    }
    expect(heartbeatChoices(15).map((choice) => choice.label)).toEqual([
      "15 s",
      "30 s",
      "60 s",
    ]);
  });

  it("offers 100, 50 and 10 percent as fractions the API accepts", () => {
    expect(SAMPLING_CHOICES).toEqual([1, 0.5, 0.1]);
    for (const fraction of SAMPLING_CHOICES) {
      expect(fraction).toBeGreaterThan(0);
      expect(fraction).toBeLessThanOrEqual(1);
    }
    expect(samplingChoices(1).map((choice) => choice.label)).toEqual([
      "100%",
      "50%",
      "10%",
    ]);
  });

  it("keeps a value set through the API on screen instead of showing a choice that is not stored", () => {
    expect(heartbeatChoices(20)).toEqual([
      { value: 15, label: "15 s", custom: false },
      { value: 20, label: "20 s", custom: true },
      { value: 30, label: "30 s", custom: false },
      { value: 60, label: "60 s", custom: false },
    ]);
    expect(samplingChoices(0.25).map((choice) => [choice.value, choice.label, choice.custom])).toEqual([
      [1, "100%", false],
      [0.5, "50%", false],
      [0.25, "25%", true],
      [0.1, "10%", false],
    ]);
    // Zero is a legal stored value (the flag on, nothing sampled in).
    expect(samplingChoices(0).at(-1)).toEqual({ value: 0, label: "0%", custom: true });
  });

  it("patches one flag and leaves the other three alone", () => {
    expect(featurePatch("interactions", false)).toEqual({
      features: { interactions: false },
    });
    expect(featurePatch("heartbeat", true)).toEqual({
      features: { heartbeat: true },
    });
  });
});
