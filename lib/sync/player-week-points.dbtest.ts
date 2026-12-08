import { describe, it, expect } from "vitest";
import { db } from "@/lib/db";
import { playerWeekPoints } from "@/lib/db/schema";
import { sql } from "drizzle-orm";

// Invariant: a player is on at most one roster in a given week. The sync
// used to upsert without ever removing a player who left a roster, which
// left phantom "started, 0 points" rows on the old team after every trade
// or drop; the week wrap then named them Dud of the week (2026: Christian
// McCaffrey on Foopus after his trade to Tokyo). upsertPlayerWeekPoints now
// prunes each roster to Sleeper's list, and this guards the data itself.
describe("player_week_points", () => {
  it("never lists the same player on two rosters in one week", async () => {
    const dups = await db
      .select({
        seasonId: playerWeekPoints.seasonId,
        week: playerWeekPoints.week,
        playerId: playerWeekPoints.playerId,
        n: sql<number>`count(*)::int`,
      })
      .from(playerWeekPoints)
      .groupBy(playerWeekPoints.seasonId, playerWeekPoints.week, playerWeekPoints.playerId)
      .having(sql`count(*) > 1`)
      .limit(5);
    expect(dups).toEqual([]);
  });
});
