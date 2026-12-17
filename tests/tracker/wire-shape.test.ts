import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHarness, resetBrowser, settle, type Harness } from './harness.ts'

/**
 * Which keys each wire object carries, in order, when its optional fields have
 * nothing to say.
 *
 * The tracker writes an optional field as `page` or `referrer: referrer ||
 * undefined` rather than `...(page ? { page } : {})` — the bundle is smaller
 * for it — and relies on `JSON.stringify` to leave an `undefined` field out.
 * That holds only while every "nothing" is `undefined`: an empty string or a
 * `null` that slips through is a key on the wire, and an assertion such as
 * `expect(event['referrer']).toBeUndefined()` cannot tell the two apart once
 * the payload has been parsed. Listing the keys can.
 */

const keysOf = (value: unknown): string[] => Object.keys(value as Record<string, unknown>)

const EVENT_BASE = ['event_id', 'type', 'occurred_at', 'client_session_id', 'page']

function html(markup: string): void {
  document.body.innerHTML = markup
}

async function drain(harness: Harness): Promise<void> {
  await settle()
  harness.tracker.flush()
  await settle()
}

describe('the keys on the wire', () => {
  let harness: Harness | undefined

  beforeEach(() => {
    resetBrowser('/pricing')
    html('')
  })

  afterEach(() => {
    harness?.stop()
    harness = undefined
    html('')
  })

  it('a pageview with no referrer has no referrer key', () => {
    harness = createHarness()
    const [pageview] = harness.eventsOfType('page_view')
    expect(keysOf(pageview)).toEqual(EVENT_BASE)
  })

  it('a pageview after a route change carries the previous page as referrer', () => {
    harness = createHarness()
    window.history.pushState(null, '', '/next')
    harness.runTimers()
    const pageview = harness.eventsOfType('page_view').at(-1)
    expect(keysOf(pageview)).toEqual([...EVENT_BASE, 'referrer'])
  })

  it('a bare track() has a name and nothing optional', async () => {
    harness = createHarness()
    harness.tracker.track('bare')
    // An empty action id is no action id, as it always was.
    harness.tracker.track('empty_action', undefined, { actionId: '' })
    // Properties that all sanitize away leave no `properties` key behind.
    harness.tracker.track('dropped_props', { 'not a key': 1 })
    await drain(harness)

    for (const event of harness.eventsOfType('custom_event')) {
      expect(keysOf(event)).toEqual([...EVENT_BASE, 'name'])
    }
    expect(harness.eventsOfType('custom_event')).toHaveLength(3)
  })

  it('a full track() keeps its fields in order', async () => {
    harness = createHarness()
    harness.tracker.track('full', { plan: 'pro' }, { actionId: 'a-1' })
    await drain(harness)

    const [event] = harness.eventsOfType('custom_event')
    expect(keysOf(event)).toEqual([...EVENT_BASE, 'name', 'properties', 'action_id'])
  })

  it('a bare conversion has no properties key', async () => {
    harness = createHarness()
    harness.tracker.conversion('signup')
    await drain(harness)

    const [event] = harness.eventsOfType('conversion')
    expect(keysOf(event)).toEqual([...EVENT_BASE, 'name'])
  })

  it('an attribute-marked event has no rule_id and no properties key', async () => {
    html('<button data-oa-event="signup_click">Sign up</button>')
    harness = createHarness()
    document.querySelector('button')?.click()
    await drain(harness)

    const [event] = harness.eventsOfType('custom_event')
    expect(keysOf(event)).toEqual([...EVENT_BASE, 'name', 'action_id'])
  })

  it('a rule with an empty rule_id sends no rule_id key', async () => {
    html('<button class="cta">Go</button>')
    harness = createHarness({
      config: {
        noCodeRules: [
          { rule_id: '', name: 'cta_click', version: 1, trigger: 'click', selector: 'button.cta' },
        ] as never,
      },
    })
    document.querySelector('button')?.click()
    await drain(harness)

    const [event] = harness.eventsOfType('custom_event')
    expect(keysOf(event)).toEqual([...EVENT_BASE, 'name', 'action_id'])
  })

  it('a heatmap click on an element with no text has no text key', async () => {
    html('<button id="empty"></button>')
    harness = createHarness()
    document.querySelector('button')?.click()
    await drain(harness)

    const [event] = harness.eventsOfType('interaction')
    expect(keysOf(event)).toEqual([...EVENT_BASE, 'interaction'])
    expect(keysOf(event?.['interaction'])).toEqual([
      'x_percent',
      'y_percent',
      'viewport_class',
      'viewport_width',
      'selector',
    ])
  })

  it('a heartbeat on a page with a URL carries the page', () => {
    harness = createHarness()
    harness.fireHeartbeatInterval()
    const beat = harness.heartbeats().at(-1)
    expect(keysOf(beat?.body)).toEqual([
      'schema_version',
      'tracking_key',
      'sent_at',
      'context',
      'client_session_id',
      'page',
    ])
  })
})
