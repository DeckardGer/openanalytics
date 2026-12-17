import { describe, expect, it } from 'vitest'
import {
  identityEmailReplaces,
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
    expect(identityEmailReplaces('identify', 'identify')).toBe(true)
    expect(identityEmailReplaces('identify', 'polar')).toBe(true)
    expect(identityEmailReplaces('polar', 'identify')).toBe(false)
    expect(identityEmailReplaces('stripe', 'identify')).toBe(false)
    expect(identityEmailReplaces('polar', 'stripe')).toBe(true)
    expect(identityEmailReplaces('polar', 'polar')).toBe(true)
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
