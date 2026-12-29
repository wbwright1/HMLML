import { Trophy } from "lucide-react";
import { FranchiseLogo } from "@/components/franchise-logo";
import { LiveIndicator } from "@/components/live-indicator";
import { PlayerLink } from "@/components/player-link";
import { TeamLink } from "@/components/team-link";
import { MonoNums } from "@/components/hub/mono-nums";
import { PlayerCutout } from "@/components/hub/player-cutout";
import type { HubGame, HubTeam, TitleGame } from "@/lib/queries/playoff-hub";
import {
  posterRows,
  projectedTotal,
  slotLabel,
  starterValue,
  tapeRows,
  titleGameCopy,
  type TitleStarter,
} from "@/lib/hub/title-game";
import { TITLE_GAME_COPY } from "@/lib/content";

type StageState = "upcoming" | "live" | "scored" | "final";

/**
 * The championship, leading the hub: a fight poster built from both starting
 * lineups (every starter's cutout, best projections in front), then the
 * lineups slot by slot. Rebuilds itself from the synced lineups, so a swap
 * shows up on the next sync. Without a synced lineup the poster falls back to
 * the two crests.
 */
export function TitleGameStage({
  title,
  state,
  bowlName,
  week,
  h2hLine,
}: {
  title: TitleGame;
  state: StageState;
  bowlName: string | null;
  week: number;
  h2hLine: string;
}) {
  const { game, a, b } = title;
  const winner = state === "final" ? (game.teamA.advanced ? game.teamA : game.teamB) : null;
  const loser = winner === game.teamA ? game.teamB : game.teamA;
  const copy = titleGameCopy(
    { name: game.teamA.name, record: game.teamA.record, ...a },
    { name: game.teamB.name, record: game.teamB.record, ...b },
  );
  const hasLineups = a.starters.length > 0 && b.starters.length > 0;
  return (
    <section data-testid="title-game" data-state={state} className="pt-2">
      <div className="mx-auto max-w-3xl text-center">
        <h1 className="text-bowl text-accent-gold" data-testid="playoff-hub-title">
          {bowlName ?? TITLE_GAME_COPY.fallbackTitle}
        </h1>
        <p className="mt-3 text-h3 text-balance text-text-primary">
          {winner ? `${winner.name} ${TITLE_GAME_COPY.won}` : copy.headline}
        </p>
        <p className="mt-2 text-body text-balance text-text-secondary">
          <MonoNums
            text={
              winner
                ? `${(winner.points ?? 0).toFixed(2)} to ${(loser.points ?? 0).toFixed(2)} over ${loser.name}.`
                : copy.body
            }
          />
        </p>
      </div>

      <div className="title-poster mt-6">
        <Squad team={game.teamA} starters={a.starters} side="a" lost={loser === game.teamA && winner != null} />
        <p className="title-vs" aria-hidden="true">
          VS
        </p>
        <Squad team={game.teamB} starters={b.starters} side="b" lost={loser === game.teamB && winner != null} />
      </div>

      <div className="card-surface card-tint-gold relative">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-4 p-4 md:gap-16 md:p-6">
          <TeamPlate game={game} team={game.teamA} starters={a.starters} state={state} />
          <TeamPlate game={game} team={game.teamB} starters={b.starters} state={state} flip />
        </div>
        {hasLineups && (
          <div className="border-t border-divider px-3 py-2 md:px-6">
            <Tape a={a.starters} b={b.starters} state={state} />
          </div>
        )}
        <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-1 border-t border-divider px-4 py-4 text-center text-body-sm text-text-secondary">
          {state === "live" && <LiveIndicator />}
          <p>
            <MonoNums
              text={[`Week ${week}`, game.story.why, h2hLine].filter(Boolean).join(". ") + "."}
            />
          </p>
        </div>
      </div>
    </section>
  );
}

function Squad({
  team,
  starters,
  side,
  lost,
}: {
  team: HubTeam;
  starters: TitleStarter[];
  side: "a" | "b";
  lost: boolean;
}) {
  if (starters.length === 0) {
    return (
      <div className="title-squad flex items-center justify-center" data-side={side} data-lost={lost}>
        <TeamCrest team={team} size={160} />
      </div>
    );
  }
  return (
    <div className="title-squad" data-side={side} data-lost={lost} data-testid="title-squad" aria-hidden="true">
      {posterRows(starters).map((row, i, rows) => (
        <div key={i} className="title-row" data-depth={rows.length - 1 - i}>
          {row.map((p) => (
            <PlayerCutout key={p.playerId} playerId={p.playerId} className="title-cutout" />
          ))}
        </div>
      ))}
    </div>
  );
}

function TeamCrest({ team, size }: { team: HubTeam; size: number }) {
  return (
    <FranchiseLogo
      slug={team.slug}
      name={team.name}
      abbreviation={team.abbreviation ?? undefined}
      brandingColor={team.brandingColor ?? undefined}
      avatarUrl={team.avatarUrl}
      size={size}
      decorative
    />
  );
}

function TeamPlate({
  game,
  team,
  starters,
  state,
  flip = false,
}: {
  game: HubGame;
  team: HubTeam;
  starters: TitleStarter[];
  state: StageState;
  flip?: boolean;
}) {
  const upcoming = state === "upcoming";
  const won = state === "final" && team.advanced;
  const total = upcoming ? projectedTotal(starters) : team.points ?? 0;
  const showTotal = !upcoming || starters.length > 0;
  return (
    <div
      data-testid="title-team"
      className={`flex flex-col gap-3 md:items-center ${flip ? "items-end text-right md:flex-row-reverse" : "md:flex-row"}`}
    >
      <TeamLink
        slug={team.slug}
        className={`flex min-w-0 flex-1 flex-col gap-3 text-text-primary md:items-center ${flip ? "items-end md:flex-row-reverse" : "md:flex-row"}`}
      >
        <TeamCrest team={team} size={56} />
        <span className="min-w-0">
          <span className="block text-h3 text-balance">{team.name}</span>
          <span className="mt-1 block text-caption text-text-tertiary">
            <MonoNums text={team.seed != null ? `No. ${team.seed} seed · ${team.record}` : team.record} />
          </span>
        </span>
      </TeamLink>
      {showTotal && (
        <div className="shrink-0">
          <p
            data-testid="title-total"
            className={`text-stat text-[clamp(1.75rem,4vw,2.5rem)] ${
              state === "final" && !won ? "text-text-secondary" : "text-text-primary"
            }`}
          >
            {total.toFixed(upcoming ? 1 : 2)}
          </p>
          <p
            className={`mt-1 flex items-center gap-1 text-caption ${flip ? "justify-end md:justify-start" : "md:justify-end"} ${
              won ? "font-semibold text-accent-gold" : "text-text-tertiary"
            }`}
          >
            {won && <Trophy aria-hidden="true" strokeWidth={2} className="size-4" />}
            {upcoming ? TITLE_GAME_COPY.projected : won ? TITLE_GAME_COPY.champion : game.decided ? TITLE_GAME_COPY.runnerUp : TITLE_GAME_COPY.points}
          </p>
        </div>
      )}
    </div>
  );
}

function Tape({ a, b, state }: { a: TitleStarter[]; b: TitleStarter[]; state: StageState }) {
  return (
    <ol data-testid="title-tape" aria-label={TITLE_GAME_COPY.lineups} className="divide-y divide-divider">
      {tapeRows(a, b).map((row, i) => {
        const av = row.a ? starterValue(row.a) : 0;
        const bv = row.b ? starterValue(row.b) : 0;
        return (
          <li
            key={i}
            className="grid grid-cols-[minmax(0,1fr)_3.5rem_minmax(0,1fr)] items-center gap-1 md:grid-cols-[minmax(0,1fr)_6rem_minmax(0,1fr)] md:gap-2"
          >
            <TapeSide starter={row.a} ahead={av > bv} state={state} />
            <span className="text-center text-caption text-text-tertiary">{slotLabel(row.slot)}</span>
            <TapeSide starter={row.b} ahead={bv > av} state={state} flip />
          </li>
        );
      })}
    </ol>
  );
}

function TapeSide({
  starter: s,
  ahead,
  state,
  flip = false,
}: {
  starter: TitleStarter | null;
  ahead: boolean;
  state: StageState;
  flip?: boolean;
}) {
  const dir = flip ? "flex-row-reverse" : "";
  if (!s) {
    return (
      <span className={`flex min-h-11 items-center text-body-sm text-text-tertiary ${dir}`}>
        {TITLE_GAME_COPY.emptySlot}
      </span>
    );
  }
  const out = !s.played && s.ruledOut;
  return (
    <span className={`flex min-w-0 items-center justify-between gap-1.5 md:gap-2 ${dir}`}>
      <PlayerLink
        playerId={s.playerId}
        className={`flex min-h-11 min-w-0 items-center text-body-sm md:text-body ${ahead ? "font-semibold text-text-primary" : "text-text-secondary"}`}
      >
        <span className="truncate md:hidden">{s.shortName}</span>
        <span className="hidden truncate md:inline">{s.name}</span>
      </PlayerLink>
      {out ? (
        <span className="shrink-0 text-body-sm font-semibold text-accent-warm">{s.ruledOut}</span>
      ) : (
        <span className={`flex shrink-0 items-baseline gap-1 ${dir}`}>
          {!s.played && state !== "upcoming" && (
            <span className="text-caption text-text-tertiary">{TITLE_GAME_COPY.projShort}</span>
          )}
          <span
            className={`text-stat text-body-sm md:text-body ${ahead ? "text-text-primary" : "text-text-secondary"}`}
          >
            {s.played ? s.points.toFixed(1) : s.projected != null ? s.projected.toFixed(1) : "-"}
          </span>
        </span>
      )}
    </span>
  );
}
