import {
  ALERT_RULE_KINDS,
  alertDashboardLink,
  alertRuleDefaults,
  composeAlertMessage,
  decideTrackingStopped,
  decideTrafficAnomaly,
  escapeTelegramHtml,
  formatMinorAmount,
  hourOfWeekBaselineStarts,
  lastCompleteLocalHour,
  medianOf,
  parseAlertRuleSettings,
  renderAlertEmail,
  renderAlertTelegram,
  renderAlertText,
  summaryPeriodDue,
  validateAlertRuleSettings,
  webhookPayloadFor,
} from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'

describe('alert rule settings', () => {
  it('has a default for every kind, and only goal starts off', () => {
    for (const kind of ALERT_RULE_KINDS) {
      const defaults = alertRuleDefaults(kind)
      expect(defaults.enabled).toBe(kind !== 'goal')
    }
    expect(alertRuleDefaults('revenue').settings).toMatchObject({
      sales: true,
      new_subscriptions: true,
      renewals: false,
      plan_changes: false,
      cancellations: true,
    })
    expect(alertRuleDefaults('tracking_stopped').settings).toEqual({ hours: 6 })
    expect(alertRuleDefaults('summary').settings).toEqual({ daily: false, weekly: true, hour: 8 })
  })

  it('fills a stored row that predates a field with the default', () => {
    expect(parseAlertRuleSettings('tracking_stopped', {})).toEqual({ hours: 6 })
    expect(parseAlertRuleSettings('traffic_anomaly', { sensitivity: 'high' })).toMatchObject({
      sensitivity: 'high',
      min_visitors: 20,
    })
  })

  it('falls back to defaults for a stored value that no longer validates', () => {
    expect(parseAlertRuleSettings('tracking_stopped', { hours: -1 })).toEqual({ hours: 6 })
  })

  it('reports the field of a submitted value that does not validate', () => {
    const result = validateAlertRuleSettings('tracking_stopped', { hours: 0 })
    expect(result.ok).toBe(false)
    if (!result.ok) expect(result.issues[0]?.field).toBe('settings.hours')
    expect(validateAlertRuleSettings('goal', { events: ['signup'], mode: 'each' }).ok).toBe(true)
    expect(validateAlertRuleSettings('goal', { events: ['x'.repeat(201)] }).ok).toBe(false)
  })

  it('refuses unknown keys rather than storing them', () => {
    expect(validateAlertRuleSettings('summary', { weekly: true, extra: 1 }).ok).toBe(false)
  })
})

describe('traffic anomaly', () => {
  const settings = {
    spikes: true,
    drops: true,
    sensitivity: 'medium' as const,
    min_visitors: 20,
  }

  it('takes the median, not the mean, so one odd week does not move the baseline', () => {
    expect(medianOf([10, 12, 400, 11])).toBe(11.5)
    expect(medianOf([3])).toBe(3)
  })

  it('fires a spike at twice the median on medium', () => {
    expect(decideTrafficAnomaly({ current: 80, baseline: [30, 40, 35, 38], settings }).kind).toBe(
      'spike',
    )
    expect(decideTrafficAnomaly({ current: 60, baseline: [30, 40, 35, 38], settings }).kind).toBe(
      null,
    )
  })

  it('stays quiet below the minimum volume however large the ratio', () => {
    expect(decideTrafficAnomaly({ current: 15, baseline: [1, 2, 1, 1], settings }).kind).toBe(null)
  })

  it('fires a drop only where the baseline itself clears the minimum', () => {
    expect(decideTrafficAnomaly({ current: 10, baseline: [50, 60, 55, 52], settings }).kind).toBe(
      'drop',
    )
    expect(decideTrafficAnomaly({ current: 2, baseline: [10, 12, 9, 11], settings }).kind).toBe(
      null,
    )
  })

  it('needs three weeks of history before it judges anything', () => {
    expect(decideTrafficAnomaly({ current: 500, baseline: [30, 40], settings }).kind).toBe(null)
  })

  it('respects the per-direction switches', () => {
    expect(
      decideTrafficAnomaly({
        current: 80,
        baseline: [30, 40, 35, 38],
        settings: { ...settings, spikes: false },
      }).kind,
    ).toBe(null)
  })

  it('is more eager on high and less on low', () => {
    const baseline = [30, 30, 30, 30]
    expect(
      decideTrafficAnomaly({
        current: 50,
        baseline,
        settings: { ...settings, sensitivity: 'high' },
      }).kind,
    ).toBe('spike')
    expect(
      decideTrafficAnomaly({ current: 70, baseline, settings: { ...settings, sensitivity: 'low' } })
        .kind,
    ).toBe(null)
  })
})

describe('tracking stopped', () => {
  const now = new Date('2026-12-16T12:00:00Z')

  it('opens once the silence passes the threshold and the site normally has traffic', () => {
    const decision = decideTrackingStopped({
      now,
      lastEventAt: new Date('2026-12-16T05:00:00Z'),
      hours: 6,
      eventsLastWeek: 7 * 24 * 10,
    })
    expect(decision).toBe('stopped')
  })

  it('does not call a quiet night on a tiny site an outage', () => {
    expect(
      decideTrackingStopped({
        now,
        lastEventAt: new Date('2026-12-16T05:00:00Z'),
        hours: 6,
        eventsLastWeek: 3,
      }),
    ).toBe('quiet')
  })

  it('is running inside the threshold', () => {
    expect(
      decideTrackingStopped({
        now,
        lastEventAt: new Date('2026-12-16T11:00:00Z'),
        hours: 6,
        eventsLastWeek: 1000,
      }),
    ).toBe('running')
  })

  it('treats a site silent for a month as abandoned, not as an incident', () => {
    expect(
      decideTrackingStopped({
        now,
        lastEventAt: new Date('2026-11-01T00:00:00Z'),
        hours: 6,
        eventsLastWeek: 0,
      }),
    ).toBe('quiet')
  })
})

describe('local hours', () => {
  it('names the last complete local hour, also on a half-hour zone', () => {
    const now = new Date('2026-12-16T12:20:00Z')
    expect(lastCompleteLocalHour(now, 'UTC').toISOString()).toBe('2026-12-16T11:00:00.000Z')
    // Kolkata is UTC+05:30: 12:20Z is 17:50 local, the last complete hour is 16:00 local.
    expect(lastCompleteLocalHour(now, 'Asia/Kolkata').toISOString()).toBe(
      '2026-12-16T10:30:00.000Z',
    )
  })

  it('keeps the local hour-of-week across a DST change', () => {
    // 2026-11-02 09:00 in New York (EST, UTC-5) is 14:00Z. Four weeks back is
    // 2026-10-05, still EDT (UTC-4): 09:00 local is 13:00Z, not 14:00Z.
    const starts = hourOfWeekBaselineStarts(new Date('2026-11-02T14:00:00Z'), 'America/New_York', 4)
    expect(starts.map((d) => d.toISOString())).toEqual([
      '2026-10-26T13:00:00.000Z',
      '2026-10-19T13:00:00.000Z',
      '2026-10-12T13:00:00.000Z',
      '2026-10-05T13:00:00.000Z',
    ])
  })
})

describe('summary schedule', () => {
  it('is due on Monday at the configured local hour, for the week before', () => {
    const due = summaryPeriodDue({
      now: new Date('2026-12-14T08:05:00Z'),
      timezone: 'UTC',
      cadence: 'weekly',
      hour: 8,
    })
    expect(due).toEqual({
      key: '2026-W50',
      from: new Date('2026-12-07T00:00:00Z'),
      to: new Date('2026-12-14T00:00:00Z'),
      previousFrom: new Date('2026-11-30T00:00:00Z'),
    })
  })

  it('is not due before the hour, nor on another weekday', () => {
    expect(
      summaryPeriodDue({
        now: new Date('2026-12-14T07:59:00Z'),
        timezone: 'UTC',
        cadence: 'weekly',
        hour: 8,
      }),
    ).toBeNull()
    expect(
      summaryPeriodDue({
        now: new Date('2026-12-15T09:00:00Z'),
        timezone: 'UTC',
        cadence: 'weekly',
        hour: 8,
      }),
    ).toBeNull()
  })

  it('cuts the daily period on the site’s own calendar', () => {
    const due = summaryPeriodDue({
      now: new Date('2026-12-16T01:30:00Z'),
      timezone: 'Asia/Tokyo',
      cadence: 'daily',
      hour: 8,
    })
    // 01:30Z is 10:30 in Tokyo on the 16th: yesterday there is the 15th.
    expect(due?.key).toBe('2026-12-15')
    expect(due?.from.toISOString()).toBe('2026-12-14T15:00:00.000Z')
    expect(due?.to.toISOString()).toBe('2026-12-15T15:00:00.000Z')
  })
})

describe('rendering', () => {
  const site = { id: '00000000-0000-4000-8000-000000000001', name: 'Shop <&> Co', slug: 'shop' }

  it('escapes the three characters Telegram HTML reserves, and nothing else', () => {
    expect(escapeTelegramHtml('a<b>&"c"')).toBe('a&lt;b&gt;&amp;"c"')
  })

  it('formats minor units in the currency', () => {
    expect(formatMinorAmount(4900, 'usd')).toBe('$49.00')
    expect(formatMinorAmount(1200, 'JPY')).toBe('¥1,200')
  })

  it('builds the dashboard link only when the base URL is known', () => {
    expect(alertDashboardLink('https://app.example.com/', 'shop')).toBe(
      'https://app.example.com/dashboard/shop',
    )
    expect(alertDashboardLink(undefined, 'shop')).toBeNull()
  })

  const sale = composeAlertMessage({
    event: 'sale',
    payload: {
      amount_minor: 4900,
      currency: 'usd',
      product: 'Pro <plan>',
      purchase_kind: 'one_off',
      source: 'news.ycombinator.com',
      channel: 'referral',
    },
    site,
    appBaseUrl: 'https://app.example.com',
    includeRevenue: true,
  })

  it('escapes every user-supplied string in a Telegram message', () => {
    const html = renderAlertTelegram(sale)
    expect(html).toContain('Shop &lt;&amp;&gt; Co')
    expect(html).toContain('Pro &lt;plan&gt;')
    expect(html).not.toContain('<plan>')
    expect(html).toContain('<a href="https://app.example.com/dashboard/shop">')
    expect(html.length).toBeLessThanOrEqual(4096)
  })

  it('names the site and the amount in the plain text and the subject', () => {
    expect(renderAlertText(sale)).toContain('$49.00')
    const email = renderAlertEmail(sale)
    expect(email.subject).toContain('Shop <&> Co')
    expect(email.html).toContain('Shop &lt;&amp;&gt; Co')
  })

  it('drops the revenue lines of a summary for a channel that may not see revenue', () => {
    const payload = {
      cadence: 'weekly',
      period_label: '2026-W50',
      visitors: 120,
      previous_visitors: 100,
      top_sources: [{ name: 'google.com', visitors: 40 }],
      top_pages: [{ name: '/pricing', visitors: 30 }],
      revenue: { net_minor: 10000, previous_net_minor: 5000, currency: 'EUR' },
      mrr: [{ currency: 'eur', new_minor: 3000, churned_minor: 1000 }],
    }
    const withRevenue = renderAlertText(
      composeAlertMessage({
        event: 'summary_weekly',
        payload,
        site,
        appBaseUrl: undefined,
        includeRevenue: true,
      }),
    )
    const without = renderAlertText(
      composeAlertMessage({
        event: 'summary_weekly',
        payload,
        site,
        appBaseUrl: undefined,
        includeRevenue: false,
      }),
    )
    expect(withRevenue).toContain('€100.00')
    expect(withRevenue).toContain('+20%')
    expect(without).not.toContain('€')
    expect(without).toContain('google.com')
  })

  it('gives a webhook a stable machine shape with no rendering in it', () => {
    const body = webhookPayloadFor({
      alertId: 'a1',
      event: 'sale',
      occurredAt: new Date('2026-12-16T12:00:00Z'),
      message: sale,
      payload: { amount_minor: 4900, currency: 'usd' },
    })
    expect(body).toMatchObject({
      id: 'a1',
      type: 'sale',
      site: { id: site.id, name: 'Shop <&> Co' },
      title: sale.title,
      url: 'https://app.example.com/dashboard/shop',
      data: { amount_minor: 4900 },
    })
  })
})
