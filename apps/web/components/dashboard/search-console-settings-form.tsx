'use client'

import * as React from 'react'
import { relativeTime } from '@/components/dashboard/data-state'
import { Button } from '@/components/ui/button'
import type {
  ErrorPresentation,
  SearchConsoleConnection,
  SearchConsoleConnectionState,
  SearchConsoleProperties,
} from '@/lib/api'
import {
  callbackMessage,
  historyStatus,
  propertyLabel,
  reconnectReason,
  syncProblem,
  type CallbackOutcome,
} from '@/lib/search-console'
import { cn } from '@/lib/utils'

/**
 * The Google Search Console block of Settings → Integrations, without its
 * reads or its writes: what `search-console-settings.tsx` draws and what the
 * tests render. Types only from `lib/api`.
 *
 * Four states, each its own screen:
 *
 * - **Not connected**: what it does, what is sent where, and one button that
 *   goes to Google's consent screen.
 * - **Pick a property**: the properties the Google account can read, the one
 *   matching the site preselected. A failed read says why, with "Try again"
 *   where asking again could help; a failed or empty list also offers
 *   reconnecting with another account, or disconnecting.
 * - **Connected**: the property, how much history is stored, when it last
 *   synced; change property or disconnect.
 * - **Needs reconnecting**: why Google stopped accepting the grant (with the
 *   seven-day Testing-app case named when it fits) and a Reconnect button.
 *
 * The connection is one owner's Google account (`authorized_by_you`). Another
 * owner of the site is never shown that account's property list: they get the
 * status, Disconnect, and a button that connects their own account instead.
 */

export function searchConsoleStatusLine(connection: SearchConsoleConnection): string {
  const problem = syncProblem(connection.last_error)
  if (problem !== null) return problem
  const synced = relativeTime(connection.last_synced_at)
  if (connection.synced_through === null) return 'First sync in progress'
  return synced ? `Last synced ${synced}` : 'First sync in progress'
}

/**
 * A failed read of the account's properties, and whether asking again could
 * change the answer (a `403` or a grant that needs reconnecting cannot).
 */
export interface PropertiesFailure {
  readonly error: ErrorPresentation
  readonly retryable: boolean
}

/** What leaves the install, said where the owner decides to send it. */
function WhatIsSent() {
  return (
    <p className="text-xs leading-5 text-muted-foreground">
      You sign in with Google and grant read-only access to Search Console. This server stores the
      grant encrypted and reads clicks, impressions, CTR and position from{' '}
      <code className="font-mono text-foreground/80">googleapis.com</code>: sixteen months back
      first, then every day. Nothing about your visitors is sent to Google.
    </p>
  )
}

/**
 * The way out of a picker that has nothing to pick: another Google account, or
 * none. Drawn where the property list failed or came back empty, which on a
 * fresh connection is the only screen the owner has.
 */
function PickerWayOut({
  busy,
  onConnect,
  onDisconnect,
  onCancel,
}: {
  busy: boolean
  onConnect: () => void
  onDisconnect: () => void
  onCancel?: () => void
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button loading={busy} onClick={onConnect} size="sm" variant="secondary">
        Reconnect with Google
      </Button>
      <Button disabled={busy} onClick={onDisconnect} size="sm" variant="secondary">
        Disconnect
      </Button>
      {onCancel ? (
        <Button disabled={busy} onClick={onCancel} size="sm" type="button" variant="ghost">
          Cancel
        </Button>
      ) : null}
    </div>
  )
}

function PropertyPicker({
  properties,
  propertiesError,
  busy,
  current,
  onSelect,
  onCancel,
  onRetry,
  onConnect,
  onDisconnect,
}: {
  properties: SearchConsoleProperties | null
  propertiesError: PropertiesFailure | null
  busy: boolean
  current: string | null
  onSelect: (property: string) => void
  onCancel?: () => void
  onRetry: () => void
  onConnect: () => void
  onDisconnect: () => void
}) {
  const [choice, setChoice] = React.useState<string | null>(null)
  const selected = choice ?? current ?? properties?.suggested ?? properties?.properties[0]?.site_url ?? null
  const wayOut = (
    <PickerWayOut busy={busy} onCancel={onCancel} onConnect={onConnect} onDisconnect={onDisconnect} />
  )

  if (properties === null && propertiesError !== null) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-xs leading-5 text-destructive-foreground" role="alert">
          <strong>{propertiesError.error.title}</strong> {propertiesError.error.body}
        </p>
        {propertiesError.retryable ? (
          <div>
            <Button disabled={busy} onClick={onRetry} size="sm" type="button">
              Try again
            </Button>
          </div>
        ) : null}
        {wayOut}
      </div>
    )
  }
  if (properties === null) {
    return <p className="text-xs leading-5 text-muted-foreground">Asking Google for your properties…</p>
  }
  if (properties.properties.length === 0) {
    return (
      <div className="flex flex-col gap-3">
        <p className="text-xs leading-5 text-muted-foreground">
          This Google account has no verified Search Console property. Add and verify the site in
          Search Console, then reconnect, or reconnect with an account that has access.
        </p>
        {wayOut}
      </div>
    )
  }
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(event) => {
        event.preventDefault()
        if (selected !== null) onSelect(selected)
      }}
    >
      <fieldset className="flex flex-col gap-1.5" disabled={busy}>
        <legend className="mb-1 text-xs font-medium text-muted-foreground">Property</legend>
        {properties.properties.map((property) => (
          <label
            className={cn(
              'flex cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-sm transition-colors hover:bg-muted/60',
              selected === property.site_url && 'bg-muted/60',
            )}
            key={property.site_url}
          >
            <input
              checked={selected === property.site_url}
              className="accent-foreground"
              name="search-console-property"
              onChange={() => setChoice(property.site_url)}
              type="radio"
              value={property.site_url}
            />
            <span className="min-w-0 flex-1 truncate">{propertyLabel(property.site_url)}</span>
            {property.matches_site ? (
              <span className="text-xs text-success-foreground">matches this site</span>
            ) : null}
          </label>
        ))}
      </fieldset>
      <div className="flex items-center gap-2">
        <Button disabled={selected === null} loading={busy} size="sm" type="submit">
          Use this property
        </Button>
        {onCancel ? (
          <Button disabled={busy} onClick={onCancel} size="sm" type="button" variant="ghost">
            Cancel
          </Button>
        ) : null}
      </div>
      <p className="text-xs leading-5 text-muted-foreground">
        A Domain property counts every protocol and subdomain, like this site’s own numbers do.
      </p>
    </form>
  )
}

export function SearchConsoleSettingsForm({
  state,
  canManage,
  busy,
  error,
  outcome,
  properties,
  propertiesError = null,
  onConnect,
  onLoadProperties,
  onSelectProperty,
  onDisconnect,
}: {
  state: SearchConsoleConnectionState
  canManage: boolean
  busy: boolean
  error: ErrorPresentation | null
  /** Where the OAuth callback just sent the owner back from, if anywhere. */
  outcome: CallbackOutcome | null
  properties: SearchConsoleProperties | null
  /** The last property read failed; shown with its own retry, never re-sent unasked. */
  propertiesError?: PropertiesFailure | null
  onConnect: () => void
  /** Must be stable: the picker calls it once when it opens. */
  onLoadProperties: () => void
  onSelectProperty: (property: string) => void
  onDisconnect: () => void
}) {
  const [changing, setChanging] = React.useState(false)
  const [confirming, setConfirming] = React.useState(false)
  const mine = state.status !== 'not_connected' && state.authorized_by_you
  const picking = mine && (state.status === 'needs_property' || changing)
  // Not while a failure is on screen: the retry is the owner's to ask for.
  const wantsProperties = canManage && picking && properties === null && propertiesError === null
  React.useEffect(() => {
    if (wantsProperties) onLoadProperties()
  }, [wantsProperties, onLoadProperties])

  const banner =
    outcome === null ? null : (
      <p
        className={cn(
          'text-xs leading-5',
          callbackMessage(outcome).tone === 'ok' ? 'text-success-foreground' : 'text-warning-foreground',
        )}
        role="status"
      >
        {callbackMessage(outcome).text}
      </p>
    )
  const failure = error ? (
    <p className="text-xs leading-5 text-destructive-foreground" role="alert">
      <strong>{error.title}</strong> {error.body}
    </p>
  ) : null

  if (!canManage) {
    return (
      <p className="px-5 py-4 text-xs leading-5 text-muted-foreground">
        {state.status === 'not_connected'
          ? 'Only the site’s owner can connect Google Search Console.'
          : `Connected to ${state.property === null ? 'Google' : propertyLabel(state.property)}. Only the site’s owner can change this.`}
      </p>
    )
  }

  if (state.status === 'not_connected') {
    return (
      <div className="flex flex-col gap-4 p-5">
        <div>
          <p className="text-sm font-medium">Connect Google Search Console</p>
          <p className="mt-1 text-xs leading-5 text-muted-foreground">
            The queries and pages people find this site with on Google, with clicks, impressions,
            CTR and position, and which of those landing pages bring visitors and revenue.
          </p>
        </div>
        {banner}
        <div>
          <Button loading={busy} onClick={onConnect} size="sm">
            Connect with Google
          </Button>
        </div>
        {failure}
        <WhatIsSent />
      </div>
    )
  }

  if (state.status === 'needs_reconnect') {
    return (
      <div className="flex flex-col gap-3 p-5">
        <p className="text-sm font-medium">
          {state.property === null ? 'Google Search Console' : propertyLabel(state.property)}
        </p>
        {banner}
        <p className="flex items-start gap-1.5 text-xs leading-5 text-warning-foreground" role="alert">
          <span aria-hidden="true" className="mt-1.5 size-1.5 shrink-0 rounded-full bg-warning" />
          {reconnectReason(state)}
        </p>
        <div className="flex items-center gap-2">
          <Button loading={busy} onClick={onConnect} size="sm">
            Reconnect with Google
          </Button>
          <Button disabled={busy} onClick={onDisconnect} size="sm" variant="secondary">
            Disconnect
          </Button>
        </div>
        {failure}
      </div>
    )
  }

  if (state.status === 'needs_property' && !mine) {
    return (
      <div className="flex flex-col gap-3 p-5">
        <p className="text-sm font-medium">Google Search Console</p>
        {banner}
        <p className="text-xs leading-5 text-muted-foreground">
          Another owner connected their Google account and has not picked a property yet. Only
          they can pick one from it. To use your own Google account instead, connect it: that
          replaces theirs.
        </p>
        <div className="flex items-center gap-2">
          <Button loading={busy} onClick={onConnect} size="sm">
            Use my Google account
          </Button>
          <Button disabled={busy} onClick={onDisconnect} size="sm" variant="secondary">
            Disconnect
          </Button>
        </div>
        {failure}
      </div>
    )
  }

  if (picking) {
    return (
      <div className="flex flex-col gap-3 p-5">
        <p className="text-sm font-medium">Pick the Search Console property for this site</p>
        {banner}
        <PropertyPicker
          busy={busy}
          current={state.property}
          onCancel={state.status === 'needs_property' ? undefined : () => setChanging(false)}
          onConnect={onConnect}
          onDisconnect={onDisconnect}
          onRetry={onLoadProperties}
          onSelect={(property) => {
            onSelectProperty(property)
            setChanging(false)
          }}
          properties={properties}
          propertiesError={propertiesError}
        />
        {failure}
      </div>
    )
  }

  const problem = syncProblem(state.last_error) !== null
  const history = historyStatus(state)
  return (
    <div>
      <div className="flex flex-col gap-1 px-5 py-4">
        <p className="truncate text-sm font-medium">
          {state.property === null ? 'Google Search Console' : propertyLabel(state.property)}
        </p>
        {history ? <p className="text-xs text-muted-foreground">{history}</p> : null}
        {mine ? null : (
          <p className="text-xs leading-5 text-muted-foreground">
            Connected with another owner’s Google account. Only they can change the property; it
            is disconnected if they stop being an owner of this site.
          </p>
        )}
        {banner}
      </div>
      <div className="flex flex-col gap-2 border-t border-border px-5 py-4">
        {confirming ? (
          <>
            <p className="text-xs leading-5 text-muted-foreground">
              The Google grant is deleted here and revoked at Google. The rows already read stay
              hidden until the site is deleted, and come back if you connect the same property
              again.
            </p>
            <div className="flex items-center gap-2">
              <Button loading={busy} onClick={onDisconnect} size="sm" variant="destructive">
                Yes, disconnect
              </Button>
              <Button onClick={() => setConfirming(false)} size="sm" variant="secondary">
                Keep it
              </Button>
            </div>
          </>
        ) : (
          <div className="flex items-center gap-2">
            {mine ? (
              <Button onClick={() => setChanging(true)} size="sm" variant="secondary">
                Change property
              </Button>
            ) : (
              <Button loading={busy} onClick={onConnect} size="sm" variant="secondary">
                Use my Google account
              </Button>
            )}
            <Button onClick={() => setConfirming(true)} size="sm" variant="secondary">
              Disconnect
            </Button>
          </div>
        )}
        {failure}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t border-border px-5 py-3 text-xs leading-5">
        <p
          className={cn(
            'flex items-center gap-1.5',
            problem ? 'text-warning-foreground' : 'text-muted-foreground',
          )}
        >
          <span
            aria-hidden="true"
            className={cn('size-1.5 rounded-full', problem ? 'bg-warning' : 'bg-success')}
          />
          {searchConsoleStatusLine(state)}
        </p>
      </div>
    </div>
  )
}
