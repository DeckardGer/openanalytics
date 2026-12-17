import { ApiError } from '@openanalytics/contracts'
import { roleHasCapability } from '@openanalytics/domain'
import {
  countSiteIdentityEmails,
  deleteSiteIdentityEmails,
  readSiteIngestSettings,
  writeAudit,
  type Database,
} from '@openanalytics/postgres'
import type { Context, Hono } from 'hono'
import {
  createCustomerEmailDirectory,
  type CustomerEmailDirectory,
} from '../analytics/customer-emails.ts'
import { requireCapability, siteMembership, type ApiVariables } from './middleware.ts'

/**
 * Customer emails over HTTP (`packages/domain/src/customer-email.ts`).
 *
 * Two things live here: the one decision of whether a request is served
 * addresses at all, and the small resource behind the settings panel (is it
 * on, how many are stored, delete them).
 */

type Env = { Variables: ApiVariables }

/**
 * The directory this request may read addresses from, or `undefined` when it
 * may read none.
 *
 * All three must hold, and the order is cheapest first:
 *
 * 1. **A dashboard session.** A request that authenticated with an OAuth
 *    grant is an application acting for a person: an agent, the MCP surface,
 *    a script. None of them is served an address, whatever the person's role.
 *    (`/v1/read` never calls this at all; this check covers a grant that
 *    reaches a dashboard route.)
 * 2. **An owner or an admin** (`customer_emails:read`).
 * 3. **The site's `customer_emails` setting is on.** Off means nothing is
 *    shown, including what was stored while it was on.
 *
 * A failed settings read answers `undefined` and logs: an address is a
 * decoration on a read that is useful without it, and "could not tell" has to
 * mean "do not show", never "show".
 */
export async function customerEmailsFor(
  c: Context<Env>,
  db: Database,
): Promise<CustomerEmailDirectory | undefined> {
  if (c.get('grant') !== undefined) return undefined
  const { siteId, role } = c.get('membership')
  if (!roleHasCapability(role, 'customer_emails:read')) return undefined
  try {
    const stored = await readSiteIngestSettings(db, siteId)
    if (stored?.settings.customerEmails !== true) return undefined
  } catch (err) {
    c.get('logger')?.warn('customer_emails_unavailable', { err, site_id: siteId, retryable: true })
    return undefined
  }
  return createCustomerEmailDirectory(db)
}

/**
 * `GET` and `DELETE /v1/sites/{site_id}/customer-emails`.
 *
 * `site:settings`, the capability that turns the setting on: whoever may
 * start keeping addresses may see how many there are and delete them.
 * Session-only, like the setting. An OAuth grant is refused by name here as
 * well as by the route allowlist, because deleting a site's stored addresses
 * is not an act to hand to an agent on the strength of a scope.
 *
 * The `GET` counts the stored addresses, for the settings panel that shows
 * the number. A caller that only needs to know whether the setting is on
 * reads `customer_emails` off the site's ingest settings instead.
 *
 * The `DELETE` is one call to the store, which is where the whole of "the
 * addresses are gone and do not come back" lives (`deleteSiteIdentityEmails`):
 * the rows, the provider inbox, and a fence against what was still in flight,
 * the queue store's waiting `identify()` addresses included. This process has
 * no connection to that store and does not need one.
 */
export function mountCustomerEmailRoutes(authed: Hono<Env>, db: Database): void {
  const sessionOnly = (c: Context<Env>): void => {
    if (c.get('grant') !== undefined) {
      throw new ApiError('FORBIDDEN', 'Customer emails are managed from the dashboard only')
    }
  }

  authed.get(
    '/sites/:site_id/customer-emails',
    siteMembership(db),
    requireCapability('site:settings'),
    async (c) => {
      sessionOnly(c)
      const { siteId } = c.get('membership')
      const stored = await readSiteIngestSettings(db, siteId)
      if (!stored) throw new ApiError('SITE_NOT_FOUND', 'No such site')
      return c.json({
        enabled: stored.settings.customerEmails,
        stored: await countSiteIdentityEmails(db, siteId),
      })
    },
  )

  authed.delete(
    '/sites/:site_id/customer-emails',
    siteMembership(db),
    requireCapability('site:settings'),
    async (c) => {
      sessionOnly(c)
      const { siteId } = c.get('membership')
      const removed = await deleteSiteIdentityEmails(db, siteId)
      // Counts only. The audit trail answers who deleted and when; it must not
      // become the place the addresses went.
      await writeAudit(db, {
        action: 'site.customer_emails_deleted',
        actorUserId: c.get('user').id,
        siteId,
        targetType: 'site',
        targetId: siteId,
        metadata: { deleted: removed.stored, waiting_deleted: removed.waiting },
        requestId: c.get('requestId') ?? null,
      })
      return c.json({ deleted: removed.stored })
    },
  )
}
