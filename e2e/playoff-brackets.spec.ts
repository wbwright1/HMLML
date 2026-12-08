import { test, expect, type Page } from "@playwright/test";

// ============================================================================
// Issues #200 / #201: /playoffs/[year] now renders the real persisted bracket
// (both the winners bracket and the inverted Toilet Bowl) instead of guessing
// pairings from flat matchup rows, and the Toilet Bowl champion is crowned
// across the shame surfaces.
//
// THE ASSERTION THAT MATTERS: the losers bracket advances the team that LOSES.
// In the 2023 Toilet Bowl final, Bucky's General Store scored 119.98 and Olave
// Garden scored 109.22, and Olave Garden is the one that sank to last place. A
// naive implementation that marks the higher scorer as the winner passes every
// other test in this file and fails the inversion tests below. That is the
// whole point of this spec.
//
// Read-only against the real synced DB, running against the full stack. No
// mocks, no seeding.
// ============================================================================

/** The bracket card for a specific Sleeper match number. */
function match(page: Page, bracket: "winners" | "losers", matchNumber: number) {
  return page.getByTestId(`bracket-match-${bracket}-${matchNumber}`);
}

test.describe("2023 playoff bracket (/playoffs/2023)", () => {
  test("renders both brackets with all seven winners matches", async ({
    page,
  }) => {
    await page.goto("/playoffs/2023");

    await expect(page.getByTestId("bracket-winners")).toBeVisible();
    await expect(page.getByTestId("bracket-losers")).toBeVisible();

    // Sleeper serves 7 winners matches for a 6-team, 3-round bracket.
    for (const m of [1, 2, 3, 4, 5, 6, 7]) {
      await expect(match(page, "winners", m)).toBeVisible();
    }

    // Rounds are labelled from the end of the bracket, with the week alongside.
    const winners = page.getByTestId("bracket-winners");
    // Round 1 of a 6-team bracket is a wild card round (two byes), and the
    // name matches the hub's playoff banner exactly: both read the round
    // names from lib/playoff-bracket.ts.
    await expect(winners.getByText("Wild Card Round")).toBeVisible();
    await expect(winners.getByText("Semifinals")).toBeVisible();
    await expect(winners.getByText("Championship").first()).toBeVisible();
    await expect(winners.getByText("Quarterfinals")).toHaveCount(0);
  });

  test("the championship shows the real pairing, scores and winner", async ({
    page,
  }) => {
    await page.goto("/playoffs/2023");

    // Match 6, p=1: roster 6 beat roster 7, 158.84 to 131.54.
    const title = match(page, "winners", 6);
    await expect(title).toBeVisible();
    await expect(title).toContainText("158.84");
    await expect(title).toContainText("131.54");

    // The higher scorer carries the ADVANCES badge; the other is OUT.
    await expect(title).toContainText("ADVANCES");
    await expect(title).toContainText("OUT");

    // The row marked as advancing is the 158.84 one, not the 131.54 one.
    const advancingRow = title.locator('[data-state="advanced"]');
    await expect(advancingRow).toHaveCount(1);
    await expect(advancingRow).toContainText("158.84");
    await expect(advancingRow).not.toContainText("131.54");
  });

  test("the placement games are labelled, not mistaken for semifinals", async ({
    page,
  }) => {
    await page.goto("/playoffs/2023");

    await expect(match(page, "winners", 7)).toContainText("3rd Place Game");
    await expect(match(page, "winners", 5)).toContainText("5th Place Game");
    // Losers-bracket placements count up from the bottom of a 12-team league.
    await expect(match(page, "losers", 7)).toContainText("9th Place Game");
    await expect(match(page, "losers", 5)).toContainText("7th Place Game");
  });

  test("THE INVERSION: the Toilet Bowl final advances the LOWER scorer", async ({
    page,
  }) => {
    await page.goto("/playoffs/2023");

    const final = match(page, "losers", 6);
    await expect(final).toBeVisible();
    await expect(final).toContainText("Toilet Bowl Final");
    await expect(final).toContainText("109.22");
    await expect(final).toContainText("119.98");

    // Olave Garden scored 109.22 and is the team that sank. A renderer that
    // compares points would mark the 119.98 team instead and fail here.
    const sankRow = final.locator('[data-state="advanced"]');
    await expect(sankRow).toHaveCount(1);
    await expect(sankRow).toContainText("Olave Garden");
    await expect(sankRow).toContainText("109.22");
    await expect(sankRow).toContainText("SANK");

    // The higher scorer escaped the bottom, and must NOT be badged as sinking.
    const escapedRow = final.locator('[data-state="eliminated"]');
    await expect(escapedRow).toHaveCount(1);
    await expect(escapedRow).toContainText("Bucky");
    await expect(escapedRow).toContainText("119.98");
    await expect(escapedRow).toContainText("ESCAPED");

    // No "W" glyph anywhere in the Toilet Bowl: the advancing team lost.
    await expect(final).not.toContainText("ADVANCES");
  });

  test("the Toilet Bowl carries the explainer so the inversion never confuses", async ({
    page,
  }) => {
    await page.goto("/playoffs/2023");
    await expect(
      page.getByText("In the Toilet Bowl, losing advances you.", {
        exact: false,
      }),
    ).toBeVisible();
  });

  test("the Sting card names Olave Garden as Toilet Bowl Champion", async ({
    page,
  }) => {
    await page.goto("/playoffs/2023");

    const sting = page.getByTestId("toilet-bowl-sting");
    await expect(sting).toBeVisible();
    await expect(sting).toContainText("Olave Garden");
    // The centralized snarky label, not hardcoded copy.
    await expect(sting).toContainText("Toilet Bowl Champion");
    await expect(sting).toContainText("finished dead last");
  });
});

test.describe("bracket shape regressions", () => {
  test("2021 renders its 2-round losers bracket without error", async ({
    page,
  }) => {
    await page.goto("/playoffs/2021");

    const losers = page.getByTestId("bracket-losers");
    await expect(losers).toBeVisible();
    // Two rounds only, while the winners bracket has three.
    await expect(losers.getByText("Toilet Bowl Round 1")).toBeVisible();
    await expect(losers.getByText("Toilet Bowl Final").first()).toBeVisible();
    await expect(losers.getByText("Toilet Bowl Round 3")).toHaveCount(0);

    await expect(page.getByTestId("bracket-winners")).toBeVisible();

    // 2021's Toilet Bowl champion is Bucky's General Store (roster 9).
    await expect(page.getByTestId("toilet-bowl-sting")).toContainText("Bucky");
  });

  test("2026 renders in-progress brackets with TBD slots and crowns nobody", async ({
    page,
  }) => {
    await page.goto("/playoffs/2026");

    // While regular-season games remain, the page shows the projected
    // outlook instead of Sleeper's provisional bracket (playoff-outlook.spec).
    test.skip(
      (await page.getByTestId("playoff-outlook").count()) > 0,
      "regular season still in progress: covered by playoff-outlook.spec.ts"
    );

    await expect(page.getByTestId("bracket-winners")).toBeVisible();
    await expect(page.getByTestId("bracket-losers")).toBeVisible();

    // Unresolved slots name the match that feeds them, and say "Sinker" in
    // the Toilet Bowl, where the team that arrives is the one that lost.
    await expect(page.getByText("Winner of Match 3").first()).toBeVisible();
    await expect(page.getByText("Sinker of Match 3").first()).toBeVisible();

    // Nothing is decided, so no advancement badges and no champion.
    await expect(page.getByText("SANK")).toHaveCount(0);
    await expect(page.getByTestId("toilet-bowl-sting")).toHaveCount(0);

    // An undecided final gets no road and no capsule.
    await expect(page.locator("[data-road]")).toHaveCount(0);
    await expect(page.getByTestId("bracket-capsule-winners")).toHaveCount(0);
    await expect(page.getByTestId("bracket-capsule-losers")).toHaveCount(0);
  });
});

test.describe("mobile layout", () => {
  test.use({ viewport: { width: 375, height: 812 } });

  test("the bracket scrolls inside its own track, not the page", async ({
    page,
  }) => {
    await page.goto("/playoffs/2023");
    const winners = page.getByTestId("bracket-winners");
    await expect(winners).toBeVisible();

    // A bracket is the sanctioned exception to the no-horizontal-scroll rule,
    // and the scroll must stay inside the track.
    const scrollWidth = await page.evaluate(() => document.body.scrollWidth);
    expect(scrollWidth).toBeLessThanOrEqual(375);

    const track = winners.locator(".bracket-track");
    await expect(track).toBeVisible();
    const scrollable = await track.evaluate(
      (el) => el.scrollWidth > el.clientWidth,
    );
    expect(scrollable).toBe(true);

    // The swipe hint points at what is off screen.
    await expect(winners.getByText("Swipe to follow the road")).toBeVisible();
    await expect(
      page.getByTestId("bracket-losers").getByText("Swipe to follow the drain"),
    ).toBeVisible();
  });

  test("placement games stack full width below the track", async ({ page }) => {
    await page.goto("/playoffs/2023");

    const winners = page.getByTestId("bracket-winners");
    const track = winners.locator(".bracket-track");
    const lane = page.getByTestId("bracket-placement-lane-winners");
    await expect(lane).toBeVisible();

    const trackBox = await track.boundingBox();
    const laneBox = await lane.boundingBox();
    expect(trackBox).not.toBeNull();
    expect(laneBox).not.toBeNull();
    expect(laneBox!.y).toBeGreaterThan(trackBox!.y + trackBox!.height - 1);
    // Full width cards, not 248px bracket cells.
    expect(laneBox!.width).toBeGreaterThan(300);
  });
});

test.describe("#201: the Toilet Bowl champion across the shame surfaces", () => {
  test("the league Trophy Case has a tarnished Toilet Bowl shelf", async ({
    page,
  }) => {
    await page.goto("/records/trophies");

    const shelf = page.getByTestId("league-trophy-shelf");
    await expect(shelf).toBeVisible();
    await expect(shelf.getByText("Toilet Bowl Champion")).toBeVisible();

    // 2023's entry names Olave Garden and links to that season's bracket.
    const entry = shelf.getByRole("link", { name: /Olave Garden.*2023/ });
    await expect(entry).toBeVisible();
    await expect(entry).toHaveAttribute("href", "/playoffs/2023");
  });

  test("the Hall of Fame & Shame has a Basement section with a known season", async ({
    page,
  }) => {
    await page.goto("/records/hall-of-fame");

    const basement = page.getByTestId("hall-of-shame-toilet-bowl");
    await expect(basement).toBeVisible();
    await expect(basement).toContainText("The Basement");
    // 2025's Toilet Bowl champion is Latter Day Lamb Special.
    await expect(basement).toContainText("Latter Day Lamb Special");
    await expect(basement).toContainText("2025");
  });

  test("the season page calls out the Toilet Bowl champion", async ({
    page,
  }) => {
    await page.goto("/seasons/2023");

    const sting = page.getByTestId("season-toilet-bowl-sting");
    await expect(sting).toBeVisible();
    await expect(sting).toContainText("Olave Garden");
    await expect(sting).toContainText("Toilet Bowl Champion");
  });

  test("a franchise trophy case shows its Toilet Bowl seasons", async ({
    page,
  }) => {
    await page.goto("/teams/real-olave-garden");

    const trophyCase = page.getByTestId("franchise-trophy-case");
    await expect(trophyCase).toBeVisible();
    await expect(trophyCase.getByText("Toilet Bowl Champion")).toBeVisible();
    await expect(trophyCase).toContainText("Finished dead last");
  });
});


// ============================================================================
// Issue #215: the bracket page is a real left-to-right bracket ("The Road").
// 2025 is the reference season: Olave Garden won HMLML Bowl V, Latter Day Lamb
// Special sank to the bottom of the Toilet Bowl.
// ============================================================================

test.describe("#215: 2025 renders as a true bracket", () => {
  test("rounds are columns that converge left to right", async ({ page }) => {
    await page.goto("/playoffs/2025");

    const stage = page.getByTestId("bracket-winners").locator(".bracket-stage");
    await expect(stage).toBeVisible();

    const boxes = await stage.locator(".bracket-cell").evaluateAll((els) =>
      els.map((el) => {
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x), y: Math.round(r.y) };
      }),
    );
    expect(boxes.length).toBeGreaterThanOrEqual(7);

    const columns = [...new Set(boxes.map((b) => b.x))].sort((a, b) => a - b);
    // Three rounds: wild card, semifinals, championship.
    expect(columns).toHaveLength(3);

    // Four round-1 slots at four distinct heights in the leftmost column...
    const firstColumn = boxes
      .filter((b) => b.x === columns[0])
      .sort((a, b) => a.y - b.y);
    expect(firstColumn).toHaveLength(4);
    expect(new Set(firstColumn.map((b) => b.y)).size).toBe(4);

    // ...two semifinals to their right, each centered between its feeders...
    const secondColumn = boxes
      .filter((b) => b.x === columns[1])
      .sort((a, b) => a.y - b.y);
    expect(secondColumn).toHaveLength(2);
    expect(secondColumn[0].y).toBeGreaterThan(firstColumn[0].y);
    expect(secondColumn[0].y).toBeLessThan(firstColumn[1].y);

    // ...and a single final to the right of those.
    const thirdColumn = boxes.filter((b) => b.x === columns[2]);
    expect(thirdColumn).toHaveLength(1);
    expect(columns[2]).toBeGreaterThan(columns[1]);

    // Connectors are drawn between the columns.
    expect(await stage.locator(".bracket-line").count()).toBeGreaterThan(0);
  });

  test("byes are dashed pass-through cells with the full footprint", async ({
    page,
  }) => {
    await page.goto("/playoffs/2025");

    const byes = page
      .getByTestId("bracket-winners")
      .getByTestId("bracket-cell-winners-bye");
    await expect(byes).toHaveCount(2);
    await expect(byes.first()).toContainText("First-round bye");

    const style = await byes.first().evaluate((el) => {
      const cs = getComputedStyle(el);
      return { borderStyle: cs.borderTopStyle, height: cs.height };
    });
    expect(style.borderStyle).toBe("dashed");

    const matchHeight = await page
      .getByTestId("bracket-match-winners-1")
      .evaluate((el) => getComputedStyle(el).height);
    expect(style.height).toBe(matchHeight);
  });

  test("the champion's road is traced in gold and ends in a capsule", async ({
    page,
  }) => {
    await page.goto("/playoffs/2025");

    const winners = page.getByTestId("bracket-winners");
    // The road exists only because the final is decided.
    expect(
      await winners.locator('[data-road="winners"]').count(),
    ).toBeGreaterThan(0);

    const capsule = page.getByTestId("bracket-capsule-winners");
    await expect(capsule).toBeVisible();
    await expect(capsule).toContainText("2025 Champion");
    await expect(capsule).toContainText("Olave Garden");
    await expect(capsule).toContainText("HMLML Bowl V");

    // The page leads with the bowl name too.
    await expect(
      page.getByRole("heading", { level: 1, name: "The road to HMLML Bowl V", exact: true })
    ).toBeVisible();
  });

  test("the Toilet Bowl traces the drain in rust and crowns the sinker", async ({
    page,
  }) => {
    await page.goto("/playoffs/2025");

    const losers = page.getByTestId("bracket-losers");
    expect(await losers.locator('[data-road="losers"]').count()).toBeGreaterThan(
      0,
    );
    // Gold is reserved for the real title: no gold road in the Toilet Bowl.
    await expect(losers.locator('[data-road="winners"]')).toHaveCount(0);

    const capsule = page.getByTestId("bracket-capsule-losers");
    await expect(capsule).toBeVisible();
    await expect(capsule).toContainText("Toilet Bowl Champion");
    await expect(capsule).toContainText("Latter Day Lamb Special");
    await expect(capsule).toContainText("12th of 12");
    await expect(capsule).toContainText("in the final");
  });

  test("placement games live in the lane, never in the bracket columns", async ({
    page,
  }) => {
    await page.goto("/playoffs/2025");

    const lane = page.getByTestId("bracket-placement-lane-winners");
    await expect(lane).toBeVisible();
    await expect(lane).toContainText("Placement games");
    await expect(lane).toContainText("3rd Place Game");
    await expect(lane).toContainText("5th Place Game");

    // The bracket columns themselves carry no placement game.
    const stage = page.getByTestId("bracket-winners").locator(".bracket-stage");
    await expect(stage).not.toContainText("3rd Place Game");
    await expect(stage).not.toContainText("5th Place Game");

    // The lane sits below the bracket stage, not beside it.
    const stageBox = await stage.boundingBox();
    const laneBox = await lane.boundingBox();
    expect(laneBox!.y).toBeGreaterThan(stageBox!.y);
  });

  test("cells keep their week deep links", async ({ page }) => {
    await page.goto("/playoffs/2025");

    const link = page
      .getByTestId("bracket-winners")
      .locator('a[href^="/seasons/2025/week/"]')
      .first();
    await link.click();
    await expect(page).toHaveURL(/\/seasons\/2025\/week\/\d+/);
  });
});
