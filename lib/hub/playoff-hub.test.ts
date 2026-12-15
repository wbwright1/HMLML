import { describe, expect, it } from "vitest";
import {
  isFantasyPlayoffWeek,
  playoffDraftOrder,
  projectWinnersFinish,
  type HubBracketMatch,
} from "@/lib/hub/playoff-hub";
import type { DraftOrderTeam } from "@/lib/rookie-draft-order";

// The 2026 shape after the commish's re-seed: seeds 1-6 are rosters
// 4, 11, 1, 12, 9, 10. Round 1 is 4v5 (12 v 9) and 3v6 (10 v 1).
const SEED: Record<number, number> = { 4: 1, 11: 2, 1: 3, 12: 4, 9: 5, 10: 6 };
const seedOf = (r: number) => SEED[r] ?? 99;
const fid = new Map(Array.from({ length: 12 }, (_, i) => [i + 1, `f${i + 1}`]));

function bracket(overrides: Partial<Record<number, Partial<HubBracketMatch>>> = {}): HubBracketMatch[] {
  const base: HubBracketMatch[] = [
    { round: 1, matchNumber: 1, placement: null, team1RosterId: 12, team2RosterId: 9, advancingRosterId: null, eliminatedRosterId: null },
    { round: 1, matchNumber: 2, placement: null, team1RosterId: 10, team2RosterId: 1, advancingRosterId: null, eliminatedRosterId: null },
    { round: 2, matchNumber: 3, placement: null, team1RosterId: 4, team2RosterId: null, advancingRosterId: null, eliminatedRosterId: null },
    { round: 2, matchNumber: 4, placement: null, team1RosterId: 11, team2RosterId: null, advancingRosterId: null, eliminatedRosterId: null },
    { round: 2, matchNumber: 5, placement: 5, team1RosterId: null, team2RosterId: null, advancingRosterId: null, eliminatedRosterId: null },
    { round: 3, matchNumber: 6, placement: 1, team1RosterId: null, team2RosterId: null, advancingRosterId: null, eliminatedRosterId: null },
    { round: 3, matchNumber: 7, placement: 3, team1RosterId: null, team2RosterId: null, advancingRosterId: null, eliminatedRosterId: null },
  ];
  return base.map((m) => ({ ...m, ...(overrides[m.matchNumber] ?? {}) }));
}

const TEAMS: DraftOrderTeam[] = [
  // Non-playoff teams (rosters 2,3,5,6,7,8) with distinct Max PF.
  { franchiseId: "f6", wins: 4, losses: 10, ties: 0, maxPointsFor: 1809.68 },
  { franchiseId: "f5", wins: 4, losses: 10, ties: 0, maxPointsFor: 1824.18 },
  { franchiseId: "f2", wins: 4, losses: 10, ties: 0, maxPointsFor: 1853.84 },
  { franchiseId: "f3", wins: 4, losses: 10, ties: 0, maxPointsFor: 1980.3 },
  { franchiseId: "f7", wins: 5, losses: 9, ties: 0, maxPointsFor: 2012.16 },
  { franchiseId: "f8", wins: 6, losses: 8, ties: 0, maxPointsFor: 2039.76 },
  // Field.
  { franchiseId: "f4", wins: 13, losses: 1, ties: 0, maxPointsFor: 2883.74 },
  { franchiseId: "f11", wins: 11, losses: 3, ties: 0, maxPointsFor: 2523.2 },
  { franchiseId: "f1", wins: 11, losses: 3, ties: 0, maxPointsFor: 2640.04 },
  { franchiseId: "f12", wins: 8, losses: 6, ties: 0, maxPointsFor: 2345.9 },
  { franchiseId: "f9", wins: 7, losses: 7, ties: 0, maxPointsFor: 1874.68 },
  { franchiseId: "f10", wins: 7, losses: 7, ties: 0, maxPointsFor: 2015.44 },
];

describe("isFantasyPlayoffWeek", () => {
  it("is true from the playoff start week on", () => {
    expect(isFantasyPlayoffWeek(14, 15)).toBe(false);
    expect(isFantasyPlayoffWeek(15, 15)).toBe(true);
    expect(isFantasyPlayoffWeek(17, 15)).toBe(true);
    expect(isFantasyPlayoffWeek(15, null)).toBe(false);
  });
});

describe("projectWinnersFinish", () => {
  it("plays every open game chalk before round 1 is decided", () => {
    const p = projectWinnersFinish(bracket(), seedOf, fid)!;
    expect(p.finish.fifthSixth).toEqual(["f9", "f10"]);
    expect(p.finish.champion).toBe("f4");
    expect(p.finish.runnerUp).toBe("f11");
    expect(p.finish.third).toBe("f1");
    expect(p.finish.fourth).toBe("f12");
    expect(p.locked).toEqual({
      fifthSixth: false,
      fourth: false,
      third: false,
      runnerUp: false,
      champion: false,
    });
  });

  it("honors a recorded upset and reseeds the open semifinal slots", () => {
    // 6 seed (roster 10) beats 3 seed (roster 1); 4 beats 5.
    const p = projectWinnersFinish(
      bracket({
        1: { advancingRosterId: 12, eliminatedRosterId: 9 },
        2: { advancingRosterId: 10, eliminatedRosterId: 1 },
      }),
      seedOf,
      fid,
    )!;
    expect(p.finish.fifthSixth).toEqual(["f9", "f1"]);
    expect(p.locked.fifthSixth).toBe(true);
    // Reseeded: 1 meets the 6 seed, 2 meets the 4 seed; chalk from there.
    expect(p.finish.champion).toBe("f4");
    expect(p.finish.runnerUp).toBe("f11");
    expect(p.finish.third).toBe("f12");
    expect(p.finish.fourth).toBe("f10");
  });

  it("uses the semifinal pairings Sleeper has filled in", () => {
    const p = projectWinnersFinish(
      bracket({
        1: { advancingRosterId: 12, eliminatedRosterId: 9 },
        2: { advancingRosterId: 1, eliminatedRosterId: 10 },
        3: { team2RosterId: 1 },
        4: { team2RosterId: 12 },
      }),
      seedOf,
      fid,
    )!;
    expect(p.finish.third).toBe("f1");
    expect(p.finish.fourth).toBe("f12");
  });

  it("locks the finish once the final and 3rd place game are recorded", () => {
    const p = projectWinnersFinish(
      bracket({
        1: { advancingRosterId: 9, eliminatedRosterId: 12 },
        2: { advancingRosterId: 1, eliminatedRosterId: 10 },
        3: { team2RosterId: 9, advancingRosterId: 9, eliminatedRosterId: 4 },
        4: { team2RosterId: 1, advancingRosterId: 11, eliminatedRosterId: 1 },
        6: { team1RosterId: 9, team2RosterId: 11, advancingRosterId: 9, eliminatedRosterId: 11 },
        7: { team1RosterId: 4, team2RosterId: 1, advancingRosterId: 1, eliminatedRosterId: 4 },
      }),
      seedOf,
      fid,
    )!;
    expect(p.finish.champion).toBe("f9");
    expect(p.finish.runnerUp).toBe("f11");
    expect(p.finish.third).toBe("f1");
    expect(p.finish.fourth).toBe("f4");
    expect(Object.values(p.locked).every(Boolean)).toBe(true);
  });

  it("returns null for an empty bracket", () => {
    expect(projectWinnersFinish([], seedOf, fid)).toBeNull();
  });
});

describe("playoffDraftOrder", () => {
  it("locks picks 1-6 by Max PF and projects 7-12 from the bracket", () => {
    const p = projectWinnersFinish(bracket(), seedOf, fid)!;
    const slots = playoffDraftOrder(TEAMS, p);
    expect(slots.map((s) => s.franchiseId)).toEqual([
      "f6", "f5", "f2", "f3", "f7", "f8", // Toilet Bowl teams, lowest Max PF first
      "f9", "f10", // Wild Card losers, lowest Max PF first
      "f12", "f1", "f11", "f4", // 4th, 3rd, runner-up, champion
    ]);
    expect(slots.slice(0, 6).every((s) => s.status === "locked")).toBe(true);
    expect(slots.slice(6).every((s) => s.status === "projected")).toBe(true);
  });

  it("locks picks 7-8 once round 1 is recorded", () => {
    const p = projectWinnersFinish(
      bracket({
        1: { advancingRosterId: 12, eliminatedRosterId: 9 },
        2: { advancingRosterId: 1, eliminatedRosterId: 10 },
      }),
      seedOf,
      fid,
    )!;
    const slots = playoffDraftOrder(TEAMS, p);
    expect(slots[6].status).toBe("locked");
    expect(slots[7].status).toBe("locked");
    expect(slots[8].status).toBe("projected");
  });
});
