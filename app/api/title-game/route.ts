import { NextResponse } from "next/server";
import { getLiveTitleGame, type LiveTitleGame } from "@/lib/queries/title-game";

export const dynamic = "force-dynamic";

/**
 * Shared by every viewer on this instance, so anonymous traffic cannot reach
 * Sleeper or Postgres more than once per window however many tabs are open.
 * Sleeper's own CDN holds these numbers for 60 seconds, so asking more often
 * would not make them any fresher.
 */
const FRESH_MS = 20_000;
let cached: { at: number; result: Promise<LiveTitleGame | null> } | null = null;

/** The championship's live lineups and points (components/hub/title-game-stage.tsx). */
export async function GET() {
  const now = Date.now();
  if (!cached || now - cached.at >= FRESH_MS) cached = { at: now, result: getLiveTitleGame() };
  const { at, result } = cached;
  try {
    return NextResponse.json({ data: await result, syncedAt: new Date(at).toISOString() });
  } catch (e) {
    console.error("[title-game] Error:", e);
    return NextResponse.json(
      { error: { message: "Live scores are unavailable", code: "TITLE_GAME_UNAVAILABLE" } },
      { status: 503 },
    );
  }
}
