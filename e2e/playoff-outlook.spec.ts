import { test, expect } from "@playwright/test";

// The regular-season playoff outlook on /playoffs/[year] (bracket if the
// season ended today + every team's scenarios) and the hub's link to it.
// Runs against the live season; once the regular season is final the page
// hands over to the stored bracket and these tests skip themselves.

const YEAR = 2026;

test.describe(`/playoffs/${YEAR} outlook`, () => {
  test.beforeEach(async ({ page }) => {
    await page.goto(`/playoffs/${YEAR}`);
    test.skip(
      (await page.getByTestId("playoff-outlook").count()) === 0,
      "regular season is over: the stored bracket renders instead"
    );
  });

  test("projects a six-team bracket with two byes from the seeded field", async ({ page }) => {
    const seeds = page.getByTestId("projected-seeds").locator("li");
    await expect(seeds).toHaveCount(6);
    const winners = page.getByTestId("bracket-winners");
    await expect(winners.getByTestId("bracket-cell-winners-bye")).toHaveCount(2);

    // Seeds 1 and 2 are the bye teams.
    const seed1 = (await seeds.nth(0).locator("a").first().innerText()).trim();
    const seed2 = (await seeds.nth(1).locator("a").first().innerText()).trim();
    const byeText = await winners.getByTestId("bracket-cell-winners-bye").allInnerTexts();
    expect(byeText.join(" ")).toContain(seed1);
    expect(byeText.join(" ")).toContain(seed2);
  });

  test("gives every team a scenario card with a range or a clinch", async ({ page }) => {
    const cards = page.getByTestId("scenario-card");
    await expect(cards).toHaveCount(12);
    for (const card of await cards.all()) {
      await expect(card).toContainText(/Can finish|Finishes|Out of the playoffs/);
    }
    // Alternatives are separated by an explicit "or" and never start with
    // the old "Lose and" phrasing.
    for (const list of await page.getByTestId("scenario-paths").all()) {
      const items = list.locator("li");
      const n = await items.count();
      for (let i = 1; i < n; i++) await expect(items.nth(i)).toContainText(/^or/);
    }
    expect(await page.getByTestId("playoff-outlook").innerText()).not.toContain("Lose and");
    // No em-dashes in generated copy.
    expect(await page.getByTestId("playoff-outlook").innerText()).not.toContain("—");
  });
});

test("the hub's playoff picture links to the bracket and scenarios", async ({ page }) => {
  await page.goto("/");
  const link = page.getByTestId("playoff-bracket-link");
  test.skip((await link.count()) === 0, "no playoff picture on the hub right now");
  await expect(link).toHaveAttribute("href", `/playoffs/${YEAR}`);
});
