import * as React from "react";
import { describe, expect, it, vi } from "vitest";
import type { ApiKeySummary } from "@/lib/api";
import {
  KeyRevokeButton,
  KeyRevokeConfirm,
} from "@/components/dashboard/api-key-revoke";

/**
 * The keys list's revoke affordances, read off the elements the two components
 * return — no DOM needed, and nothing in between to stub. What is asserted is
 * what a click can reach: the trash icon only ever *asks*, the site's last
 * tracking key has no trash icon at all, and only the confirmation revokes.
 */

type Props = Record<string, unknown> & { children?: React.ReactNode };

function elements(node: React.ReactNode): React.ReactElement<Props>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!React.isValidElement<Props>(node)) return [];
  return [node, ...elements(node.props.children)];
}

function text(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(text).join("");
  if (React.isValidElement<Props>(node)) return text(node.props.children);
  return "";
}

const clickables = (node: React.ReactNode) =>
  elements(node).filter((el) => typeof el.props["onClick"] === "function");

const readKey: ApiKeySummary = {
  id: "key_02",
  type: "private_read",
  name: "Grafana",
  key_prefix: "oa_sk_4f2c",
  public_token: null,
  scopes: ["site:read"],
  held_by: "user",
  rotation_required_at: null,
  created_at: "2026-06-18T08:41:00.000Z",
  last_used_at: null,
  revoked_at: null,
  expires_at: null,
};

const trackingKey: ApiKeySummary = {
  ...readKey,
  id: "key_01",
  type: "tracking_write",
  name: null,
  key_prefix: "oa_pk_7f3a",
  public_token: "oa_pk_7f3a0000",
  scopes: null,
  held_by: "site",
};

describe("KeyRevokeButton", () => {
  it("offers nothing to click on the site's last tracking key", () => {
    const onAsk = vi.fn();
    const tree = KeyRevokeButton({
      keyRow: trackingKey,
      block: "last_tracking_key",
      onAsk,
    });
    expect(clickables(tree)).toEqual([]);
  });

  it("offers nothing to click on a key that is already revoked", () => {
    const tree = KeyRevokeButton({ keyRow: readKey, block: "revoked", onAsk: vi.fn() });
    expect(clickables(tree)).toEqual([]);
  });

  it("only asks: one click on the trash icon opens the confirmation, nothing else", () => {
    const onAsk = vi.fn();
    const tree = KeyRevokeButton({ keyRow: readKey, block: null, onAsk });
    const [trash, ...rest] = clickables(tree);
    expect(rest).toEqual([]);
    expect(trash?.props["aria-label"]).toBe("Revoke Grafana");
    (trash?.props["onClick"] as () => void)();
    expect(onAsk).toHaveBeenCalledTimes(1);
  });

  it("names an unnamed key by its type in the label, not 'key'", () => {
    const tree = KeyRevokeButton({
      keyRow: { ...readKey, name: null },
      block: null,
      onAsk: vi.fn(),
    });
    expect(clickables(tree)[0]?.props["aria-label"]).toBe("Revoke Read key");
  });
});

describe("KeyRevokeConfirm", () => {
  const render = () => {
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const tree = KeyRevokeConfirm({
      keyRow: readKey,
      busy: false,
      onConfirm,
      onCancel,
    });
    return { tree, onConfirm, onCancel };
  };

  it("asks by name and says what revoking does", () => {
    expect(text(render().tree)).toContain(
      "Revoke Grafana? This stops anything using it immediately."
    );
  });

  it("revokes only from its Revoke button, and Cancel does not revoke", () => {
    const { tree, onConfirm, onCancel } = render();
    const buttons = clickables(tree);
    const byText = (label: string) =>
      buttons.find((el) => text(el.props.children) === label);

    (byText("Cancel")?.props["onClick"] as () => void)();
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onConfirm).not.toHaveBeenCalled();

    (byText("Revoke")?.props["onClick"] as () => void)();
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("starts on Cancel, so Enter right after the click does not revoke", () => {
    const cancel = clickables(render().tree).find(
      (el) => text(el.props.children) === "Cancel"
    );
    expect(cancel?.props["autoFocus"]).toBe(true);
  });
});
