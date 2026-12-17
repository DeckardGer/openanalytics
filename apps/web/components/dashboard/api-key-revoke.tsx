"use client";

import type * as React from "react";
import { DeleteIcon } from "@/components/icons/hugeicons";
import { Button } from "@/components/ui/button";
import type { ApiKeySummary } from "@/lib/api";
import {
  keyDisplayName,
  revokeConfirmCopy,
  type RevokeBlock,
} from "@/lib/api-keys";

/**
 * The keys list's two revoke affordances. Neither holds state — the list owns
 * which row is confirming — so what a click can reach is readable straight off
 * the elements they return (`api-key-revoke.test.ts`).
 */

/**
 * The trash icon, which only ever asks. A row that cannot be revoked gets an
 * empty slot of the same width instead, so the date columns stay aligned: the
 * site's last tracking key explains why in its own text, and a revoked key has
 * nothing left to revoke.
 */
export function KeyRevokeButton({
  keyRow,
  block,
  onAsk,
}: {
  keyRow: ApiKeySummary;
  block: RevokeBlock | null;
  onAsk: () => void;
}): React.ReactElement {
  if (block !== null) {
    return <span aria-hidden="true" className="size-7 shrink-0" />;
  }
  return (
    <button
      aria-label={`Revoke ${keyDisplayName(keyRow)}`}
      className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-muted-foreground/0 outline-none transition-colors hover:bg-destructive/10 hover:text-destructive-foreground focus-visible:text-muted-foreground focus-visible:ring-2 focus-visible:ring-ring group-hover:text-muted-foreground"
      onClick={onAsk}
      type="button"
    >
      <DeleteIcon className="size-4" />
    </button>
  );
}

/**
 * The row a key turns into while its revoke is being confirmed, in the same
 * shape as a chart note's delete confirmation. Focus starts on Cancel, so an
 * Enter pressed straight after the trash click backs out rather than revokes,
 * and Escape backs out too.
 */
export function KeyRevokeConfirm({
  keyRow,
  busy,
  onConfirm,
  onCancel,
}: {
  keyRow: ApiKeySummary;
  busy: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}): React.ReactElement {
  const { question, consequence } = revokeConfirmCopy(keyRow);
  return (
    <div
      aria-busy={busy || undefined}
      aria-label="Confirm revoke"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 bg-destructive/6 px-5 py-3"
      onKeyDown={(event) => {
        if (event.key !== "Escape" || busy) return;
        event.stopPropagation();
        onCancel();
      }}
      role="group"
    >
      <p className="min-w-0 flex-1 text-sm leading-5">
        <span className="font-medium">{question}</span>{" "}
        <span className="text-muted-foreground">{consequence}</span>
      </p>
      <span className="flex shrink-0 gap-1">
        <Button
          autoFocus
          disabled={busy}
          onClick={onCancel}
          size="xs"
          variant="ghost"
        >
          Cancel
        </Button>
        <Button
          loading={busy}
          onClick={onConfirm}
          size="xs"
          variant="destructive"
        >
          Revoke
        </Button>
      </span>
    </div>
  );
}
