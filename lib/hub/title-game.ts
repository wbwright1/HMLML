// The championship stage on the playoffs hub: turns both finalists' starting
// lineups into the poster (who stands where) and the slot-by-slot tape, plus
// the copy above it. Pure: no database, no network.

export interface TitleStarter {
  playerId: string;
  name: string;
  /** "J. Allen": the poster's tape has no room for full names on a phone. */
  shortName: string;
  position: string | null;
  slot: string;
  projected: number | null;
  points: number;
  /** His NFL game has kicked off (or is over), so `points` is real. */
  played: boolean;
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

/** What he is worth right now: real points once he plays, else the projection. */
export function starterValue(s: TitleStarter): number {
  if (s.played) return s.points;
  return s.ruledOut ? 0 : s.projected ?? 0;
}

/** Sum of the projections, counting a ruled-out starter as nothing. */
export function projectedTotal(starters: TitleStarter[]): number {
  return starters.reduce((sum, s) => sum + (s.ruledOut ? 0 : s.projected ?? 0), 0);
}

/**
 * The poster's three rows, back to front, biggest names in front: the top
 * three projections stand up front with the best in the middle, the next four
 * fill the second row and the rest stand at the back. Set by projection, not
 * live points, so nobody changes places mid-game.
 */
export function posterRows(starters: TitleStarter[]): TitleStarter[][] {
  const worth = (s: TitleStarter) => (s.ruledOut ? 0 : s.projected ?? 0);
  const ranked = [...starters].sort(
    (a, b) => worth(b) - worth(a) || a.playerId.localeCompare(b.playerId),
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
