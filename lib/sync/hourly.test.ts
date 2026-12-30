import { describe, it, expect } from "vitest";
import { matchupWeeksToSync, transactionWeeksToSync, shouldSkipHourlySync, OFFSEASON_SYNC_INTERVAL_MS, rosterPlayerSets } from "./hourly";
import type { SleeperMatchup } from "@/lib/sleeper-schemas";

const NOW = new Date("2026-06-15T12:00:00Z");
const ago = (ms: number) => new Date(NOW.getTime() - ms);

describe("shouldSkipHourlySync", () => {
  it("skips in the offseason when the last successful sync is recent", () => {
    expect(shouldSkipHourlySync("off", ago(60 * 60 * 1000), NOW)).toBe(true);
  });

  it("runs in the offseason once the throttle window has lapsed", () => {
    expect(
      shouldSkipHourlySync("off", ago(OFFSEASON_SYNC_INTERVAL_MS + 1000), NOW)
    ).toBe(false);
  });

  it("runs in the offseason when there is no prior successful sync", () => {
    expect(shouldSkipHourlySync("off", null, NOW)).toBe(false);
  });

  it("treats the boundary itself as due (not skipped)", () => {
    expect(
      shouldSkipHourlySync("off", ago(OFFSEASON_SYNC_INTERVAL_MS), NOW)
    ).toBe(false);
  });

  it.each(["regular", "post", "pre"])(
    "never skips during the %s season, even seconds after a success",
    (seasonType) => {
      expect(shouldSkipHourlySync(seasonType, ago(1000), NOW)).toBe(false);
    }
  );

  it("honors a custom interval", () => {
    expect(shouldSkipHourlySync("off", ago(30_000), NOW, 60_000)).toBe(true);
    expect(shouldSkipHourlySync("off", ago(90_000), NOW, 60_000)).toBe(false);
  });
});

describe("rosterPlayerSets", () => {
  const m = (roster_id: number, players: string[] | null, starters: string[] = []) =>
    ({ roster_id, matchup_id: 1, players, starters, points: 0 }) as unknown as SleeperMatchup;
  const map = new Map([
    ["1", "f1"],
    ["2", "f2"],
  ]);

  it("keeps each mapped roster's starters and bench, minus empty slots", () => {
    const sets = rosterPlayerSets([m(1, ["a", "b"], ["a", "0"])], map);
    expect([...sets.get("1")!].sort()).toEqual(["a", "b"]);
  });

  it("never returns an empty set, so a partial payload cannot wipe a roster", () => {
    const sets = rosterPlayerSets([m(1, null, []), m(2, [], ["0"])], map);
    expect(sets.size).toBe(0);
  });

  it("skips rosters with no franchise mapping", () => {
    expect(rosterPlayerSets([m(9, ["x"])], map).size).toBe(0);
  });
});

describe("matchupWeeksToSync", () => {
  const regular = Array.from({ length: 14 }, (_, i) => i + 1);

  it("re-reads every playoff week so far", () => {
    expect(matchupWeeksToSync(15, 17)).toEqual([...regular, 15, 16, 17]);
  });

  it("reads only the regular season until the playoffs start", () => {
    expect(matchupWeeksToSync(15, 1)).toEqual(regular);
    expect(matchupWeeksToSync(15, 15)).toEqual([...regular, 15]);
  });
});

describe("transactionWeeksToSync", () => {
  it("re-reads the three weeks before the current one", () => {
    expect(transactionWeeksToSync(10)).toEqual([7, 8, 9, 10]);
  });

  it("starts at week 1 early in the season", () => {
    expect(transactionWeeksToSync(1)).toEqual([1]);
    expect(transactionWeeksToSync(3)).toEqual([1, 2, 3]);
  });
});
