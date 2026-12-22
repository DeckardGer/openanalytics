import { hex } from './uuid.ts'
import type { SafeStorage } from './storage.ts'

export interface VisitorPage {
  id?: string | undefined
  expiresAt: number
  /** Only find an ID this browser already has. Never create one. */
  lookupOnly?: boolean
}

// Let the browser enforce its own public suffix list. Try the widest
// candidate first (co.uk will be refused, example.co.uk will stick).
// No extra probe cookie, and no refresh on read: one year is a hard limit.
export function visitorToken(
  win: Window & typeof globalThis,
  storage: SafeStorage,
  key: string,
  now: number,
  clear = false,
  page: VisitorPage = { expiresAt: 0 },
): string | undefined {
  // Cookie headers expose neither scope nor creation time. Keep the first
  // valid token observed, even if duplicate cookies swap order or storage
  // availability changes. Withdrawal and an explicit site switch clear it.
  // A cookieless landing also stays cookieless if storage recovers later.
  if (!clear && now < page.expiresAt) return page.id
  page.id = undefined
  page.expiresAt = clear ? 0 : now + 31536000000
  const name = 'oa_v_' + encodeURIComponent(key)
  const prefix = name + '='
  const valid = (id: string) => /^[a-f0-9]{32}$/.test(id)
  const mint = () => hex(win.crypto.getRandomValues(new Uint8Array(16)))
  const doc = win.document
  if (clear) storage.remove(name)
  try {
    const read = () =>
      doc.cookie
        .split('; ')
        .find((c) => c.startsWith(prefix) && (clear || valid(c.slice(prefix.length))))
        ?.slice(prefix.length)
    const current = read()
    if (clear ? !current : current) return (page.id = current)
    const id = clear ? '' : mint()
    const host = win.location.hostname
    // No labels, no cookie writes: a lookup goes on to the storage fallback.
    const labels = page.lookupOnly ? [] : /\.\d+$/.test(host) ? [host] : host.split('.')
    for (let i = 2; i <= labels.length + 1; i++) {
      const domain = i > labels.length ? '' : ';Domain=' + labels.slice(-i).join('.')
      doc.cookie =
        prefix +
        id +
        ';Path=/;SameSite=Lax;Max-Age=' +
        (clear ? -1 : 31536000) +
        domain +
        (win.location.protocol === 'https:' ? ';Secure' : '')
      if (!clear && read() === id) {
        storage.remove(name)
        return (page.id = id)
      }
    }
  } catch {
    /* Cookie access may throw or silently ignore the write. */
  }
  if (clear || storage.transient) return
  try {
    const raw = storage.get(name) ?? ''
    const saved = raw.slice(0, 32)
    const age = now - +raw.slice(32)
    if (valid(saved) && age >= 0 && age < 31536000000) {
      page.expiresAt -= age
      return (page.id = saved)
    }
    if (page.lookupOnly) return
    const id = mint()
    storage.set(name, id + now)
    if (storage.get(name) === id + now) return (page.id = id)
  } catch {
    /* No cryptographic randomness: remain cookieless. */
  }
  return undefined
}
