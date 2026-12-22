# Sorting and moving branches

Open **Text tree**. The sort button at the top controls the current list. In **All items** it sets the workspace default. In **Edit branch** it sets the order of that branch’s children. Use **…** on any saved row to sort its children. Editing permissions apply, and the result is shared with other members. Temporary workspaces save the same settings in the browser.

## Choose the order

| Setting       | How it works                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Manual        | Items start in creation order, oldest first. Drag to rearrange them.                                                      |
| Date created  | Use the creation time, including the original time of an imported note.                                                   |
| Date modified | Use the last change to the item itself. A change to a child leaves the parent’s time alone.                               |
| Name          | Compare the first nonblank line, then fall back to a filename or field for a textless item. Matching is case insensitive. |

Select a direction and choose **Apply**. Switching to a different sort preserves the manual positions. Ties follow manual order in the chosen direction. The outline, search, Text tree, Preview, server snapshot and readable backups use the same sibling order.

Children inherit the nearest custom setting. Changing a branch updates every level below it except where someone has chosen a different setting. This applies to future children as well. Select **Inherit** to remove an override. To replace custom settings throughout the visible branch, check **Replace … custom settings below** before applying. That action waits until earlier edits have synced. Archived branches retain their own overrides. The setting on an item controls its children. Its parent controls where that item appears.

## Move a branch

Drag the six dots at the left of a saved row using a mouse or touch.

- Drop near the top or bottom of a row to place the branch before or after that sibling and its subtree.
- Drop on the middle of a row to move under it. A leaf can become a parent.
- Drop on the workspace root area to move out of a branch. **All items** shows destinations outside the current branch.
- An automatically sorted destination accepts a new child and chooses its position. Choose **Manual** for exact placement among existing siblings.

With a handle focused, press Space to start. Up and Down choose a row. Left and Right switch between before, inside and after. Home chooses the workspace root. Enter confirms and Escape cancels.

Moving preserves the subtree, links, attachments and explicit child settings. Inherited settings follow the new parent. The app rejects moves into the dragged item or any of its descendants.

## Offline and shared editing

Sorting and placement work from the prepared offline copy. Wait for the saved status before reloading. Two devices can change the same list while disconnected. If a destination changed, the server may reject a stale placement. Cancel that move, sync, and choose the position again. Later queued edits remain available for review.

The internal manual position starts at the creation time in Unix milliseconds. End drops extend the range by 1,000 milliseconds. An interior drop takes the exact midpoint. Decimal strings preserve fractional milliseconds through repeated insertions. A hidden sibling occupying that midpoint is skipped. Only the moved row normally changes. The format bounds fractional precision to 1,024 digits. If that gap is exhausted, move one neighbor first to open a new gap.

See [the API](api.md#sorting-commands) for the write contract and [backups](backups.md) for how ordering crosses workspace boundaries.
