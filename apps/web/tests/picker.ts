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
