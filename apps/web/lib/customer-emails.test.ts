import { describe, expect, it } from "vitest";
import {
  canManageCustomerEmails,
  personLabel,
  storedEmailsLabel,
} from "@/lib/customer-emails";

describe("canManageCustomerEmails", () => {
  it("is an owner's and an admin's, never a viewer's", () => {
    expect(canManageCustomerEmails("owner")).toBe(true);
    expect(canManageCustomerEmails("admin")).toBe(true);
    expect(canManageCustomerEmails("viewer")).toBe(false);
    expect(canManageCustomerEmails(undefined)).toBe(false);
  });
});

describe("personLabel", () => {
  it("is the address when the row carries one, and the generated name otherwise", () => {
    expect(personLabel("ana@example.com", "Quiet Otter")).toBe("ana@example.com");
    expect(personLabel(undefined, "Quiet Otter")).toBe("Quiet Otter");
    expect(personLabel("", "Quiet Otter")).toBe("Quiet Otter");
  });
});

describe("storedEmailsLabel", () => {
  it("words none, one and many", () => {
    expect(storedEmailsLabel(0)).toBe("No addresses stored");
    expect(storedEmailsLabel(1)).toBe("1 address stored");
    expect(storedEmailsLabel(1280)).toBe("1,280 addresses stored");
  });
});
