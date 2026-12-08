// The championship bracket "if the season ended today", in the same shape the
// stored-bracket page renders (lib/queries/playoff-bracket.ts), so the
// existing PlayoffBracketStage draws it with no new geometry. Pure.
//
// The shape is the league's real 6-team Sleeper bracket (verified against the
// stored 2025 bracket): seeds 1 and 2 sit out round 1; 3 v 6 and 4 v 5 play
// the Wild Card Round; 1 meets the 4/5 winner and 2 meets the 3/6 winner (no
// reseeding); the semifinal winners play for the title. Placement games (3rd,
// 5th) are left out: a "Winner of match N" pending row would name the wrong
// side of a game nobody has played.

import type { BracketMatchView, BracketRound, BracketTeam } from "@/lib/queries/playoff-bracket";
import { getMatchPlacementLabel, getRoundLabel, roundToWeek } from "@/lib/playoff-bracket";

export type ProjectedSeedTeam = Omit<BracketTeam, "points" | "advanced">;

const ROUNDS = 3;

function team(t: ProjectedSeedTeam): BracketTeam {
  return { ...t, points: null, advanced: false };
}

function match(
  matchNumber: number,
  round: number,
  t1: ProjectedSeedTeam | null,
  t2: ProjectedSeedTeam | null,
  from1: number | null,
  from2: number | null,
  placement: number | null = null,
  totalRosters: number | null = null
): BracketMatchView {
  return {
    matchNumber,
    bracketType: "winners",
    round,
    // Null week: a projected match has no box score to link to.
    week: null,
    placement,
    placementLabel: placement ? getMatchPlacementLabel("winners", placement, totalRosters) : null,
    team1: t1 ? team(t1) : null,
    team2: t2 ? team(t2) : null,
    team1FromMatch: from1,
    team2FromMatch: from2,
    decided: false,
  };
}

/**
 * Rounds for the projected bracket from seeds 1..6 (index 0 = seed 1). Empty
 * unless exactly six seeds are given: any other field size has no verified
 * shape to project.
 */
export function buildProjectedBracket(
  seeds: readonly ProjectedSeedTeam[],
  playoffWeekStart: number | null,
  totalRosters: number | null
): BracketRound[] {
  if (seeds.length !== 6) return [];
  const [s1, s2, s3, s4, s5, s6] = seeds;
  const week = (round: number) =>
    playoffWeekStart == null ? null : roundToWeek(round, playoffWeekStart);
  const round = (r: number, matches: BracketMatchView[]): BracketRound => ({
    round: r,
    week: week(r),
    label: getRoundLabel("winners", r, ROUNDS),
    matches,
  });
  return [
    round(1, [
      match(1, 1, s3, s6, null, null),
      match(2, 1, s4, s5, null, null),
    ]),
    round(2, [
      match(3, 2, s1, null, null, 2),
      match(4, 2, s2, null, null, 1),
    ]),
    round(3, [match(6, 3, null, null, 3, 4, 1, totalRosters)]),
  ];
}
