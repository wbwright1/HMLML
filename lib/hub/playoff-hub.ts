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
