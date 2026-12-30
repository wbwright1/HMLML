import { NextResponse } from "next/server";
import { db } from "@/lib/db";
import { matchups, franchises, seasons } from "@/lib/db/schema";
import { eq, and, desc } from "drizzle-orm";
import { resolveCurrentWeek } from "@/lib/queries/matchups";
import { decideLiveRevalidation } from "@/lib/live-scores";
import { getGameWindow, refreshLiveScores } from "@/lib/sync/live";
import { revalidateLiveSurfaces } from "@/lib/revalidate";
import { LIVE_REVALIDATE_MIN_MS } from "@/lib/cache";

/**
 * In-memory timestamp of the last live-surface revalidation. Per instance: a
 * cold instance may revalidate once early, which is harmless.
 */
let lastLiveRevalidateTimestamp = 0;

/** A score change the throttle suppressed, still owed a revalidation. */
let liveRevalidatePending = false;

/**
 * Revalidates the live surfaces when a change is due and the throttle allows,
 * including a trailing change suppressed by an earlier call (see
 * decideLiveRevalidation). Called with `changed: false` on every poll, so a
 * pending change fires even when this poll's refresh was gated off or the
 * game window has just closed.
 */
function maybeRevalidateLiveSurfaces(changed: boolean): void {
  const now = Date.now();
  const decision = decideLiveRevalidation({
    changed,
    pending: liveRevalidatePending,
    now,
    lastRevalidateAt: lastLiveRevalidateTimestamp,
    minIntervalMs: LIVE_REVALIDATE_MIN_MS,
  });
  liveRevalidatePending = decision.pending;
  if (decision.revalidate) {
    lastLiveRevalidateTimestamp = now;
    revalidateLiveSurfaces("live-scores");
  }
}

export async function GET() {
  try {
    const [latestSeason] = await db
      .select()
      .from(seasons)
      .orderBy(desc(seasons.seasonYear))
      .limit(1);

    if (!latestSeason) {
      return NextResponse.json({
        data: { scores: [], isGameWindow: false },
        syncedAt: new Date().toISOString(),
      });
    }

    const [anyMatchup] = await db
      .select({ week: matchups.week })
      .from(matchups)
      .where(eq(matchups.seasonId, latestSeason.id))
      .limit(1);

    if (!anyMatchup) {
      return NextResponse.json({
        data: { scores: [], isGameWindow: false },
        syncedAt: new Date().toISOString(),
      });
    }

    // The same week the hub renders (#312). Not max(week): the hourly sync
    // pre-writes the whole regular-season schedule, so the highest synced
    // week is the last one, and polling it refreshed week 14 all through
    // week 3 while the detail island saw a week mismatch and stopped.
    const currentWeek = await resolveCurrentWeek(latestSeason);
    // Between the clock's two-minute ticks (/api/sync-live), a watching tab
    // refreshes scores itself. Never from an anonymous request more than once
    // per 25s, and only while NFL games are on (lib/sync/live.ts).
    const { open: gameWindow } = await getGameWindow();
    if (gameWindow) {
      const refresh = await refreshLiveScores();
      if (refresh.status === "updated") maybeRevalidateLiveSurfaces(true);
    }

    // Flush a trailing change the throttle held back, even when this poll's
    // refresh was gated off (25s gate, fresh sync) or the window just closed.
    maybeRevalidateLiveSurfaces(false);

    // Read current scores from DB
    const rows = await db
      .select({
        matchupId: matchups.matchupId,
        franchiseId: matchups.franchiseId,
        rosterId: matchups.rosterId,
        points: matchups.points,
        status: matchups.status,
        franchiseName: franchises.name,
        franchiseSlug: franchises.slug,
      })
      .from(matchups)
      .innerJoin(franchises, eq(matchups.franchiseId, franchises.id))
      .where(
        and(
          eq(matchups.seasonId, latestSeason.id),
          eq(matchups.week, currentWeek)
        )
      );

    const grouped = new Map<number, typeof rows>();
    for (const row of rows) {
      if (!grouped.has(row.matchupId)) {
        grouped.set(row.matchupId, []);
      }
      grouped.get(row.matchupId)!.push(row);
    }

    const scores = [];
    for (const [matchupId, pair] of grouped) {
      if (pair.length < 2) continue;
      const [home, away] = [...pair].sort((a, b) =>
        a.rosterId.localeCompare(b.rosterId)
      );
      // Pair status: complete only when BOTH sides are final; live as soon as
      // either side is in progress. Consumers (the nav live pill, the matchup
      // detail poller) key their live chrome off this.
      const pairStatus =
        home.status === "complete" && away.status === "complete"
          ? "complete"
          : home.status === "in_progress" || away.status === "in_progress"
            ? "in_progress"
            : "scheduled";
      scores.push({
        matchupId,
        status: pairStatus,
        homeTeamId: home.franchiseId,
        homeTeamName: home.franchiseName,
        homeTeamSlug: home.franchiseSlug,
        homeScore: home.points ?? 0,
        awayTeamId: away.franchiseId,
        awayTeamName: away.franchiseName,
        awayTeamSlug: away.franchiseSlug,
        awayScore: away.points ?? 0,
      });
    }

    return NextResponse.json({
      data: {
        scores,
        isGameWindow: gameWindow,
        liveCount: scores.filter((s) => s.status === "in_progress").length,
        week: currentWeek,
        seasonYear: latestSeason.seasonYear,
      },
      syncedAt: new Date().toISOString(),
    });
  } catch (e) {
    console.error("[live-scores] Error:", e);
    return NextResponse.json({
      data: { scores: [], isGameWindow: false },
      syncedAt: new Date().toISOString(),
    });
  }
}
