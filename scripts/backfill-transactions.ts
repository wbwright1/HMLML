/**
 * One-time backfill: adds the current-season transactions the hourly sync
 * missed while it read only the current week (Sleeper files a trade under the
 * week it was proposed, so one accepted a week later was never read).
 *
 * Only inserts rows that are missing; existing rows are never touched, so it
 * is safe to re-run. created_at is set to Sleeper's own timestamp so old moves
 * do not read as fresh activity (lib/queries/content-activity.ts).
 *
 * Usage: npx tsx scripts/backfill-transactions.ts <seasonYear> [--write]
 * Without --write it only reports what is missing.
 */

import { config } from "dotenv";
config({ path: ".env.local" });

import { db } from "@/lib/db";
import { seasons, transactions } from "@/lib/db/schema";
import { eq } from "drizzle-orm";
import { getLeagueTransactions } from "@/lib/sleeper";
import { logSyncStart, logSyncComplete } from "@/lib/queries/sync-log";

const LAST_WEEK = 18;

async function backfill() {
  const seasonYear = Number(process.argv[2]);
  const write = process.argv.includes("--write");
  if (!Number.isInteger(seasonYear)) {
    throw new Error("Usage: npx tsx scripts/backfill-transactions.ts <seasonYear> [--write]");
  }

  const [season] = await db
    .select({ id: seasons.id, leagueId: seasons.leagueId })
    .from(seasons)
    .where(eq(seasons.seasonYear, seasonYear));
  if (!season) throw new Error(`Season ${seasonYear} not found`);

  const existing = await db.select({ transactionId: transactions.transactionId }).from(transactions);
  const have = new Set(existing.map((r) => r.transactionId));

  const missing: (typeof transactions.$inferInsert)[] = [];
  for (let week = 1; week <= LAST_WEEK; week++) {
    const result = await getLeagueTransactions(season.leagueId, week);
    if ("error" in result) throw new Error(`Week ${week}: ${result.error.message}`);
    for (const txn of result.data) {
      if (have.has(txn.transaction_id)) continue;
      missing.push({
        seasonId: season.id,
        transactionId: txn.transaction_id,
        type: txn.type,
        status: txn.status,
        week: txn.week ?? week,
        rosterIds: txn.roster_ids,
        adds: txn.adds,
        drops: txn.drops,
        draftPicksInvolved: txn.draft_picks,
        createdAtSleeper: txn.created,
        ...(txn.created != null ? { createdAt: new Date(txn.created) } : {}),
      });
    }
  }

  const trades = missing.filter((m) => m.type === "trade").length;
  console.log(`${seasonYear}: ${missing.length} missing (${trades} trades)`);
  if (!write || missing.length === 0) return;

  const logId = await logSyncStart("backfill", "transactions");
  try {
    // One statement, so it lands whole or not at all.
    const inserted = await db
      .insert(transactions)
      .values(missing)
      .onConflictDoNothing({ target: transactions.transactionId })
      .returning({ id: transactions.id });
    console.log(`Inserted ${inserted.length}`);
    await logSyncComplete(logId, "success", inserted.length);
  } catch (err) {
    await logSyncComplete(logId, "failure", 0, err instanceof Error ? err.message : String(err));
    throw err;
  }
}

backfill().catch((err) => {
  console.error("Backfill failed:", err);
  process.exit(1);
});
