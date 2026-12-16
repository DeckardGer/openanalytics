import {
  TELEGRAM_MESSAGE_MAX,
  TRAFFIC_ANOMALY_FACTORS,
  composeAlertMessage,
  decideTrackingSilence,
  decideTrafficAnomaly,
  floorToMinute,
  hourOfWeekBaselineStarts,
  lastCompleteLocalHour,
  renderAlertTelegram,
  summaryPeriodDue,
  telegramVisibleLength,
  trackingBaselineWindows,
  trackingExpectedEvents,
  webhookPayloadFor,
} from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'

/**
 * The calendar, baseline and rendering rules the alerts review found wrong.
 * Each case names the instant it was reproduced at.
 */

const iso = (value: Date): string => value.toISOString()
const HOUR = 3_600_000
const DAY = 24 * HOUR

describe('the last completed hour, derived from the instant', () => {
  it('is the real hour before the fall-back repeat in New York', () => {
    // 2026-11-01: 06:00Z is the second 01:00 (EST). At 07:10Z the last
    // completed hour is 06:00Z–07:00Z, not the 05:00Z the wall clock names.
    expect(iso(lastCompleteLocalHour(new Date('2026-11-01T07:10:00Z'), 'America/New_York'))).toBe(
      '2026-11-01T06:00:00.000Z',
    )
    // Inside the repeated hour itself, the completed one is the first 01:00.
    expect(iso(lastCompleteLocalHour(new Date('2026-11-01T06:10:00Z'), 'America/New_York'))).toBe(
      '2026-11-01T05:00:00.000Z',
    )
  })

  it('is the real hour before the spring-forward gap in Berlin', () => {
    // 2026-03-29: 01:00Z is 03:00 CEST; local 02:00–03:00 never happened.
    expect(iso(lastCompleteLocalHour(new Date('2026-03-29T01:10:00Z'), 'Europe/Berlin'))).toBe(
      '2026-03-29T00:00:00.000Z',
    )
  })

  it('lands on local hour edges in zones that are not on the UTC hour', () => {
    const now = new Date('2026-12-16T12:20:00Z')
    // +05:30: 17:50 local, completed hour 16:00–17:00 local.
    expect(iso(lastCompleteLocalHour(now, 'Asia/Kolkata'))).toBe('2026-12-16T10:30:00.000Z')
    // +05:45: 18:05 local, completed hour 17:00–18:00 local.
    expect(iso(lastCompleteLocalHour(now, 'Asia/Kathmandu'))).toBe('2026-12-16T11:15:00.000Z')
    // -03:30 (NST): 08:50 local, completed hour 07:00–08:00 local.
    expect(iso(lastCompleteLocalHour(now, 'America/St_Johns'))).toBe('2026-12-16T10:30:00.000Z')
  })
})

describe('hour-of-week baselines across transitions', () => {
  it('leaves out a week whose local hour was skipped', () => {
    // 2026-04-05 02:00 Berlin (CEST) is 00:00Z. One week back, 2026-03-29
    // 02:00 local did not exist: that week has no comparable hour.
    const starts = hourOfWeekBaselineStarts(new Date('2026-04-05T00:00:00Z'), 'Europe/Berlin', 3)
    expect(starts.map(iso)).toEqual(['2026-03-22T01:00:00.000Z', '2026-03-15T01:00:00.000Z'])
  })

  it('takes the first occurrence of a repeated local hour', () => {
    // 2026-11-08 01:00 New York (EST) is 06:00Z. One week back, 01:00 local
    // happened twice (05:00Z EDT and 06:00Z EST); the first one is used.
    const starts = hourOfWeekBaselineStarts(new Date('2026-11-08T06:00:00Z'), 'America/New_York', 2)
    expect(starts.map(iso)).toEqual(['2026-11-01T05:00:00.000Z', '2026-10-25T05:00:00.000Z'])
  })

  it('keeps the local hour on a zone with a quarter-hour offset', () => {
    const starts = hourOfWeekBaselineStarts(new Date('2026-12-16T11:15:00Z'), 'Asia/Kathmandu', 2)
    expect(starts.map(iso)).toEqual(['2026-12-09T11:15:00.000Z', '2026-12-02T11:15:00.000Z'])
  })
})

describe('low sensitivity', () => {
  it('means a third, exactly as the screen says', () => {
    expect(TRAFFIC_ANOMALY_FACTORS.low.drop).toBe(1 / 3)
    const settings = { spikes: true, drops: true, sensitivity: 'low', min_visitors: 20 } as const
    // 100 of a usual 300 is a third: a drop. 0.33 would have said no.
    expect(decideTrafficAnomaly({ current: 100, baseline: [300, 300, 300], settings }).kind).toBe(
      'drop',
    )
    expect(decideTrafficAnomaly({ current: 101, baseline: [300, 300, 300], settings }).kind).toBe(
      null,
    )
  })
})

describe('tracking stopped at long thresholds', () => {
  const now = new Date('2026-12-16T12:00:00Z')

  it('reads the baseline from weeks that ended before the silence began', () => {
    // Silent for exactly 168h: last week *is* the outage, so the comparable
    // windows start two weeks back.
    const last = new Date(now.getTime() - 168 * HOUR)
    const windows = trackingBaselineWindows({
      now,
      lastEventAt: last,
      timezone: 'UTC',
      firstEventAt: new Date('2026-01-01T00:00:00Z'),
    })
    expect(windows.length).toBe(4)
    for (const window of windows) expect(window.to.getTime()).toBeLessThanOrEqual(last.getTime())
    expect(iso((windows[0] as { from: Date }).from)).toBe(iso(new Date(last.getTime() - 7 * DAY)))
    expect(iso((windows[0] as { to: Date }).to)).toBe(iso(new Date(now.getTime() - 7 * DAY)))
  })

  it('fires at 168 hours on a site that normally has traffic', () => {
    const last = new Date(now.getTime() - 169 * HOUR)
    expect(
      decideTrackingSilence({ now, lastEventAt: last, armedAt: new Date(0), hours: 168 }),
    ).toBe('silent')
    // Every comparable week held thousands of events.
    expect(trackingExpectedEvents([5000, 5200, 4800, 5100])).toBeGreaterThan(5)
  })

  it('compares an office-hours site’s night with its other nights', () => {
    // Silent since Friday 18:00, asked on Saturday 02:00: the same eight
    // hours of the four Fridays before held nothing, so nothing is expected.
    const windows = trackingBaselineWindows({
      now: new Date('2026-12-12T02:00:00Z'),
      lastEventAt: new Date('2026-12-11T18:00:00Z'),
      timezone: 'UTC',
      firstEventAt: new Date('2026-01-01T00:00:00Z'),
    })
    expect(windows.map((w) => [iso(w.from), iso(w.to)])[0]).toEqual([
      '2026-12-04T18:00:00.000Z',
      '2026-12-05T02:00:00.000Z',
    ])
    expect(trackingExpectedEvents([0, 0, 1, 0])).toBeLessThan(5)
  })

  it('uses the stretch just before the silence on a site younger than a week', () => {
    const windows = trackingBaselineWindows({
      now,
      lastEventAt: new Date(now.getTime() - 6 * HOUR),
      timezone: 'UTC',
      firstEventAt: new Date(now.getTime() - 2 * DAY),
    })
    expect(windows).toEqual([
      {
        from: new Date(now.getTime() - 12 * HOUR),
        to: new Date(now.getTime() - 6 * HOUR),
        scale: 1,
      },
    ])
  })

  it('counts silence from the arming instant, not from before it', () => {
    const last = new Date(now.getTime() - 20 * HOUR)
    // Switched on two hours ago with a six-hour threshold: four more to go.
    expect(
      decideTrackingSilence({
        now,
        lastEventAt: last,
        armedAt: new Date(now.getTime() - 2 * HOUR),
        hours: 6,
      }),
    ).toBe('waiting')
    expect(
      decideTrackingSilence({
        now,
        lastEventAt: new Date(now.getTime() - HOUR),
        armedAt: new Date(0),
        hours: 6,
      }),
    ).toBe('running')
    expect(
      decideTrackingSilence({
        now,
        lastEventAt: new Date(now.getTime() - 30 * DAY),
        armedAt: new Date(0),
        hours: 6,
      }),
    ).toBe('abandoned')
  })
})

describe('summary due time', () => {
  it('names the instant the summary was due, so a rule armed later can skip it', () => {
    const period = summaryPeriodDue({
      now: new Date('2026-12-16T10:00:00Z'),
      timezone: 'Europe/Berlin',
      cadence: 'daily',
      hour: 8,
    })
    // 08:00 in Berlin in December is 07:00Z.
    expect(period === null ? null : iso(period.dueAt)).toBe('2026-12-16T07:00:00.000Z')
  })
})

describe('minute boundaries', () => {
  it('floors an instant to its minute', () => {
    expect(iso(floorToMinute(new Date('2026-12-16T12:00:59.999Z')))).toBe(
      '2026-12-16T12:00:00.000Z',
    )
  })
})

describe('Telegram rendering', () => {
  const site = { id: 's', name: 'Shop', slug: 'shop' }

  it('budgets the text Telegram counts, before escaping', () => {
    // 1,300 ampersands are 1,300 characters to Telegram and 6,500 once
    // escaped. Budgeting the escaped string would have dropped a line that fits.
    const message = composeAlertMessage({
      event: 'goal_hit',
      payload: { mode: 'each', counts: [{ name: '&'.repeat(1300), count: 2 }] },
      site,
      appBaseUrl: 'https://oa.example.com',
      includeRevenue: false,
    })
    const html = renderAlertTelegram(message)
    expect(html.length).toBeGreaterThan(TELEGRAM_MESSAGE_MAX)
    expect(telegramVisibleLength(html)).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX)
    expect(html).toContain(`${'&amp;'.repeat(1300)}: 2`)
  })

  it('never cuts inside a tag or an entity, however long the names are', () => {
    const message = composeAlertMessage({
      event: 'test',
      payload: {},
      site: { ...site, name: '<&>'.repeat(3000) },
      appBaseUrl: 'https://oa.example.com',
      includeRevenue: false,
    })
    const html = renderAlertTelegram(message)
    expect(telegramVisibleLength(html)).toBeLessThanOrEqual(TELEGRAM_MESSAGE_MAX)
    // Balanced markup, whole entities, and the link survived.
    expect(html.startsWith('<b>')).toBe(true)
    expect(html.match(/<b>/gu)?.length).toBe(html.match(/<\/b>/gu)?.length)
    expect(html).toMatch(
      /<a href="https:\/\/oa\.example\.com\/dashboard\/shop">Open dashboard<\/a>$/u,
    )
    expect(html.replace(/&(amp|lt|gt|quot);/gu, '')).not.toContain('&')
  })
})

describe('webhook body', () => {
  it('carries the delivery id inside the signed content', () => {
    const message = composeAlertMessage({
      event: 'test',
      payload: {},
      site: { id: 's', name: 'Shop', slug: 'shop' },
      appBaseUrl: undefined,
      includeRevenue: false,
    })
    const body = webhookPayloadFor({
      alertId: 'a1',
      deliveryId: 'd1',
      event: 'test',
      occurredAt: new Date('2026-12-16T12:00:00Z'),
      message,
      payload: {},
    })
    expect(body['id']).toBe('a1')
    expect(body['delivery_id']).toBe('d1')
  })
})
