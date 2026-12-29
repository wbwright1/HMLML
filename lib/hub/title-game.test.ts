import { describe, expect, it } from "vitest";
import {
  gameDayLabel,
  phaseCounts,
  posterRows,
  projectedTotal,
  ruledOutStatus,
  shouldPoll,
  starterPhase,
  starterValue,
  tapeRows,
  titleGameCopy,
  titleState,
  type TitleStarter,
} from "@/lib/hub/title-game";

const s = (id: string, slot: string, projected: number | null, o: Partial<TitleStarter> = {}): TitleStarter => ({
  playerId: id, name: id, shortName: id, position: slot, slot, projected, points: 0, phase: "yet", gameDate: "2027-01-03",
  seasonPoints: (projected ?? 0) * 10, ruledOut: null, ...o,
});
const LINEUP = [
  s("qb", "QB", 25), s("rb1", "RB", 28), s("rb2", "RB", 10), s("wr1", "WR", 16), s("wr2", "WR", 15),
  s("wr3", "WR", 14), s("te", "TE", 13), s("fx1", "FLEX", 12), s("fx2", "FLEX", 11), s("sf", "SUPER_FLEX", 9),
];
const ids = (rows: TitleStarter[][]) => rows.map((r) => r.map((p) => p.playerId));

describe("posterRows", () => {
  it("puts the season's best front and center, with everyone in exactly one row", () => {
    expect(ids(posterRows(LINEUP))).toEqual([
      ["fx2", "rb2", "sf"],
      ["wr2", "wr3", "te", "fx1"],
      ["qb", "rb1", "wr1"],
    ]);
  });
  it("ranks by the season, not this week's projection", () => {
    const hot = LINEUP.map((p) => (p.playerId === "sf" ? { ...p, projected: 99 } : p));
    expect(ids(posterRows(hot))[2]).toEqual(["qb", "rb1", "wr1"]);
  });
  it("does not reshuffle when points come in", () => {
    const live = LINEUP.map((p) => (p.playerId === "sf" ? { ...p, phase: "playing" as const, points: 60 } : p));
    expect(ids(posterRows(live))).toEqual(ids(posterRows(LINEUP)));
  });
  it("copes with a short lineup", () => {
    expect(ids(posterRows([s("x", "QB", 1)]))).toEqual([["x"]]);
    expect(posterRows([])).toEqual([]);
  });
});

describe("tapeRows", () => {
  it("runs in lineup order, best projection first within a slot", () => {
    const rows = tapeRows([...LINEUP].reverse(), LINEUP);
    expect(rows.map((r) => r.slot)).toEqual(["QB", "RB", "RB", "WR", "WR", "WR", "TE", "FLEX", "FLEX", "SUPER_FLEX"]);
    expect(rows[1].a?.playerId).toBe("rb1");
  });
  it("keeps the slots aligned when one side left a spot empty", () => {
    const rows = tapeRows(LINEUP.filter((p) => p.playerId !== "rb2"), LINEUP);
    expect(rows[2]).toMatchObject({ slot: "RB", a: null, b: { playerId: "rb2" } });
    expect(rows[6].a?.playerId).toBe("te");
  });
});

describe("values", () => {
  it("counts a ruled-out starter as nothing until he somehow plays", () => {
    const out = s("evans", "FLEX", 15.9, { ruledOut: "Out" });
    expect(starterValue(out)).toBe(0);
    expect(projectedTotal([out, s("qb", "QB", 22)])).toBe(22);
    expect(starterValue({ ...out, phase: "playing", points: 4 })).toBe(4);
  });
  it("only treats statuses that mean no game as out", () => {
    expect(ruledOutStatus("Out")).toBe("Out");
    expect(ruledOutStatus("Questionable")).toBeNull();
    expect(ruledOutStatus(null)).toBeNull();
  });
});

describe("titleGameCopy", () => {
  const t = (name: string, titles: number[] = [], finalsLost: number[] = []) => ({ name, record: "9-5", titles, finalsLost });
  it("matches the headline to how many finalists have a title", () => {
    expect(titleGameCopy(t("A"), t("B", [], [2022]))).toEqual({
      headline: "Another year, another new champion",
      body: "A (9-5) has never played in a final. B (9-5) lost the 2022 final.",
    });
    expect(titleGameCopy(t("A", [2021, 2023]), t("B")).headline).toBe("A champion against a team that has never won it");
    expect(titleGameCopy(t("A", [2021, 2023]), t("B")).body).toContain("won it in 2021 and 2023.");
    expect(titleGameCopy(t("A", [2021]), t("B", [2022])).headline).toBe("Two champions, one trophy");
  });
});

describe("live phases", () => {
  const yet = s("y", "QB", 20);
  const on = s("p", "RB", 10, { phase: "playing", points: 3 });
  const done = s("d", "WR", 10, { phase: "done" });
  it("reads the phase from his NFL game, trusting points over a lagging schedule", () => {
    expect(starterPhase("pre_game", 0)).toBe("yet");
    expect(starterPhase("in_game", 0)).toBe("playing");
    expect(starterPhase("complete", 0)).toBe("done");
    expect(starterPhase("canceled", 0)).toBe("done");
    expect(starterPhase("pre_game", 6)).toBe("playing");
    expect(starterPhase(null, 0)).toBe("yet");
  });
  it("does not count a ruled-out starter as still to play", () => {
    expect(phaseCounts([yet, on, done, { ...yet, ruledOut: "Out" }])).toEqual({ playing: 1, toPlay: 1, done: 2 });
  });
  it("goes live with the players and never calls the final itself", () => {
    expect(titleState("upcoming", [yet, on])).toBe("live");
    expect(titleState("live", [yet, done])).toBe("scored");
    expect(titleState("live", [yet])).toBe("upcoming");
    expect(titleState("scored", [done])).toBe("scored");
    expect(titleState("final", [on])).toBe("final");
    expect(titleState("scored", [])).toBe("scored");
  });
  it("polls on game day and past midnight, and rests between game days", () => {
    expect(shouldPoll([yet], "2027-01-02")).toBe(false);
    expect(shouldPoll([yet], "2027-01-03")).toBe(true);
    expect(shouldPoll([on], "2027-01-04")).toBe(true);
    expect(shouldPoll([done], "2027-01-04")).toBe(false);
  });
  it("names the day he plays", () => {
    expect(gameDayLabel("2027-01-03")).toBe("Sun");
    expect(gameDayLabel("2026-12-31")).toBe("Thu");
    expect(gameDayLabel(null)).toBeNull();
  });
});
