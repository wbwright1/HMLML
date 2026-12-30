import { NextRequest, NextResponse } from "next/server";
import { revalidateLiveSurfaces } from "@/lib/revalidate";
import { refreshLiveScores } from "@/lib/sync/live";

export const maxDuration = 60;

/**
 * The game-day clock (workers/sync-cron, every two minutes): keeps stored
 * scores moving whether or not anyone has the site open. Outside NFL games it
 * answers from Sleeper's schedule without touching Postgres.
 */
export async function GET(request: NextRequest) {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret || request.headers.get("authorization") !== `Bearer ${cronSecret}`) {
    return NextResponse.json(
      { error: { message: "Unauthorized", code: "UNAUTHORIZED" } },
      { status: 401 },
    );
  }

  const result = await refreshLiveScores();
  if (result.status === "failed") {
    return NextResponse.json(
      { error: { message: result.error ?? "Live refresh failed", code: "LIVE_REFRESH_FAILED" } },
      { status: 500 },
    );
  }
  // No throttle: the clock's own two-minute beat is the throttle.
  if (result.status === "updated") revalidateLiveSurfaces("sync-live");
  return NextResponse.json({ ok: true, ...result });
}
