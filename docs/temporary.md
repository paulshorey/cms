# Temporary editing, signup and sign-in merge

Open the site root while signed out and start typing. The editor starts with a focused blank item. A visitor has one **Temporary** workspace in this browser profile on this site. Empty rows don't count. Children, links, moving branches, files, tasks, dates, numbers, archive and undo all work locally. The other views are **Text tree** and **Preview**. You can paste an image into the item textarea or choose a file and click **Upload** to store it in the browser.

The persistent banner counts saved items at every depth and each attachment, including archived branches. A file-only item counts as one item and one file. The same file attached twice counts twice. If a write fails, keep the tab open. Copy any unsaved text, make space and use **Retry save**. **Revert unsaved changes** returns to the last successful save after confirmation. Clearing site data, losing the browser profile, or closing private browsing can erase temporary work. Anyone using the same browser profile can see unsigned content. Use a trusted device.

**Download backup** saves the entire temporary workspace. **Backup** on an item saves its branch. Both run in this browser, including offline after **Available offline** appears. The [ZIP format and reading instructions](backups.md) are the same as for signed-in content. Keep these unencrypted files private. Restoring a ZIP requires sign-in. Use the **Temporary** menu to discard all saved guest content after reviewing counts and optionally downloading a backup.

## Create account and auto-merge

1. Choose **Create account** from the header, banner or `/signup` and enter a username and password (at least 8 characters, any type of characters).
2. The server creates the account together with its default **Personal** workspace and starts a new session. Because temporary content lives in a separate local **Temporary** workspace, it never collides with existing workspaces.
3. Any saved temporary edits in this browser are associated with the new account and automatically merged into the new **Personal** workspace through the same single-claim transfer flow. Existing links, fields, tasks, archive flags, sort order and valid files transfer in one transaction.
4. If the automatic merge is interrupted or a file is rejected (for example, an unsupported file or a network disconnect), the temporary content stays intact in the banner so you can **Resume merge**, open **Temporary edits** to repair or replace files, **Merge to Personal** again or **Discard anonymous content**.

## Sign in and choose

1. Sign in with an existing account. Direct account links and expired sessions show the sign-in screen. The app associates your saved edits with this account on this browser. They stay separate from synced workspaces until you choose to merge them.
2. Use **Merge to Personal** to append to the active workspace root. The button follows the selected workspace. **Add to folder** lets you pick an item, including a leaf, in any writable workspace. A viewer can choose another destination. Review the signed-in account, full path, audience and counts. A shared workspace needs explicit consent.
3. **Confirm merge** starts the upload. The entire temporary tree is copied with fresh IDs, links and files in one transaction. Manual lists append the roots in source order. Automatic lists apply their current order. There is no new wrapper item. A changed destination or membership requires a fresh review. You can check **View imported items** or the receipt in **Backup & restore → Recent activity**.
4. The item and file count opens a local preview and backup. If a file is rejected, expand its name to replace it or remove it. Supply text to preserve a file-only item and its children. **Discard anonymous content** clears only the reviewed local copy after confirmation.

Sign-out hides account-bound temporary work. Sign back into that account in the same browser to continue. If you captured more work between visits, unfinished transfers appear first, followed by the most recent set. Each set has its own decision. A cancelled or rejected merge leaves the temporary content intact.

If sign-in is interrupted and you keep editing, those edits stay in Temporary. If a later reload opens your account, sign out and return to Temporary to continue or try signing in again.

**Resume merge** reuses the original request and uploads missing files. If confirmation was interrupted, the app checks the saved receipt first. **Cancel merge** closes the attempt or returns an already committed result. Keep your browser data until recovery completes. You cannot discard or repair a set while the commit is uncertain. If access to the destination has been revoked, keep a backup and ask its owner to restore access before checking the receipt.

## Limits

- Up to 1,000 items, 5,000 links, 4 MiB of text, 100 files, 10 MiB per file and 50 MiB of files in a temporary workspace. The device may have less capacity. The server checks file type, size and SHA-256 during merge. Use JPEG, PNG, GIF, WebP, AVIF, PDF, TXT, Markdown or CSV.
- Browser storage and Web Locks are required for editing. One temporary tab writes at a time. **Switch editing to this tab** waits for the writer to save and release its lock. Preview is always read-only.
- Signing in or creating an account requires a connection. There is no anonymous server account, guest history service or automatic cross-device recovery. Existing authenticated edits and their offline queue remain separate.
