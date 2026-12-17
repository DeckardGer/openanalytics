"use client";

import * as React from "react";
import { SettingsPanel } from "@/components/dashboard/settings-panel";
import { Button } from "@/components/ui/button";
import { SkeletonBar } from "@/components/ui/skeleton-reveal";
import { Switch } from "@/components/ui/switch";
import { useApiResource } from "@/hooks/use-api-resource";
import {
  customerEmails,
  LIVE_API,
  type CustomerEmailsStatus,
  type ErrorPresentation,
} from "@/lib/api";
import { mockCustomerEmails, storedEmailsLabel } from "@/lib/customer-emails";
import { useAction } from "@/lib/use-api";

/**
 * Settings → General → Customer emails.
 *
 * One switch, off until somebody turns it on: with it on, the site keeps the
 * email address it passes to `oa.identify(id, { email })` and the one a
 * payment provider sends for a customer, and owners and admins see them
 * beside the person: both on Visitors, and an owner on Revenue too, which an
 * admin cannot open at all. This panel is for those two roles only; the
 * parent does not render it for a viewer.
 *
 * Turning it off stops keeping and showing addresses and deletes nothing.
 * Deleting is its own button with its own confirmation, because the two are
 * different decisions: "stop" is reversible, "delete" is not.
 */
type CustomerEmailsPanelProps = {
  siteId: string;
  /** The site's `customer_emails` setting, or null while it loads. */
  enabled: boolean | null;
  busy: boolean;
  error: ErrorPresentation | null;
  onToggle: (next: boolean) => void;
};

/**
 * Keyed by the site: an open confirmation, and the "Deleted N addresses"
 * line standing in front of the count, are about the site they were made on.
 * A new site is a new panel, so neither can describe a site nobody touched.
 */
export function CustomerEmailsPanel(props: CustomerEmailsPanelProps) {
  return <SiteCustomerEmailsPanel key={props.siteId} {...props} />;
}

function SiteCustomerEmailsPanel({
  siteId,
  enabled,
  busy,
  error,
  onToggle,
}: CustomerEmailsPanelProps) {
  const load = React.useCallback(async (): Promise<CustomerEmailsStatus> => {
    if (!LIVE_API) return mockCustomerEmails();
    return customerEmails.get(siteId);
  }, [siteId]);
  const status = useApiResource(load);

  const [confirming, setConfirming] = React.useState(false);
  /** The count after a delete, standing in front of the read it replaced. */
  const [storedAfterDelete, setStoredAfterDelete] = React.useState<number | null>(null);
  const [deleted, setDeleted] = React.useState<number | null>(null);

  const remove = useAction(async () => {
    const result = LIVE_API
      ? await customerEmails.removeAll(siteId)
      : { deleted: mockCustomerEmails().stored };
    setDeleted(result.deleted);
    setStoredAfterDelete(0);
    setConfirming(false);
  });

  const stored =
    storedAfterDelete ?? (status.status === "ready" ? status.data.stored : null);

  return (
    <SettingsPanel
      action={
        enabled === null ? (
          <SkeletonBar className="mr-1 h-5 w-9 animate-pulse rounded-full" />
        ) : (
          <Switch
            aria-label="Show customer emails"
            checked={enabled}
            className="mr-1"
            disabled={busy}
            onCheckedChange={(next: boolean) => onToggle(next)}
          />
        )
      }
      title="Show customer emails"
    >
      <div className="flex flex-col gap-2 px-5 py-4">
        <p className="text-sm text-foreground">
          See who each signed-in visitor and paying customer is.
        </p>
        <p className="text-xs leading-5 text-muted-foreground">
          When this is on, the email address your site passes to{" "}
          <code className="font-mono text-[11px]">
            oa.identify(id, {"{"} email {"}"})
          </code>{" "}
          and the customer email your payment provider sends are stored.
          Owners and admins see them on Visitors. Owners also see them on
          Revenue, which only owners can open. Viewers, public dashboards, API
          keys and the assistant never do.
        </p>
        <p className="text-xs leading-5 text-muted-foreground">
          An email address is personal data. Turning this on means your site
          stores it here, so your privacy notice has to say so.{" "}
          <a className="underline underline-offset-2" href="/docs/identify">
            What is stored and who sees it
          </a>
        </p>
        {error ? (
          <p className="text-xs text-destructive" role="alert">
            <strong>{error.title}</strong> {error.body}
          </p>
        ) : null}
      </div>

      <div className="flex flex-col gap-2 border-t border-border px-5 py-4">
        {confirming ? (
          <>
            <p className="text-xs leading-5 text-muted-foreground">
              Every stored address of this site is deleted. Visitors, their
              history and their payments stay, under generated names. This
              cannot be undone.
              {enabled
                ? " The setting stays on, so an address is stored again the next time that person signs in or pays; turn it off first to stop."
                : ""}
            </p>
            <div className="flex items-center gap-2">
              <Button
                loading={remove.busy}
                onClick={() => remove.run()}
                size="sm"
                variant="destructive"
              >
                Yes, delete them
              </Button>
              <Button onClick={() => setConfirming(false)} size="sm" variant="secondary">
                Keep them
              </Button>
            </div>
          </>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="text-xs tabular-nums text-muted-foreground">
              {stored === null ? (
                <SkeletonBar className="h-3 w-28" />
              ) : deleted !== null && stored === 0 ? (
                `Deleted ${deleted.toLocaleString("en-US")} ${deleted === 1 ? "address" : "addresses"}`
              ) : (
                storedEmailsLabel(stored)
              )}
            </div>
            <Button
              disabled={stored === null || stored === 0}
              onClick={() => {
                setDeleted(null);
                setConfirming(true);
              }}
              size="sm"
              variant="secondary"
            >
              Delete stored emails
            </Button>
          </div>
        )}
        {remove.error ? (
          <p className="text-xs text-destructive" role="alert">
            <strong>{remove.error.title}</strong> {remove.error.body}
          </p>
        ) : null}
      </div>
    </SettingsPanel>
  );
}
