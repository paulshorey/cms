import type { Locator, Page } from "playwright";

export async function pick(
  scope: Page | Locator,
  label: string,
  value: string,
) {
  const trigger = scope.getByRole("button", { name: label, exact: true });
  await trigger.click();
  await trigger
    .page()
    .getByRole("listbox", { name: label, exact: true })
    .locator(`[role="option"][value="${value}"]`)
    .click();
}

export async function openAccountMenu(page: Page) {
  const menu = page.getByRole("dialog", { name: "Account menu", exact: true });
  if (!(await menu.isVisible())) {
    await page
      .getByRole("button", { name: "Account menu", exact: true })
      .click();
    await menu.waitFor();
  }
  return menu;
}

export async function headerAction(page: Page, name: string) {
  const menu = await openAccountMenu(page);
  const link = menu.getByRole("link", { name, exact: true });
  if (await link.count()) await link.click();
  else await menu.getByRole("button", { name, exact: true }).click();
}

export async function expandMobileSidebar(page: Page) {
  await page.locator("aside").waitFor();
  const toggle = page.locator("aside > button.sidebar-mobile-toggle");
  if (
    (await toggle.isVisible()) &&
    (await toggle.getAttribute("aria-expanded")) !== "true"
  ) {
    await toggle.click();
  }
}

export async function guestSaved(page: Page, items: number, files = 0) {
  await page.waitForFunction(
    async ([expectedItems, expectedFiles]) => {
      const req = indexedDB.open("outline-temporary");
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      try {
        if (!db.objectStoreNames.contains("sets")) return false;
        const tx = db.transaction("sets", "readonly");
        const all = await new Promise<
          {
            owner: string;
            data: { items: unknown[]; attachments: unknown[] };
          }[]
        >((resolve, reject) => {
          const r = tx.objectStore("sets").getAll();
          r.onsuccess = () => resolve(r.result);
          r.onerror = () => reject(r.error);
        });
        const active = all.find((s) => !s.owner);
        return (
          active?.data.items.length === expectedItems &&
          active?.data.attachments.length === expectedFiles
        );
      } finally {
        db.close();
      }
    },
    [items, files] as const,
  );
  await page.getByRole("region", { name: "Temporary edits" }).waitFor();
}
