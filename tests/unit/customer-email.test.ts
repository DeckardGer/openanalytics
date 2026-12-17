import { describe, expect, it } from 'vitest'
import {
  identityEmailReplaces,
  identitySightingReplaces,
  normalizeCustomerEmail,
  normalizeCustomerEmailSearch,
} from '@openanalytics/domain'

describe('normalizeCustomerEmail', () => {
  it('trims and lowercases an address', () => {
    expect(normalizeCustomerEmail('  Ada.Lovelace@Example.COM ')).toBe('ada.lovelace@example.com')
    expect(normalizeCustomerEmail('a+tag@mail.example.com')).toBe('a+tag@mail.example.com')
  })

  it.each([
    ['not a string', 42],
    ['null', null],
    ['empty', ''],
    ['only spaces', '   '],
    ['no at sign', 'example.com'],
    ['two at signs', 'a@b@example.com'],
    ['no domain dot', 'a@localhost'],
    ['a space inside', 'a b@example.com'],
    ['a newline inside', 'a@example.com\nbcc:x@example.com'],
    ['a display name', 'Ada <a@example.com>'],
    ['a list', 'a@example.com,b@example.com'],
    ['an empty label', 'a@example..com'],
    ['a trailing dot', 'a@example.com.'],
    ['longer than an address can be', `${'a'.repeat(250)}@example.com`],
  ])('refuses %s', (_, value) => {
    expect(normalizeCustomerEmail(value)).toBeNull()
  })

  it('keeps an address at exactly the length cap', () => {
    const email = `${'a'.repeat(242)}@example.com`
    expect(email).toHaveLength(254)
    expect(normalizeCustomerEmail(email)).toBe(email)
  })
})

describe('identityEmailReplaces', () => {
  it('lets identify replace anything, and a provider replace only a provider', () => {
    expect(identityEmailReplaces('datafast', 'polar')).toBe(false)
    expect(identityEmailReplaces('stripe', 'datafast')).toBe(true)
    expect(identityEmailReplaces('identify', 'identify')).toBe(true)
    expect(identityEmailReplaces('identify', 'polar')).toBe(true)
    expect(identityEmailReplaces('polar', 'identify')).toBe(false)
    expect(identityEmailReplaces('stripe', 'identify')).toBe(false)
    expect(identityEmailReplaces('polar', 'stripe')).toBe(true)
    expect(identityEmailReplaces('polar', 'polar')).toBe(true)
  })
})

describe('identitySightingReplaces', () => {
  const older = new Date('2026-01-01T00:00:00.000Z')
  const newer = new Date('2026-06-01T00:00:00.000Z')
  const sighting = (source: 'identify' | 'polar' | 'stripe' | 'datafast', observedAt: Date) => ({
    source,
    observedAt,
  })

  it('prefers even older provider addresses over DataFast', () => {
    expect(identitySightingReplaces(sighting('polar', older), sighting('datafast', newer))).toBe(
      true,
    )
    expect(identitySightingReplaces(sighting('datafast', newer), sighting('stripe', older))).toBe(
      false,
    )
  })
  it('lets the source decide between identify() and a provider, whatever the times', () => {
    expect(identitySightingReplaces(sighting('identify', older), sighting('stripe', newer))).toBe(
      true,
    )
    expect(identitySightingReplaces(sighting('stripe', newer), sighting('identify', older))).toBe(
      false,
    )
  })

  it('lets the newer observation win between two of a kind, and an equal one too', () => {
    // A backfill's older page, read after the newest charge.
    expect(identitySightingReplaces(sighting('stripe', older), sighting('stripe', newer))).toBe(
      false,
    )
    expect(identitySightingReplaces(sighting('stripe', newer), sighting('stripe', older))).toBe(
      true,
    )
    expect(identitySightingReplaces(sighting('polar', older), sighting('stripe', newer))).toBe(
      false,
    )
    expect(identitySightingReplaces(sighting('identify', older), sighting('identify', newer))).toBe(
      false,
    )
    // A redelivery is idempotent.
    expect(identitySightingReplaces(sighting('polar', newer), sighting('polar', newer))).toBe(true)
  })
})

describe('normalizeCustomerEmailSearch', () => {
  it('normalizes a part of an address and refuses what cannot be searched', () => {
    expect(normalizeCustomerEmailSearch(' @Example.com ')).toBe('@example.com')
    expect(normalizeCustomerEmailSearch('ada')).toBe('ada')
    expect(normalizeCustomerEmailSearch('ad')).toBeNull()
    expect(normalizeCustomerEmailSearch('a b c')).toBeNull()
    expect(normalizeCustomerEmailSearch('a'.repeat(255))).toBeNull()
    expect(normalizeCustomerEmailSearch(7)).toBeNull()
  })
})
