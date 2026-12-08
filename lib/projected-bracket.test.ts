import { describe, it, expect } from "vitest";
import { buildProjectedBracket, type ProjectedSeedTeam } from "./projected-bracket";
import { buildBracketStage } from "./playoff-bracket-layout";

function seed(n: number): ProjectedSeedTeam {
  return {
    rosterId: n,
    franchiseId: `f${n}`,
    franchiseName: `Seed ${n}`,
    franchiseSlug: `seed-${n}`,
    franchiseAbbreviation: null,
    franchiseBrandingColor: null,
    avatarUrl: null,
  };
}

describe("buildProjectedBracket", () => {
  const seeds = [1, 2, 3, 4, 5, 6].map(seed);

  it("pairs 3 v 6 and 4 v 5, with 1 and 2 on byes against the right winners", () => {
    const rounds = buildProjectedBracket(seeds, 15, 12);
    expect(rounds.map((r) => r.label)).toEqual(["Wild Card Round", "Semifinals", "Championship"]);
    expect(rounds.map((r) => r.week)).toEqual([15, 16, 17]);
    const [m1, m2] = rounds[0].matches;
    expect([m1.team1?.rosterId, m1.team2?.rosterId]).toEqual([3, 6]);
    expect([m2.team1?.rosterId, m2.team2?.rosterId]).toEqual([4, 5]);
    const [m3, m4] = rounds[1].matches;
    expect([m3.team1?.rosterId, m3.team2FromMatch]).toEqual([1, 2]);
    expect([m4.team1?.rosterId, m4.team2FromMatch]).toEqual([2, 1]);
    expect(rounds[2].matches[0].placement).toBe(1);
  });

  it("lays out with exactly two byes and a final", () => {
    const stage = buildBracketStage(buildProjectedBracket(seeds, 15, 12));
    const byes = stage.cells.filter((c) => c.kind === "bye").map((c) => c.byeTeam?.rosterId);
    expect(byes.sort()).toEqual([1, 2]);
    expect(stage.cells.some((c) => c.isFinal)).toBe(true);
  });

  it("projects nothing for a field that is not six teams", () => {
    expect(buildProjectedBracket(seeds.slice(0, 4), 15, 12)).toEqual([]);
  });
});
