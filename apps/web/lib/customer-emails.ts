import type { CustomerEmailsStatus, SiteRole } from "@/lib/api";

/**
 * Customer emails, the dashboard's pure half: who may manage them and how a
 * person is labelled once an address is known.
 *
 * The server decides who is served an address. An address is on a row only
 * for an owner or an admin, in a session, on a site that turned the setting
 * on; nothing here infers that, it only words what arrived.
 */

/** Turning it on, seeing addresses and deleting them: owner or admin. */
export function canManageCustomerEmails(role: SiteRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

/**
 * What a person is called: their address when the row carries one, else the
 * generated name every visitor has. Never both in one string, so a list of
 * people reads as a list of names.
 */
export function personLabel(email: string | undefined, generatedName: string): string {
  return email !== undefined && email !== "" ? email : generatedName;
}

/** "128 addresses stored", worded for none, one and many. */
export function storedEmailsLabel(stored: number): string {
  if (stored === 0) return "No addresses stored";
  return `${stored.toLocaleString("en-US")} ${stored === 1 ? "address" : "addresses"} stored`;
}

/** Mock mode: a site with the setting on and a few addresses kept. */
export function mockCustomerEmails(): CustomerEmailsStatus {
  return { enabled: true, stored: 128 };
}
