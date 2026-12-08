// Finds (and with --apply, removes) player_week_points rows for players
// Sleeper no longer lists on that roster that week: the phantom rows the old
// upsert-only sync left behind after trades and drops.
//
//   npx tsx --env-file=.env.local scripts/prune-stale-player-week-points.ts 2026
//   npx tsx --env-file=.env.local scripts/prune-stale-player-week-points.ts 2026 --apply
//
// --apply replays the season through runPlayerPointsBackfill, whose write path
// (upsertPlayerWeekPoints) now prunes each roster to Sleeper's list. Every row
// it removes can be rebuilt from Sleeper. Run a sync (or POST /api/revalidate)
// afterwards so cached pages pick up the change.
import { db } from "@/lib/db";
import { playerWeekPoints, seasons } from "@/lib/db/schema";
import { and, eq } from "drizzle-orm";
import { getLeagueMatchups } from "@/lib/sleeper";
import { rosterPlayerSets } from "@/lib/sync/hourly";
import { getRosterToFranchiseMap } from "@/lib/queries/franchise-mapping";
import { runPlayerPointsBackfill } from "@/lib/sync/backfill-player-points";

async function main() {
  const year = Number(process.argv[2]);
  const apply = process.argv.includes("--apply");
  if (!Number.isInteger(year)) throw new Error("usage: <seasonYear> [--apply]");
  const [s] = await db.select().from(seasons).where(eq(seasons.seasonYear, year));
  if (!s) throw new Error(`season ${year} not found`);
  const map = await getRosterToFranchiseMap(s.id);

  let total = 0;
  let started = 0;
  for (let w = 1; w <= 18; w++) {
    const r = await getLeagueMatchups(s.leagueId, w);
    if ("error" in r || r.data.length === 0) continue;
    const keep = rosterPlayerSets(r.data, map);
    const rows = await db
      .select()
      .from(playerWeekPoints)
      .where(and(eq(playerWeekPoints.seasonId, s.id), eq(playerWeekPoints.week, w)));
    const stale = rows.filter((x) => keep.has(x.rosterId) && !keep.get(x.rosterId)!.has(x.playerId));
    total += stale.length;
    started += stale.filter((x) => x.started).length;
    if (stale.length) console.log(`week ${w}: ${stale.length} stale (${stale.filter((x) => x.started).length} started)`);
  }
  console.log(`${year}: ${total} stale rows, ${started} marked started`);

  if (apply && total > 0) {
    console.log(await runPlayerPointsBackfill(year));
  } else if (!apply) {
    console.log("dry run; pass --apply to remove them");
  }
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
