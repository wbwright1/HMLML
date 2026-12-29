// Data for the fantasy-playoffs hub: this week's bracket games (both
// brackets), each side's hottest players over the last few weeks, and the
// rookie draft order with the bracket-decided picks projected.
//
// Pairings come from the stored BRACKET, never from matchups.matchup_id: in
// playoff weeks Sleeper's matchup ids keep the pre-generated schedule pairs,
// which are not the games being played. Points still come from the matchups
// table (one row per roster per week), joined by the bracket query.

import { and, eq, gte, inArray, lt, lte, ne } from "drizzle-orm";
import { db } from "@/lib/db";
import {
  franchiseSeasons,
  nflGames,
  playerWeekPoints,
  playoffBracketMatches,
  players,
  rosterPlayers,
  seasons,
} from "@/lib/db/schema";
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
import { getHeadToHead, getHeadToHeadHistory } from "@/lib/queries/records";
import { getNamedRivalries } from "@/lib/queries/rivalries";
import type { MatchupResult } from "@/lib/queries/superlatives";
import { getBowlName } from "@/lib/bowl-names";
import { ownerOf } from "@/lib/pick-ownership";
import { rethrowUnlessTolerable } from "@/lib/db-guard";
import { ruledOutStatus, type TitleStarter } from "@/lib/hub/title-game";
import {
  bracketResults,
  buildStorylines,
  gamesThisWeek,
  nextStep,
  playoffDraftOrder,
  projectWinnersFinish,
  type HubBracketMatch,
  type HubDraftSlot,
  type PastMeeting,
  type StoryFacts,
  type Storyline,
} from "@/lib/hub/playoff-hub";

/** One finalist's side of the championship stage. */
export interface TitleSide {
  /** This week's synced starting lineup; empty until it syncs. */
  starters: TitleStarter[];
  titles: number[];
  finalsLost: number[];
}

export interface TitleGame {
  game: HubGame;
  a: TitleSide;
  b: TitleSide;
}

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
  placement: number | null;
  placementLabel: string | null;
  decided: boolean;
  teamA: HubTeam;
  teamB: HubTeam;
  /** All-time series from team A's side, regular season and playoffs. */
  h2h: { wins: number; losses: number; ties: number } | null;
  /** The card's title, the fact behind it, and the seeds and stakes line. */
  story: Storyline;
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
  /** The championship, once both finalists are known and its week is here. */
  titleGame: TitleGame | null;
  /** This week's winners-bracket games, the championship excluded. */
  winnersGames: HubGame[];
  toiletBowlGames: HubGame[];
  /** Winners-bracket teams idle this week (the top two seeds in round 1). */
  byes: Omit<HubTeam, "points" | "advanced" | "hotPlayers">[];
  draft: HubDraftRow[];
  bracket: SeasonBracket;
  /**
   * Last week's bracket games as Mercy rule / Photo finish inputs, when last
   * week was a playoff week (the matchups table pairs those weeks wrongly).
   */
  priorWeekResults: MatchupResult[] | null;
  /** Franchise slug -> won its bracket game last week, for the wrap. */
  priorWeekWon: Map<string, boolean> | null;
}

interface BracketHistory {
  titles: Map<string, number[]>;
  runnerUps: Map<string, number[]>;
  pastPlayoffTeams: Set<string>;
  /** Pair key "idA|idB" (sorted) -> most recent meeting. */
  lastMeeting: Map<string, PastMeeting>;
  firstYear: number;
}

const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);

/**
 * Every past season's stored bracket, reduced to what the storylines need.
 * Brackets, not the matchups table: playoff-week matchup ids follow Sleeper's
 * schedule, not the games actually played.
 */
async function getBracketHistory(beforeYear: number): Promise<BracketHistory> {
  const [rows, rosterRows] = await Promise.all([
    db
      .select({
        seasonYear: seasons.seasonYear,
        seasonId: playoffBracketMatches.seasonId,
        bracketType: playoffBracketMatches.bracketType,
        placement: playoffBracketMatches.placement,
        team1: playoffBracketMatches.team1RosterId,
        team2: playoffBracketMatches.team2RosterId,
        advancing: playoffBracketMatches.advancingRosterId,
      })
      .from(playoffBracketMatches)
      .innerJoin(seasons, eq(seasons.id, playoffBracketMatches.seasonId))
      .where(lt(seasons.seasonYear, beforeYear)),
    db
      .select({
        seasonId: franchiseSeasons.seasonId,
        rosterId: franchiseSeasons.rosterId,
        franchiseId: franchiseSeasons.franchiseId,
      })
      .from(franchiseSeasons),
  ]);
  const fid = new Map(rosterRows.map((r) => [`${r.seasonId}:${r.rosterId}`, r.franchiseId]));
  const idOf = (seasonId: number, roster: number | null) =>
    roster == null ? null : fid.get(`${seasonId}:${roster}`) ?? null;

  const titles = new Map<string, number[]>();
  const runnerUps = new Map<string, number[]>();
  const pastPlayoffTeams = new Set<string>();
  const lastMeeting = new Map<string, PastMeeting>();
  let firstYear = beforeYear;
  const push = (m: Map<string, number[]>, id: string, y: number) =>
    m.set(id, [...(m.get(id) ?? []), y].sort((a, b) => a - b));

  for (const r of rows) {
    firstYear = Math.min(firstYear, r.seasonYear);
    const t1 = idOf(r.seasonId, r.team1);
    const t2 = idOf(r.seasonId, r.team2);
    const adv = idOf(r.seasonId, r.advancing);
    if (r.bracketType === "winners") {
      for (const t of [t1, t2]) if (t) pastPlayoffTeams.add(t);
      if (r.placement === 1 && adv) {
        push(titles, adv, r.seasonYear);
        const other = adv === t1 ? t2 : t1;
        if (other) push(runnerUps, other, r.seasonYear);
      }
    }
    if (t1 && t2 && adv) {
      // The GAME's winner: Sleeper's advancing team up top; in the inverted
      // Toilet Bowl, the other one.
      const winnerId = r.bracketType === "winners" ? adv : adv === t1 ? t2 : t1;
      const key = pairKey(t1, t2);
      const prev = lastMeeting.get(key);
      if (!prev || prev.seasonYear < r.seasonYear) {
        lastMeeting.set(key, {
          seasonYear: r.seasonYear,
          bracketType: r.bracketType === "winners" ? "winners" : "losers",
          winnerId,
        });
      }
    }
  }
  return { titles, runnerUps, pastPlayoffTeams, lastMeeting, firstYear };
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

/**
 * Both finalists' starting lineups for the week, keyed by roster. A player's
 * points only count as real once his NFL game has left pre_game.
 */
async function getTitleLineups(
  seasonId: number,
  seasonYear: number,
  week: number,
  rosterIds: number[],
): Promise<Map<number, TitleStarter[]>> {
  const [rows, games] = await Promise.all([
    db
      .select({
        rosterId: playerWeekPoints.rosterId,
        playerId: playerWeekPoints.playerId,
        slot: playerWeekPoints.slot,
        points: playerWeekPoints.points,
        projected: playerWeekPoints.projectedPoints,
        fullName: players.fullName,
        firstName: players.firstName,
        lastName: players.lastName,
        position: players.position,
        nflTeam: players.nflTeam,
        injuryStatus: players.injuryStatus,
      })
      .from(playerWeekPoints)
      .innerJoin(players, eq(players.id, playerWeekPoints.playerId))
      .where(
        and(
          eq(playerWeekPoints.seasonId, seasonId),
          eq(playerWeekPoints.week, week),
          eq(playerWeekPoints.started, true),
          inArray(playerWeekPoints.rosterId, rosterIds.map(String)),
        ),
      ),
    db
      .select({ home: nflGames.homeTeam, away: nflGames.awayTeam, status: nflGames.status })
      .from(nflGames)
      .where(and(eq(nflGames.seasonYear, seasonYear), eq(nflGames.week, week))),
  ]);
  const kickedOff = new Set(
    games
      .filter((g) => g.status !== "pre_game" && g.status !== "canceled")
      .flatMap((g) => [g.home, g.away]),
  );
  const out = new Map<number, TitleStarter[]>();
  for (const r of rows) {
    const name = r.fullName ?? "Unknown player";
    const list = out.get(Number(r.rosterId)) ?? [];
    list.push({
      playerId: r.playerId,
      name,
      shortName: r.firstName && r.lastName ? `${r.firstName.charAt(0)}. ${r.lastName}` : name,
      position: r.position,
      slot: r.slot ?? r.position ?? "FLEX",
      projected: r.projected,
      points: r.points,
      played: r.points !== 0 || (r.nflTeam != null && kickedOff.has(r.nflTeam)),
      ruledOut: ruledOutStatus(r.injuryStatus),
    });
    out.set(Number(r.rosterId), list);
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
  currentWeek: number,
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
  // The final stays up after its week rolls over (NFL week 18 has no bracket
  // round), so the champion is not replaced by an empty playoffs page.
  const week = Math.min(currentWeek, Math.max(...bracket.winners.map((r) => r.week ?? currentWeek)));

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

  const winnersAll = bracket.winners.flatMap((r) => r.matches);
  const losersAll = bracket.losers.flatMap((r) => r.matches);
  const winnersNow = gamesThisWeek(winnersAll, week, "winners");
  const losersNow = gamesThisWeek(losersAll, week, "losers");

  const playingRosters = [...winnersNow, ...losersNow].flatMap((m) => [
    m.team1.rosterId,
    m.team2.rosterId,
  ]);
  const allNow = [...winnersNow, ...losersNow];
  const [hot, history, rivalries, seriesRows, h2hs] = await Promise.all([
    getHotPlayers(seasonId, seasonYear, playingRosters, week - 1),
    getBracketHistory(seasonYear),
    getNamedRivalries(),
    Promise.all(allNow.map((m) => getHeadToHeadHistory(m.team1.franchiseId, m.team2.franchiseId))),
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
  const divisionOf = new Map(standings.map((s) => [s.franchiseId, s.divisionName ?? null]));
  const bowlName = getBowlName(seasonYear);
  const facts: StoryFacts[] = [];
  const toGame = (
    m: BracketMatchView & { team1: BracketTeam; team2: BracketTeam },
    label: string,
    i: number,
  ): Omit<HubGame, "story"> | null => {
    const a = toTeam(m.team1);
    const b = toTeam(m.team2);
    if (!a || !b) return null;
    // Better seed on the left, so the card reads "3 vs 6".
    const swap = (b.seed ?? 99) < (a.seed ?? 99);
    const h2h = h2hs[i];
    const [A, B] = swap ? [b, a] : [a, b];
    const side = m.bracketType === "winners" ? winnersAll : losersAll;
    const step = nextStep(side, m);
    const series = (seriesRows[i] ?? []).filter(
      (g) => g.seasonYear === seasonYear && g.week < playoffWeekStart,
    );
    // getHeadToHeadHistory is oriented (team1, team2).
    const winsBy = (id: string) => series.filter((g) => g.winnerFranchiseId === id).length;
    const rivalry =
      rivalries.find(
        (r) => pairKey(r.franchiseAId, r.franchiseBId) === pairKey(A.franchiseId, B.franchiseId),
      ) ?? null;
    facts.push({
      bracketType: m.bracketType,
      placement: m.placement,
      nextIsFinal: step.nextIsFinal,
      a: { franchiseId: A.franchiseId, name: A.name, seed: A.seed, divisionName: divisionOf.get(A.franchiseId) ?? null },
      b: { franchiseId: B.franchiseId, name: B.name, seed: B.seed, divisionName: divisionOf.get(B.franchiseId) ?? null },
      namedRivalry: rivalry ? { name: rivalry.name, tagline: rivalry.tagline ?? null } : null,
      seasonSeries: { aWins: winsBy(A.franchiseId), bWins: winsBy(B.franchiseId) },
      allTime: h2h
        ? swap
          ? { wins: h2h.losses, losses: h2h.wins, ties: h2h.ties }
          : { wins: h2h.wins, losses: h2h.losses, ties: h2h.ties }
        : { wins: 0, losses: 0, ties: 0 },
      lastBracketMeeting: history.lastMeeting.get(pairKey(A.franchiseId, B.franchiseId)) ?? null,
      titles: history.titles,
      runnerUps: history.runnerUps,
      pastPlayoffTeams: history.pastPlayoffTeams,
      firstBracketYear: history.firstYear,
      seasonYear,
      nextOpponent:
        step.nextOpponentRosterId != null ? identity(step.nextOpponentRosterId)?.name ?? null : null,
      bowlName,
    });
    return {
      bracketType: m.bracketType,
      matchNumber: m.matchNumber,
      label,
      placement: m.placement,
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
  const built = allNow
    .map((m, i) =>
      toGame(m, (m.bracketType === "winners" ? winnersRound?.label : losersRound?.label) ?? "Playoffs", i),
    )
    .filter((g): g is Omit<HubGame, "story"> => g != null);
  const stories = buildStorylines(facts);
  const games: HubGame[] = built.map((g, i) => ({ ...g, story: stories[i] }));
  const allWinnersGames = games.filter((g) => g.bracketType === "winners");
  const winnersGames = allWinnersGames.filter((g) => g.placement !== 1);
  const final = allWinnersGames.find((g) => g.placement === 1) ?? null;
  let titleGame: TitleGame | null = null;
  if (final) {
    const lineups = await getTitleLineups(seasonId, seasonYear, week, [
      final.teamA.rosterId,
      final.teamB.rosterId,
    ]);
    const side = (t: HubTeam): TitleSide => ({
      starters: lineups.get(t.rosterId) ?? [],
      titles: history.titles.get(t.franchiseId) ?? [],
      finalsLost: history.runnerUps.get(t.franchiseId) ?? [],
    });
    titleGame = { game: final, a: side(final.teamA), b: side(final.teamB) };
  }
  const toiletBowlGames = games.filter((g) => g.bracketType === "losers");

  // Last week's bracket games, for the playoff wrap.
  const priorWeek = currentWeek - 1;
  let priorWeekResults: MatchupResult[] | null = null;
  let priorWeekWon: Map<string, boolean> | null = null;
  if (priorWeek >= playoffWeekStart) {
    const results = bracketResults([...winnersAll, ...losersAll], priorWeek);
    priorWeekResults = [];
    priorWeekWon = new Map();
    for (const r of results) {
      const w = identity(r.winnerRosterId);
      const l = identity(r.loserRosterId);
      if (!w || !l) continue;
      priorWeekResults.push({
        winner: w.name,
        winnerSlug: w.slug,
        loser: l.name,
        loserSlug: l.slug,
        winnerScore: r.winnerScore,
        loserScore: r.loserScore,
        margin: r.margin,
      });
      priorWeekWon.set(w.slug, true);
      priorWeekWon.set(l.slug, false);
    }
  }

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
    titleGame,
    winnersGames,
    toiletBowlGames,
    byes,
    draft,
    priorWeekResults,
    priorWeekWon,
    bracket: withBracketSeeds(bracket, (r) => {
      const fid = rosterToFranchise.get(r);
      return (fid && seedByFranchise.get(fid)) || null;
    }),
  };
}
