import { describe, expect, it } from "vitest";
import { findScoreDrift } from "./score-check";

const sleeper = [
  { roster_id: 4, matchup_id: 1, points: 166.52 },
  { roster_id: 12, matchup_id: 1, points: 67.98 },
];
const good = new Map([["4", 166.52], ["12", 67.98]]);

describe("findScoreDrift", () => {
  it("is empty when everything matches, allowing for float rounding", () => {
    expect(findScoreDrift(16, sleeper, good, new Map([["4", 166.5200001], ["12", 67.98]]))).toEqual([]);
  });

  it("reports a total frozen mid-game (week 16 of 2026)", () => {
    expect(findScoreDrift(16, sleeper, new Map([...good, ["4", 136.46]]), good)).toEqual([
      "week 16 roster 4 total 136.46, Sleeper 166.52",
    ]);
  });

  it("reports missing rows and starters that do not add up", () => {
    expect(
      findScoreDrift(16, sleeper, new Map([["12", 67.98]]), new Map([["4", 166.52], ["12", 60]])),
    ).toEqual([
      "week 16 roster 4 total missing, Sleeper 166.52",
      "week 16 roster 12 starters 60.00, Sleeper 67.98",
    ]);
  });

  it("skips the total of a team on a playoff bye", () => {
    const bye = [{ roster_id: 4, matchup_id: null, points: 189.94 }];
    expect(findScoreDrift(15, bye, new Map([["4", 0]]), new Map([["4", 189.94]]))).toEqual([]);
  });
});
