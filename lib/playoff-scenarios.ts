// Playoff scenarios: every way the rest of the regular season can go, seeded
// by the league's real rule (division winners take seeds 1-3, the best three
// non-winners take 4-6, NFL tiebreakers with division = conference, see
// lib/nfl-tiebreakers.ts). Pure: no database, no network.
//
// THE GUARANTEE. A clinch, a lock, or an elimination is printed only when it
// holds in EVERY remaining win/loss outcome. Future points are unknowable, so
// any outcome whose order reaches a points-based tiebreak step (combined
// rankings, net points, coin toss) for a team's tie group marks that team
// "points-dependent" there, and a points-dependent outcome blocks every
// guarantee for that team. Showing no tag is always acceptable; a wrong one
// never is (the same rule lib/queries/playoff-race.ts lives by).
//
// Ties: a fantasy tie (identical scores to the decimal) is not enumerated.
// It is vanishingly rare, and the scenario copy says "win"/"loss".
//
// Size: outcomes are enumerated exhaustively, 2^games. The engine refuses
// more than MAX_SCENARIO_GAMES remaining games (two weeks of a 12-team
// league), and the "what each team needs" conditions are only built for the
// final week, where they are short enough to read.

import {
  resolveOrder,
  type TiebreakGame,
  type TiebreakStep,
  type OrderedTeam,
} from "@/lib/nfl-tiebreakers";
import { ordinal } from "@/lib/playoff-bracket";

/** Playoff field size and first-round byes (6 teams, seeds 1 and 2 sit out). */
export const SCENARIO_BERTHS = 6;
export const SCENARIO_BYES = 2;
/** Two weeks of a 12-team league: 4,096 outcomes. */
export const MAX_SCENARIO_GAMES = 12;
/** Conditions are built only this close to the end (one week of games). */
export const MAX_CONDITION_GAMES = 6;

const POINTS_STEPS: ReadonlySet<TiebreakStep> = new Set<TiebreakStep>([
  "combined ranking (division)",
  "combined ranking (league)",
  "net points (common games)",
  "net points (division games)",
  "net points (all games)",
  "coin toss",
]);

export interface ScenarioTeam {
  franchiseId: string;
  name: string;
  wins: number;
  losses: number;
  ties: number;
  /** Division number, or null for a season without divisions. */
  division: number | null;
}

/** One unplayed regular-season game. */
export interface RemainingGame {
  a: string;
  b: string;
}

export interface ScenarioInput {
  teams: ScenarioTeam[];
  /** Completed regular-season games (pairRowsToGames output). */
  completed: TiebreakGame[];
  remaining: RemainingGame[];
  berths?: number;
  byes?: number;
}

/** One outcome's seeding: seed 1..berths, or null when out. */
interface OutcomeSeeds {
  seed: Map<string, number | null>;
  divisionWinner: Set<string>;
  /** Teams whose place in this outcome depends on future points. */
  pointsDependent: Set<string>;
}

export type ClinchKind =
  | "top-seed"
  | "locked-seed"
  | "division-and-bye"
  | "bye"
  | "division"
  | "berth"
  | "eliminated";

export interface ClinchStatus {
  kind: ClinchKind;
  /** Sentence-case chip text, e.g. "Locked 1st seed and bye". */
  label: string;
}

/** One sufficient set of results, e.g. [win] or [loss, "Foopus beats Vanilla Vick"]. */
export interface Condition {
  /** Each clause is one game result. */
  clauses: ConditionClause[];
}

export interface ConditionClause {
  /** True when this is the team's own game. */
  own: boolean;
  winnerId: string;
  loserId: string;
}

export interface TeamTarget {
  /** What the team is chasing: "the 1st seed", "a bye", "a playoff spot". */
  target: "top-seed" | "bye" | "berth";
  /** Minimal sets of results that guarantee it; empty when none exist. */
  conditions: Condition[];
  /** True when some outcome reaches it only on a points tiebreak. */
  pointsInPlay: boolean;
}

export interface TeamScenario {
  franchiseId: string;
  name: string;
  wins: number;
  losses: number;
  ties: number;
  /** The best and worst seed this team can still finish (null = out). */
  bestSeed: number | null;
  worstSeed: number | null;
  /** True when every outcome is decided by W/L alone for this team. */
  certain: boolean;
  clinch: ClinchStatus | null;
  /** What the team needs, final week only; empty otherwise or when settled. */
  targets: TeamTarget[];
  /** Results that would eliminate it, final week only. */
  eliminatedIf: Condition[];
}

export interface ScenarioResult {
  /** Number of outcomes enumerated (2^remaining games). */
  outcomes: number;
  remainingGames: number;
  teams: TeamScenario[];
}

// ---------------------------------------------------------------------------
// Seeding one outcome
// ---------------------------------------------------------------------------

function pctKey(t: { wins: number; losses: number; ties: number }): string {
  const g = t.wins + t.losses + t.ties;
  return (g > 0 ? (t.wins + t.ties / 2) / g : 0).toFixed(9);
}

/**
 * Teams whose position inside an ordered list was settled by a points step
 * (or a coin toss): every member of a record-tie group where any pick used
 * one. Restarts make finer attribution unsafe, so the whole group is marked.
 */
function markPointsGroups<T extends ScenarioTeam>(
  ordered: OrderedTeam<T>[],
  into: Set<string>,
  /** Only groups starting above this index matter (the cut line). */
  maxStart = Infinity
): void {
  let i = 0;
  while (i < ordered.length && i < maxStart) {
    const key = pctKey(ordered[i].team);
    let j = i;
    while (j < ordered.length && pctKey(ordered[j].team) === key) j++;
    const group = ordered.slice(i, j);
    if (group.length > 1 && group.some((o) => POINTS_STEPS.has(o.decidedBy))) {
      for (const o of group) into.add(o.team.franchiseId);
    }
    i = j;
  }
}

/**
 * The playoff seeds for one final set of records and games, by the league
 * rule (mirrors buildDivisionalField in lib/queries/divisions.ts). Falls back
 * to a straight top-N when the season has no divisions.
 */
export function seedOutcome(
  teams: ScenarioTeam[],
  games: TiebreakGame[],
  berths = SCENARIO_BERTHS
): OutcomeSeeds {
  const ctx = { games };
  const seed = new Map<string, number | null>(teams.map((t) => [t.franchiseId, null]));
  const divisionWinner = new Set<string>();
  const pointsDependent = new Set<string>();
  const hasDivisions = teams.length > 0 && teams.every((t) => t.division != null);

  if (!hasDivisions) {
    const ranked = resolveOrder(teams, ctx);
    markPointsGroups(ranked, pointsDependent, berths);
    ranked.slice(0, berths).forEach((o, i) => seed.set(o.team.franchiseId, i + 1));
    return { seed, divisionWinner, pointsDependent };
  }

  const byDivision = new Map<number, ScenarioTeam[]>();
  for (const t of teams) {
    const list = byDivision.get(t.division!) ?? [];
    list.push(t);
    byDivision.set(t.division!, list);
  }
  const winners: ScenarioTeam[] = [];
  const nonWinners: ScenarioTeam[] = [];
  for (const [, list] of [...byDivision.entries()].sort((a, b) => a[0] - b[0])) {
    const ranked = resolveOrder(list, ctx);
    // Only the division winner matters here; a points step deeper in the
    // division table does not change who takes the title.
    const top = ranked[0];
    const tied = ranked.filter((o) => pctKey(o.team) === pctKey(top.team));
    if (tied.length > 1 && tied.some((o) => POINTS_STEPS.has(o.decidedBy))) {
      for (const o of tied) pointsDependent.add(o.team.franchiseId);
    }
    winners.push(top.team);
    divisionWinner.add(top.team.franchiseId);
    nonWinners.push(...ranked.slice(1).map((o) => o.team));
  }
  const wildSlots = Math.max(0, berths - winners.length);
  const rankedWinners = resolveOrder(winners, ctx);
  const rankedRest = resolveOrder(nonWinners, ctx);
  markPointsGroups(rankedWinners, pointsDependent);
  // A record group that starts below the cut line is out whatever its order;
  // one that starts above it (including one straddling the cut) is marked
  // whole, its members below the cut included.
  markPointsGroups(rankedRest, pointsDependent, wildSlots);
  [...rankedWinners, ...rankedRest.slice(0, wildSlots)].forEach((o, i) =>
    seed.set(o.team.franchiseId, i + 1)
  );
  return { seed, divisionWinner, pointsDependent };
}

// ---------------------------------------------------------------------------
// Enumeration
// ---------------------------------------------------------------------------

/** Neutral points for an unplayed game: only W/L is real, see THE GUARANTEE. */
const FUTURE_WIN_POINTS = 120;
const FUTURE_LOSS_POINTS = 100;

function applyOutcome(
  input: ScenarioInput,
  mask: number
): { teams: ScenarioTeam[]; games: TiebreakGame[] } {
  const rec = new Map(input.teams.map((t) => [t.franchiseId, { ...t }]));
  const games = [...input.completed];
  input.remaining.forEach((g, i) => {
    const aWins = (mask >> i) & 1;
    const w = aWins ? g.a : g.b;
    const l = aWins ? g.b : g.a;
    const wt = rec.get(w);
    const lt = rec.get(l);
    if (wt) wt.wins++;
    if (lt) lt.losses++;
    games.push({
      teamA: g.a,
      teamB: g.b,
      pointsA: aWins ? FUTURE_WIN_POINTS : FUTURE_LOSS_POINTS,
      pointsB: aWins ? FUTURE_LOSS_POINTS : FUTURE_WIN_POINTS,
      winner: aWins ? "A" : "B",
    });
  });
  return { teams: [...rec.values()], games };
}

type Pred = (o: OutcomeSeeds, id: string) => boolean;

const isIn: Pred = (o, id) => o.seed.get(id) != null;
const isBye = (byes: number): Pred => (o, id) => {
  const s = o.seed.get(id);
  return s != null && s <= byes;
};
const isTop: Pred = (o, id) => o.seed.get(id) === 1;
const isOut: Pred = (o, id) => o.seed.get(id) == null;

/** True when `pred` holds and is certain (not points-dependent) in every outcome. */
function always(outcomes: OutcomeSeeds[], id: string, pred: Pred): boolean {
  return outcomes.every((o) => !o.pointsDependent.has(id) && pred(o, id));
}

function clinchFor(
  outcomes: OutcomeSeeds[],
  id: string,
  byes: number,
  hasDivisions: boolean
): ClinchStatus | null {
  if (outcomes.some((o) => o.pointsDependent.has(id))) return null;
  const seeds = new Set(outcomes.map((o) => o.seed.get(id) ?? null));
  if (seeds.size === 1) {
    const only = [...seeds][0];
    if (only === 1) return { kind: "top-seed", label: "Locked 1st seed and bye" };
    if (only != null && only <= byes) {
      return { kind: "locked-seed", label: `Locked ${ordinal(only)} seed and bye` };
    }
    if (only != null) return { kind: "locked-seed", label: `Locked ${ordinal(only)} seed` };
    return { kind: "eliminated", label: "Eliminated" };
  }
  const division = hasDivisions && outcomes.every((o) => o.divisionWinner.has(id));
  if (always(outcomes, id, isBye(byes))) {
    return division
      ? { kind: "division-and-bye", label: "Clinched division and bye" }
      : { kind: "bye", label: "Clinched a bye" };
  }
  if (division) return { kind: "division", label: "Clinched division" };
  if (always(outcomes, id, isIn)) return { kind: "berth", label: "Clinched playoff spot" };
  if (always(outcomes, id, isOut)) return { kind: "eliminated", label: "Eliminated" };
  return null;
}

/**
 * Minimal sets of game results that guarantee `pred` for team `id`: every
 * completion of the partial assignment satisfies it with certainty, and no
 * smaller kept set is contained in it. Own game first, then fewest clauses.
 */
function sufficientConditions(
  outcomes: OutcomeSeeds[],
  input: ScenarioInput,
  id: string,
  pred: Pred,
  limit = 6
): Condition[] {
  const n = input.remaining.length;
  const good = outcomes.map((o) => !o.pointsDependent.has(id) && pred(o, id));
  const kept: { fixed: number; value: number }[] = [];
  const ownIdx = input.remaining.findIndex((g) => g.a === id || g.b === id);

  for (let size = 1; size <= n; size++) {
    const found: { fixed: number; value: number }[] = [];
    for (let fixed = 1; fixed < 1 << n; fixed++) {
      if (popcount(fixed) !== size) continue;
      // Every value assignment over the fixed bits.
      for (let value = fixed; ; value = (value - 1) & fixed) {
        if (!kept.some((k) => (k.fixed & fixed) === k.fixed && (value & k.fixed) === k.value)) {
          let ok = true;
          for (let o = 0; o < 1 << n && ok; o++) {
            if ((o & fixed) === value && !good[o]) ok = false;
          }
          if (ok) found.push({ fixed, value });
        }
        if (value === 0) break;
      }
    }
    kept.push(...found);
    if (kept.length >= limit * 3) break;
  }

  const toCondition = (k: { fixed: number; value: number }): Condition => {
    const clauses: ConditionClause[] = [];
    for (let i = 0; i < n; i++) {
      if (!((k.fixed >> i) & 1)) continue;
      const g = input.remaining[i];
      const aWins = (k.value >> i) & 1;
      clauses.push({
        own: i === ownIdx,
        winnerId: aWins ? g.a : g.b,
        loserId: aWins ? g.b : g.a,
      });
    }
    clauses.sort((x, y) => Number(y.own) - Number(x.own));
    return { clauses };
  };

  return kept
    .map(toCondition)
    .sort(
      (x, y) =>
        x.clauses.length - y.clauses.length ||
        Number(y.clauses[0]?.own ?? false) - Number(x.clauses[0]?.own ?? false)
    )
    .slice(0, limit);
}

function popcount(x: number): number {
  let c = 0;
  while (x) {
    x &= x - 1;
    c++;
  }
  return c;
}

/**
 * Every team's playoff scenarios over the remaining games. Null when more
 * than MAX_SCENARIO_GAMES games remain (too early to enumerate) or there are
 * no teams. With zero games remaining it still returns the final seeds.
 */
export function computePlayoffScenarios(input: ScenarioInput): ScenarioResult | null {
  const n = input.remaining.length;
  if (input.teams.length === 0 || n > MAX_SCENARIO_GAMES) return null;
  const berths = input.berths ?? SCENARIO_BERTHS;
  const byes = input.byes ?? SCENARIO_BYES;
  const hasDivisions = input.teams.every((t) => t.division != null);

  const outcomes: OutcomeSeeds[] = [];
  for (let mask = 0; mask < 1 << n; mask++) {
    const { teams, games } = applyOutcome(input, mask);
    outcomes.push(seedOutcome(teams, games, berths));
  }

  const buildConditions = n > 0 && n <= MAX_CONDITION_GAMES;

  const teams: TeamScenario[] = input.teams.map((t) => {
    const id = t.franchiseId;
    const seeds = outcomes.map((o) => o.seed.get(id) ?? null);
    const inSeeds = seeds.filter((s): s is number => s != null);
    const certain = !outcomes.some((o) => o.pointsDependent.has(id));
    const clinch = clinchFor(outcomes, id, byes, hasDivisions);

    const targets: TeamTarget[] = [];
    let eliminatedIf: Condition[] = [];
    if (buildConditions && clinch?.kind !== "top-seed" && clinch?.kind !== "locked-seed" && clinch?.kind !== "eliminated") {
      const chase: { target: TeamTarget["target"]; pred: Pred }[] = [];
      if (seeds.includes(1)) chase.push({ target: "top-seed", pred: isTop });
      if (inSeeds.some((s) => s <= byes) && clinch?.kind !== "bye" && clinch?.kind !== "division-and-bye") {
        chase.push({ target: "bye", pred: isBye(byes) });
      }
      if (seeds.includes(null) && inSeeds.length > 0) chase.push({ target: "berth", pred: isIn });
      for (const c of chase) {
        targets.push({
          target: c.target,
          conditions: sufficientConditions(outcomes, input, id, c.pred),
          pointsInPlay: outcomes.some((o) => o.pointsDependent.has(id) && c.pred(o, id)),
        });
      }
      if (seeds.includes(null) && inSeeds.length > 0) {
        eliminatedIf = sufficientConditions(outcomes, input, id, isOut);
      }
    }

    return {
      franchiseId: id,
      name: t.name,
      wins: t.wins,
      losses: t.losses,
      ties: t.ties,
      bestSeed: inSeeds.length > 0 ? Math.min(...inSeeds) : null,
      worstSeed: seeds.includes(null) ? null : Math.max(...inSeeds),
      certain,
      clinch,
      targets,
      eliminatedIf,
    };
  });

  return { outcomes: outcomes.length, remainingGames: n, teams };
}

// ---------------------------------------------------------------------------
// Copy
// ---------------------------------------------------------------------------

/**
 * The ways a team gets somewhere, as lines a reader can parse: each line is
 * one alternative (the lines are OR), and inside a line "and" is AND.
 * Conditions are grouped by the team's own result so the copy reads
 * "Win", "Loss and (Foopus beats Vanilla Vick or Taking Boutte beats
 * McCarthyism)" instead of one "Lose and ..." line per combination (Blake,
 * 2026-12-08). When a win alone is enough, a condition that does not mention
 * the team's own game only matters after a loss, so it joins the loss line
 * (and the reverse for a loss alone, as in elimination lines).
 */
export function scenarioPaths(
  conditions: readonly Condition[],
  teamId: string,
  nameOf: (id: string) => string
): string[] {
  const clauseText = (cl: ConditionClause) => `${nameOf(cl.winnerId)} beats ${nameOf(cl.loserId)}`;
  const groups: Record<"win" | "loss" | "either", string[][]> = { win: [], loss: [], either: [] };
  for (const c of conditions) {
    const own = c.clauses.find((cl) => cl.own);
    const rest = c.clauses.filter((cl) => !cl.own).map(clauseText);
    const key = !own ? "either" : own.winnerId === teamId ? "win" : "loss";
    groups[key].push(rest);
  }
  const winAlone = groups.win.some((r) => r.length === 0);
  const lossAlone = groups.loss.some((r) => r.length === 0);
  if (winAlone && !lossAlone) {
    groups.loss.push(...groups.either);
    groups.either = [];
  } else if (lossAlone && !winAlone) {
    groups.win.push(...groups.either);
    groups.either = [];
  }

  const alternatives = (rests: string[][]): string => {
    const parts = rests.map((r) => (r.length > 1 ? `both ${r.join(" and ")}` : r[0]));
    return parts.length === 1 ? parts[0] : `(${parts.join(" or ")})`;
  };
  const line = (lead: string, rests: string[][]): string | null => {
    if (rests.length === 0) return null;
    if (rests.some((r) => r.length === 0)) return lead;
    return `${lead} and ${alternatives(rests.filter((r) => r.length > 0))}`;
  };

  const out: string[] = [];
  const win = line("Win", groups.win);
  const loss = line("Loss", groups.loss);
  // The single-result line leads ("Loss" first in an elimination list).
  const ordered = lossAlone && !winAlone ? [loss, win] : [win, loss];
  for (const l of ordered) if (l) out.push(l);
  if (groups.either.length > 0) {
    const parts = groups.either.map((r) => (r.length > 1 ? `both ${r.join(" and ")}` : r[0]));
    out.push(`Win or lose, if ${parts.join(" or ")}`);
  }
  return out;
}

/** "the 1st seed" / "a bye" / "a playoff spot". */
export function targetText(t: TeamTarget["target"]): string {
  return t === "top-seed" ? "the 1st seed" : t === "bye" ? "a first-round bye" : "a playoff spot";
}
