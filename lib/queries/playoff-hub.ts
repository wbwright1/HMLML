// Data for the fantasy-playoffs hub: this week's bracket games (both
// brackets), each side's hottest players over the last few weeks, and the
// rookie draft order with the bracket-decided picks projected.
//
// Pairings come from the stored BRACKET, never from matchups.matchup_id: in
// playoff weeks Sleeper's matchup ids keep the pre-generated schedule pairs,
// which are not the games being played. Points still come from the matchups
// table (one row per roster per week), joined by the bracket query.

import { and, eq, gte, inArray, lte, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import { nflGames, playerWeekPoints, players, rosterPlayers } from "@/lib/db/schema";
import { getSeasonStandings } from "@/lib/queries/seasons";
import { getPlayoffProjection } from "@/lib/queries/divisions";
import {
  getSeasonBracket,
  withBracketSeeds,
  type BracketMatchView,
  type BracketTeam,
  type SeasonBracket,
} from "@/lib/queries/playoff-bracket";
import { getPickOwners } from "@/lib/queries/pick-ownership";
import { getHeadToHead } from "@/lib/queries/records";
import { ownerOf } from "@/lib/pick-ownership";
import { rethrowUnlessTolerable } from "@/lib/db-guard";
import {
  playoffDraftOrder,
  projectWinnersFinish,
  type HubBracketMatch,
  type HubDraftSlot,
} from "@/lib/hub/playoff-hub";

/** Weeks of form the "players to watch" read covers. */
export const HOT_WINDOW_WEEKS = 3;
/** Players shown per team. */
export const HOT_PLAYERS_PER_TEAM = 3;

export interface HotPlayer {
  playerId: string;
  name: string;
  position: string | null;
  nflTeam: string | null;
  /** Points per game over the window's played weeks (byes excluded). */
  average: number;
  /** Games the average is over. */
  games: number;
  /**
   * Every week of the window, oldest first. `bye` is true when the player's
   * NFL team had no game; points are null then. A week the player was not on
   * this roster is left out.
   */
  weeks: { week: number; points: number | null; bye: boolean }[];
}

export interface HubTeam {
  rosterId: number;
  franchiseId: string;
  name: string;
  slug: string;
  abbreviation: string | null;
  brandingColor: string | null;
  avatarUrl: string | null;
  seed: number | null;
  record: string;
  points: number | null;
  advanced: boolean;
  hotPlayers: HotPlayer[];
}

export interface HubGame {
  bracketType: "winners" | "losers";
  matchNumber: number;
  label: string;
  placementLabel: string | null;
  decided: boolean;
  teamA: HubTeam;
  teamB: HubTeam;
  /** All-time series from team A's side, regular season and playoffs. */
  h2h: { wins: number; losses: number; ties: number } | null;
}

export interface HubDraftRow {
  pick: number;
  status: HubDraftSlot["status"];
  basis: HubDraftSlot["basis"];
  /** The slot's original team (its finish and Max PF set the pick). */
  slot: Omit<HubTeam, "points" | "advanced" | "hotPlayers"> & { maxPointsFor: number | null };
  /** Who holds the pick now, when it was traded. */
  owner: Omit<HubTeam, "points" | "advanced" | "hotPlayers"> | null;
}

export interface PlayoffHubData {
  seasonYear: number;
  week: number;
  /** "Wild Card Round" / "Semifinals" / "Championship". */
  roundLabel: string;
  winnersGames: HubGame[];
  toiletBowlGames: HubGame[];
  /** Winners-bracket teams idle this week (the top two seeds in round 1). */
  byes: Omit<HubTeam, "points" | "advanced" | "hotPlayers">[];
  draft: HubDraftRow[];
  bracket: SeasonBracket;
}

function recordOf(s: { wins: number | null; losses: number | null; ties: number | null }): string {
  const t = s.ties ?? 0;
  return `${s.wins ?? 0}-${s.losses ?? 0}${t > 0 ? `-${t}` : ""}`;
}

/**
 * Each roster's top scorers over the last HOT_WINDOW_WEEKS completed weeks,
 * limited to players still on that roster (a player dropped last week is not
 * one to watch). Bench weeks count: form is form.
 */
export async function getHotPlayers(
  seasonId: number,
  seasonYear: number,
  rosterIds: number[],
  throughWeek: number,
): Promise<Map<number, HotPlayer[]>> {
  const out = new Map<number, HotPlayer[]>();
  if (rosterIds.length === 0 || throughWeek < 1) return out;
  const fromWeek = Math.max(1, throughWeek - HOT_WINDOW_WEEKS + 1);
  const ids = rosterIds.map(String);

  // Which NFL teams played each week of the window: a team with no game that
  // week was on bye, so its players' 0.0 is a bye, not a dud.
  const games = await db
    .select({ week: nflGames.week, home: nflGames.homeTeam, away: nflGames.awayTeam })
    .from(nflGames)
    .where(
      and(
        eq(nflGames.seasonYear, seasonYear),
        gte(nflGames.week, fromWeek),
        lte(nflGames.week, throughWeek),
      ),
    );
  const playedByWeek = new Map<number, Set<string>>();
  for (const g of games) {
    const set = playedByWeek.get(g.week) ?? new Set<string>();
    set.add(g.home);
    set.add(g.away);
    playedByWeek.set(g.week, set);
  }
  // Without a synced schedule for a week we cannot call a bye; treat it as played.
  const onBye = (week: number, team: string | null) => {
    const set = playedByWeek.get(week);
    return team != null && set != null && set.size > 0 && !set.has(team);
  };

  const rows = await db
    .select({
      rosterId: playerWeekPoints.rosterId,
      playerId: playerWeekPoints.playerId,
      week: playerWeekPoints.week,
      points: playerWeekPoints.points,
      name: players.fullName,
      position: players.position,
      nflTeam: players.nflTeam,
    })
    .from(playerWeekPoints)
    .innerJoin(
      rosterPlayers,
      and(
        eq(rosterPlayers.seasonId, playerWeekPoints.seasonId),
        eq(rosterPlayers.rosterId, playerWeekPoints.rosterId),
        eq(rosterPlayers.playerId, playerWeekPoints.playerId),
      ),
    )
    .innerJoin(players, eq(players.id, playerWeekPoints.playerId))
    .where(
      and(
        eq(playerWeekPoints.seasonId, seasonId),
        inArray(playerWeekPoints.rosterId, ids),
        gte(playerWeekPoints.week, fromWeek),
        lte(playerWeekPoints.week, throughWeek),
        ne(players.position, "DEF"),
        ne(players.position, "K"),
      ),
    );

  const byRosterPlayer = new Map<string, HotPlayer & { rosterId: number }>();
  for (const r of rows) {
    if (!r.name) continue;
    const key = `${r.rosterId}:${r.playerId}`;
    let p = byRosterPlayer.get(key);
    if (!p) {
      p = {
        rosterId: Number(r.rosterId),
        playerId: r.playerId,
        name: r.name,
        position: r.position,
        nflTeam: r.nflTeam,
        average: 0,
        games: 0,
        weeks: [],
      };
      byRosterPlayer.set(key, p);
    }
    const bye = onBye(r.week, r.nflTeam);
    p.weeks.push({ week: r.week, points: bye ? null : r.points, bye });
  }

  for (const p of byRosterPlayer.values()) {
    p.weeks.sort((a, b) => a.week - b.week);
    // Byes are left out of the average; a zero in a week his team played
    // (inactive, hurt, or just bad) counts.
    const played = p.weeks.filter((w) => !w.bye);
    if (played.length === 0) continue;
    p.games = played.length;
    p.average = played.reduce((sum, w) => sum + (w.points ?? 0), 0) / played.length;
    const { rosterId, ...player } = p;
    const list = out.get(rosterId) ?? [];
    list.push(player);
    out.set(rosterId, list);
  }
  for (const [rosterId, list] of out) {
    // One big game is not form: two or more games played rank first.
    list.sort(
      (a, b) =>
        Number(b.games >= 2) - Number(a.games >= 2) ||
        b.average - a.average ||
        a.playerId.localeCompare(b.playerId),
    );
    out.set(rosterId, list.slice(0, HOT_PLAYERS_PER_TEAM));
  }
  return out;
}

function toHubMatch(m: BracketMatchView): HubBracketMatch {
  const adv = m.team1?.advanced ? m.team1 : m.team2?.advanced ? m.team2 : null;
  const other = adv === m.team1 ? m.team2 : adv === m.team2 ? m.team1 : null;
  return {
    round: m.round,
    matchNumber: m.matchNumber,
    placement: m.placement,
    team1RosterId: m.team1?.rosterId ?? null,
    team2RosterId: m.team2?.rosterId ?? null,
    advancingRosterId: adv?.rosterId ?? null,
    eliminatedRosterId: other?.rosterId ?? null,
  };
}

/**
 * Everything the playoffs hub renders, or null when the season has no stored
 * bracket yet. DB errors propagate to the caller's rethrowUnlessTolerable.
 */
export async function getPlayoffHubData(
  seasonId: number,
  seasonYear: number,
  week: number,
  playoffWeekStart: number,
  totalRosters: number | null,
): Promise<PlayoffHubData | null> {
  const [bracket, standings, projection, pickOwners] = await Promise.all([
    getSeasonBracket(seasonId, playoffWeekStart, totalRosters),
    getSeasonStandings(seasonId),
    getPlayoffProjection(seasonId),
    getPickOwners(seasonYear + 1),
  ]);
  if (bracket.unavailable) throw new Error("Playoff bracket unavailable");
  if (bracket.winners.length === 0 || standings.length === 0) return null;

  const standingByRoster = new Map(standings.map((s) => [Number(s.rosterId), s]));
  const rosterToFranchise = new Map(standings.map((s) => [Number(s.rosterId), s.franchiseId]));

  // Seeds: the league's own tiebreak chain (the same one the commish set the
  // Sleeper bracket from). A bracket team the projection does not seed falls
  // in behind every seeded team, by record.
  const seedByFranchise = new Map(
    projection.field.filter((t) => t.seed != null).map((t) => [t.franchiseId, t.seed as number]),
  );
  const seedOfRoster = (rosterId: number): number => {
    const fid = rosterToFranchise.get(rosterId);
    return (fid && seedByFranchise.get(fid)) || 99;
  };

  const identity = (rosterId: number) => {
    const s = standingByRoster.get(rosterId);
    if (!s) return null;
    return {
      rosterId,
      franchiseId: s.franchiseId,
      name: s.franchiseName,
      slug: s.franchiseSlug,
      abbreviation: s.franchiseAbbreviation ?? null,
      brandingColor: s.franchiseBrandingColor ?? null,
      avatarUrl: s.avatarUrl ?? null,
      seed: seedByFranchise.get(s.franchiseId) ?? null,
      record: recordOf(s),
    };
  };

  // This week's games: the round whose week is the current one.
  const roundNow = (rounds: SeasonBracket["winners"]) =>
    rounds.find((r) => r.week === week) ?? null;
  const winnersRound = roundNow(bracket.winners);
  const losersRound = roundNow(bracket.losers);

  const playable = (m: BracketMatchView): m is BracketMatchView & { team1: BracketTeam; team2: BracketTeam } =>
    m.team1 != null && m.team2 != null;
  const winnersNow = (winnersRound?.matches ?? [])
    .filter(playable)
    // The 5th place game is a sideshow; the hub leads with games that matter.
    .filter((m) => m.placement == null || m.placement <= 3);
  const losersNow = (losersRound?.matches ?? [])
    .filter(playable)
    .filter((m) => m.placement == null || m.placement === 1);

  const playingRosters = [...winnersNow, ...losersNow].flatMap((m) => [
    m.team1.rosterId,
    m.team2.rosterId,
  ]);
  const [hot, h2hs] = await Promise.all([
    getHotPlayers(seasonId, seasonYear, playingRosters, week - 1),
    Promise.all(
      [...winnersNow, ...losersNow].map((m) =>
        getHeadToHead(m.team1.franchiseId, m.team2.franchiseId).catch((e) => {
          // The series line is optional garnish; a real outage still throws.
          rethrowUnlessTolerable(e);
          return null;
        }),
      ),
    ),
  ]);

  const toTeam = (t: BracketTeam): HubTeam | null => {
    const id = identity(t.rosterId);
    if (!id) return null;
    return { ...id, points: t.points, advanced: t.advanced, hotPlayers: hot.get(t.rosterId) ?? [] };
  };
  const toGame = (
    m: BracketMatchView & { team1: BracketTeam; team2: BracketTeam },
    label: string,
    i: number,
  ): HubGame | null => {
    const a = toTeam(m.team1);
    const b = toTeam(m.team2);
    if (!a || !b) return null;
    // Better seed on the left, so the card reads "3 vs 6".
    const swap = (b.seed ?? 99) < (a.seed ?? 99);
    const h2h = h2hs[i];
    return {
      bracketType: m.bracketType,
      matchNumber: m.matchNumber,
      label,
      placementLabel: m.placementLabel,
      decided: m.decided,
      teamA: swap ? b : a,
      teamB: swap ? a : b,
      h2h: h2h
        ? swap
          ? { wins: h2h.losses, losses: h2h.wins, ties: h2h.ties }
          : { wins: h2h.wins, losses: h2h.losses, ties: h2h.ties }
        : null,
    };
  };
  const winnersGames = winnersNow
    .map((m, i) => toGame(m, winnersRound?.label ?? "Playoffs", i))
    .filter((g): g is HubGame => g != null);
  const toiletBowlGames = losersNow
    .map((m, i) => toGame(m, losersRound?.label ?? "Toilet Bowl", winnersNow.length + i))
    .filter((g): g is HubGame => g != null);

  // Byes: winners-bracket teams in a later round with no game this week.
  const playingSet = new Set(playingRosters);
  const byes =
    winnersRound?.round === 1
      ? bracket.winners
          .filter((r) => r.round === 2)
          .flatMap((r) => r.matches)
          .flatMap((m) => [m.team1, m.team2])
          .filter((t): t is BracketTeam => t != null && !playingSet.has(t.rosterId))
          .map((t) => identity(t.rosterId))
          .filter((t): t is NonNullable<typeof t> => t != null)
          .sort((a, b) => (a.seed ?? 99) - (b.seed ?? 99))
      : [];

  // Rookie draft order: non-playoff picks locked, the rest chalk-projected.
  const projected = projectWinnersFinish(
    bracket.winners.flatMap((r) => r.matches).map(toHubMatch),
    seedOfRoster,
    rosterToFranchise,
  );
  const standingByFranchise = new Map(standings.map((s) => [s.franchiseId, s]));
  const draft: HubDraftRow[] = projected
    ? playoffDraftOrder(
        standings.map((s) => ({
          franchiseId: s.franchiseId,
          wins: s.wins ?? 0,
          losses: s.losses ?? 0,
          ties: s.ties ?? 0,
          maxPointsFor: s.maxPointsFor ?? null,
        })),
        projected,
      ).flatMap((slot) => {
        const s = slot.franchiseId ? standingByFranchise.get(slot.franchiseId) : undefined;
        if (!s) return [];
        const slotTeam = identity(Number(s.rosterId));
        if (!slotTeam) return [];
        const ownerRoster = ownerOf(pickOwners, 1, Number(s.rosterId));
        const owner = ownerRoster !== Number(s.rosterId) ? identity(ownerRoster) : null;
        return [
          {
            pick: slot.pick,
            status: slot.status,
            basis: slot.basis,
            slot: { ...slotTeam, maxPointsFor: s.maxPointsFor ?? null },
            owner,
          },
        ];
      })
    : [];

  return {
    seasonYear,
    week,
    roundLabel: winnersRound?.label ?? "Playoffs",
    winnersGames,
    toiletBowlGames,
    byes,
    draft,
    bracket: withBracketSeeds(bracket, (r) => {
      const fid = rosterToFranchise.get(r);
      return (fid && seedByFranchise.get(fid)) || null;
    }),
  };
}
