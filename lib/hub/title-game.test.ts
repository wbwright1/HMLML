import { describe, expect, it } from "vitest";
import {
  posterRows,
  projectedTotal,
  ruledOutStatus,
  starterValue,
  tapeRows,
  titleGameCopy,
  type TitleStarter,
} from "@/lib/hub/title-game";

const s = (id: string, slot: string, projected: number | null, o: Partial<TitleStarter> = {}): TitleStarter => ({
  playerId: id, name: id, shortName: id, position: slot, slot, projected, points: 0, played: false, ruledOut: null, ...o,
});
const LINEUP = [
  s("qb", "QB", 25), s("rb1", "RB", 28), s("rb2", "RB", 10), s("wr1", "WR", 16), s("wr2", "WR", 15),
  s("wr3", "WR", 14), s("te", "TE", 13), s("fx1", "FLEX", 12), s("fx2", "FLEX", 11), s("sf", "SUPER_FLEX", 9),
];
const ids = (rows: TitleStarter[][]) => rows.map((r) => r.map((p) => p.playerId));

describe("posterRows", () => {
  it("puts the best projection front and center, with everyone in exactly one row", () => {
    expect(ids(posterRows(LINEUP))).toEqual([
      ["fx2", "rb2", "sf"],
      ["wr2", "wr3", "te", "fx1"],
      ["qb", "rb1", "wr1"],
    ]);
  });
  it("sends a ruled-out star to the back row", () => {
    const hurt = LINEUP.map((p) => (p.playerId === "rb1" ? { ...p, ruledOut: "Out" } : p));
    expect(ids(posterRows(hurt))[0]).toContain("rb1");
  });
  it("does not reshuffle when points come in", () => {
    const live = LINEUP.map((p) => (p.playerId === "sf" ? { ...p, played: true, points: 60 } : p));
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
    expect(starterValue({ ...out, played: true, points: 4 })).toBe(4);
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
