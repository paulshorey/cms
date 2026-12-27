import { createContext } from "react";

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
