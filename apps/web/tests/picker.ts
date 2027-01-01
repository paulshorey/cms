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
