# Temporary Editing, Signup & Sign-In Merge

Open the site root while signed out to start typing immediately in a focused blank item—no account required.

## How Temporary works

- Each browser profile gets one local **Temporary** workspace supporting nesting, the global outline sidebar, **Preview**, links, moving branches, sorting, tasks, dates, numbers, files (paste an image or click **Upload**), archive, and undo.
- Once you have saved edits while signed out, a top banner warns that browser-stored changes can be lost if cache and cookies are cleared, with quick actions to **Sign up**, **Sign in**, **Download .zip**, or **Dismiss** (plus a top-right `×` icon that suppresses the banner for 4 hours). After you sign in, the pending-merge banner displays exact item and file counts so you can inspect or repair items before merging.
- **Task choices:** Custom task statuses are saved in Temporary. Assigned values are copied to the destination workspace during merge and become reusable there.
- **Local backups:** Click **Download .zip** in the banner for the whole temporary workspace, or **Backup** on an item for a single branch (works offline once **Available offline** appears). Exports use the same unencrypted [ZIP format](backups.md); restoring a ZIP requires signing in.
- **Workspace picker & discard:** The header always shows the **Temporary** workspace picker. Typing a new workspace name prompts you to create an account (or sign in); once you have saved edits, the picker menu also offers **Discard anonymous content** to clear all saved guest data after reviewing counts and optionally downloading a backup.
- **Data durability warning:** Clearing site data, losing the browser profile, or closing private browsing erases temporary work. Anyone with access to the same browser profile can read it—use a trusted device. If a local save fails, keep the tab open, copy unsaved text, free space, and click **Retry save** (or **Revert unsaved changes** to return to the last saved state).

## Create account & automatic merge

1. Click **Sign up** in the banner (or **Create account** from the account menu or `/signup`) and enter a username and password (8–1,024 characters; whitespace-only passwords are rejected).
2. The server creates your account and default **Personal** workspace first, then automatically merges your saved temporary edits into **Personal** in one atomic transaction (preserving hierarchy, links, fields, tasks, archive flags, sort order, and valid files).
3. Account creation succeeds independently of the merge: if the merge is interrupted or a file is rejected (for example, an unsupported type or network drop), your new account stays ready and your temporary content remains safe in the banner so you can **Resume merge**, inspect **Temporary edits** to fix/remove rejected files, **Merge to Personal** again, or **Discard anonymous content**.

## Sign in & choose a destination

1. Sign in (`/login`). Your temporary edits stay separate from synced workspaces until you decide what to do.
2. Choose an action from the banner:
   - **Merge to {active workspace}:** Appends temporary roots to the active workspace's root (follows whichever writable workspace you switch to).
   - **Add to folder:** Pick any visible item (including a leaf) in any writable workspace. Viewer-only workspaces disable direct merge so you can pick another destination.
   - **Preview / repair:** Click the item/file count to preview the local tree, download a backup, or replace/remove rejected files (optionally adding text if removing the only file leaves the item empty).
   - **Discard anonymous content:** Permanently clears only the reviewed local copy on this device after confirmation.
3. Click **Confirm merge** after checking the account, destination path, audience (shared workspaces require explicit consent), and counts.
   - Everything copies with fresh IDs and files in one transaction with no extra wrapper folder. Manual lists append roots in source order; automatic lists apply destination sorting.
   - A cancelled or rejected merge leaves temporary content intact.
   - Check the result via **View imported items** or **Backup & restore → Recent activity**.

## Interrupted merges, multiple sets & account isolation

- **Account isolation:** Signing out hides account-bound temporary edits from other users; signing back into the same account in the same browser restores the banner.
- **Multiple pending sets:** If more work was captured between sign-ins, unfinished transfers appear first, followed by the most recent set—each resolved independently.
- **Interrupted sign-in:** If sign-in fails or is interrupted while you keep typing, edits stay in Temporary. If a reload later opens your account, sign out and return to Temporary to continue or retry sign-in.
- **Recovery:** **Resume merge** reuses the original request, checks the server receipt first if confirmation was dropped, and uploads only missing files. **Cancel merge** closes an unfinished attempt (or returns the receipt if commit already succeeded). You cannot discard or edit a set while commit outcome is uncertain. If destination access was revoked mid-merge, download a backup and ask the workspace owner to restore access before checking the receipt.

## Limits

| Constraint         | Limit                                                                                       |
| ------------------ | ------------------------------------------------------------------------------------------- |
| Items              | 1,000                                                                                       |
| Links              | 5,000                                                                                       |
| Total text         | 4 MiB                                                                                       |
| Files              | 100 files total · 10 MiB per file · 50 MiB total (subject to browser quota)                 |
| Allowed file types | JPEG, PNG, GIF, WebP, AVIF, PDF, UTF-8 TXT, Markdown, CSV (validated with SHA-256 on merge) |

- Requires browser storage and Web Locks. Only one temporary tab edits at a time (**Switch editing to this tab** hands off after saving); both **Item** and **Preview** share the single-tab writer lock.
- Sign-in and account creation require connectivity. There is no server-side anonymous account, guest revision history, or automatic cross-device guest sync. Signed-in offline queues remain completely separate from temporary data.
