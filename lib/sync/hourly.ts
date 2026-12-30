import { db } from "@/lib/db";
import {
  seasons,
  matchups,
  transactions,
  franchiseSeasons,
  rosterPlayers,
  playerWeekPoints,
  playerWeekStats,
  players,
  draftPicks,
  nflGames,
  type NewPlayerWeekPoints,
  type NewPlayerWeekStats,
  type NewNflGame,
} from "@/lib/db/schema";
import { eq, and, inArray, sql, notInArray } from "drizzle-orm";
import {
  getLeague,
  getLeagueMatchups,
  getLeagueTransactions,
  getLeagueRosters,
  getWeekProjections,
  getWeekStats,
  getNflSchedule,
} from "@/lib/sleeper";
import { resolveNflState } from "@/lib/sync/nfl-state";
import type {
  SleeperMatchup,
  SleeperProjections,
  SleeperWeekStats,
  SleeperScheduleGame,
} from "@/lib/sleeper-schemas";
import { mapWeekStatRow } from "@/lib/player-stats-map";
import { alignStarterSlots, computeProjectedPoints } from "@/lib/lineup-slots";
import {
  logSyncStart,
  logSyncComplete,
  getLatestSuccessfulSyncRun,
} from "@/lib/queries/sync-log";
import { getRosterToFranchiseMap } from "@/lib/queries/franchise-mapping";
import { resolveDivisionName } from "@/lib/divisions";
import { runAtomic } from "@/lib/db/atomic";
import { chunk } from "@/lib/chunk";
import { ensurePlayersExist } from "@/lib/sync/ensure-players";
import { buildRosterSlotRows } from "@/lib/sync/roster-slots";
import { describeDbError } from "@/lib/db-error";
import { repriceBookLines } from "@/lib/sync/book-lines";
import { generateOrRepriceBookProps } from "@/lib/sync/book-props";
import { bookWeekFor } from "@/lib/queries/book";
import { isNflSeasonUnderway } from "@/lib/season-segment";
import { maxPointsForOf } from "@/lib/sync/max-points-for";
import { syncPlayoffBracket } from "@/lib/sync/daily";
import { findScoreDrift } from "@/lib/score-check";

// Shape of the per-season settings blob stored in seasons.settings_json.
interface SeasonSettingsJson {
  scoring_settings?: Record<string, number>;
  roster_positions?: string[];
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface SyncStepResult {
  dataType: string;
  status: "success" | "failure";
  rowCount: number;
  durationMs: number;
  error?: string;
  // Non-fatal advisory (e.g. NFL state served from DB fallback).
  note?: string;
}

export interface HourlySyncSummary {
  startedAt: string;
  completedAt: string;
  season: string;
  week: number;
  results: SyncStepResult[];
  /** True when the offseason throttle turned this run into a no-op. */
  skipped?: boolean;
}

// ---------------------------------------------------------------------------
// Offseason throttle
// ---------------------------------------------------------------------------

/** Minimum gap between hourly syncs while the NFL is in its offseason. */
export const OFFSEASON_SYNC_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Decides whether an hourly run should no-op.
 *
 * This is a dynasty league: trades, waivers and roster moves happen year-round,
 * and the offseason hub, transaction activity and trades page are all built on
 * that data. So the offseason is throttled, never switched off; 5 of every 6
 * invocations become a single cheap query instead of a full sync.
 *
 * Pure so it can be unit tested (see hourly.test.ts).
 */
export function shouldSkipHourlySync(
  seasonType: string,
  lastSuccessAt: Date | null,
  now: Date,
  intervalMs: number = OFFSEASON_SYNC_INTERVAL_MS
): boolean {
  if (seasonType !== "off") return false;
  // No prior success (fresh DB, or the last runs all failed): always run.
  if (!lastSuccessAt) return false;
  return now.getTime() - lastSuccessAt.getTime() < intervalMs;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Step A: Sync Transactions for Recent Weeks
// ---------------------------------------------------------------------------

/** How many weeks before the current one each run re-reads for transactions. */
export const TRANSACTION_LOOKBACK_WEEKS = 3;

/**
 * The league weeks whose transactions each run reads: the current one and the
 * few before it. Sleeper files a trade under the week it was PROPOSED, but it
 * only counts once accepted, which can be a later week. Reading only the
 * current week lost two 2026 trades that way (so the draft order credited two
 * traded firsts to their old owners), plus waivers that ran after a week's
 * last sync.
 */
export function transactionWeeksToSync(currentWeek: number): number[] {
  const first = Math.max(1, currentWeek - TRANSACTION_LOOKBACK_WEEKS);
  return Array.from({ length: currentWeek - first + 1 }, (_, i) => first + i);
}

async function syncTransactions(
  leagueId: string,
  seasonId: number,
  currentWeek: number
): Promise<SyncStepResult> {
  const startTime = Date.now();
  const logId = await logSyncStart("hourly", "transactions");

  try {
    // Read every week before writing any, so a failed read writes nothing.
    const byWeek = await Promise.all(
      transactionWeeksToSync(currentWeek).map(async (week) => {
        const result = await getLeagueTransactions(leagueId, week);
        if ("error" in result) {
          throw new Error(
            `Sleeper transactions API error (week ${week}): ${result.error.message}`
          );
        }
        return result.data.map((txn) => ({ txn, week }));
      })
    );
    let rowCount = 0;

    for (const { txn, week } of byWeek.flat()) {
      await db
        .insert(transactions)
        .values({
          seasonId,
          transactionId: txn.transaction_id,
          type: txn.type,
          status: txn.status,
          week: txn.week ?? week,
          rosterIds: txn.roster_ids,
          adds: txn.adds,
          drops: txn.drops,
          draftPicksInvolved: txn.draft_picks,
          createdAtSleeper: txn.created,
        })
        .onConflictDoUpdate({
          target: transactions.transactionId,
          set: {
            status: txn.status,
            adds: txn.adds,
            drops: txn.drops,
            draftPicksInvolved: txn.draft_picks,
          },
        });
      rowCount++;
    }

    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "success", rowCount);
    return { dataType: "transactions", status: "success", rowCount, durationMs };
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : "Unknown error";
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "failure", 0, errorMessage);
    return {
      dataType: "transactions",
      status: "failure",
      rowCount: 0,
      durationMs,
      error: errorMessage,
    };
  }
}

// ---------------------------------------------------------------------------
// Step B: Sync Rosters and Traded Picks
// ---------------------------------------------------------------------------

/**
 * How many player stubs one hourly run may create before it stops calling the
 * outcome routine. A waiver claim or two between daily snapshots is normal;
 * dozens means the daily players sync is stale or broken, and the rosters step
 * should say so loudly instead of filling the league with Unknown Players.
 */
const MAX_ROUTINE_STUBS = 10;

async function syncRostersAndPicks(
  leagueId: string,
  seasonId: number
): Promise<SyncStepResult> {
  const startTime = Date.now();
  const logId = await logSyncStart("hourly", "rosters");

  try {
    const [rostersResult, leagueResult] = await Promise.all([
      getLeagueRosters(leagueId),
      getLeague(leagueId),
    ]);

    if ("error" in rostersResult) {
      throw new Error(
        `Sleeper rosters API error: ${rostersResult.error.message}`
      );
    }
    if ("error" in leagueResult) {
      throw new Error(
        `Sleeper league API error: ${leagueResult.error.message}`
      );
    }

    const rosters = rostersResult.data;
    const leagueMetadata = leagueResult.data.metadata;
    let rowCount = 0;

    const rosterToFranchise = await getRosterToFranchiseMap(seasonId);

    // Pre-flight the whole league once: every id that will be written to
    // roster_players must already exist in players, or the FK kills the insert.
    // One pass for all twelve rosters beats twelve, and stubbing here (rather
    // than inside the loop) means a mid-week waiver add never costs a roster its
    // write. See lib/sync/ensure-players.ts for why a stub beats skipping the
    // player. Only rosters the loop will actually write are pre-flighted: an
    // unmapped roster is skipped below, so stubbing its players would create
    // rows nothing references. buildRosterSlotRows is the same expansion the
    // loop uses, so the two can never disagree about which ids get written
    // (Sleeper's "0" empty-slot placeholder included).
    const stubbedPlayerIds = await ensurePlayersExist(
      rosters
        .filter((roster) => rosterToFranchise.has(String(roster.roster_id)))
        .flatMap((roster) => buildRosterSlotRows(roster).map((r) => r.playerId))
    );
    if (stubbedPlayerIds.length > 0) {
      console.warn(
        `[sync-hourly] Stubbed ${stubbedPlayerIds.length} unknown player ids into players: ${stubbedPlayerIds.join(", ")}`
      );
    }

    const failures: { rosterId: string; error: string }[] = [];

    // Update standings from roster settings
    for (const roster of rosters) {
      const rosterIdStr = String(roster.roster_id);
      const franchiseId = rosterToFranchise.get(rosterIdStr);
      if (!franchiseId) continue;

      try {
        const fpts = roster.settings.fpts ?? 0;
        const fptsDecimal = roster.settings.fpts_decimal ?? 0;
        const pointsScored = fpts + fptsDecimal / 100;

        const fptsAgainst = roster.settings.fpts_against ?? 0;
        const fptsAgainstDecimal = roster.settings.fpts_against_decimal ?? 0;
        const pointsAgainst = fptsAgainst + fptsAgainstDecimal / 100;
        const maxPointsFor = maxPointsForOf(roster.settings);

        const divisionNumber = roster.settings.division ?? null;
        const divisionName =
          divisionNumber != null
            ? resolveDivisionName(leagueMetadata, divisionNumber)
            : null;

        // Sync roster players
        const allPlayers = buildRosterSlotRows(roster);

        // One transaction per roster: the standings update and the
        // roster_players delete + re-insert land together or not at all. The
        // standings write used to commit on its own, so a roster that failed on
        // the lineup wrote new wins and points while keeping last run's lineup,
        // and failedRosterIds implied nothing had landed for it.
        //
        // The delete cleans up dropped players before the current roster is
        // re-inserted; it rolls back with a failed insert, so a mid-loop failure
        // can never leave a wiped roster behind.
        //
        // Every id here is guaranteed to exist in players by the pre-flight
        // ensurePlayersExist above, which stubs anything Sleeper added since the
        // last daily snapshot rather than skipping it: a skipped id would render
        // the roster one player short everywhere until the next daily run, while
        // a stub keeps the roster complete and the daily step fills it in.
        // Anything that still throws is isolated to this roster: the catch below
        // records it and the loop moves on, so one bad roster can no longer cost
        // the other eleven their standings and lineups.
        await runAtomic((tx) => [
          tx
            .update(franchiseSeasons)
            .set({
              division: divisionNumber,
              divisionName,
              wins: roster.settings.wins ?? 0,
              losses: roster.settings.losses ?? 0,
              ties: roster.settings.ties ?? 0,
              pointsScored,
              pointsAgainst,
              maxPointsFor,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(franchiseSeasons.franchiseId, franchiseId),
                eq(franchiseSeasons.seasonId, seasonId)
              )
            ),
          tx
            .delete(rosterPlayers)
            .where(
              and(
                eq(rosterPlayers.seasonId, seasonId),
                eq(rosterPlayers.rosterId, rosterIdStr)
              )
            ),
          ...allPlayers.map((p) =>
            tx
              .insert(rosterPlayers)
              .values({
                seasonId,
                franchiseId,
                rosterId: rosterIdStr,
                playerId: p.playerId,
                slot: p.slot,
                updatedAt: new Date(),
              })
              .onConflictDoUpdate({
                target: [
                  rosterPlayers.seasonId,
                  rosterPlayers.rosterId,
                  rosterPlayers.playerId,
                ],
                set: {
                  slot: p.slot,
                  franchiseId,
                  updatedAt: new Date(),
                },
              })
          ),
        ]);

        rowCount++;
      } catch (e) {
        const message = describeDbError(e);
        console.error(
          `[sync-hourly] Roster ${rosterIdStr} failed: ${message}`
        );
        failures.push({ rosterId: rosterIdStr, error: message });
      }
    }

    const durationMs = Date.now() - startTime;

    if (failures.length > 0) {
      // Some rosters committed, some did not. rowCount is the honest count of
      // rosters that actually landed, on this path as much as on the happy one.
      const failedRosterIds = failures.map((f) => f.rosterId);
      const errorMessage = `${failures.length} of ${rosters.length} rosters failed: ${failures
        .map((f) => `roster ${f.rosterId}: ${f.error}`)
        .join(" | ")}`;
      await logSyncComplete(logId, "partial", rowCount, errorMessage, {
        failedRosterIds,
        stubbedPlayerIds,
      });
      // SyncStepResult has no "partial" member, so the step reports failure and
      // the cron goes red. That is correct: with stubbing in place, a surviving
      // roster failure is a genuinely unknown problem and should page.
      return {
        dataType: "rosters",
        status: "failure",
        rowCount,
        durationMs,
        error: errorMessage,
      };
    }

    if (stubbedPlayerIds.length > MAX_ROUTINE_STUBS) {
      // A handful of stubs is a waiver add. A flood of them means the daily
      // players snapshot is not landing, and quietly filling twelve rosters with
      // "Unknown Player" while reporting success is exactly the silent rot this
      // whole change exists to prevent. Page instead.
      const errorMessage = `Stubbed ${stubbedPlayerIds.length} unknown player ids in one run (threshold ${MAX_ROUTINE_STUBS}), which points at a stale or failing daily players sync rather than routine waiver adds: ${stubbedPlayerIds.join(", ")}`;
      console.error(`[sync-hourly] ${errorMessage}`);
      await logSyncComplete(logId, "partial", rowCount, errorMessage, {
        stubbedPlayerIds,
      });
      return {
        dataType: "rosters",
        status: "failure",
        rowCount,
        durationMs,
        error: errorMessage,
      };
    }

    // Stubbing a few unknown ids is a routine outcome (a waiver add between
    // daily snapshots), not a partial failure: the run stays green.
    const note =
      stubbedPlayerIds.length > 0
        ? `Stubbed ${stubbedPlayerIds.length} unknown player ids: ${stubbedPlayerIds.join(", ")}`
        : undefined;
    await logSyncComplete(
      logId,
      "success",
      rowCount,
      undefined,
      stubbedPlayerIds.length > 0 ? { stubbedPlayerIds } : undefined
    );
    return {
      dataType: "rosters",
      status: "success",
      rowCount,
      durationMs,
      ...(note ? { note } : {}),
    };
  } catch (e) {
    const errorMessage = describeDbError(e);
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "failure", 0, errorMessage);
    return {
      dataType: "rosters",
      status: "failure",
      rowCount: 0,
      durationMs,
      error: errorMessage,
    };
  }
}

// ---------------------------------------------------------------------------
// Step C: Sync Matchup Scores for Current Week
// ---------------------------------------------------------------------------

/**
 * Returns the set of weeks (for a given NFL season year) whose games are all
 * complete, read from the nfl_games schedule. A week counts as final only when
 * it has at least one game row AND every game for that week has status
 * "complete". This is the game-status source of truth used to decide whether a
 * matchup is over, replacing the old "both sides have points > 0" heuristic
 * that stamped a winner minutes after Sunday kickoff.
 *
 * Safe to aggregate over (season_year, week) alone: syncNflSchedule never
 * stores post-season rows whose playoff-round number collides with a
 * regular-season week (see the note there), so every row counted here is a
 * regular-season game and the week numbers are unambiguous.
 */
async function getCompleteNflWeeks(seasonYear: number): Promise<Set<number>> {
  const rows = await db
    .select({ week: nflGames.week, status: nflGames.status })
    .from(nflGames)
    .where(eq(nflGames.seasonYear, seasonYear));

  const byWeek = new Map<number, { total: number; complete: number }>();
  for (const r of rows) {
    const agg = byWeek.get(r.week) ?? { total: 0, complete: 0 };
    agg.total += 1;
    if (r.status === "complete") agg.complete += 1;
    byWeek.set(r.week, agg);
  }

  const completeWeeks = new Set<number>();
  for (const [week, agg] of byWeek) {
    if (agg.total > 0 && agg.complete === agg.total) completeWeeks.add(week);
  }
  return completeWeeks;
}

/**
 * The league weeks whose matchups each run re-reads: the whole regular season,
 * so the full schedule is queryable ahead of time (future weeks come back at 0
 * points and map to "scheduled"), and every playoff week up to the current one.
 * Reading only the current playoff week froze each one at whatever the last
 * sync before Sleeper's week rolled over saw (week 16 of 2026 kept a finalist
 * 30 points short) and missed stat corrections.
 */
export function matchupWeeksToSync(playoffWeekStart: number, currentWeek: number): number[] {
  const last = Math.max(currentWeek, playoffWeekStart - 1);
  return Array.from({ length: last }, (_, i) => i + 1);
}

async function syncMatchupScores(
  leagueId: string,
  seasonId: number,
  seasonYear: number,
  currentWeek: number,
  nflSeasonType: string
): Promise<SyncStepResult> {
  const startTime = Date.now();
  const logId = await logSyncStart("hourly", "matchups");

  try {
    const rosterToFranchise = await getRosterToFranchiseMap(seasonId);

    // Which weeks are truly final, by NFL game status (never by points).
    const completeNflWeeks = await getCompleteNflWeeks(seasonYear);

    // Get season info for playoff detection
    const [seasonRow] = await db
      .select({ playoffWeekStart: seasons.playoffWeekStart })
      .from(seasons)
      .where(eq(seasons.id, seasonId));

    const playoffWeekStart = seasonRow?.playoffWeekStart ?? 15;

    const weeksToSync = matchupWeeksToSync(playoffWeekStart, currentWeek);

    let rowCount = 0;

    for (const week of weeksToSync) {
      const result = await getLeagueMatchups(leagueId, week);

      if ("error" in result) {
        throw new Error(
          `Sleeper matchups API error (week ${week}): ${result.error.message}`
        );
      }

      const sleeperMatchups = result.data;
      const isPlayoffWeek = week >= playoffWeekStart;

      // A week is final only when all its NFL games are complete. This is what
      // gates a matchup to "complete" and lets a winner be stamped; a points
      // lead mid-game must never finalize the result.
      const weekIsFinal = completeNflWeeks.has(week);

      // Group Sleeper matchups by matchup_id to determine winners
      const grouped = new Map<number, typeof sleeperMatchups>();
      for (const m of sleeperMatchups) {
        if (m.matchup_id == null) continue;
        if (!grouped.has(m.matchup_id)) {
          grouped.set(m.matchup_id, []);
        }
        grouped.get(m.matchup_id)!.push(m);
      }

      for (const [sleeperMatchupId, pair] of grouped) {
        for (const m of pair) {
          const rosterIdStr = String(m.roster_id);
          const franchiseId = rosterToFranchise.get(rosterIdStr);
          if (!franchiseId) continue;

          const points = m.points ?? 0;

          // Only decide a winner once the week's NFL games are final. A winner
          // stamped from a mid-game points lead is the bug this replaces.
          let isWinner: boolean | null = null;
          if (weekIsFinal && pair.length === 2) {
            const opponent = pair.find((p) => p.roster_id !== m.roster_id);
            const oppPts = opponent?.points ?? 0;
            if (opponent && points !== oppPts) {
              isWinner = points > oppPts;
            }
          }

          // Determine status from real game state, never from points:
          // - "complete" once every NFL game of the week is final
          // - "in_progress" when games are underway (points on the board)
          // - "scheduled" otherwise (future weeks Sleeper has paired but not played)
          let status = "scheduled";
          if (weekIsFinal) {
            status = "complete";
          } else if (points > 0) {
            status = "in_progress";
          }

          await db
            .insert(matchups)
            .values({
              seasonId,
              week,
              matchupId: sleeperMatchupId,
              franchiseId,
              rosterId: rosterIdStr,
              points,
              isWinner,
              isPlayoff: isPlayoffWeek,
              status,
            })
            .onConflictDoUpdate({
              target: [matchups.seasonId, matchups.week, matchups.rosterId],
              set: {
                matchupId: sleeperMatchupId,
                franchiseId,
                points,
                isWinner,
                isPlayoff: isPlayoffWeek,
                status,
                updatedAt: new Date(),
              },
            });

          rowCount++;
        }
      }
    }

    // Backstop: any matchup from a prior week is definitely over, so mark it
    // complete. This MUST key off the real currentWeek (the actual NFL week
    // from /v1/state/nfl), never the loop variable above; otherwise future
    // weeks synced ahead of schedule would get marked complete before being
    // played. Unlike a blanket status flip, we also stamp is_winner here from
    // the (now final) points, so a game that reached this path with a null
    // winner does not stay winnerless. Ties (equal points) leave is_winner
    // null, which reads correctly as "no winner" downstream.
    //
    // Only meaningful once the NFL regular season has started: during the
    // preseason, Sleeper's state week counts PRESEASON weeks (e.g. week 3 in
    // late August), and treating those as "prior regular-season weeks" stamped
    // unplayed league weeks 1-2 complete at 0.0-0.0 (found Aug 2026 via the
    // week-1 preview simulation). The main loop above self-heals any rows that
    // were wrongly completed, since it re-derives status every run.
    //
    // The check is a denylist ("not pre, not off"), not an allowlist:
    // season_type is free-form z.string() from Sleeper and can also be
    // synthesized by the DB fallback in lib/sync/nfl-state.ts, so an
    // unrecognized or missing value must fail toward "the season is under way".
    // Over-firing is harmless (the main loop self-heals); under-firing leaves
    // finished weeks stuck at status != 'complete' with is_winner null, which
    // nothing repairs. "pre" stays excluded, which is the case the Aug 2026 bug
    // above was about.
    const regularSeasonStarted = isNflSeasonUnderway(nflSeasonType);
    if (regularSeasonStarted && currentWeek > 1) {
      // Fetch the full prior-week pairing set (regardless of status) so each
      // matchup has both sides available to compare, then update only rows
      // that still need it.
      const priorRows = await db
        .select({
          id: matchups.id,
          week: matchups.week,
          matchupId: matchups.matchupId,
          rosterId: matchups.rosterId,
          points: matchups.points,
          status: matchups.status,
          isWinner: matchups.isWinner,
        })
        .from(matchups)
        .where(
          and(
            eq(matchups.seasonId, seasonId),
            sql`${matchups.week} < ${currentWeek}`
          )
        );

      const priorGroups = new Map<string, typeof priorRows>();
      for (const row of priorRows) {
        const key = `${row.week}|${row.matchupId}`;
        if (!priorGroups.has(key)) priorGroups.set(key, []);
        priorGroups.get(key)!.push(row);
      }

      for (const rows of priorGroups.values()) {
        for (const row of rows) {
          let desiredWinner: boolean | null = null;
          if (rows.length === 2) {
            const opponent = rows.find((o) => o.rosterId !== row.rosterId);
            const oppPts = opponent?.points ?? 0;
            const pts = row.points ?? 0;
            if (opponent && pts !== oppPts) {
              desiredWinner = pts > oppPts;
            }
          }

          const needsStatus = row.status !== "complete";
          const needsWinner = row.isWinner == null && desiredWinner != null;
          if (!needsStatus && !needsWinner) continue;

          await db
            .update(matchups)
            .set({
              status: "complete",
              isWinner: desiredWinner,
              updatedAt: new Date(),
            })
            .where(eq(matchups.id, row.id));
        }
      }
    }

    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "success", rowCount);
    return { dataType: "matchups", status: "success", rowCount, durationMs };
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : "Unknown error";
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "failure", 0, errorMessage);
    return {
      dataType: "matchups",
      status: "failure",
      rowCount: 0,
      durationMs,
      error: errorMessage,
    };
  }
}

// ---------------------------------------------------------------------------
// Step D: Sync Per-Player Weekly Points
// ---------------------------------------------------------------------------

export interface PlayerPointsWriteInput {
  seasonId: number;
  week: number;
  matchups: SleeperMatchup[];
  rosterToFranchise: Map<string, string>;
  scoringSettings: Record<string, number> | null;
  rosterPositions: string[] | null;
  projections: SleeperProjections | null;
}

/**
 * Core write logic for player_week_points, shared by the hourly sync and the
 * historical backfill. Builds starter + bench rows for every matchup roster and
 * batch-upserts them. Returns the number of rows written.
 *
 * - Starter slots come from alignStarterSlots; bench players get slot 'BN'.
 * - Points come from players_points (keyed by player id), falling back to
 *   starters_points by index for starters, then 0.
 * - projected_points is computed from the season's scoring settings joined with
 *   the week's projections; null when no projection is available.
 */
export async function upsertPlayerWeekPoints(
  input: PlayerPointsWriteInput
): Promise<number> {
  const {
    seasonId,
    week,
    matchups: sleeperMatchups,
    rosterToFranchise,
    scoringSettings,
    rosterPositions,
    projections,
  } = input;

  // Dedupe by (rosterId, playerId) so a duplicated player id can't trigger an
  // "ON CONFLICT cannot affect row a second time" error in a batch insert.
  const rowMap = new Map<string, NewPlayerWeekPoints>();
  const now = new Date();

  const projectedFor = (playerId: string): number | null =>
    computeProjectedPoints(scoringSettings, projections?.[playerId] ?? null);

  for (const m of sleeperMatchups) {
    const rosterIdStr = String(m.roster_id);
    const franchiseId = rosterToFranchise.get(rosterIdStr);
    if (!franchiseId) continue;

    const matchupId = m.matchup_id ?? null;
    const starters = m.starters ?? [];
    const startersPoints = m.starters_points ?? [];
    const playersPoints = m.players_points ?? {};
    const allPlayers = m.players ?? [];

    // First (non-empty) index of each starter, for the starters_points fallback.
    const starterIndex = new Map<string, number>();
    starters.forEach((pid, i) => {
      if (pid && pid !== "0" && !starterIndex.has(pid)) {
        starterIndex.set(pid, i);
      }
    });

    const aligned = alignStarterSlots(rosterPositions, starters);
    const starterIds = new Set(aligned.map((s) => s.playerId));

    for (const { playerId, slot } of aligned) {
      const idx = starterIndex.get(playerId);
      const points =
        playersPoints[playerId] ??
        (idx != null ? startersPoints[idx] : undefined) ??
        0;
      rowMap.set(`${rosterIdStr}|${playerId}`, {
        seasonId,
        week,
        rosterId: rosterIdStr,
        franchiseId,
        matchupId,
        playerId,
        points,
        projectedPoints: projectedFor(playerId),
        slot,
        started: true,
        updatedAt: now,
      });
    }

    for (const playerId of allPlayers) {
      if (!playerId || playerId === "0" || starterIds.has(playerId)) continue;
      rowMap.set(`${rosterIdStr}|${playerId}`, {
        seasonId,
        week,
        rosterId: rosterIdStr,
        franchiseId,
        matchupId,
        playerId,
        points: playersPoints[playerId] ?? 0,
        projectedPoints: projectedFor(playerId),
        slot: "BN",
        started: false,
        updatedAt: now,
      });
    }
  }

  const rows = [...rowMap.values()];
  if (rows.length === 0) return 0;

  // Upsert alone never removes a player who LEFT a roster, so every trade,
  // drop or waiver this season left the old roster's row behind for that
  // week (and every pre-synced week after it): a phantom "started, 0 points"
  // row that the week wrap then crowned Dud of the week (Christian McCaffrey
  // on Foopus after his trade to Tokyo, 2026 Week 13). After the upsert,
  // each roster in this payload keeps exactly the players Sleeper lists for
  // it this week. Rosters missing from the payload, or listed with no
  // players at all (a partial API response), are left untouched.
  const keepByRoster = rosterPlayerSets(sleeperMatchups, rosterToFranchise);

  for (const batch of chunk(rows, 100)) {
    await db
      .insert(playerWeekPoints)
      .values(batch)
      .onConflictDoUpdate({
        target: [
          playerWeekPoints.seasonId,
          playerWeekPoints.week,
          playerWeekPoints.rosterId,
          playerWeekPoints.playerId,
        ],
        set: {
          franchiseId: sql`excluded.franchise_id`,
          matchupId: sql`excluded.matchup_id`,
          points: sql`excluded.points`,
          projectedPoints: sql`excluded.projected_points`,
          slot: sql`excluded.slot`,
          started: sql`excluded.started`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }

  for (const [rosterId, keep] of keepByRoster) {
    await db
      .delete(playerWeekPoints)
      .where(
        and(
          eq(playerWeekPoints.seasonId, seasonId),
          eq(playerWeekPoints.week, week),
          eq(playerWeekPoints.rosterId, rosterId),
          notInArray(playerWeekPoints.playerId, [...keep])
        )
      );
  }

  return rows.length;
}

/**
 * The players each mapped roster carries in a week's matchup payload
 * (starters and bench), keyed by roster id. A roster with no players at all
 * is omitted so a partial response can never wipe its rows. Pure, exported
 * for tests.
 */
export function rosterPlayerSets(
  sleeperMatchups: readonly SleeperMatchup[],
  rosterToFranchise: Map<string, string>
): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  for (const m of sleeperMatchups) {
    const rosterId = String(m.roster_id);
    if (!rosterToFranchise.has(rosterId)) continue;
    const ids = new Set(
      [...(m.players ?? []), ...(m.starters ?? [])].filter((id) => id && id !== "0")
    );
    if (ids.size > 0) out.set(rosterId, ids);
  }
  return out;
}

/**
 * Loads a season's scoring settings and roster positions from
 * seasons.settings_json.
 */
async function getSeasonScoringConfig(seasonId: number): Promise<{
  scoringSettings: Record<string, number> | null;
  rosterPositions: string[] | null;
}> {
  const [seasonRow] = await db
    .select({ settingsJson: seasons.settingsJson })
    .from(seasons)
    .where(eq(seasons.id, seasonId));

  const settings = (seasonRow?.settingsJson ?? null) as SeasonSettingsJson | null;
  return {
    scoringSettings: settings?.scoring_settings ?? null,
    rosterPositions: settings?.roster_positions ?? null,
  };
}

async function syncPlayerWeekPoints(
  leagueId: string,
  seasonId: number,
  seasonYear: number,
  week: number
): Promise<SyncStepResult> {
  const startTime = Date.now();
  const logId = await logSyncStart("hourly", "player_week_points");

  try {
    const result = await getLeagueMatchups(leagueId, week);
    if ("error" in result) {
      throw new Error(`Sleeper matchups API error: ${result.error.message}`);
    }

    // roster_id -> franchise_id mapping for this season
    const rosterToFranchise = await getRosterToFranchiseMap(seasonId);

    const { scoringSettings, rosterPositions } =
      await getSeasonScoringConfig(seasonId);

    // Fetch projections once for the whole week. A failure here is non-fatal:
    // player points still persist, just without projected_points.
    let projections: SleeperProjections | null = null;
    const projResult = await getWeekProjections(seasonYear, week);
    if (!("error" in projResult)) {
      projections = projResult.data;
    }

    const rowCount = await upsertPlayerWeekPoints({
      seasonId,
      week,
      matchups: result.data,
      rosterToFranchise,
      scoringSettings,
      rosterPositions,
      projections,
    });

    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "success", rowCount);
    return {
      dataType: "player_week_points",
      status: "success",
      rowCount,
      durationMs,
    };
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : "Unknown error";
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "failure", 0, errorMessage);
    return {
      dataType: "player_week_points",
      status: "failure",
      rowCount: 0,
      durationMs,
      error: errorMessage,
    };
  }
}

// ---------------------------------------------------------------------------
// Step D2: Sync Per-Player Weekly Stats (box scores)
// ---------------------------------------------------------------------------

/**
 * The "relevant" player universe for a season: every player that has ever been
 * scored (player_week_points), currently rostered (roster_players), or drafted
 * (draft_picks) in that season. player_week_stats is fetched for the whole NFL
 * (~2,300 players/week) but we only persist rows for players connected to this
 * league, keeping the table lean. Also returns a position lookup Map from the
 * players snapshot (Sleeper's stat map carries no position). Team-defense rows
 * never appear here (no DEF slots in this league), so they are excluded
 * naturally; FP_* pick pseudo-ids live only in player_values and never reach
 * here either.
 */
export async function getRelevantPlayerIds(_seasonId?: number): Promise<{
  playerIds: Set<string>;
  positionByPlayerId: Map<string, string | null>;
}> {
  // Career-wide universe: any player who was EVER league-relevant (in any
  // season's lineups, rosters, or drafts). Player profiles show a player's
  // full NFL stat history, including seasons nobody in the league rostered
  // them, so stat rows are stored for every season once a player qualifies.
  const [pwpRows, rosterRows, draftRows] = await Promise.all([
    db
      .selectDistinct({ playerId: playerWeekPoints.playerId })
      .from(playerWeekPoints),
    db
      .selectDistinct({ playerId: rosterPlayers.playerId })
      .from(rosterPlayers),
    db
      .selectDistinct({ playerId: draftPicks.playerId })
      .from(draftPicks),
  ]);

  const playerIds = new Set<string>();
  for (const r of pwpRows) if (r.playerId) playerIds.add(r.playerId);
  for (const r of rosterRows) if (r.playerId) playerIds.add(r.playerId);
  for (const r of draftRows) if (r.playerId) playerIds.add(r.playerId);

  // Position lookup for the relevant set (small; the whole players snapshot is
  // large so restrict to the ids we care about).
  const positionByPlayerId = new Map<string, string | null>();
  if (playerIds.size > 0) {
    const posRows = await db
      .select({ id: players.id, position: players.position })
      .from(players);
    for (const p of posRows) {
      if (playerIds.has(p.id)) positionByPlayerId.set(p.id, p.position ?? null);
    }
  }

  return { playerIds, positionByPlayerId };
}

export interface PlayerWeekStatsWriteInput {
  seasonId: number;
  week: number;
  stats: SleeperWeekStats;
  relevantPlayerIds: Set<string>;
  positionByPlayerId: Map<string, string | null>;
}

/**
 * Core write logic for player_week_stats, shared by the hourly sync and the
 * historical backfill. Filters the full-league Sleeper stat map down to the
 * relevant player universe, maps each to a curated + jsonb row, dedupes by
 * playerId, and batch-upserts (chunks of 100) on the (season, week, player)
 * unique index. Returns the number of rows written.
 */
export async function upsertPlayerWeekStats(
  input: PlayerWeekStatsWriteInput
): Promise<number> {
  const { seasonId, week, stats, relevantPlayerIds, positionByPlayerId } = input;

  const now = new Date();
  const rowMap = new Map<string, NewPlayerWeekStats>();

  for (const [playerId, statMap] of Object.entries(stats)) {
    if (!relevantPlayerIds.has(playerId)) continue;
    if (!statMap) continue;
    const row = mapWeekStatRow({
      seasonId,
      week,
      playerId,
      position: positionByPlayerId.get(playerId) ?? null,
      statMap,
    });
    row.updatedAt = now;
    rowMap.set(playerId, row);
  }

  const rows = [...rowMap.values()];
  if (rows.length === 0) return 0;

  for (const batch of chunk(rows, 100)) {
    await db
      .insert(playerWeekStats)
      .values(batch)
      .onConflictDoUpdate({
        target: [
          playerWeekStats.seasonId,
          playerWeekStats.week,
          playerWeekStats.playerId,
        ],
        set: {
          position: sql`excluded.position`,
          gamesPlayed: sql`excluded.games_played`,
          passYd: sql`excluded.pass_yd`,
          passTd: sql`excluded.pass_td`,
          passInt: sql`excluded.pass_int`,
          passAtt: sql`excluded.pass_att`,
          passCmp: sql`excluded.pass_cmp`,
          rushYd: sql`excluded.rush_yd`,
          rushTd: sql`excluded.rush_td`,
          rushAtt: sql`excluded.rush_att`,
          rec: sql`excluded.rec`,
          recYd: sql`excluded.rec_yd`,
          recTd: sql`excluded.rec_td`,
          recTgt: sql`excluded.rec_tgt`,
          fumLost: sql`excluded.fum_lost`,
          fgm: sql`excluded.fgm`,
          fga: sql`excluded.fga`,
          xpm: sql`excluded.xpm`,
          stats: sql`excluded.stats`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }

  return rows.length;
}

async function syncPlayerWeekStats(
  seasonId: number,
  seasonYear: number,
  week: number
): Promise<SyncStepResult> {
  const startTime = Date.now();
  const logId = await logSyncStart("hourly", "player_week_stats");

  try {
    const result = await getWeekStats(seasonYear, week);
    if ("error" in result) {
      throw new Error(`Sleeper week stats API error: ${result.error.message}`);
    }

    const { playerIds, positionByPlayerId } =
      await getRelevantPlayerIds(seasonId);

    const rowCount = await upsertPlayerWeekStats({
      seasonId,
      week,
      stats: result.data,
      relevantPlayerIds: playerIds,
      positionByPlayerId,
    });

    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "success", rowCount);
    return {
      dataType: "player_week_stats",
      status: "success",
      rowCount,
      durationMs,
    };
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : "Unknown error";
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "failure", 0, errorMessage);
    return {
      dataType: "player_week_stats",
      status: "failure",
      rowCount: 0,
      durationMs,
      error: errorMessage,
    };
  }
}

// ---------------------------------------------------------------------------
// Step E2: Reprice The Book's lines for the current week
// ---------------------------------------------------------------------------

/**
 * Re-prices the sportsbook's lines for the current week from the freshest
 * projections (see lib/sync/book-lines.ts for the pricing and lock rules).
 *
 * Runs alongside the other hourly steps and logs its own sync_log row, so a
 * pricing failure is visible and never takes roster or matchup data down with
 * it. This is what makes the footer's "Lines re-priced hourly from projections"
 * a true statement.
 */
async function syncBookLines(
  seasonId: number,
  seasonYear: number,
  seasonType: string,
  stateWeek: number
): Promise<SyncStepResult> {
  const startTime = Date.now();
  const logId = await logSyncStart("hourly", "book_lines");
  // NOT the raw state week: in the preseason Sleeper counts preseason weeks, so
  // this must resolve the same fantasy week the board displays (bookWeekFor).
  const week = bookWeekFor(seasonType, stateWeek);

  try {
    const result = await repriceBookLines(seasonId, seasonYear, week);
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "success", result.rowCount, undefined, {
      week,
      lockedSkipped: result.lockedSkipped,
      unpriceable: result.unpriceable,
    });
    return {
      dataType: "book_lines",
      status: "success",
      rowCount: result.rowCount,
      durationMs,
      note:
        result.lockedSkipped > 0
          ? `${result.lockedSkipped} game(s) already under way, left at their booked price.`
          : undefined,
    };
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : "Unknown error";
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "failure", 0, errorMessage);
    return {
      dataType: "book_lines",
      status: "failure",
      rowCount: 0,
      durationMs,
      error: errorMessage,
    };
  }
}

// ---------------------------------------------------------------------------
// Step E1: Generate/reprice The Book's props for the current week
// ---------------------------------------------------------------------------

/**
 * Generates (or reprices) the week's three props from the freshest
 * projections and actuals (see lib/sync/book-props.ts). Its own sync_log row
 * and its own try/catch, in its own function, so a props failure never takes
 * book_lines or the rest of the hourly run down with it.
 */
async function syncBookProps(
  seasonId: number,
  seasonYear: number,
  seasonType: string,
  stateWeek: number
): Promise<SyncStepResult> {
  const startTime = Date.now();
  const logId = await logSyncStart("hourly", "book_props");
  const week = bookWeekFor(seasonType, stateWeek);

  try {
    const result = await generateOrRepriceBookProps(seasonId, seasonYear, week);
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "success", result.rowCount, undefined, {
      week,
      locked: result.locked,
    });
    return {
      dataType: "book_props",
      status: "success",
      rowCount: result.rowCount,
      durationMs,
      note: result.locked
        ? "Week already past its first kickoff; props left at their booked numbers."
        : undefined,
    };
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : "Unknown error";
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "failure", 0, errorMessage);
    return {
      dataType: "book_props",
      status: "failure",
      rowCount: 0,
      durationMs,
      error: errorMessage,
    };
  }
}

// ---------------------------------------------------------------------------
// Step E: Sync NFL Schedule (game statuses)
// ---------------------------------------------------------------------------

/**
 * Batch-upserts NFL schedule rows into nfl_games, keyed on game_id. Shared by
 * the hourly sync step and the historical backfill (like upsertPlayerWeekPoints).
 * Updates status/date/week/teams on conflict. Returns the number of rows written.
 */
export async function upsertNflGames(
  seasonYear: number,
  games: SleeperScheduleGame[]
): Promise<number> {
  // Dedupe by game_id so a repeated id can't trigger an "ON CONFLICT cannot
  // affect row a second time" error within a single batch insert.
  const rowMap = new Map<string, NewNflGame>();
  const now = new Date();

  for (const g of games) {
    rowMap.set(g.game_id, {
      gameId: g.game_id,
      seasonYear,
      week: g.week,
      gameDate: g.date ?? null,
      homeTeam: g.home,
      awayTeam: g.away,
      status: g.status,
      updatedAt: now,
    });
  }

  const rows = [...rowMap.values()];
  if (rows.length === 0) return 0;

  for (const batch of chunk(rows, 100)) {
    await db
      .insert(nflGames)
      .values(batch)
      .onConflictDoUpdate({
        target: nflGames.gameId,
        set: {
          seasonYear: sql`excluded.season_year`,
          week: sql`excluded.week`,
          gameDate: sql`excluded.game_date`,
          homeTeam: sql`excluded.home_team`,
          awayTeam: sql`excluded.away_team`,
          status: sql`excluded.status`,
          updatedAt: sql`excluded.updated_at`,
        },
      });
  }

  return rows.length;
}

/**
 * Fetches the current season's NFL schedule and upserts it into nfl_games. The
 * regular-season schedule is required; the post-season schedule is fetched too
 * and upserted only when the endpoint serves games (it returns [] for a season
 * whose playoffs haven't been scheduled).
 *
 * Verified week numbering (curl schedule/nfl/post/{season}): Sleeper's
 * post-season feed numbers the playoff ROUNDS 1..4 (wild card .. Super Bowl),
 * which collide head-on with regular-season / fantasy weeks 1..4. nfl_games is
 * keyed only by (season_year, week) with no season_type column, so storing a
 * January playoff row at week 1 would sit alongside September's regular week 1
 * and, since those playoff games are pre_game until played, would un-finalize
 * fantasy week 1 in getCompleteNflWeeks (and pollute the week-1 game joins in
 * kickoff.ts / player-points.ts). No fantasy feature consumes NFL post-season
 * games, so the minimal, migration-free guard is to skip any post-season row
 * whose week collides with a regular-season week (currently all of them).
 */
async function syncNflSchedule(seasonYear: number): Promise<SyncStepResult> {
  const startTime = Date.now();
  const logId = await logSyncStart("hourly", "nfl_games");

  try {
    const seasonStr = String(seasonYear);

    const regularResult = await getNflSchedule("regular", seasonStr);
    if ("error" in regularResult) {
      throw new Error(
        `Sleeper schedule API error (regular): ${regularResult.error.message}`
      );
    }

    let rowCount = await upsertNflGames(seasonYear, regularResult.data);

    const regularWeeks = new Set(regularResult.data.map((g) => g.week));

    // Post-season is optional: absent/empty for seasons not yet in the playoffs.
    // Drop rows whose week collides with a regular-season week (see note above).
    const postResult = await getNflSchedule("post", seasonStr);
    if (!("error" in postResult) && postResult.data.length > 0) {
      const nonCollidingPost = postResult.data.filter(
        (g) => !regularWeeks.has(g.week)
      );
      if (nonCollidingPost.length > 0) {
        rowCount += await upsertNflGames(seasonYear, nonCollidingPost);
      }
    }

    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "success", rowCount);
    return { dataType: "nfl_games", status: "success", rowCount, durationMs };
  } catch (e) {
    const errorMessage = e instanceof Error ? e.message : "Unknown error";
    const durationMs = Date.now() - startTime;
    await logSyncComplete(logId, "failure", 0, errorMessage);
    return {
      dataType: "nfl_games",
      status: "failure",
      rowCount: 0,
      durationMs,
      error: errorMessage,
    };
  }
}

// ---------------------------------------------------------------------------
// Score check
// ---------------------------------------------------------------------------

/**
 * Compares the last two finished weeks with Sleeper after everything else has
 * written, so a sync that quietly skips a week is reported instead of being
 * spotted on the site (week 16 of 2026). Finished weeks only: during games the
 * numbers move between the write and this read. A mismatch is a failed step,
 * which makes the run partial, and the GitHub backup workflow files an issue.
 */
async function checkScores(
  leagueId: string,
  seasonId: number,
  seasonYear: number,
  leagueWeek: number,
): Promise<SyncStepResult> {
  const startTime = Date.now();
  const logId = await logSyncStart("hourly", "score_check");
  const finish = async (rowCount: number, error?: string): Promise<SyncStepResult> => {
    const status = error ? "failure" : "success";
    await logSyncComplete(logId, status, rowCount, error);
    return { dataType: "score_check", status, rowCount, durationMs: Date.now() - startTime, error };
  };
  try {
    const complete = await getCompleteNflWeeks(seasonYear);
    const weeks = [...complete].filter((w) => w <= leagueWeek).sort((a, b) => b - a).slice(0, 2);
    if (weeks.length === 0) return await finish(0);

    const [totals, starters, ...sleeper] = await Promise.all([
      db
        .select({ week: matchups.week, rosterId: matchups.rosterId, points: matchups.points })
        .from(matchups)
        .where(and(eq(matchups.seasonId, seasonId), inArray(matchups.week, weeks))),
      db
        .select({
          week: playerWeekPoints.week,
          rosterId: playerWeekPoints.rosterId,
          points: sql<number>`sum(${playerWeekPoints.points})`.mapWith(Number),
        })
        .from(playerWeekPoints)
        .where(
          and(
            eq(playerWeekPoints.seasonId, seasonId),
            inArray(playerWeekPoints.week, weeks),
            eq(playerWeekPoints.started, true),
          ),
        )
        .groupBy(playerWeekPoints.week, playerWeekPoints.rosterId),
      ...weeks.map((w) => getLeagueMatchups(leagueId, w)),
    ]);

    const drift: string[] = [];
    let checked = 0;
    weeks.forEach((week, i) => {
      const result = sleeper[i];
      if ("error" in result) throw new Error(`Sleeper matchups API error (week ${week}): ${result.error.message}`);
      checked += result.data.length;
      drift.push(
        ...findScoreDrift(
          week,
          result.data,
          new Map(totals.filter((r) => r.week === week).map((r) => [r.rosterId, r.points])),
          new Map(starters.filter((r) => r.week === week).map((r) => [r.rosterId, r.points])),
        ),
      );
    });
    return await finish(checked, drift.length > 0 ? `Scores differ from Sleeper: ${drift.join("; ")}` : undefined);
  } catch (e) {
    return finish(0, e instanceof Error ? e.message : "Unknown error");
  }
}

// ---------------------------------------------------------------------------
// Main: Run Hourly Sync
// ---------------------------------------------------------------------------

export async function runHourlySync(): Promise<HourlySyncSummary> {
  const startedAt = new Date().toISOString();

  // Resolve NFL state, degrading to the last-synced DB state if /state/nfl is
  // down or fails validation. Only abort when no fallback can be reconstructed.
  const resolved = await resolveNflState();

  if (!resolved) {
    return {
      startedAt,
      completedAt: new Date().toISOString(),
      season: "unknown",
      week: 0,
      results: [
        {
          dataType: "nfl_state",
          status: "failure",
          rowCount: 0,
          durationMs: 0,
          error:
            "Failed to get NFL state and no DB fallback available. Run daily sync first.",
        },
      ],
    };
  }

  const nflState = resolved.state;

  // One season_type vocabulary for the whole run. The field is free-form
  // z.string() from Sleeper and can also be synthesized by the DB fallback in
  // lib/sync/nfl-state.ts, so an unrecognized value is normalized once here
  // rather than being interpreted differently by each helper downstream.
  // Without this, a single unknown value made the run half-fire: the prior-week
  // backstop's isNflSeasonUnderway denylist read it as "under way" and fired,
  // while bookWeekFor's allowlist read it as "not under way" and pinned the
  // week to 1, so week-N player points never accrued. "regular" is the safe
  // landing spot because it agrees with the denylist's fail direction. The four
  // known values pass through untouched, so nothing changes for them.
  const KNOWN_SEASON_TYPES = ["pre", "regular", "post", "off"];
  const nflSeasonType = KNOWN_SEASON_TYPES.includes(nflState.season_type)
    ? nflState.season_type
    : "regular";

  // Offseason throttle. The cron stays hourly (the endpoint knows the real NFL
  // state; a cron expression would need hardcoded month boundaries that drift),
  // but out of season most invocations become one cheap lookup and a logged
  // no-op. Skips are logged to sync_log so a throttled cron is observable
  // rather than looking like one that stopped firing, and they are logged under
  // their own data type so they never satisfy the freshness check below.
  // Defensive: a throttle lookup is an optimization, never a reason to fail the
  // run. If the query errors, fall through and sync as normal.
  const lastHourly = await getLatestSuccessfulSyncRun(
    "hourly",
    "transactions"
  ).catch(() => null);
  if (shouldSkipHourlySync(nflSeasonType, lastHourly?.startedAt ?? null, new Date())) {
    const skipLogId = await logSyncStart("hourly", "skipped");
    await logSyncComplete(skipLogId, "success", 0, undefined, {
      reason: "offseason-throttle",
      seasonType: nflSeasonType,
      lastSuccessAt: lastHourly?.startedAt?.toISOString() ?? null,
      intervalMs: OFFSEASON_SYNC_INTERVAL_MS,
    });

    return {
      startedAt,
      completedAt: new Date().toISOString(),
      season: nflState.season,
      week: nflState.week,
      skipped: true,
      results: [
        {
          dataType: "nfl_state",
          status: "success",
          rowCount: 0,
          durationMs: 0,
          note: `Offseason throttle: last successful hourly sync was under ${OFFSEASON_SYNC_INTERVAL_MS / 3_600_000}h ago, skipping.`,
        },
      ],
    };
  }

  const seasonYear = parseInt(nflState.season, 10);
  const currentWeek = nflState.week;
  // The fantasy week, not the raw state week: in the preseason Sleeper's
  // counter counts PRESEASON weeks, and syncing week 3 writes 0.0 rows for a
  // league week nobody has played. bookWeekFor resolves the same week the board
  // and the matchup sync use.
  const leagueWeek = bookWeekFor(nflSeasonType, currentWeek);
  const nflStateNote = resolved.fromFallback
    ? "NFL state served from DB fallback (live /state/nfl unavailable)"
    : undefined;

  // Look up the season in our database
  const [seasonRow] = await db
    .select({
      id: seasons.id,
      leagueId: seasons.leagueId,
      playoffWeekStart: seasons.playoffWeekStart,
    })
    .from(seasons)
    .where(eq(seasons.seasonYear, seasonYear));

  if (!seasonRow) {
    // In the offseason/preseason Sleeper's /state/nfl already reports the
    // upcoming year (e.g. season 2026, season_type "off") before that league
    // has been created in Sleeper and synced into our DB. There is nothing to
    // sync yet, so this is an expected wait, not a failure: return a SUCCESS
    // summary with a no-op advisory. A missing season row during regular/post
    // play IS a real problem (the daily sync should have created it), so keep
    // that a failure.
    const isPreOrOff =
      nflSeasonType === "off" || nflSeasonType === "pre";
    return {
      startedAt,
      completedAt: new Date().toISOString(),
      season: nflState.season,
      week: currentWeek,
      results: [
        isPreOrOff
          ? {
              dataType: "season_lookup",
              status: "success",
              rowCount: 0,
              durationMs: 0,
              // The RAW value on purpose: this note is for a human reading
              // sync_log, so it should show what Sleeper actually sent rather
              // than the normalized value the run acted on.
              note: `Season ${seasonYear} not in database yet (season_type "${nflState.season_type}"); nothing to sync until the new league is created. Waiting.`,
            }
          : {
              dataType: "season_lookup",
              status: "failure",
              rowCount: 0,
              durationMs: 0,
              error: `Season ${seasonYear} not found in database. Run daily sync first.`,
            },
      ],
    };
  }

  // Use the league id recorded on the season row (written by the daily sync,
  // which auto-advances the league chain). Reading the env id here instead
  // could sync the previous season's league into the new season after an
  // auto-advance.
  const leagueId = seasonRow.leagueId;
  const seasonId = seasonRow.id;

  // Sync the NFL schedule FIRST so matchup completeness (which now keys off
  // real game statuses in nfl_games) reads this run's fresh statuses rather
  // than last hour's. A schedule failure is non-fatal: matchups then fall back
  // to the previously-synced game statuses.
  const scheduleResult = await syncNflSchedule(seasonYear);

  // Run the remaining syncs independently; a failure in one doesn't block
  // others. Per-player points are a separate step so a failure there does not
  // corrupt the team-level matchup sync (atomic-per-data-type rule).
  // Per-player rows are re-synced for the PRIOR week too once the season is
  // under way. Sleeper applies stat corrections through Tuesday and Wednesday,
  // after the week has rolled; syncMatchupScores already re-reads every
  // regular-season week each run so the team totals picked those up, but the
  // player rows behind them stayed frozen at Monday night's box score. Found
  // week 1 of 2026: four teams' started-player sums trailed their matchup score
  // (Tokyo Thunderbirds by 5.9), so the recap's Left On The Bench, Team of the
  // Week and top performers disagreed with the final scores on the same page.
  // Week 1 has no prior week, and in the preseason bookWeekFor pins the league
  // week to 1, so the extra step only ever fires from week 2 on.
  const priorWeek =
    isNflSeasonUnderway(nflSeasonType) && leagueWeek > 1 ? leagueWeek - 1 : null;
  const priorNflWeek =
    isNflSeasonUnderway(nflSeasonType) && currentWeek > 1 ? currentWeek - 1 : null;

  // During the fantasy playoffs the bracket is the hub's lead module, so it
  // refreshes hourly (two Sleeper calls) instead of waiting for the daily run.
  const inFantasyPlayoffs =
    isNflSeasonUnderway(nflSeasonType) &&
    seasonRow.playoffWeekStart != null &&
    leagueWeek >= seasonRow.playoffWeekStart;

  const results = await Promise.allSettled([
    // Sleeper's transactions endpoint is indexed by fantasy ROUND, the same
    // axis as the fantasy week, so it takes leagueWeek too. With the raw state
    // week, preseason waivers and trades filed under round 1 were missed.
    syncTransactions(leagueId, seasonId, leagueWeek),
    syncRostersAndPicks(leagueId, seasonId),
    syncMatchupScores(leagueId, seasonId, seasonYear, currentWeek, nflSeasonType),
    // The two arguments differ on purpose: player_week_points is keyed by the
    // FANTASY week (leagueWeek), while syncPlayerWeekStats reads Sleeper's NFL
    // stats endpoint, which is indexed by NFL week (currentWeek).
    syncPlayerWeekPoints(leagueId, seasonId, seasonYear, leagueWeek),
    syncPlayerWeekStats(seasonId, seasonYear, currentWeek),
    ...(priorWeek != null
      ? [syncPlayerWeekPoints(leagueId, seasonId, seasonYear, priorWeek)]
      : []),
    ...(priorNflWeek != null
      ? [syncPlayerWeekStats(seasonId, seasonYear, priorNflWeek)]
      : []),
    ...(inFantasyPlayoffs ? [syncPlayoffBracket(leagueId, "hourly")] : []),
  ]);

  const dataTypes = [
    "transactions",
    "rosters",
    "matchups",
    "player_week_points",
    "player_week_stats",
    ...(priorWeek != null ? ["player_week_points"] : []),
    ...(priorNflWeek != null ? ["player_week_stats"] : []),
    ...(inFantasyPlayoffs ? ["playoffs"] : []),
  ];
  const stepResults: SyncStepResult[] = results.map((r, i) => {
    if (r.status === "fulfilled") {
      return r.value;
    }
    return {
      dataType: dataTypes[i],
      status: "failure" as const,
      rowCount: 0,
      durationMs: 0,
      error: r.reason instanceof Error ? r.reason.message : "Unknown error",
    };
  });

  stepResults.push(scheduleResult);

  // The Book prices off the data the steps above just wrote (matchup pairings,
  // weekly projections, game statuses), so it runs after them rather than
  // alongside. Wrapped so a pricing failure is a logged step result, never an
  // exception that takes the whole run's summary down.
  try {
    stepResults.push(
      await syncBookLines(
        seasonId,
        seasonYear,
        nflSeasonType,
        currentWeek,
      ),
    );
  } catch (e) {
    stepResults.push({
      dataType: "book_lines",
      status: "failure",
      rowCount: 0,
      durationMs: 0,
      error: e instanceof Error ? e.message : "Unknown error",
    });
  }

  try {
    stepResults.push(
      await syncBookProps(
        seasonId,
        seasonYear,
        nflSeasonType,
        currentWeek,
      ),
    );
  } catch (e) {
    stepResults.push({
      dataType: "book_props",
      status: "failure",
      rowCount: 0,
      durationMs: 0,
      error: e instanceof Error ? e.message : "Unknown error",
    });
  }

  if (isNflSeasonUnderway(nflSeasonType)) {
    stepResults.push(await checkScores(leagueId, seasonId, seasonYear, leagueWeek));
  }

  // Surface the NFL-state fallback (if used) as a non-fatal advisory step.
  if (nflStateNote) {
    stepResults.unshift({
      dataType: "nfl_state",
      status: "success",
      rowCount: 0,
      durationMs: 0,
      note: nflStateNote,
    });
  }

  return {
    startedAt,
    completedAt: new Date().toISOString(),
    season: nflState.season,
    week: currentWeek,
    results: stepResults,
  };
}
