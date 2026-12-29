// The championship stage on the playoffs hub: turns both finalists' starting
// lineups into the poster (who stands where) and the slot-by-slot tape, plus
// the copy above it. Pure: no database, no network.

/** Where his NFL game stands. Drives the poster's shading and the tape's tag. */
export type StarterPhase = "yet" | "playing" | "done";

export interface TitleStarter {
  playerId: string;
  name: string;
  /** "J. Allen": the poster's tape has no room for full names on a phone. */
  shortName: string;
  position: string | null;
  slot: string;
  projected: number | null;
  points: number;
  /** Once this leaves "yet" his `points` are real. */
  phase: StarterPhase;
  /** His NFL game's calendar day ("2027-01-03"); null when he has no game. */
  gameDate: string | null;
  /** Points scored in THIS team's lineup this season, before this week. */
  seasonPoints: number;
  /** "Out", "IR"...: he scores nothing as things stand. */
  ruledOut: string | null;
}

export interface TapeRow {
  slot: string;
  a: TitleStarter | null;
  b: TitleStarter | null;
}

const SLOT_ORDER = ["QB", "RB", "WR", "TE", "FLEX", "WRRB_FLEX", "REC_FLEX", "SUPER_FLEX", "K", "DEF"];
const SLOT_LABEL: Record<string, string> = {
  FLEX: "Flex",
  WRRB_FLEX: "Flex",
  REC_FLEX: "Flex",
  SUPER_FLEX: "Superflex",
};
const RULED_OUT = new Set(["Out", "IR", "PUP", "Sus", "NFI", "DNR"]);

export const slotLabel = (slot: string) => SLOT_LABEL[slot] ?? slot;

export function ruledOutStatus(injuryStatus: string | null): string | null {
  return injuryStatus != null && RULED_OUT.has(injuryStatus) ? injuryStatus : null;
}

/**
 * A starter's phase from his NFL game's status. Points on the board beat a
 * schedule feed that still says pre_game: he is playing.
 */
export function starterPhase(gameStatus: string | null | undefined, points: number): StarterPhase {
  if (gameStatus === "complete" || gameStatus === "canceled") return "done";
  if (gameStatus == null || gameStatus === "pre_game") return points !== 0 ? "playing" : "yet";
  return "playing";
}

export interface PhaseCounts {
  playing: number;
  toPlay: number;
  done: number;
}

/** A ruled-out starter is not "to play": nothing more is coming from him. */
export function phaseCounts(starters: TitleStarter[]): PhaseCounts {
  const playing = starters.filter((s) => s.phase === "playing").length;
  const toPlay = starters.filter((s) => s.phase === "yet" && !s.ruledOut).length;
  return { playing, toPlay, done: starters.length - playing - toPlay };
}

export type TitleState = "upcoming" | "live" | "scored" | "final";

/**
 * The stage's state from the players themselves. Only the bracket can say
 * "final"; without lineups the page's own read stands.
 */
export function titleState(pageState: TitleState, starters: TitleStarter[]): TitleState {
  if (pageState === "final" || starters.length === 0) return pageState;
  if (starters.some((s) => s.phase === "playing")) return "live";
  return starters.some((s) => s.phase === "done") ? "scored" : "upcoming";
}

/**
 * Whether scores can move right now: someone is playing, or his game is due
 * today or earlier and has not finished. Uses the game's own date, not clock
 * windows, so a holiday kickoff or a finish past midnight is covered.
 */
export function shouldPoll(starters: TitleStarter[], today: string): boolean {
  return starters.some(
    (s) => s.phase === "playing" || (s.phase === "yet" && s.gameDate != null && s.gameDate <= today),
  );
}

/** "2027-01-03" -> "Sun". */
export function gameDayLabel(gameDate: string | null): string | null {
  if (!gameDate) return null;
  const day = new Date(`${gameDate}T12:00:00Z`);
  if (Number.isNaN(day.getTime())) return null;
  return new Intl.DateTimeFormat("en-US", { weekday: "short", timeZone: "UTC" }).format(day);
}

/** What he is worth right now: real points once he plays, else the projection. */
export function starterValue(s: TitleStarter): number {
  if (s.phase !== "yet") return s.points;
  return s.ruledOut ? 0 : s.projected ?? 0;
}

/** Sum of the projections, counting a ruled-out starter as nothing. */
export function projectedTotal(starters: TitleStarter[]): number {
  return starters.reduce((sum, s) => sum + (s.ruledOut ? 0 : s.projected ?? 0), 0);
}

/**
 * The poster's three rows, back to front: the three who scored the most in
 * this team's lineup this season stand up front with the best in the middle,
 * the next four fill the second row and the rest stand at the back. This
 * week's points are left out, so nobody changes places mid-game.
 */
export function posterRows(starters: TitleStarter[]): TitleStarter[][] {
  const ranked = [...starters].sort(
    (a, b) => b.seasonPoints - a.seasonPoints || a.playerId.localeCompare(b.playerId),
  );
  const [first, second, third, ...rest] = ranked;
  const front = [second, first, third].filter((s): s is TitleStarter => s != null);
  return [rest.slice(4), rest.slice(0, 4), front].filter((row) => row.length > 0);
}

/** Pairs the lineups slot by slot, best projection first within a slot. */
export function tapeRows(a: TitleStarter[], b: TitleStarter[]): TapeRow[] {
  const slots = [...new Set([...a, ...b].map((s) => s.slot))].sort((x, y) => {
    const rank = (s: string) => (SLOT_ORDER.includes(s) ? SLOT_ORDER.indexOf(s) : SLOT_ORDER.length);
    return rank(x) - rank(y) || x.localeCompare(y);
  });
  const inSlot = (list: TitleStarter[], slot: string) =>
    list
      .filter((s) => s.slot === slot)
      .sort((x, y) => (y.projected ?? 0) - (x.projected ?? 0) || x.playerId.localeCompare(y.playerId));
  return slots.flatMap((slot) => {
    const as = inSlot(a, slot);
    const bs = inSlot(b, slot);
    return Array.from({ length: Math.max(as.length, bs.length) }, (_, i) => ({
      slot,
      a: as[i] ?? null,
      b: bs[i] ?? null,
    }));
  });
}

export interface FinalistHistory {
  name: string;
  record: string;
  titles: number[];
  finalsLost: number[];
}

const years = (list: number[]) =>
  list.length < 3 ? list.join(" and ") : `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]}`;

function finalistLine(t: FinalistHistory): string {
  if (t.titles.length > 0) return `${t.name} (${t.record}) won it in ${years(t.titles)}.`;
  if (t.finalsLost.length > 0) {
    return `${t.name} (${t.record}) lost the ${years(t.finalsLost)} final${t.finalsLost.length > 1 ? "s" : ""}.`;
  }
  return `${t.name} (${t.record}) has never played in a final.`;
}

/** The poster's headline and the lines under it, always true of the records. */
export function titleGameCopy(
  a: FinalistHistory,
  b: FinalistHistory,
): { headline: string; body: string } {
  const holders = [a, b].filter((t) => t.titles.length > 0).length;
  const headline =
    holders === 0
      ? "Another year, another new champion"
      : holders === 1
        ? "A champion against a team that has never won it"
        : "Two champions, one trophy";
  return { headline, body: `${finalistLine(a)} ${finalistLine(b)}` };
}
