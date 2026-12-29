// The fantasy-playoffs hub (weeks playoff_week_start onward): when it shows,
// which bracket games are this week's, and the rookie draft order with the
// bracket-decided picks projected. Pure: no database, no network.

import {
  rookieDraftOrder,
  type DraftOrderTeam,
  type DraftSlot,
  type PlayoffFinish,
} from "@/lib/rookie-draft-order";

/**
 * True from the league's first playoff week on. Sleeper's NFL state still says
 * "regular" through NFL week 18, so the hub cannot wait for season_type "post"
 * to stop rendering the regular-season slate.
 */
export function isFantasyPlayoffWeek(
  week: number,
  playoffWeekStart: number | null | undefined,
): boolean {
  return playoffWeekStart != null && Number.isFinite(week) && week >= playoffWeekStart;
}

/** The bracket fields the projection reads (a subset of BracketMatchView). */
export interface HubBracketMatch {
  round: number;
  matchNumber: number;
  placement: number | null;
  team1RosterId: number | null;
  team2RosterId: number | null;
  /** Sleeper's `w`. In the winners bracket, the team that won. */
  advancingRosterId: number | null;
  eliminatedRosterId: number | null;
}

interface Resolved {
  winner: number;
  loser: number;
  /** True only when the game has a recorded result. */
  decided: boolean;
}

export interface ProjectedFinish {
  finish: PlayoffFinish;
  /** Which finish slots are settled by recorded results, not by chalk. */
  locked: {
    fifthSixth: boolean;
    fourth: boolean;
    third: boolean;
    runnerUp: boolean;
    champion: boolean;
  };
}

/**
 * The winners bracket played out "chalk": every undecided game goes to the
 * better seed (lower number). Recorded results always win over the
 * projection, so the projection only ever fills what is still open. Handles
 * the league's 6-team shape (two round-1 games, two byes, a final and a 3rd
 * place game); a semifinal slot Sleeper has not filled yet takes the round-1
 * winners reseeded (the top bye seed meets the worst remaining seed).
 */
export function projectWinnersFinish(
  matches: HubBracketMatch[],
  seedOfRoster: (rosterId: number) => number,
  rosterToFranchise: Map<number, string>,
): ProjectedFinish | null {
  if (matches.length === 0) return null;

  const resolve = (a: number | null, b: number | null, m?: HubBracketMatch): Resolved | null => {
    if (a == null || b == null) return null;
    if (m?.advancingRosterId != null) {
      const winner = m.advancingRosterId;
      return { winner, loser: winner === a ? b : a, decided: true };
    }
    const better = seedOfRoster(a) <= seedOfRoster(b) ? a : b;
    return { winner: better, loser: better === a ? b : a, decided: false };
  };

  const roundOne = matches
    .filter((m) => m.round === 1 && m.placement == null)
    .map((m) => resolve(m.team1RosterId, m.team2RosterId, m));
  if (roundOne.some((r) => r == null)) return null;
  const r1 = roundOne as Resolved[];

  // Semifinals: round 2, not a placement game. Bye teams sit in team1.
  const semis = matches
    .filter((m) => m.round === 2 && m.placement == null)
    .sort((a, b) => a.matchNumber - b.matchNumber);
  const r1WinnersWorstFirst = r1
    .map((r) => r.winner)
    .sort((a, b) => seedOfRoster(b) - seedOfRoster(a));
  const byes = semis
    .map((m) => m.team1RosterId)
    .filter((r): r is number => r != null)
    .sort((a, b) => seedOfRoster(a) - seedOfRoster(b));
  const usedOpponents = new Set(
    semis.flatMap((m) => [m.team2RosterId]).filter((r): r is number => r != null),
  );
  const openOpponents = r1WinnersWorstFirst.filter((r) => !usedOpponents.has(r));
  const semiResults: Resolved[] = [];
  for (const bye of byes) {
    const m = semis.find((s) => s.team1RosterId === bye);
    const opponent = m?.team2RosterId ?? openOpponents.shift() ?? null;
    const res = resolve(bye, opponent, m);
    if (!res) return null;
    semiResults.push(res);
  }
  if (semiResults.length !== 2) return null;

  const final = matches.find((m) => m.placement === 1);
  const third = matches.find((m) => m.placement === 3);
  const finalRes = resolve(
    final?.team1RosterId ?? semiResults[0].winner,
    final?.team2RosterId ?? semiResults[1].winner,
    final,
  );
  const thirdRes = resolve(
    third?.team1RosterId ?? semiResults[0].loser,
    third?.team2RosterId ?? semiResults[1].loser,
    third,
  );
  if (!finalRes || !thirdRes) return null;

  const fid = (r: number) => rosterToFranchise.get(r) ?? null;
  const field = new Set<string>();
  for (const m of matches) {
    for (const r of [m.team1RosterId, m.team2RosterId]) {
      const id = r == null ? null : fid(r);
      if (id) field.add(id);
    }
  }

  return {
    finish: {
      field: [...field],
      fifthSixth: r1.map((r) => fid(r.loser)).filter((id): id is string => id != null),
      fourth: fid(thirdRes.loser),
      third: fid(thirdRes.winner),
      runnerUp: fid(finalRes.loser),
      champion: fid(finalRes.winner),
    },
    locked: {
      fifthSixth: r1.every((r) => r.decided),
      fourth: thirdRes.decided,
      third: thirdRes.decided,
      runnerUp: finalRes.decided,
      champion: finalRes.decided,
    },
  };
}

export interface HubDraftSlot extends DraftSlot {
  /** "locked" = settled by the standings or a recorded result. */
  status: "locked" | "projected";
}

/**
 * First-round rookie draft order for the playoffs hub. The non-playoff picks
 * are locked the moment the bracket exists (regular-season Max PF decides
 * them); the rest come from the chalk projection until results lock them.
 */
export function playoffDraftOrder(
  teams: DraftOrderTeam[],
  projected: ProjectedFinish,
): HubDraftSlot[] {
  const slots = rookieDraftOrder(teams, projected.finish);
  const { locked } = projected;
  return slots.map((slot) => {
    const isLocked =
      slot.basis === "non-playoff (Max PF)"
        ? true
        : slot.basis === "5th/6th place (Max PF)"
          ? locked.fifthSixth
          : slot.basis === "4th place"
            ? locked.fourth
            : slot.basis === "3rd place"
              ? locked.third
              : slot.basis === "2nd place"
                ? locked.runnerUp
                : locked.champion;
    return { ...slot, status: isLocked ? "locked" : "projected" };
  });
}

// ---------------------------------------------------------------------------
// Matchup storylines (title + why + stakes)
// ---------------------------------------------------------------------------

export interface StoryTeam {
  franchiseId: string;
  name: string;
  seed: number | null;
  divisionName: string | null;
}

/** A past bracket meeting of the two teams (from stored brackets, never matchup ids). */
export interface PastMeeting {
  seasonYear: number;
  bracketType: "winners" | "losers";
  /** The team that won the GAME (the higher scorer), not Sleeper's `w`. */
  winnerId: string;
}

export interface StoryFacts {
  bracketType: "winners" | "losers";
  /** Placement game number (1 = final), or null for an advancement game. */
  placement: number | null;
  /** True when the next round of this bracket is its final. */
  nextIsFinal: boolean;
  a: StoryTeam;
  b: StoryTeam;
  namedRivalry: { name: string; tagline: string | null } | null;
  /** This regular season's meetings, from A's side. */
  seasonSeries: { aWins: number; bWins: number };
  allTime: { wins: number; losses: number; ties: number };
  /** Most recent past bracket meeting, if any. */
  lastBracketMeeting: PastMeeting | null;
  /** Title years per franchise, from stored brackets. */
  titles: Map<string, number[]>;
  /** Runner-up years per franchise, from stored brackets. */
  runnerUps: Map<string, number[]>;
  /** Franchises that reached the winners bracket in a past season. */
  pastPlayoffTeams: Set<string>;
  /** Earliest season with a stored bracket (how far back "first" reaches). */
  firstBracketYear: number;
  seasonYear: number;
  /** Who the winner (or, in the Toilet Bowl, the loser) meets next, if known. */
  nextOpponent: string | null;
  bowlName: string | null;
}

export interface Storyline {
  /** The rung that produced the title, for tests and data attributes. */
  key: string;
  title: string;
  /** One plain sentence on why the title is true. */
  why: string | null;
  /** Seeds and what is on the line, e.g. "No. 4 vs No. 5 · Winner gets McCarthyism". */
  meta: string;
}

function stakes(f: StoryFacts): string {
  const bowl = f.bowlName ?? "the title";
  if (f.bracketType === "winners") {
    if (f.placement === 1) return `For ${bowl}`;
    if (f.placement != null) return `For ${f.placement}${f.placement === 3 ? "rd" : "th"} place`;
    if (f.nextIsFinal) return `Winner plays for ${bowl}`;
    return f.nextOpponent ? `Winner gets ${f.nextOpponent}` : "Winner reaches the semifinals";
  }
  if (f.placement === 1) return "Loser finishes dead last";
  if (f.placement != null) return "A placement game";
  if (f.nextIsFinal) return "Loser goes to the Toilet Bowl Final";
  return f.nextOpponent ? `Loser gets ${f.nextOpponent}` : "Loser sinks a round";
}

type Rung = { key: string; title: string; why: string | null } | null;

function candidates(f: StoryFacts): Rung[] {
  const { a, b } = f;
  const both = [a, b];
  const nameOf = (id: string) => (id === a.franchiseId ? a.name : b.name);
  const lastYear = f.seasonYear - 1;

  const m = f.lastBracketMeeting;
  const lastMeetingLine = m
    ? `${nameOf(m.winnerId)} won their ${m.seasonYear} ${
        m.bracketType === "winners" ? "playoff" : "Toilet Bowl"
      } meeting`
    : null;
  const rivalry: Rung = f.namedRivalry
    ? {
        key: "rivalry",
        title: f.namedRivalry.name,
        // Taglines are written about the title race, which a placement game is
        // not part of, so there the reason is the pair's last playoff meeting.
        // The card adds its own full stop.
        why:
          f.placement != null && f.placement !== 1
            ? lastMeetingLine
            : f.namedRivalry.tagline?.replace(/\.\s*$/, "") ?? null,
      }
    : null;
  const payback: Rung = m
    ? {
        key: "payback",
        title: `Payback for ${m.seasonYear}`,
        why: lastMeetingLine,
      }
    : null;
  const s = f.seasonSeries;
  const rubber: Rung =
    s.aWins === 1 && s.bWins === 1
      ? { key: "rubber", title: "The Rubber Match", why: "They split the season series 1-1" }
      : null;
  const debutTeam = both.find((t) => !f.pastPlayoffTeams.has(t.franchiseId));
  const debut: Rung =
    f.bracketType === "winners" && debutTeam
      ? {
          key: "debut",
          title: "First Time Under the Lights",
          why: `${debutTeam.name}'s first playoff trip in league records (back to ${f.firstBracketYear})`,
        }
      : null;
  const ru = both.find((t) => (f.runnerUps.get(t.franchiseId) ?? []).includes(lastYear));
  const runnerUp: Rung =
    f.bracketType === "losers" && ru
      ? { key: "runner-up", title: "Runner-Up to Rock Bottom", why: `${ru.name} played in last year's final` }
      : null;
  const champ = both.find((t) => (f.titles.get(t.franchiseId) ?? []).length > 0);
  const royalty: Rung =
    f.bracketType === "losers" && champ
      ? {
          key: "royalty",
          title: "Fallen Royalty",
          why: ((years) =>
            `${champ.name} won the ${years.join(" and ")} title${years.length > 1 ? "s" : ""}`)(
            f.titles.get(champ.franchiseId) ?? [],
          ),
        }
      : null;
  const t = f.allTime;
  const tiebreaker: Rung =
    t.wins + t.losses > 0 && t.wins === t.losses
      ? { key: "tiebreaker", title: "The Tiebreaker", why: `All-time series tied ${t.wins}-${t.losses}` }
      : null;
  const division: Rung =
    a.divisionName && a.divisionName === b.divisionName
      ? { key: "division", title: `${a.divisionName} Rematch`, why: `Both from ${a.divisionName}` }
      : null;

  return f.bracketType === "winners"
    ? [rivalry, payback, rubber, debut, tiebreaker, division]
    : [rivalry, runnerUp, royalty, payback, rubber, tiebreaker, division];
}

/**
 * Titles every card on the hub from the league's records, one rung at a time,
 * so each is always true and needs no weekly writing. Built as a batch: a
 * later card skips a title an earlier card already took. Falls back to the
 * seeds (or the round) when no rung applies.
 */
export function buildStorylines(games: StoryFacts[]): Storyline[] {
  const used = new Set<string>();
  return games.map((f) => {
    const seeds =
      f.a.seed != null && f.b.seed != null ? `No. ${f.a.seed} vs No. ${f.b.seed}` : null;
    const meta = [f.bracketType === "winners" ? seeds : null, stakes(f)].filter(Boolean).join(" · ");
    const pick = candidates(f).find((r): r is NonNullable<Rung> => r != null && !used.has(r.title));
    if (pick) {
      used.add(pick.title);
      return { key: pick.key, title: pick.title, why: pick.why, meta };
    }
    const fallback = seeds ?? `${f.a.name} vs ${f.b.name}`;
    return { key: "fallback", title: fallback, why: null, meta };
  });
}

// ---------------------------------------------------------------------------
// Week selection: which bracket games are this week's, and what comes next
// ---------------------------------------------------------------------------

export interface LiteTeam {
  rosterId: number;
  advanced: boolean;
  points: number | null;
}

export interface LiteMatch {
  round: number;
  matchNumber: number;
  placement: number | null;
  week: number | null;
  team1: LiteTeam | null;
  team2: LiteTeam | null;
}

type Filled<M extends LiteMatch> = M & { team1: NonNullable<M["team1"]>; team2: NonNullable<M["team2"]> };

/**
 * This week's games on one side of the bracket, both teams known. Up top the
 * 5th place game is left off (it decides nothing the hub leads with); in the
 * Toilet Bowl only advancement games and the final count, since the lower
 * placement games are teams that already escaped.
 */
export function gamesThisWeek<M extends LiteMatch>(
  matches: M[],
  week: number,
  type: "winners" | "losers",
): Filled<M>[] {
  return matches
    .filter((m): m is Filled<M> => m.week === week && m.team1 != null && m.team2 != null)
    .filter((m) =>
      type === "winners"
        ? m.placement == null || m.placement <= 3
        : m.placement == null || m.placement === 1,
    )
    .sort((a, b) => (a.placement ?? 0) - (b.placement ?? 0) || a.matchNumber - b.matchNumber);
}

/**
 * Where an advancement game leads. `nextIsFinal` when the next round holds
 * only the final; otherwise the roster already waiting in the next game this
 * one feeds (a bye team), matched in match order the way the bracket stage
 * links them.
 */
export function nextStep(
  matches: LiteMatch[],
  m: LiteMatch,
): { nextIsFinal: boolean; nextOpponentRosterId: number | null } {
  if (m.placement != null) return { nextIsFinal: false, nextOpponentRosterId: null };
  const advancement = (round: number) =>
    matches
      .filter((x) => x.round === round && x.placement == null)
      .sort((a, b) => a.matchNumber - b.matchNumber);
  const next = advancement(m.round + 1);
  if (next.length === 0) {
    const hasFinal = matches.some((x) => x.round === m.round + 1 && x.placement === 1);
    return { nextIsFinal: hasFinal, nextOpponentRosterId: null };
  }
  const index = advancement(m.round).findIndex((x) => x.matchNumber === m.matchNumber);
  const dest = next[index];
  if (!dest) return { nextIsFinal: false, nextOpponentRosterId: null };
  const mine = new Set([m.team1?.rosterId, m.team2?.rosterId]);
  const waiting = [dest.team1, dest.team2].filter((t): t is LiteTeam => t != null && !mine.has(t.rosterId));
  return { nextIsFinal: false, nextOpponentRosterId: waiting.length === 1 ? waiting[0].rosterId : null };
}

export interface WeekResult {
  winnerRosterId: number;
  loserRosterId: number;
  winnerScore: number;
  loserScore: number;
  margin: number;
}

/**
 * A finished week's bracket games as plain results, the higher score winning
 * the GAME (in the Toilet Bowl that is the team that escaped). The playoff
 * wrap reads these for its Mercy rule and Photo finish, because the matchups
 * table pairs playoff weeks by Sleeper's schedule, not the bracket.
 */
export function bracketResults(matches: LiteMatch[], week: number): WeekResult[] {
  const out: WeekResult[] = [];
  for (const m of matches) {
    if (m.week !== week || !m.team1 || !m.team2) continue;
    const p1 = m.team1.points;
    const p2 = m.team2.points;
    if (p1 == null || p2 == null || p1 + p2 <= 0 || p1 === p2) continue;
    const [w, l] = p1 > p2 ? [m.team1, m.team2] : [m.team2, m.team1];
    out.push({
      winnerRosterId: w.rosterId,
      loserRosterId: l.rosterId,
      winnerScore: w.points as number,
      loserScore: l.points as number,
      margin: Math.round(((w.points as number) - (l.points as number)) * 10) / 10,
    });
  }
  return out;
}
