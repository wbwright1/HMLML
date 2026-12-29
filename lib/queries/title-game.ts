// The championship stage's lineups. The page reads them from Postgres; the
// live route (/api/title-game) passes Sleeper's current lineups, points, injury
// statuses and game statuses in, because a late swap or a ruled-out star should
// not wait for a sync.

import { and, eq, inArray, lt, sum } from "drizzle-orm";
import { db } from "@/lib/db";
import { nflGames, playerWeekPoints, players, seasons } from "@/lib/db/schema";
import { alignStarterSlots } from "@/lib/lineup-slots";
import { getLeagueMatchups, getNflSchedule, getPlayerInjury } from "@/lib/sleeper";
import { getLatestSeason } from "@/lib/queries/matchups";
import { getSeasonBracket } from "@/lib/queries/playoff-bracket";
import { ruledOutStatus, starterPhase, type TitleStarter } from "@/lib/hub/title-game";

interface WeekGame {
  home: string;
  away: string;
  status: string;
  date: string | null;
}

interface LiveWeek {
  starters: { rosterId: string; playerId: string; slot: string; points: number }[];
  games: WeekGame[];
  /** Current designations by player; a player missing here uses the stored one. */
  injuries: Map<string, string | null>;
}

/** How long a starter's injury status is reused before Sleeper is asked again. */
const INJURY_REVALIDATE_SECONDS = 300;

async function liveInjuries(playerIds: string[]): Promise<Map<string, string | null>> {
  const results = await Promise.all(
    playerIds.map((id) => getPlayerInjury(id, INJURY_REVALIDATE_SECONDS)),
  );
  return new Map(
    results.flatMap((r, i) => ("error" in r ? [] : [[playerIds[i], r.data.injury_status] as const])),
  );
}

async function storedGames(seasonYear: number, week: number): Promise<WeekGame[]> {
  return db
    .select({
      home: nflGames.homeTeam,
      away: nflGames.awayTeam,
      status: nflGames.status,
      date: nflGames.gameDate,
    })
    .from(nflGames)
    .where(and(eq(nflGames.seasonYear, seasonYear), eq(nflGames.week, week)));
}

/** Both finalists' starting lineups for the week, keyed by roster. */
export async function getTitleLineups(
  seasonId: number,
  seasonYear: number,
  week: number,
  rosterIds: number[],
  live?: LiveWeek,
): Promise<Map<number, TitleStarter[]>> {
  const rosters = rosterIds.map(String);
  const [weekRows, seasonRows, games] = await Promise.all([
    // The whole roster, not just the synced starters: a bench player swapped
    // in since the last sync still has his projection here.
    db
      .select({
        rosterId: playerWeekPoints.rosterId,
        playerId: playerWeekPoints.playerId,
        slot: playerWeekPoints.slot,
        started: playerWeekPoints.started,
        points: playerWeekPoints.points,
        projected: playerWeekPoints.projectedPoints,
      })
      .from(playerWeekPoints)
      .where(
        and(
          eq(playerWeekPoints.seasonId, seasonId),
          eq(playerWeekPoints.week, week),
          inArray(playerWeekPoints.rosterId, rosters),
        ),
      ),
    db
      .select({
        rosterId: playerWeekPoints.rosterId,
        playerId: playerWeekPoints.playerId,
        points: sum(playerWeekPoints.points).mapWith(Number),
      })
      .from(playerWeekPoints)
      .where(
        and(
          eq(playerWeekPoints.seasonId, seasonId),
          lt(playerWeekPoints.week, week),
          eq(playerWeekPoints.started, true),
          inArray(playerWeekPoints.rosterId, rosters),
        ),
      )
      .groupBy(playerWeekPoints.rosterId, playerWeekPoints.playerId),
    live ? live.games : storedGames(seasonYear, week),
  ]);

  const key = (rosterId: string, playerId: string) => `${rosterId}:${playerId}`;
  const projectedOf = new Map(weekRows.map((r) => [key(r.rosterId, r.playerId), r.projected]));
  const seasonOf = new Map(seasonRows.map((r) => [key(r.rosterId, r.playerId), r.points]));
  const starters = live
    ? live.starters.filter((s) => rosters.includes(s.rosterId))
    : weekRows.filter((r) => r.started);
  const out = new Map<number, TitleStarter[]>();
  if (starters.length === 0) return out;

  const playerRows = await db
    .select({
      id: players.id,
      fullName: players.fullName,
      firstName: players.firstName,
      lastName: players.lastName,
      position: players.position,
      nflTeam: players.nflTeam,
      injuryStatus: players.injuryStatus,
    })
    .from(players)
    .where(inArray(players.id, starters.map((s) => s.playerId)));
  const playerOf = new Map(playerRows.map((p) => [p.id, p]));
  const gameOf = new Map(games.flatMap((g) => [[g.home, g], [g.away, g]] as const));

  for (const s of starters) {
    const p = playerOf.get(s.playerId);
    const game = p?.nflTeam ? gameOf.get(p.nflTeam) : undefined;
    const name = p?.fullName ?? "Unknown player";
    const list = out.get(Number(s.rosterId)) ?? [];
    list.push({
      playerId: s.playerId,
      name,
      shortName: p?.firstName && p.lastName ? `${p.firstName.charAt(0)}. ${p.lastName}` : name,
      position: p?.position ?? null,
      slot: s.slot ?? p?.position ?? "FLEX",
      projected: projectedOf.get(key(s.rosterId, s.playerId)) ?? null,
      points: s.points,
      phase: starterPhase(game?.status, s.points),
      gameDate: game?.date ?? null,
      seasonPoints: seasonOf.get(key(s.rosterId, s.playerId)) ?? 0,
      ruledOut: ruledOutStatus(
        live?.injuries.has(s.playerId)
          ? live.injuries.get(s.playerId) ?? null
          : p?.injuryStatus ?? null,
      ),
    });
    out.set(Number(s.rosterId), list);
  }
  return out;
}

/** What the stage's poller receives. */
export interface LiveTitleGame {
  week: number;
  teams: { rosterId: number; points: number; starters: TitleStarter[] }[];
}

/**
 * The title game straight from Sleeper: lineups, points and which NFL games
 * are on. Reads only; the syncs still own what is stored. Null when the
 * bracket has no title game with both teams set. Throws when Sleeper fails,
 * so the caller can leave the last good numbers on screen.
 *
 * Matched by roster id, never matchup_id, which Sleeper leaves null or
 * points at the wrong pairing in playoff weeks.
 */
export async function getLiveTitleGame(): Promise<LiveTitleGame | null> {
  const season = await getLatestSeason();
  if (!season) return null;
  const bracket = await getSeasonBracket(season.id, season.playoffWeekStart, season.totalRosters);
  if (bracket.unavailable) throw new Error("Playoff bracket unavailable");
  const final = bracket.winners.flatMap((r) => r.matches).find((m) => m.placement === 1);
  if (!final?.team1 || !final.team2 || final.week == null) return null;
  const [row] = await db
    .select({ leagueId: seasons.leagueId, settings: seasons.settingsJson })
    .from(seasons)
    .where(eq(seasons.id, season.id));
  if (!row?.leagueId) return null;

  const week = final.week;
  const [matchups, schedule] = await Promise.all([
    getLeagueMatchups(row.leagueId, week),
    getNflSchedule("regular", String(season.seasonYear)),
  ]);
  if ("error" in matchups) throw new Error(matchups.error.message);
  // A schedule outage falls back to the stored statuses; the scores still move.
  const games: WeekGame[] =
    "error" in schedule
      ? await storedGames(season.seasonYear, week)
      : schedule.data
          .filter((g) => g.week === week)
          .map((g) => ({ home: g.home, away: g.away, status: g.status, date: g.date ?? null }));

  const rosterPositions = (row.settings as { roster_positions?: string[] } | null)?.roster_positions;
  const rosterIds = [final.team1.rosterId, final.team2.rosterId];
  const sides = matchups.data.filter((m) => rosterIds.includes(m.roster_id));
  const starters = sides.flatMap((m) =>
    alignStarterSlots(rosterPositions, m.starters).map((s) => ({
      ...s,
      rosterId: String(m.roster_id),
      points: m.players_points?.[s.playerId] ?? 0,
    })),
  );
  const injuries = await liveInjuries(starters.map((s) => s.playerId));
  const lineups = await getTitleLineups(season.id, season.seasonYear, week, rosterIds, {
    games,
    starters,
    injuries,
  });
  return {
    week,
    teams: sides.map((m) => ({
      rosterId: m.roster_id,
      points: m.points ?? 0,
      starters: lineups.get(m.roster_id) ?? [],
    })),
  };
}
