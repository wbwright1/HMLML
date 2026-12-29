import { describe, expect, it } from "vitest";
import {
  bracketResults,
  buildStorylines,
  gamesThisWeek,
  nextStep,
  type LiteMatch,
  type StoryFacts,
} from "@/lib/hub/playoff-hub";

const t = (rosterId: number, points: number | null = null, advanced = false) => ({ rosterId, points, advanced });

// 2026's winners bracket: m1 12 v 9, m2 10 v 1 (week 15); byes 4 and 11.
function winners(stage: 15 | 16 | 17): LiteMatch[] {
  const r1 = stage > 15;
  const r2 = stage > 16;
  return [
    { round: 1, matchNumber: 1, placement: null, week: 15, team1: t(12, r1 ? 120 : null, r1), team2: t(9, r1 ? 100 : null) },
    { round: 1, matchNumber: 2, placement: null, week: 15, team1: t(10, r1 ? 130 : null, r1), team2: t(1, r1 ? 90 : null) },
    { round: 2, matchNumber: 3, placement: null, week: 16, team1: t(4, r2 ? 140 : null, r2), team2: r1 ? t(12, r2 ? 110 : null) : null },
    { round: 2, matchNumber: 4, placement: null, week: 16, team1: t(11, r2 ? 100 : null), team2: r1 ? t(10, r2 ? 150 : null, r2) : null },
    { round: 2, matchNumber: 5, placement: 5, week: 16, team1: r1 ? t(9) : null, team2: r1 ? t(1) : null },
    { round: 3, matchNumber: 6, placement: 1, week: 17, team1: r2 ? t(4) : null, team2: r2 ? t(10) : null },
    { round: 3, matchNumber: 7, placement: 3, week: 17, team1: r2 ? t(12) : null, team2: r2 ? t(11) : null },
  ];
}

describe("gamesThisWeek", () => {
  it("week 15: the two Wild Card games", () => {
    expect(gamesThisWeek(winners(15), 15, "winners").map((m) => m.matchNumber)).toEqual([1, 2]);
  });
  it("week 16: the semifinals, not the 5th place game", () => {
    expect(gamesThisWeek(winners(16), 16, "winners").map((m) => m.matchNumber)).toEqual([3, 4]);
  });
  it("week 17: the final first, then the 3rd place game", () => {
    expect(gamesThisWeek(winners(17), 17, "winners").map((m) => m.matchNumber)).toEqual([6, 7]);
  });
  it("Toilet Bowl keeps advancement games and its final only", () => {
    const losers: LiteMatch[] = [
      { round: 2, matchNumber: 3, placement: null, week: 16, team1: t(5), team2: t(3) },
      { round: 2, matchNumber: 5, placement: 5, week: 16, team1: t(7), team2: t(2) },
      { round: 3, matchNumber: 6, placement: 1, week: 17, team1: t(5), team2: t(6) },
      { round: 3, matchNumber: 7, placement: 3, week: 17, team1: t(3), team2: t(8) },
    ];
    expect(gamesThisWeek(losers, 16, "losers").map((m) => m.matchNumber)).toEqual([3]);
    expect(gamesThisWeek(losers, 17, "losers").map((m) => m.matchNumber)).toEqual([6]);
  });
});

describe("nextStep", () => {
  it("a Wild Card winner meets the bye team in the game it feeds", () => {
    const w = winners(15);
    expect(nextStep(w, w[0])).toEqual({ nextIsFinal: false, nextOpponentRosterId: 4 });
    expect(nextStep(w, w[1])).toEqual({ nextIsFinal: false, nextOpponentRosterId: 11 });
  });
  it("a semifinal leads to the final", () => {
    const w = winners(16);
    expect(nextStep(w, w[2])).toEqual({ nextIsFinal: true, nextOpponentRosterId: null });
  });
});

describe("bracketResults", () => {
  it("returns last week's bracket games, higher score winning", () => {
    expect(bracketResults(winners(16), 15)).toEqual([
      { winnerRosterId: 12, loserRosterId: 9, winnerScore: 120, loserScore: 100, margin: 20 },
      { winnerRosterId: 10, loserRosterId: 1, winnerScore: 130, loserScore: 90, margin: 40 },
    ]);
  });
  it("skips unplayed games", () => {
    expect(bracketResults(winners(15), 15)).toEqual([]);
  });
});

function facts(over: Partial<StoryFacts> = {}): StoryFacts {
  return {
    bracketType: "winners",
    placement: null,
    nextIsFinal: false,
    a: { franchiseId: "a", name: "Alpha", seed: 4, divisionName: "Division 1" },
    b: { franchiseId: "b", name: "Bravo", seed: 5, divisionName: "Division 2" },
    namedRivalry: null,
    seasonSeries: { aWins: 0, bWins: 0 },
    allTime: { wins: 2, losses: 3, ties: 0 },
    lastBracketMeeting: null,
    titles: new Map(),
    runnerUps: new Map(),
    pastPlayoffTeams: new Set(["a", "b"]),
    firstBracketYear: 2021,
    seasonYear: 2026,
    nextOpponent: "McCarthyism",
    bowlName: "HMLML Bowl VI",
    ...over,
  };
}

describe("buildStorylines", () => {
  it("keeps a title-race tagline off the 3rd place game and never doubles the full stop", () => {
    const namedRivalry = { name: "The Handoff", tagline: "One of them wins the title. The other one is next." };
    const lastBracketMeeting = { seasonYear: 2024, bracketType: "winners" as const, winnerId: facts().a.franchiseId };
    const [third] = buildStorylines([facts({ namedRivalry, lastBracketMeeting, placement: 3 })]);
    expect(third.title).toBe("The Handoff");
    expect(third.why).toBe(`${facts().a.name} won their 2024 playoff meeting`);
    expect(buildStorylines([facts({ namedRivalry, lastBracketMeeting: null, placement: 3 })])[0].why).toBeNull();
    const [final] = buildStorylines([facts({ namedRivalry, placement: 1 })]);
    expect(final.why).toBe("One of them wins the title. The other one is next");
  });
  it("a named rivalry wins the title", () => {
    const [s] = buildStorylines([facts({ namedRivalry: { name: "The Plunger Bowl", tagline: null }, seasonSeries: { aWins: 1, bWins: 1 } })]);
    expect(s.title).toBe("The Plunger Bowl");
  });
  it("meta carries the seeds and what the winner gets", () => {
    const [s] = buildStorylines([facts()]);
    expect(s.meta).toBe("No. 4 vs No. 5 · Winner gets McCarthyism");
  });
  it("a split season series is The Rubber Match", () => {
    expect(buildStorylines([facts({ seasonSeries: { aWins: 1, bWins: 1 } })])[0].title).toBe("The Rubber Match");
  });
  it("a past bracket meeting is payback, credited to the game's winner", () => {
    const [s] = buildStorylines([
      facts({ lastBracketMeeting: { seasonYear: 2024, bracketType: "losers", winnerId: "b" } }),
    ]);
    expect(s.title).toBe("Payback for 2024");
    expect(s.why).toBe("Bravo won their 2024 Toilet Bowl meeting");
  });
  it("a first playoff trip", () => {
    const [s] = buildStorylines([facts({ pastPlayoffTeams: new Set(["a"]) })]);
    expect(s.key).toBe("debut");
    expect(s.why).toContain("Bravo");
  });
  it("Toilet Bowl: last year's runner-up, then a former champion", () => {
    const tb = { bracketType: "losers" as const, nextOpponent: "Foopus" };
    const [ru, champ] = buildStorylines([
      facts({ ...tb, runnerUps: new Map([["a", [2025]]]) }),
      facts({ ...tb, titles: new Map([["b", [2021]]]) }),
    ]);
    expect(ru.title).toBe("Runner-Up to Rock Bottom");
    expect(ru.meta).toBe("Loser gets Foopus");
    expect(champ.title).toBe("Fallen Royalty");
  });
  it("never repeats a title in one week", () => {
    const split = facts({ seasonSeries: { aWins: 1, bWins: 1 }, divisionName: undefined } as Partial<StoryFacts>);
    const [one, two] = buildStorylines([split, split]);
    expect(one.title).toBe("The Rubber Match");
    expect(two.title).not.toBe("The Rubber Match");
  });
  it("falls back to the seeds", () => {
    const [s] = buildStorylines([facts()]);
    expect(s).toMatchObject({ key: "fallback", title: "No. 4 vs No. 5" });
  });
  it("semifinal stakes name the bowl; the final is for it", () => {
    expect(buildStorylines([facts({ nextIsFinal: true })])[0].meta).toBe("No. 4 vs No. 5 · Winner plays for HMLML Bowl VI");
    expect(buildStorylines([facts({ placement: 1 })])[0].meta).toBe("No. 4 vs No. 5 · For HMLML Bowl VI");
  });
});
