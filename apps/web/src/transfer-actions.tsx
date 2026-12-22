import { createContext, useContext } from "react";
export type Intent = {
  mode: "backup" | "restore" | "recent";
  item?: string;
  workspace: string;
  job?: string;
};
export const TransferContext = createContext<{
  workspace: string;
  canRestore: boolean;
  backupOnly?: boolean;
  open: (intent: Intent) => void;
} | null>(null);
export function ItemActions({
  id,
  compact = false,
}: {
  id: string;
  compact?: boolean;
}) {
  const actions = useContext(TransferContext);
  if (!actions) return null;
  return (
    <span className={"item-transfers" + (compact ? " compact" : "")}>
      <button
        type="button"
        title="Back up this branch"
        aria-label={compact ? "Back up branch" : "Backup"}
        onClick={() =>
          actions.open({
            mode: "backup",
            item: id,
            workspace: actions.workspace,
          })
        }
      >
        {compact ? "↓" : "Backup"}
      </button>
      {!actions.backupOnly && (
        <button
          type="button"
          title={
            actions.canRestore
              ? "Restore under this item"
              : "Requires edit access"
          }
          aria-label={compact ? "Restore under item" : "Restore"}
          disabled={!actions.canRestore}
          onClick={() =>
            actions.open({
              mode: "restore",
              item: id,
              workspace: actions.workspace,
            })
          }
        >
          {compact ? "↑" : "Restore"}
        </button>
      )}
    </span>
  );
}
