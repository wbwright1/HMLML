import { test, expect } from "@playwright/test";

// All-time leaderboard shows Win% beside the record (two franchises are
// expansion teams, so raw win totals undersell them), and the column sorts.
test("all-time leaderboard shows a sortable Win% column", async ({ page }) => {
  await page.goto("/records");
  const cells = page.locator("table [data-testid='leaderboard-win-pct']");
  await expect(cells.first()).toHaveText(/^\d{1,3}\.\d%$/);

  await page.getByRole("button", { name: /Win%/ }).click();
  const values = (await cells.allInnerTexts()).map((t) => parseFloat(t));
  expect(values.length).toBeGreaterThan(1);
  expect(values).toEqual([...values].sort((a, b) => b - a));
});
