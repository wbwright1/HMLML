import type { SleeperMatchup } from "@/lib/sleeper-schemas";

/** Real-column rounding across ten starters stays well under this. */
const TOLERANCE = 0.05;

/**
 * Every place a finished week's stored scores disagree with Sleeper, as
 * readable lines; empty when they all match. Checks each team's total and the
 * sum of its stored starters, since the two are written by different steps.
 *
 * Sleeper gives a team with no opponent (a playoff bye) no matchup id and the
 * sync stores no score for it, so only its starters are checked.
 */
export function findScoreDrift(
  week: number,
  sleeper: Pick<SleeperMatchup, "roster_id" | "matchup_id" | "points">[],
  storedPoints: ReadonlyMap<string, number | null>,
  storedStarterSums: ReadonlyMap<string, number>,
): string[] {
  const drift: string[] = [];
  for (const m of sleeper) {
    const roster = String(m.roster_id);
    const expected = m.points ?? 0;
    const compare = (what: string, stored: number | null | undefined) => {
      if (stored != null && Math.abs(stored - expected) <= TOLERANCE) return;
      drift.push(
        `week ${week} roster ${roster} ${what} ${stored == null ? "missing" : stored.toFixed(2)}, Sleeper ${expected.toFixed(2)}`,
      );
    };
    if (m.matchup_id != null) compare("total", storedPoints.get(roster));
    compare("starters", storedStarterSums.get(roster));
  }
  return drift;
}
