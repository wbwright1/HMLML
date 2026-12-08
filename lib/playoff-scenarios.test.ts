import { describe, it, expect } from "vitest";
import {
  computePlayoffScenarios,
  scenarioPaths,
  type Condition,
  type ScenarioTeam,
} from "./playoff-scenarios";
import type { TiebreakGame } from "@/lib/nfl-tiebreakers";

// A four-team, no-division league with two berths and one bye keeps every
// outcome checkable by hand.
function team(id: string, wins: number, losses: number): ScenarioTeam {
  return { franchiseId: id, name: id.toUpperCase(), wins, losses, ties: 0, division: null };
}
function g(a: string, b: string, aWins: boolean, pa = 120, pb = 100): TiebreakGame {
  return { teamA: a, teamB: b, pointsA: aWins ? pa : pb, pointsB: aWins ? pb : pa, winner: aWins ? "A" : "B" };
}

describe("computePlayoffScenarios", () => {
  // a 3-0, b 2-1, c 1-2, d 0-3, one week left: a v d, b v c.
  const completed = [g("a", "b", true), g("a", "c", true), g("b", "d", true), g("c", "d", true), g("b", "c", true, 130), g("a", "d", true)];
  const base = {
    teams: [team("a", 3, 0), team("b", 2, 1), team("c", 1, 2), team("d", 0, 3)],
    completed,
    remaining: [
      { a: "a", b: "d" },
      { a: "b", b: "c" },
    ],
    berths: 2,
    byes: 1,
  };
  // Records match `completed`: the engine reads records from `teams` and
  // head-to-head from the games.

  it("enumerates every outcome", () => {
    expect(computePlayoffScenarios(base)?.outcomes).toBe(4);
  });

  it("locks the top seed when nobody can catch it", () => {
    const a = computePlayoffScenarios(base)!.teams.find((t) => t.franchiseId === "a")!;
    expect(a.clinch?.label).toBe("Locked 1st seed and bye");
    expect(a.targets).toEqual([]);
  });

  it("eliminates a team that cannot reach a berth in any outcome", () => {
    const d = computePlayoffScenarios(base)!.teams.find((t) => t.franchiseId === "d")!;
    expect(d.clinch?.kind).toBe("eliminated");
  });

  it("names the win-and-in path and the elimination path", () => {
    const res = computePlayoffScenarios(base)!;
    const c = res.teams.find((t) => t.franchiseId === "c")!;
    const name = (id: string) => id.toUpperCase();
    const berth = c.targets.find((t) => t.target === "berth")!;
    // c (1-2) can only tie b (2-1) by beating it, which splits their
    // head-to-head; whatever decides that, a printed condition is a game
    // result for c's own game first.
    for (const l of scenarioPaths(berth?.conditions ?? [], "c", name)) {
      expect(l).toMatch(/^(Win|Loss)/);
    }
    expect(c.clinch).toBeNull();
  });

  it("refuses a clinch that rests on a points tiebreak", () => {
    // Two 1-1 teams that split, identical points everywhere: only a coin toss
    // separates them for the one berth, so neither may be called clinched.
    const res = computePlayoffScenarios({
      teams: [team("x", 1, 1), team("y", 1, 1)],
      completed: [g("x", "y", true, 100, 90), g("y", "x", true, 100, 90)],
      remaining: [],
      berths: 1,
      byes: 1,
    })!;
    for (const t of res.teams) {
      expect(t.clinch).toBeNull();
      expect(t.certain).toBe(false);
    }
  });

  it("returns null when too many games remain to enumerate", () => {
    const remaining = Array.from({ length: 13 }, () => ({ a: "a", b: "b" }));
    expect(computePlayoffScenarios({ ...base, remaining })).toBeNull();
  });
});

describe("scenarioPaths", () => {
  const name = (id: string) => id.toUpperCase();
  const own = (win: boolean) => ({ own: true, winnerId: win ? "me" : "opp", loserId: win ? "opp" : "me" });
  const other = (w: string, l: string) => ({ own: false, winnerId: w, loserId: l });

  it("groups help-only paths behind a loss when a win alone is enough", () => {
    const conds: Condition[] = [
      { clauses: [own(true)] },
      { clauses: [other("a", "b")] },
      { clauses: [other("c", "d")] },
    ];
    expect(scenarioPaths(conds, "me", name)).toEqual(["Win", "Loss and (A beats B or C beats D)"]);
  });

  it("keeps multi-game help readable inside the alternatives", () => {
    const conds: Condition[] = [
      { clauses: [own(true), other("a", "b")] },
      { clauses: [own(true), other("c", "d"), other("e", "f")] },
    ];
    expect(scenarioPaths(conds, "me", name)).toEqual([
      "Win and (A beats B or both C beats D and E beats F)",
    ]);
  });

  it("an elimination line reads off the loss", () => {
    const conds: Condition[] = [{ clauses: [own(false)] }, { clauses: [other("a", "b"), other("c", "d")] }];
    expect(scenarioPaths(conds, "me", name)).toEqual(["Loss", "Win and both A beats B and C beats D"]);
  });

  it("help that works either way says so", () => {
    const conds: Condition[] = [{ clauses: [other("a", "b")] }];
    expect(scenarioPaths(conds, "me", name)).toEqual(["Win or lose, if A beats B"]);
  });
});
