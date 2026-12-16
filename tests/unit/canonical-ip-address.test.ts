import { canonicalIpAddress } from '@openanalytics/domain'
import { describe, expect, it } from 'vitest'

/**
 * `canonicalIpAddress` decides what counts as "the same visitor" for an
 * address a first-party proxy states, so every spelling of one address must
 * come out as one string, and anything that is not one bare address must not
 * come out at all.
 */
describe('canonicalIpAddress', () => {
  it.each([
    ['203.0.113.7', '203.0.113.7'],
    ['::ffff:203.0.113.7', '203.0.113.7'],
    ['::FFFF:203.0.113.7', '203.0.113.7'],
    ['::ffff:cb00:7107', '203.0.113.7'],
    ['0:0:0:0:0:ffff:cb00:7107', '203.0.113.7'],
    ['2001:db8::7', '2001:db8::7'],
    ['2001:DB8:0:0:0:0:0:7', '2001:db8::7'],
    ['2001:0db8:0000::0007', '2001:db8::7'],
    ['2001:db8:0:1:0:0:0:1', '2001:db8:0:1::1'],
    ['::1', '::1'],
  ])('spells %s as %s', (input, expected) => {
    expect(canonicalIpAddress(input)).toBe(expected)
  })

  it.each([
    '',
    ' 203.0.113.7',
    '203.0.113.7 ',
    '203.0.113.7:443',
    '[2001:db8::7]',
    '[2001:db8::7]:443',
    'fe80::1%eth0',
    '203.0.113.7, 10.0.0.1',
    '203.000.113.7',
    '256.0.0.1',
    'example.com',
    '2001:db8::7::1',
  ])('refuses %j', (input) => {
    expect(canonicalIpAddress(input)).toBeNull()
  })
})
