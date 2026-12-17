/**
 * Settings → General → Tracking features: the choices the panel offers and
 * the patches it sends, kept free of React so they are tested here.
 *
 * The bounds come from the contract the API validates against
 * (`normalizeTrackerSettingsPatch` in `@openanalytics/domain` checks the same
 * constants), so a choice offered here is one the server accepts.
 */

import {
  MAX_HEARTBEAT_INTERVAL_SECONDS,
  MIN_HEARTBEAT_INTERVAL_SECONDS,
} from "@openanalytics/contracts";
import type { SiteIngestSettings, UpdateSiteIngestSettings } from "./api";

export type TrackingFeature = keyof SiteIngestSettings["features"];

/** Every heartbeat choice fits three times inside the five-minute presence
 *  window, which is what the published 5–100 s bound protects. */
export const HEARTBEAT_CHOICES = [15, 30, 60] as const;

/** Fractions of clicks kept. 100% is the product default (ADR-0008). */
export const SAMPLING_CHOICES = [1, 0.5, 0.1] as const;

export type Choice = { value: number; label: string; custom: boolean };

const percent = (fraction: number) => `${Math.round(fraction * 1000) / 10}%`;
const seconds = (value: number) => `${value} s`;

/**
 * The offered choices, plus the stored value when it is none of them.
 *
 * The API accepts any value in bounds, so a site configured through it can
 * hold 20 s or 25%. Showing that as "nothing selected", or as the nearest
 * preset, would misreport what browsers are running; it stays in the row,
 * in order, until someone picks a preset instead.
 */
function withCurrent(
  presets: readonly number[],
  current: number,
  label: (value: number) => string,
  order: (a: number, b: number) => number
): Choice[] {
  const values = presets.includes(current) ? [...presets] : [...presets, current];
  return values
    .sort(order)
    .map((value) => ({ value, label: label(value), custom: !presets.includes(value) }));
}

export function heartbeatChoices(current: number): Choice[] {
  const inBounds =
    Number.isInteger(current) &&
    current >= MIN_HEARTBEAT_INTERVAL_SECONDS &&
    current <= MAX_HEARTBEAT_INTERVAL_SECONDS;
  return withCurrent(
    HEARTBEAT_CHOICES,
    inBounds ? current : HEARTBEAT_CHOICES[0],
    seconds,
    (a, b) => a - b
  );
}

export function samplingChoices(current: number): Choice[] {
  const inBounds = Number.isFinite(current) && current >= 0 && current <= 1;
  return withCurrent(
    SAMPLING_CHOICES,
    inBounds ? current : SAMPLING_CHOICES[0],
    percent,
    (a, b) => b - a
  );
}

/** One flag, by name: the API keeps every flag the patch does not mention. */
export function featurePatch(
  feature: TrackingFeature,
  on: boolean
): UpdateSiteIngestSettings {
  return { features: { [feature]: on } };
}

/**
 * A patch applied to the settings it was made against — what the server does,
 * for mock mode, which has no server to answer.
 */
export function applyTrackingPatch(
  settings: SiteIngestSettings,
  patch: UpdateSiteIngestSettings
): SiteIngestSettings {
  const { features, ...rest } = patch;
  return {
    ...settings,
    ...rest,
    features: { ...settings.features, ...features },
  } as SiteIngestSettings;
}
