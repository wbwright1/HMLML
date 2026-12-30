// The live score refresh: Sleeper's current points into `matchups` while NFL
// games are on. Two callers share it: the Cloudflare clock through
// /api/sync-live every two minutes, and /api/live-scores when someone is
// watching between ticks.

import { and, desc, eq, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { franchiseSeasons, matchups, seasons } from "@/lib/db/schema";
import { isPlausibleGameWindow, openGameWeek } from "@/lib/game-window";
import { changedLiveScores, deriveLiveStatus } from "@/lib/live-scores";
import { resolveCurrentWeek } from "@/lib/queries/matchups";
import { logSyncComplete, logSyncStart } from "@/lib/queries/sync-log";
import { getLeagueMatchups, getNFLState, getNflSchedule } from "@/lib/sleeper";

/** Per instance: at most one Sleeper read per window, however many callers. */
const FRESH_MS = 25_000;
const SEASON_CACHE_MS = 600_000;

export interface GameWindow {
  open: boolean;
  /** The week being played; null when closed, or when the schedule is down. */
  week: number | null;
}

let windowCache: { at: number; value: GameWindow } | null = null;

/**
 * Whether NFL games are on, from Sleeper's own schedule. Never touches
 * Postgres, so the clock can ask all week without waking the database. A
 * schedule outage falls back to the usual kickoff hours.
 */
export async function getGameWindow(): Promise<GameWindow> {
  const now = Date.now();
  if (windowCache && now - windowCache.at < FRESH_MS) return windowCache.value;
  const value = await readGameWindow(new Date(now));
  windowCache = { at: now, value };
  return value;
}

async function readGameWindow(now: Date): Promise<GameWindow> {
  const state = await getNFLState();
  // Out of season a weekend must never look like game day, or a refresh could
  // overwrite finished matchups. Unknown counts as out of season.
  if ("error" in state) return { open: false, week: null };
  const { season_type: type, season } = state.data;
  if (type !== "regular" && type !== "post") return { open: false, week: null };
  const schedule = await getNflSchedule("regular", season);
  if ("error" in schedule) {
    return { open: type === "regular" && isPlausibleGameWindow(now), week: null };
  }
  const week = openGameWeek(schedule.data, now);
  return { open: week != null, week };
}

type SeasonRow = typeof seasons.$inferSelect;
let seasonCache: { at: number; row: SeasonRow } | null = null;

async function latestSeason(): Promise<SeasonRow | null> {
  if (seasonCache && Date.now() - seasonCache.at < SEASON_CACHE_MS) return seasonCache.row;
  const [row] = await db.select().from(seasons).orderBy(desc(seasons.seasonYear)).limit(1);
  if (row) seasonCache = { at: Date.now(), row };
  return row ?? null;
}

export interface LiveRefresh {
  status: "closed" | "fresh" | "unchanged" | "updated" | "failed";
  week: number | null;
  rowCount: number;
  error?: string;
}

let lastRefreshAt = 0;
/** Sleeper's last payload already in Postgres; a repeat skips the database. */
let lastApplied: string | null = null;

/**
 * Reads Sleeper and writes only the scores that moved. Quiet unless something
 * changed or failed: `sync_log` gets no row for a refresh that found nothing,
 * which would otherwise be hundreds per game day. Never throws.
 */
export async function refreshLiveScores(): Promise<LiveRefresh> {
  let week: number | null = null;
  try {
    const window = await getGameWindow();
    if (!window.open) return { status: "closed", week: null, rowCount: 0 };
    if (Date.now() - lastRefreshAt < FRESH_MS) {
      return { status: "fresh", week: window.week, rowCount: 0 };
    }
    lastRefreshAt = Date.now();

    // The league id stored on the season row, not the env var: the daily sync
    // advances the league chain across seasons while the env var stays put,
    // and roster ids repeat, so the wrong league would silently "match".
    const season = await latestSeason();
    if (!season?.leagueId) return { status: "closed", week: null, rowCount: 0 };
    week = window.week ?? (await resolveCurrentWeek(season));

    const result = await getLeagueMatchups(season.leagueId, week);
    if ("error" in result) return await failed(week, result.error.message);

    const signature = JSON.stringify([
      season.id,
      week,
      result.data.map((m) => [m.roster_id, m.matchup_id, m.points]),
    ]);
    if (signature === lastApplied) return { status: "unchanged", week, rowCount: 0 };

    const [owners, existing] = await Promise.all([
      db
        .select({ rosterId: franchiseSeasons.rosterId, franchiseId: franchiseSeasons.franchiseId })
        .from(franchiseSeasons)
        .where(eq(franchiseSeasons.seasonId, season.id)),
      db
        .select({ rosterId: matchups.rosterId, points: matchups.points, status: matchups.status })
        .from(matchups)
        .where(and(eq(matchups.seasonId, season.id), eq(matchups.week, week))),
    ]);
    const franchiseOf = new Map(owners.map((o) => [o.rosterId, o.franchiseId]));
    const incoming = result.data.flatMap((m) => {
      const rosterId = String(m.roster_id);
      const franchiseId = franchiseOf.get(rosterId);
      if (!franchiseId || m.matchup_id == null) return [];
      const points = m.points ?? 0;
      return [{ rosterId, franchiseId, matchupId: m.matchup_id, points, status: deriveLiveStatus(points) }];
    });
    const changed = changedLiveScores(existing, incoming);
    if (changed.length === 0) {
      lastApplied = signature;
      return { status: "unchanged", week, rowCount: 0 };
    }

    const logId = await logSyncStart("live", "matchups");
    try {
      const isPlayoff = season.playoffWeekStart != null && week >= season.playoffWeekStart;
      for (const row of changed) {
        await db
          .insert(matchups)
          .values({ seasonId: season.id, week, isPlayoff, ...row })
          .onConflictDoUpdate({
            target: [matchups.seasonId, matchups.week, matchups.rosterId],
            set: { points: row.points, status: row.status, updatedAt: new Date() },
            // Never downgrade a finished matchup: the hourly sync owns those.
            setWhere: ne(matchups.status, "complete"),
          });
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : "Unknown error";
      await logSyncComplete(logId, "failure", 0, message);
      throw e;
    }
    await logSyncComplete(logId, "success", changed.length);
    lastApplied = signature;
    return { status: "updated", week, rowCount: changed.length };
  } catch (e) {
    console.error("[live-refresh] Error:", e);
    return {
      status: "failed",
      week,
      rowCount: 0,
      error: e instanceof Error ? e.message : "Unknown error",
    };
  }
}

async function failed(week: number, error: string): Promise<LiveRefresh> {
  const logId = await logSyncStart("live", "matchups");
  await logSyncComplete(logId, "failure", 0, error);
  return { status: "failed", week, rowCount: 0, error };
}
