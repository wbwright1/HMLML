import { db } from "@/lib/db";
import { matchups } from "@/lib/db/schema";
import { and, eq, lt, ne } from "drizzle-orm";
import { getSeasonStandings } from "@/lib/queries/seasons";
import { buildSeasonLookups, getPlayoffProjection, PLAYOFF_BERTHS } from "@/lib/queries/divisions";
import { getLatestAvatarUrls } from "@/lib/queries/franchise-avatars";
import {
  computePlayoffScenarios,
  SCENARIO_BYES,
  type RemainingGame,
  type ScenarioResult,
} from "@/lib/playoff-scenarios";
import { buildProjectedBracket, type ProjectedSeedTeam } from "@/lib/projected-bracket";
import type { BracketRound } from "@/lib/queries/playoff-bracket";

// The regular-season playoff outlook behind /playoffs/[seasonYear] before a
// real bracket exists: the projected field as a bracket, and every team's
// scenarios over the games still to play. DB errors propagate to the page's
// rethrowUnlessTolerable guard.

export interface OutlookTeam extends ProjectedSeedTeam {
  wins: number;
  losses: number;
  ties: number;
  divisionName: string | null;
  /** Projected seed, or null when outside the field. */
  seed: number | null;
  isDivisionWinner: boolean;
}

export interface PlayoffOutlook {
  /** Every team, projected seed order first, then the rest by standings. */
  teams: OutlookTeam[];
  bracket: BracketRound[];
  /** Null when too many games remain to enumerate. */
  scenarios: ScenarioResult | null;
  remainingWeeks: number[];
}

/**
 * Unplayed regular-season games (weeks before the playoffs, not complete),
 * one per Sleeper pairing. Pure over the rows, exported for tests.
 */
export function pairRemaining(
  rows: { week: number; matchupId: number; franchiseId: string }[]
): RemainingGame[] {
  const byKey = new Map<string, string[]>();
  for (const r of rows) {
    const k = `${r.week}:${r.matchupId}`;
    byKey.set(k, [...(byKey.get(k) ?? []), r.franchiseId]);
  }
  const out: RemainingGame[] = [];
  for (const [, ids] of [...byKey.entries()].sort()) {
    if (ids.length === 2) out.push({ a: ids[0], b: ids[1] });
  }
  return out;
}

export async function getPlayoffOutlook(
  seasonId: number,
  playoffWeekStart: number | null,
  totalRosters: number | null
): Promise<PlayoffOutlook | null> {
  if (playoffWeekStart == null) return null;
  const [standings, projection, lookups, remainingRows] = await Promise.all([
    getSeasonStandings(seasonId),
    getPlayoffProjection(seasonId),
    buildSeasonLookups(seasonId),
    db
      .select({
        week: matchups.week,
        matchupId: matchups.matchupId,
        franchiseId: matchups.franchiseId,
      })
      .from(matchups)
      .where(
        and(
          eq(matchups.seasonId, seasonId),
          lt(matchups.week, playoffWeekStart),
          ne(matchups.status, "complete")
        )
      ),
  ]);
  if (standings.length === 0) return null;

  const missingAvatar = standings.filter((s) => !s.avatarUrl).map((s) => s.franchiseId);
  const avatarFallback =
    missingAvatar.length > 0 ? await getLatestAvatarUrls(missingAvatar) : new Map<string, string | null>();

  const seedOf = new Map(
    projection.field.filter((t) => t.isIn && t.seed != null).map((t) => [t.franchiseId, t])
  );
  const teams: OutlookTeam[] = standings.map((s) => {
    const p = seedOf.get(s.franchiseId);
    return {
      rosterId: Number(s.rosterId),
      franchiseId: s.franchiseId,
      franchiseName: s.franchiseName,
      franchiseSlug: s.franchiseSlug,
      franchiseAbbreviation: s.franchiseAbbreviation ?? null,
      franchiseBrandingColor: s.franchiseBrandingColor ?? null,
      avatarUrl: s.avatarUrl ?? avatarFallback.get(s.franchiseId) ?? null,
      wins: s.wins ?? 0,
      losses: s.losses ?? 0,
      ties: s.ties ?? 0,
      divisionName: s.divisionName ?? null,
      seed: p?.seed ?? null,
      isDivisionWinner: p?.isDivisionWinner ?? false,
    };
  });
  // Field by seed first, then the rest in standings order.
  teams.sort((a, b) => (a.seed ?? 99) - (b.seed ?? 99));

  const seeded = teams.filter((t) => t.seed != null);
  const bracket = buildProjectedBracket(seeded, playoffWeekStart, totalRosters);

  const remaining = pairRemaining(remainingRows);
  const scenarios = computePlayoffScenarios({
    teams: standings.map((s) => ({
      franchiseId: s.franchiseId,
      name: s.franchiseName,
      wins: s.wins ?? 0,
      losses: s.losses ?? 0,
      ties: s.ties ?? 0,
      division: s.division ?? null,
    })),
    completed: lookups.games,
    remaining,
    berths: PLAYOFF_BERTHS,
    byes: SCENARIO_BYES,
  });

  return {
    teams,
    bracket,
    scenarios,
    remainingWeeks: [...new Set(remainingRows.map((r) => r.week))].sort((a, b) => a - b),
  };
}
