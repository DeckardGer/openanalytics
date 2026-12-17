import { findIdentityEmails, searchIdentityEmails, type Database } from '@openanalytics/postgres'

/**
 * The api's read side of customer emails
 * (`packages/domain/src/customer-email.ts`).
 *
 * A directory is what a read is handed when, and only when, its caller may
 * see addresses: the route builds one after checking the site's setting, the
 * caller's role and that the request is a dashboard session
 * (`customerEmailsFor` in `../http/customer-emails.ts`). A read that was
 * handed none joins nothing, so "may this caller see an address" is decided
 * in exactly one place and cannot be half-applied by a read added later.
 *
 * The addresses live in Postgres, keyed by hashes the analytics store already
 * holds. The gateway and ClickHouse never see one: a search by address is
 * resolved to hashes here and only the hashes go further.
 */
export interface CustomerEmailDirectory {
  /** Addresses by `identify()` hash. Hashes with none are absent. */
  users(siteId: string, hashes: readonly string[]): Promise<Map<string, string>>
  /** Addresses by payment-customer hash. */
  customers(siteId: string, hashes: readonly string[]): Promise<Map<string, string>>
  /**
   * The `identify()` hashes of the people whose address contains `term`, most
   * recently seen first, at most `limit`. `term` is already normalized.
   */
  searchUsers(siteId: string, term: string, limit: number): Promise<string[]>
}

/** How many people one email search follows into the visitor list. */
export const EMAIL_SEARCH_MAX_USERS = 50

export function createCustomerEmailDirectory(db: Database): CustomerEmailDirectory {
  return {
    users: (siteId, hashes) => findIdentityEmails(db, { siteId, kind: 'user', hashes }),
    customers: (siteId, hashes) => findIdentityEmails(db, { siteId, kind: 'customer', hashes }),
    async searchUsers(siteId, term, limit) {
      // A payment customer nobody identified has no visitor to list, so only
      // the people identify() named are followed.
      const matches = await searchIdentityEmails(db, { siteId, term, limit, kind: 'user' })
      return matches.slice(0, limit).map((match) => match.identityHash)
    },
  }
}
