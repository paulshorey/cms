# Sorting and Moving Branches

Use the global outline sidebar (available on both **Item** and **Preview** views) to sort lists or rearrange branches:

- The top sort button sets the **workspace default** (in **All items**) or the **focused branch's child order** (when focused on a branch via **… → Focus branch**).
- Click **… → Sort children** on any saved row (in the sidebar or Preview) to override the sort order of **that item's children**.
- Sort changes require editor access and sync to all workspace members. Temporary workspaces save the same settings locally.

## Sort modes

| Mode              | Behavior                                                                                                            |
| ----------------- | ------------------------------------------------------------------------------------------------------------------- |
| **Manual**        | Starts in creation order (oldest first); drag rows to rearrange freely                                              |
| **Date created**  | Orders by creation time (preserving imported source timestamps)                                                     |
| **Date modified** | Orders by the item's own last edit (editing a child does not change the parent's timestamp)                         |
| **Name**          | Case-insensitive comparison of the first non-blank line, falling back to filename or field value for textless items |

- Every mode supports ascending and descending (`-desc`) directions.
- Switching away from **Manual** preserves hidden manual positions, and ties always break using manual order in the chosen direction.
- Outline, search, Preview, server snapshots, and ZIP backups all display the exact same sibling order.

### Inheritance & overrides

- An item's sort setting controls **its children**; its parent controls **where the item itself appears**.
- Children (including future children) inherit the nearest ancestor override.
- Select **Inherit** to clear an override on one item.
- Check **Replace … custom settings below** before applying to clear all visible descendant overrides atomically (waits for earlier edits to sync; archived branches keep their own overrides).

## Moving a branch

Click **Drag to order** at the top of the outline sidebar (which toggles to **Done dragging** when active) to reveal checkboxes and six-dot handles. Drag the six-dot handle on the left of any saved row (mouse or touch):

- **Top or bottom edge of a row:** Place before or after that sibling (with its full subtree).
- **Middle of a row:** Nest under that item (any leaf can become a parent).
- **Workspace root area:** Move out of the current branch (switch to **All items** to reach destinations outside a focused branch).
- Automatically sorted destinations accept moved children and position them automatically; switch to **Manual** for exact sibling placement.

**Keyboard controls (with a drag handle focused):**

- `Space` — pick up row (or all selected rows)
- `↑` / `↓` — choose target row
- `←` / `→` — switch placement (`before`, `inside`, `after`)
- `Home` — target workspace root
- `Enter` — confirm move; `Escape` — cancel

Moving preserves the entire subtree, links, attachments, and explicit child overrides while inheriting the new parent's sort policy where unconfigured. Moving an item into itself or any descendant is rejected.

## Move multiple branches

With **Drag to order** enabled in the outline sidebar, check the boxes on multiple saved rows (or `Shift+click` checkboxes to select a range), then drag any selected six-dot handle—or press `Space` on a selected handle for keyboard placement—to move all selected branches together:

- **Manual destinations** preserve the selected branches' relative display order (before a sibling, after a sibling, inside another parent item, or at the workspace root). **Automatically sorted destinations** apply their own sort policy (skipping selected items already under that parent).
- If both a parent item and one of its descendants are selected, the parent moves with its subtree intact rather than flattening descendants out of it.
- Choose **Group into new item…** in the selection bar to create a new parent item under the **first selected top-level item's parent** and move the selected branches inside it, or **Clear** to reset the selection.

## Move all children into a new parent item

Because folders and categories in Outline are parent items, you can insert a new level under any item that already has children without moving them one by one:

- In the outline sidebar or **Preview**, open **…** on a saved item and choose **Move … children into new item…**.
- In **Item** view, choose **Move children into new item…** under **Children**.
- Enter non-empty text for the new parent item and choose **Create & move**. Outline creates the new child item and moves every active child into it while preserving subtrees (and existing order in manual mode). Archived children stay archived under the original parent.

## Offline behavior & fractional positioning

- Sorting, single/multi-item moves, and new-parent groupings all work offline from a prepared copy and in Temporary workspaces—wait for **Saved on this device** before reloading.
- **Batch atomicity in signed-in workspaces:** Multi-item moves and new-parent groupings submit through `POST /api/v1/workspaces/:w/commands/batch`. Each request commits atomically: up to **250** moved items, or a new-parent grouping of up to **249** children (1 `create` + 249 `move` commands), fits in a single workspace transaction. Larger signed-in operations are split into sequential requests (with a final single-command `POST /api/v1/workspaces/:w/commands` request when one command remains), so earlier chunks can remain committed if a later request conflicts (`409`). When a conflict occurs, cancel the failed operation, sync, and review the refreshed tree before retrying (later queued edits remain available for review). Temporary workspaces apply and persist the full operation locally in IndexedDB.
- **Manual positioning internals:** Initial positions use creation time in Unix milliseconds. End drops extend the range by `1,000` ms; interior drops take the exact midpoint using decimal strings (skipping hidden archived siblings). Only the moved item updates. Precision is capped at **1,024 fractional digits**—if a gap is exhausted (`409 position_exhausted`), move a neighboring item first to widen the gap.

See [Sorting commands](api.md#sorting-commands) for the HTTP write contract and [Content backups](backups.md#sorting-preservation) for how ordering travels across ZIP exports and restores.
