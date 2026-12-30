import { beforeEach, describe, expect, it, vi } from "vitest";

const sleeper = vi.hoisted(() => ({
  getNFLState: vi.fn(),
  getNflSchedule: vi.fn(),
  getLeagueMatchups: vi.fn(),
}));
const log = vi.hoisted(() => ({ logSyncStart: vi.fn(), logSyncComplete: vi.fn() }));
const store = vi.hoisted(() => ({ selects: [] as unknown[][], reads: 0, writes: [] as Record<string, unknown>[] }));

vi.mock("@/lib/sleeper", () => sleeper);
vi.mock("@/lib/queries/sync-log", () => log);
vi.mock("@/lib/queries/matchups", () => ({ resolveCurrentWeek: vi.fn() }));
vi.mock("@/lib/db", () => {
  // Every select chain resolves to the next queued result set.
  const select = () => {
    const rows = store.selects[store.reads++];
    const chain: Record<string, unknown> = {};
    for (const m of ["from", "where", "orderBy", "limit"]) chain[m] = () => chain;
    chain.then = (ok: (r: unknown) => unknown) => Promise.resolve(rows).then(ok);
    return chain;
  };
  const insert = () => ({
    values: (row: Record<string, unknown>) => ({
      onConflictDoUpdate: async () => void store.writes.push(row),
    }),
  });
  return { db: { select, insert } };
});

const SUNDAY = new Date("2026-12-27T19:00:00Z"); // 2pm EST
const season = { id: 1, seasonYear: 2026, leagueId: "L", playoffWeekStart: 15 };
const owners = [{ rosterId: "1", franchiseId: "a" }, { rosterId: "4", franchiseId: "b" }];

async function load() {
  vi.resetModules();
  return import("./live");
}

beforeEach(() => {
  vi.useFakeTimers({ now: SUNDAY });
  vi.clearAllMocks();
  store.reads = 0;
  store.writes = [];
  store.selects = [
    [season],
    owners,
    [
      { rosterId: "1", points: 10, status: "in_progress" },
      { rosterId: "4", points: 20, status: "in_progress" },
    ],
  ];
  sleeper.getNFLState.mockResolvedValue({ data: { season: "2026", season_type: "regular", week: 16 } });
  sleeper.getNflSchedule.mockResolvedValue({
    data: [{ game_id: "g", week: 16, date: "2026-12-27", home: "KC", away: "BUF", status: "in_game" }],
  });
  sleeper.getLeagueMatchups.mockResolvedValue({
    data: [
      { roster_id: 1, matchup_id: 2, points: 10 },
      { roster_id: 4, matchup_id: 1, points: 26.4 },
    ],
  });
});

describe("refreshLiveScores", () => {
  it("writes only the score that moved, as a playoff game", async () => {
    const { refreshLiveScores } = await load();
    expect(await refreshLiveScores()).toEqual({ status: "updated", week: 16, rowCount: 1 });
    expect(store.writes).toEqual([
      expect.objectContaining({ rosterId: "4", points: 26.4, week: 16, isPlayoff: true, status: "in_progress" }),
    ]);
  });

  it("leaves the database alone when Sleeper repeats itself", async () => {
    const { refreshLiveScores } = await load();
    await refreshLiveScores();
    const reads = store.reads;
    vi.advanceTimersByTime(120_000);
    expect((await refreshLiveScores()).status).toBe("unchanged");
    expect(store.reads).toBe(reads);
    expect(log.logSyncStart).toHaveBeenCalledTimes(1);
  });

  it("never touches the database when no games are on", async () => {
    sleeper.getNflSchedule.mockResolvedValue({
      data: [{ game_id: "g", week: 16, date: "2026-12-27", home: "KC", away: "BUF", status: "complete" }],
    });
    const { refreshLiveScores } = await load();
    expect((await refreshLiveScores()).status).toBe("closed");
    expect(store.reads).toBe(0);
    expect(sleeper.getLeagueMatchups).not.toHaveBeenCalled();
  });

  it("asks Sleeper once however many callers arrive together", async () => {
    const { refreshLiveScores } = await load();
    await refreshLiveScores();
    expect((await refreshLiveScores()).status).toBe("fresh");
    expect(sleeper.getLeagueMatchups).toHaveBeenCalledTimes(1);
  });

  it("logs a Sleeper failure and reports it", async () => {
    sleeper.getLeagueMatchups.mockResolvedValue({ error: { message: "down", code: "X" } });
    const { refreshLiveScores } = await load();
    expect(await refreshLiveScores()).toMatchObject({ status: "failed", error: "down" });
    expect(log.logSyncComplete).toHaveBeenCalledWith(undefined, "failure", 0, "down");
  });
});
