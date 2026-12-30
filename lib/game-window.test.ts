import { describe, it, expect } from "vitest";
import { isPlausibleGameWindow, openGameWeek } from "./game-window";

// Helper: build a UTC instant. EDT is UTC-4 (summer), EST is UTC-5 (winter).
const utc = (iso: string) => new Date(iso);

describe("isPlausibleGameWindow", () => {
  it("is true Sunday afternoon ET", () => {
    // 2026-09-13 is a Sunday; 17:00Z = 13:00 EDT.
    expect(isPlausibleGameWindow(utc("2026-09-13T17:00:00Z"))).toBe(true);
  });

  it("is false Sunday morning before the window", () => {
    // 12:00Z = 08:00 EDT, before the 9am cutoff.
    expect(isPlausibleGameWindow(utc("2026-09-13T12:00:00Z"))).toBe(false);
  });

  it("is true Thursday night ET", () => {
    // 2026-09-10 Thursday; 00:30Z next day = 20:30 EDT Thursday.
    expect(isPlausibleGameWindow(utc("2026-09-11T00:30:00Z"))).toBe(true);
  });

  it("is true on Thanksgiving and Black Friday afternoon", () => {
    // 18:00Z = 13:00 EST on Thursday 2026-11-26 and Friday 2026-11-27.
    expect(isPlausibleGameWindow(utc("2026-11-26T18:00:00Z"))).toBe(true);
    expect(isPlausibleGameWindow(utc("2026-11-27T18:00:00Z"))).toBe(true);
  });

  it("is false Thursday morning ET", () => {
    // 14:00Z = 10:00 EDT Thursday, before noon.
    expect(isPlausibleGameWindow(utc("2026-09-10T14:00:00Z"))).toBe(false);
  });

  it("is true Monday night ET", () => {
    // 2026-09-14 Monday; 2026-09-15T01:00Z = 21:00 EDT Monday.
    expect(isPlausibleGameWindow(utc("2026-09-15T01:00:00Z"))).toBe(true);
  });

  it("is true Wednesday night ET (season openers kick off Wednesday)", () => {
    // 2026-09-09 Wednesday; 2026-09-10T00:30Z = 20:30 EDT Wednesday.
    expect(isPlausibleGameWindow(utc("2026-09-10T00:30:00Z"))).toBe(true);
  });

  it("is false Wednesday morning ET", () => {
    // 2026-09-09T15:00Z = 11:00 EDT Wednesday, before 1pm.
    expect(isPlausibleGameWindow(utc("2026-09-09T15:00:00Z"))).toBe(false);
  });

  it("is false Tuesday", () => {
    // 2026-09-15T20:00Z = 16:00 EDT Tuesday, and 2026-09-16T00:30Z = 20:30
    // EDT Tuesday: no evening window on Tuesday at all.
    expect(isPlausibleGameWindow(utc("2026-09-15T20:00:00Z"))).toBe(false);
    expect(isPlausibleGameWindow(utc("2026-09-16T00:30:00Z"))).toBe(false);
  });

  it("handles standard time (EST, UTC-5) correctly", () => {
    // 2026-12-13 Sunday; 14:00Z = 09:00 EST, exactly the cutoff.
    expect(isPlausibleGameWindow(utc("2026-12-13T14:00:00Z"))).toBe(true);
    // 13:00Z = 08:00 EST, before it.
    expect(isPlausibleGameWindow(utc("2026-12-13T13:00:00Z"))).toBe(false);
  });

  it("stays open past midnight ET for a late Monday game, then closes", () => {
    // 2026-09-15T04:30Z = 00:30 EDT Tuesday; 07:00Z = 03:00 EDT.
    expect(isPlausibleGameWindow(utc("2026-09-15T04:30:00Z"))).toBe(true);
    expect(isPlausibleGameWindow(utc("2026-09-15T07:00:00Z"))).toBe(false);
  });
});

describe("openGameWeek", () => {
  const game = (date: string, status = "pre_game", week = 12) => ({ week, date, status });

  it("opens on a holiday or a Friday, and only on game dates", () => {
    const games = [game("2026-11-26"), game("2026-11-27")];
    expect(openGameWeek(games, utc("2026-11-26T18:00:00Z"))).toBe(12);
    expect(openGameWeek(games, utc("2026-11-27T20:00:00Z"))).toBe(12);
    expect(openGameWeek(games, utc("2026-11-28T20:00:00Z"))).toBeNull();
  });

  it("waits for the first possible kickoff, unless the game is already on", () => {
    const morning = utc("2026-11-26T14:00:00Z"); // 9:00 EST Thursday
    expect(openGameWeek([game("2026-11-26")], morning)).toBeNull();
    expect(openGameWeek([game("2026-11-26", "in_game")], morning)).toBe(12);
    expect(openGameWeek([game("2026-11-29")], utc("2026-11-29T14:15:00Z"))).toBe(12); // Sunday abroad
  });

  it("follows Monday night past midnight ET until Sleeper calls it", () => {
    const late = utc("2026-12-29T05:20:00Z"); // 00:20 EST Tuesday
    expect(openGameWeek([game("2026-12-28", "in_game", 16)], late)).toBe(16);
    expect(openGameWeek([game("2026-12-28", "complete", 16)], late)).toBeNull();
  });

  it("does not let a stuck status hold it open", () => {
    expect(openGameWeek([game("2026-12-28", "in_game", 16)], utc("2026-12-29T18:00:00Z"))).toBeNull();
  });
});
