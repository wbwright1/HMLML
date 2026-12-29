import Link from "next/link";
import { ChevronRight } from "lucide-react";
import { buttonVariants } from "@/components/ui/button-variants";
import { EmptyState } from "@/components/empty-state";
import { FranchiseLogo } from "@/components/franchise-logo";
import { TeamLink } from "@/components/team-link";
import { PlayerLink } from "@/components/player-link";
import { PlayerHeadshot } from "@/components/player-headshot";
import { LiveIndicator } from "@/components/live-indicator";
import { PlayoffBracketStage } from "@/components/playoff-bracket-stage";
import { SmackFeed, smackItemsFromPosts, smackItemsFromSeeds } from "@/components/smack-feed";
import { SmackComposerSlot } from "@/components/smack-composer-slot";
import { HubSection } from "@/components/hub/rail-card";
import { MonoNums } from "@/components/hub/mono-nums";
import { TitleGameStage } from "@/components/hub/title-game-stage";
import { WeekRecapSection } from "@/components/hub/week-recap-section";
import { getRecentSmackPosts, anySmackPostsExist } from "@/lib/queries/smack";
import {
  getWeeklySuperlatives,
  type MatchupResult,
  type WeeklySuperlatives,
} from "@/lib/queries/superlatives";
import { getWeekBenchLeader } from "@/lib/queries/lineup-efficiency";
import { getWeekRecap, type WeekRecap } from "@/lib/queries/week-recap";
import { isRecapWindowOpen } from "@/lib/hub/week-recap";
import { isRecapWindowForced } from "@/lib/queries/nfl-state";
import {
  getPlayoffHubData,
  HOT_WINDOW_WEEKS,
  type HubDraftRow,
  type HubGame,
  type HubTeam,
  type PlayoffHubData,
} from "@/lib/queries/playoff-hub";
import { formatH2HLine } from "@/lib/hub/between-weeks";
import { teamAcronym } from "@/lib/team-acronym";
import { getBowlName } from "@/lib/bowl-names";
import { getHubEditorial, HUB_LABELS, PLAYOFF_HUB_COPY } from "@/lib/content";
import { rethrowUnlessTolerable } from "@/lib/db-guard";

/**
 * The fantasy-playoffs hub (playoff_week_start through the final), rebuilt
 * from the stored bracket every week so rounds 2 and 3 need no new code. Top
 * to bottom: in the final week, the championship stage (title-game-stage.tsx)
 * in place of the round title; the bracket (scores live in it), this week's
 * winners games as marquee cards, the Toilet Bowl bracket, its games with
 * form players, the rookie draft order (bracket-decided picks lock as
 * results land), then last week's wrap while the recap window is open.
 * Async RSC.
 */
export async function PlayoffsHub({
  seasonId,
  seasonYear,
  week,
  playoffWeekStart,
  totalRosters,
  nextKickoff,
  hasLiveGames,
}: {
  seasonId: number;
  seasonYear: number;
  week: number;
  playoffWeekStart: number;
  totalRosters: number | null;
  nextKickoff: Date | null;
  hasLiveGames: boolean;
}) {
  let data: PlayoffHubData | null = null;
  try {
    data = await getPlayoffHubData(seasonId, seasonYear, week, playoffWeekStart, totalRosters);
  } catch (e) {
    rethrowUnlessTolerable(e);
  }

  // Last week's wrap, while the recap window is open. In a playoff week the
  // matchups table pairs teams by Sleeper's schedule, not the bracket, so the
  // head-to-head tiles (Mercy rule, Photo finish, Boom game, won/lost on the
  // bench line) are rebuilt from the bracket's games below.
  const priorWeek = week - 1;
  let recap: WeekRecap | null = null;
  let superlatives: WeeklySuperlatives | null = null;
  let benchLeader: Awaited<ReturnType<typeof getWeekBenchLeader>> = null;
  if (
    priorWeek >= 1 &&
    !hasLiveGames &&
    (isRecapWindowForced() || isRecapWindowOpen(new Date(), nextKickoff))
  ) {
    try {
      [recap, superlatives, benchLeader] = await Promise.all([
        getWeekRecap(seasonId, priorWeek),
        getWeeklySuperlatives(seasonId, priorWeek),
        getWeekBenchLeader(seasonId, priorWeek),
      ]);
    } catch (e) {
      rethrowUnlessTolerable(e);
      recap = null;
    }
  }

  // Member smack feed, same rules as the between-weeks hub: seeds only when
  // the board has never had a post.
  const editorial = await getHubEditorial({ seasonId, week, anyGamesPlayed: true });
  const [smackResult] = await Promise.allSettled([
    Promise.all([getRecentSmackPosts(4), anySmackPostsExist()]),
  ]);
  const [realSmack, anySmack] =
    smackResult.status === "fulfilled" ? smackResult.value : [[], false];
  const smackFromDesk = realSmack.length === 0 && !anySmack;
  const smackItems = smackFromDesk
    ? smackItemsFromSeeds(editorial.smackPosts)
    : smackItemsFromPosts(realSmack);

  if (priorWeek >= playoffWeekStart) {
    // No bracket data to correct the pairings with: drop the wrap rather
    // than show Sleeper's schedule games as if they were the playoffs.
    if (!data?.priorWeekResults) {
      recap = null;
    } else {
      superlatives = bracketSuperlatives(data.priorWeekResults);
      if (benchLeader) {
        benchLeader = { ...benchLeader, won: data.priorWeekWon?.get(benchLeader.franchiseSlug) ?? null };
      }
    }
  }

  if (!data) {
    return (
      <EmptyState
        icon="trophy"
        title="Playoffs underway"
        description="The bracket will appear here once it syncs from Sleeper."
      />
    );
  }

  const bowlName = getBowlName(seasonYear);
  const alive = data.winnersGames.length * 2 + data.byes.length;

  return (
    <div className="space-y-12 pb-8">
      {/* Hero: the round, and what is at stake */}
      {data.titleGame ? (
        <TitleGameStage
          title={data.titleGame}
          state={gameState(data.titleGame.game, hasLiveGames)}
          bowlName={bowlName}
          week={data.week}
          h2hLine={h2hLineOf(data.titleGame.game)}
        />
      ) : (
      <section className="pt-2">
        <h1 className="text-display" data-testid="playoff-hub-title">
          {data.roundLabel}
        </h1>
        <p className="mt-3 text-body-lg text-text-secondary">
          <MonoNums
            text={heroDek(data, alive, bowlName)}
          />
        </p>
      </section>
      )}

      {/* The championship bracket: scores live here, not in a table */}
      {data.bracket.winners.length > 0 && (
        <HubSection
          kicker={bowlName ? `The road to ${bowlName}` : PLAYOFF_HUB_COPY.bracket}
          action={
            <Link
              href={`/playoffs/${seasonYear}`}
              className={`${buttonVariants({ variant: "quiet", size: "sm" })} -mr-3`}
            >
              {PLAYOFF_HUB_COPY.fullBracket}
              <ChevronRight aria-hidden="true" strokeWidth={2} data-icon="inline-end" />
            </Link>
          }
        >
          <div data-testid="hub-winners-bracket">
            <PlayoffBracketStage
              rounds={data.bracket.winners}
              bracketType="winners"
              seasonYear={seasonYear}
              totalRosters={totalRosters}
            />
          </div>
        </HubSection>
      )}

      {/* This week's playoff games, marquee cards */}
      {data.winnersGames.length > 0 && (
        <HubSection kicker={data.titleGame ? PLAYOFF_HUB_COPY.thirdPlace : PLAYOFF_HUB_COPY.bigGames}>
          <div data-testid="playoff-games" className="grid grid-cols-1 gap-6">
            {data.winnersGames.map((g) => (
              <PlayoffGameCard
                key={g.matchNumber}
                game={g}
                live={hasLiveGames}
                undercard={data.titleGame != null}
              />
            ))}
          </div>
          {data.byes.length > 0 && (
            <div
              data-testid="playoff-byes"
              className="flex flex-wrap items-center gap-x-4 gap-y-2 text-body-sm text-text-tertiary"
            >
              <span>{PLAYOFF_HUB_COPY.onBye}:</span>
              {data.byes.map((t) => (
                <TeamLink
                  key={t.franchiseId}
                  slug={t.slug}
                  className="inline-flex min-h-11 items-center gap-2 text-text-secondary"
                >
                  <FranchiseLogo
                    slug={t.slug}
                    name={t.name}
                    abbreviation={t.abbreviation ?? undefined}
                    brandingColor={t.brandingColor ?? undefined}
                    avatarUrl={t.avatarUrl}
                    size={24}
                    decorative
                  />
                  <span>{t.name}</span>
                  {t.seed != null && (
                    <span className="text-caption">
                      (<span className="font-mono tabular-nums">{t.seed}</span> seed)
                    </span>
                  )}
                </TeamLink>
              ))}
            </div>
          )}
        </HubSection>
      )}

      {/* The Toilet Bowl bracket */}
      {data.bracket.losers.length > 0 && (
        <HubSection kicker={PLAYOFF_HUB_COPY.toiletBowlBracket}>
          <p className="text-body-sm text-text-secondary">{PLAYOFF_HUB_COPY.toiletBowlDek}</p>
          <div data-testid="hub-losers-bracket">
            <PlayoffBracketStage
              rounds={data.bracket.losers}
              bracketType="losers"
              seasonYear={seasonYear}
              totalRosters={totalRosters}
            />
          </div>
        </HubSection>
      )}

      {/* This week's Toilet Bowl games */}
      {data.toiletBowlGames.length > 0 && (
        <HubSection kicker={PLAYOFF_HUB_COPY.toiletBowlGames}>
          <div data-testid="toilet-bowl-games" className="grid grid-cols-1 gap-4 md:grid-cols-2">
            {data.toiletBowlGames.map((g) => (
              <ToiletBowlCard key={g.matchNumber} game={g} live={hasLiveGames} />
            ))}
          </div>
        </HubSection>
      )}

      {/* Rookie draft order */}
      {data.draft.length > 0 && <DraftOrderCard rows={data.draft} year={seasonYear + 1} />}

      {/* Last week's wrap (regular season's final week only, until Thursday) */}
      {recap && (
        <WeekRecapSection
          seasonYear={seasonYear}
          recap={recap}
          superlatives={superlatives}
          benchLeader={benchLeader}
          showFinalScores={false}
        />
      )}

      {/* The smack feed stays last: it is where members post. */}
      <HubSection
        kicker={HUB_LABELS.smackFeed}
        action={
          smackFromDesk ? (
            <p className="text-caption text-text-tertiary">From the site desk</p>
          ) : undefined
        }
      >
        <SmackComposerSlot />
        {smackItems.length > 0 ? (
          <SmackFeed items={smackItems} className="grid grid-cols-1 sm:grid-cols-2 gap-4" />
        ) : (
          <p className="card-surface block p-4 text-body-sm text-text-tertiary">
            Nothing on the board right now.
          </p>
        )}
      </HubSection>
    </div>
  );
}

function heroDek(data: PlayoffHubData, alive: number, bowlName: string | null): string {
  const games = data.winnersGames.length;
  const prize = bowlName ?? "the title";
  if (data.roundLabel === "Championship") {
    return `Week ${data.week}. One game for ${prize}, and the Toilet Bowl crowns its own champion.`;
  }
  const byeLine =
    data.byes.length > 0
      ? ` ${data.byes.map((t) => t.name).join(" and ")} ${data.byes.length === 1 ? "is" : "are"} on bye.`
      : "";
  return `Week ${data.week}. ${alive} teams still alive for ${prize}, ${games} ${games === 1 ? "game" : "games"} this week.${byeLine}`;
}

// ---------------------------------------------------------------------------
// Cards
// ---------------------------------------------------------------------------

/**
 * "scored" covers the gap between the last snap and Sleeper recording the
 * bracket result: points on the board, no live games, no W/L yet.
 */
type GameState = "final" | "live" | "scored" | "upcoming";

function gameState(game: HubGame, live: boolean): GameState {
  if (game.decided) return "final";
  const scored = (game.teamA.points ?? 0) > 0 || (game.teamB.points ?? 0) > 0;
  if (!scored) return "upcoming";
  return live ? "live" : "scored";
}

function StateBadge({ state }: { state: GameState }) {
  if (state === "live") return <LiveIndicator />;
  if (state === "final") {
    return <span className="text-caption font-semibold text-text-secondary">Final</span>;
  }
  return null;
}

function seedRecord(t: HubTeam, showSeed: boolean): string {
  return showSeed && t.seed != null ? `${t.seed} seed · ${t.record}` : t.record;
}

function h2hLineOf({ h2h, teamA, teamB }: HubGame): string {
  if (!h2h) return "First-ever meeting";
  return formatH2HLine(
    h2h,
    teamA.abbreviation ?? teamAcronym(teamA.name),
    teamB.abbreviation ?? teamAcronym(teamB.name),
  );
}

/**
 * Marquee card for a winners-bracket game: the Game of the week treatment.
 * `undercard` drops the gold for the 3rd place game, so nothing competes with
 * the championship stage above it.
 */
function PlayoffGameCard({
  game,
  live,
  undercard = false,
}: {
  game: HubGame;
  live: boolean;
  undercard?: boolean;
}) {
  const { teamA, teamB } = game;
  const state = gameState(game, live);
  const h2hLine = h2hLineOf(game);
  const { story } = game;
  return (
    <article
      data-testid="playoff-game"
      className={`card-surface ${undercard ? "p-4 md:p-6" : "card-tint-gold card-glows p-6 md:p-8"}`}
    >
      <div className="relative">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
          <div className="min-w-0">
            <p className="text-caption font-semibold text-text-tertiary">
              <MonoNums text={story.meta} />
            </p>
            <h3 className={`mt-1 font-serif text-h2 ${undercard ? "text-text-primary" : "text-accent-gold"}`} data-story={story.key}>
              {story.title}
            </h3>
            <p className="mt-1 text-body-sm text-text-secondary">
              <MonoNums text={story.why ? `${story.why}. ${h2hLine}` : h2hLine} />
            </p>
          </div>
          <StateBadge state={state} />
        </div>

        <div className={undercard ? "mt-4 grid gap-x-8 gap-y-2 md:grid-cols-2" : "mt-6 space-y-4"}>
          <ScoreRow team={teamA} game={game} state={state} compact={undercard} />
          <ScoreRow team={teamB} game={game} state={state} compact={undercard} />
        </div>

        <hr className="mt-6 border-divider" />
        <div className="mt-4">
          <p className="text-caption text-text-tertiary">
            {PLAYOFF_HUB_COPY.playersToWatch} &middot;{" "}
            <MonoNums text={PLAYOFF_HUB_COPY.hotWindow(HOT_WINDOW_WEEKS)} />
          </p>
          <div className="mt-3 grid grid-cols-1 gap-4 sm:grid-cols-2">
            <HotPlayers team={teamA} compact={undercard} />
            <HotPlayers team={teamB} compact={undercard} />
          </div>
        </div>
      </div>
    </article>
  );
}

function ScoreRow({
  team,
  game,
  state,
  compact = false,
}: {
  team: HubTeam;
  game: HubGame;
  state: GameState;
  compact?: boolean;
}) {
  // Winners bracket: "advanced" is the winner. Toilet Bowl: it is the team
  // that LOST and sank, so the W/L letters follow the scoreboard there.
  const other = team === game.teamA ? game.teamB : game.teamA;
  const won =
    state === "final" &&
    (game.bracketType === "winners"
      ? team.advanced
      : (team.points ?? 0) > (other.points ?? 0));
  return (
    <div className="flex items-center gap-3">
      <TeamLink
        slug={team.slug}
        className="flex min-h-11 min-w-0 flex-1 items-center gap-3 text-text-primary"
      >
        <FranchiseLogo
          slug={team.slug}
          name={team.name}
          abbreviation={team.abbreviation ?? undefined}
          brandingColor={team.brandingColor ?? undefined}
          avatarUrl={team.avatarUrl}
          size={compact ? 28 : 48}
          decorative
        />
        <span className="min-w-0">
          <span
            className={`block truncate font-semibold ${compact ? "text-body-sm" : "text-h3"}`}
          >
            {team.name}
          </span>
          <span className="block text-caption text-text-tertiary">
            <MonoNums text={seedRecord(team, game.bracketType === "winners")} />
          </span>
        </span>
      </TeamLink>
      {state !== "upcoming" && (
        <span className="flex shrink-0 items-baseline gap-2">
          {state === "final" && (
            <span
              className={`text-caption font-semibold ${won ? "text-accent-green" : "text-accent-warm"}`}
            >
              {won ? "W" : "L"}
            </span>
          )}
          <span
            className={`text-stat tabular-nums ${compact ? "text-body" : "text-h3"} ${
              won || state === "live" ? "text-text-primary" : "text-text-secondary"
            }`}
          >
            {(team.points ?? 0).toFixed(1)}
          </span>
        </span>
      )}
    </div>
  );
}

function HotPlayers({ team, compact = false }: { team: HubTeam; compact?: boolean }) {
  return (
    <div className="min-w-0">
      <div className="flex items-center gap-2">
        <FranchiseLogo
          slug={team.slug}
          name={team.name}
          abbreviation={team.abbreviation ?? undefined}
          brandingColor={team.brandingColor ?? undefined}
          avatarUrl={team.avatarUrl}
          size={20}
          decorative
        />
        <span className="truncate text-caption font-semibold text-text-secondary">{team.name}</span>
      </div>
      {team.hotPlayers.length === 0 ? (
        <p className="mt-2 text-caption text-text-tertiary">No recent form to show</p>
      ) : (
        <HotPlayerList team={team} compact={compact} />
      )}
    </div>
  );
}

function HotPlayerList({ team, compact }: { team: HubTeam; compact: boolean }) {
  return (
    <ul className="mt-2 space-y-2" aria-label={`${team.name} players to watch`}>
      {team.hotPlayers.map((p) => (
        <li key={p.playerId}>
          <PlayerLink playerId={p.playerId} className="flex min-h-11 items-center gap-3">
            <PlayerHeadshot
              playerId={p.playerId}
              name={p.name}
              size={compact ? 36 : 44}
              nflTeam={p.nflTeam}
              decorative
            />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-body-sm font-semibold text-text-primary">
                {p.name}{" "}
                <span className="font-normal text-text-tertiary">{p.position ?? "?"}</span>
              </span>
              <span className="mt-0.5 flex flex-wrap gap-x-3 text-caption" data-testid="hot-weeks">
                {p.weeks.map((w) => (
                  <span key={w.week} className="whitespace-nowrap">
                    <span className="text-text-tertiary">
                      Wk <span className="font-mono tabular-nums">{w.week}</span>
                    </span>{" "}
                    {w.bye ? (
                      <span className="font-semibold text-text-tertiary">Bye</span>
                    ) : (
                      <span className="font-mono tabular-nums text-text-secondary">
                        {(w.points ?? 0).toFixed(1)}
                      </span>
                    )}
                  </span>
                ))}
              </span>
            </span>
            <span className="shrink-0 text-right">
              <span className="block text-stat tabular-nums text-body text-text-primary">
                {p.average.toFixed(1)}
              </span>
              <span className="block text-caption text-text-tertiary">
                {p.games === p.weeks.length ? (
                  "per game"
                ) : (
                  <>
                    in <span className="font-mono tabular-nums">{p.games}</span>{" "}
                    {p.games === 1 ? "game" : "games"}
                  </>
                )}
              </span>
            </span>
          </PlayerLink>
        </li>
      ))}
    </ul>
  );
}

/** Compact Toilet Bowl callout: scoreline plus each side's form players. */
function ToiletBowlCard({ game, live }: { game: HubGame; live: boolean }) {
  const state = gameState(game, live);
  return (
    <article data-testid="toilet-bowl-game" className="card-surface card-tint-warm p-4 md:p-6">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-caption font-semibold text-text-tertiary">
            <MonoNums text={game.story.meta} />
          </p>
          <h3 className="mt-1 font-serif text-h3 text-accent-warm" data-story={game.story.key}>
            {game.story.title}
          </h3>
          {game.story.why && (
            <p className="mt-1 text-caption text-text-secondary">
              <MonoNums text={game.story.why} />
            </p>
          )}
        </div>
        <StateBadge state={state} />
      </div>
      <div className="mt-3 space-y-2">
        <ScoreRow team={game.teamA} game={game} state={state} compact />
        <ScoreRow team={game.teamB} game={game} state={state} compact />
      </div>
      <hr className="mt-4 border-divider" />
      <p className="mt-3 text-caption text-text-tertiary">
        {PLAYOFF_HUB_COPY.playersToWatch} &middot;{" "}
        <MonoNums text={PLAYOFF_HUB_COPY.hotWindow(HOT_WINDOW_WEEKS)} />
      </p>
      <div className="mt-3 space-y-4">
        <HotPlayers team={game.teamA} compact />
        <HotPlayers team={game.teamB} compact />
      </div>
    </article>
  );
}

// ---------------------------------------------------------------------------
// Rookie draft order
// ---------------------------------------------------------------------------

const DRAFT_ROW =
  "flex min-h-[52px] items-center gap-3 px-4 py-2 transition-[background-color,scale] duration-150 hover:bg-surface-muted active:scale-[0.99] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

function StatusChip({ status }: { status: HubDraftRow["status"] }) {
  const tone =
    status === "locked"
      ? "border-accent-green/40 text-accent-green"
      : "border-accent-gold/40 text-accent-gold";
  return (
    <span
      data-testid="draft-status"
      className={`inline-flex h-6 shrink-0 items-center rounded-full border px-2 text-caption font-semibold ${tone}`}
    >
      {status === "locked" ? PLAYOFF_HUB_COPY.locked : PLAYOFF_HUB_COPY.projected}
    </span>
  );
}

const BASIS_LABEL: Record<HubDraftRow["basis"], string> = {
  "non-playoff (Max PF)": "Toilet Bowl",
  "5th/6th place (Max PF)": "Wild Card loser",
  "4th place": "4th place",
  "3rd place": "3rd place",
  "2nd place": "Runner-up",
  champion: "Champion",
};

function DraftRow({ row }: { row: HubDraftRow }) {
  const holder = row.owner ?? row.slot;
  const usesMaxPf = row.basis === "non-playoff (Max PF)" || row.basis === "5th/6th place (Max PF)";
  const sub = row.owner
    ? `via ${row.slot.name} · ${BASIS_LABEL[row.basis]}`
    : `${row.slot.record} · ${BASIS_LABEL[row.basis]}`;
  return (
    <li data-testid="draft-row" data-status={row.status} data-traded={row.owner ? "true" : "false"}>
      <Link href={`/teams/${holder.slug}`} className={DRAFT_ROW}>
        <span className="w-6 shrink-0 text-center font-mono text-body-sm font-bold tabular-nums text-text-secondary">
          {row.pick}
        </span>
        <FranchiseLogo
          slug={holder.slug}
          name={holder.name}
          abbreviation={holder.abbreviation ?? undefined}
          brandingColor={holder.brandingColor ?? undefined}
          avatarUrl={holder.avatarUrl}
          size={28}
          decorative
        />
        <span className="min-w-0 flex-1">
          <span className="block truncate text-body-sm font-semibold text-text-primary">
            {holder.name}
          </span>
          <span className="block truncate text-caption text-text-tertiary">
            <MonoNums text={sub} />
          </span>
        </span>
        {row.status === "projected" && <StatusChip status={row.status} />}
        {usesMaxPf && (
          <span className="shrink-0 text-right text-caption text-text-tertiary">
            <span className="block font-mono text-body-sm tabular-nums text-text-secondary">
              {row.slot.maxPointsFor != null
                ? row.slot.maxPointsFor.toLocaleString("en-US", {
                    minimumFractionDigits: 1,
                    maximumFractionDigits: 1,
                  })
                : "-"}
            </span>
            Max PF
          </span>
        )}
      </Link>
    </li>
  );
}

function DraftOrderCard({ rows, year }: { rows: HubDraftRow[]; year: number }) {
  // Picks lock as results land: 1-6 from the standings, then 7-8 after the
  // Wild Card games, and so on. The rest stay projected.
  const locked = rows.filter((r) => r.status === "locked");
  const bracketSet = rows.filter((r) => r.status !== "locked");
  const allFromStandings = locked.every((r) => r.basis === "non-playoff (Max PF)");
  return (
    <HubSection
      kicker={<MonoNums text={PLAYOFF_HUB_COPY.draftOrder(year)} />}
      action={
        <Link
          href="/drafts"
          className={`${buttonVariants({ variant: "quiet", size: "sm" })} -mr-3`}
        >
          Drafts
          <ChevronRight aria-hidden="true" strokeWidth={2} data-icon="inline-end" />
        </Link>
      }
    >
      <div data-testid="playoff-draft-order" className="card-surface overflow-hidden">
        {locked.length > 0 && (
          <>
            <div className="flex items-center justify-between gap-3 px-4 pt-4 pb-1">
              <h3 className="text-body-sm font-semibold text-text-primary">
                <MonoNums text={`Picks 1-${locked.length}`} />
              </h3>
              <StatusChip status="locked" />
            </div>
            <p className="px-4 pb-2 text-caption text-text-tertiary">
              {allFromStandings ? PLAYOFF_HUB_COPY.draftLockedHead : PLAYOFF_HUB_COPY.draftLockedHeadLater}
            </p>
            <ol className="divide-y divide-divider">
              {locked.map((r) => (
                <DraftRow key={r.pick} row={r} />
              ))}
            </ol>
          </>
        )}
        {bracketSet.length > 0 && (
          <div className={locked.length > 0 ? "border-t border-border" : undefined}>
            <div className="px-4 pt-4 pb-1">
              <h3 className="text-body-sm font-semibold text-text-primary">
                <MonoNums text={`Picks ${locked.length + 1}-${rows.length}`} />
              </h3>
              <p className="text-caption text-text-tertiary">{PLAYOFF_HUB_COPY.draftProjectedHead}</p>
            </div>
            <ol className="divide-y divide-divider">
              {bracketSet.map((r) => (
                <DraftRow key={r.pick} row={r} />
              ))}
            </ol>
          </div>
        )}
      </div>
    </HubSection>
  );
}

/**
 * Mercy rule, Photo finish and Boom game from last week's BRACKET games (the
 * matchups table pairs playoff weeks by Sleeper's schedule). A team with no
 * bracket game that week, such as a bye, is left out.
 */
function bracketSuperlatives(results: MatchupResult[]): WeeklySuperlatives {
  if (results.length === 0) {
    return { closestWin: null, biggestBlowout: null, highestScorer: null, lowestScorer: null };
  }
  const byMargin = [...results].sort((a, b) => a.margin - b.margin);
  const top = [...results].sort((a, b) => b.winnerScore - a.winnerScore)[0];
  return {
    closestWin: byMargin[0],
    biggestBlowout: byMargin.length > 1 ? byMargin[byMargin.length - 1] : null,
    highestScorer: { franchiseName: top.winner, franchiseSlug: top.winnerSlug, points: top.winnerScore },
    lowestScorer: null,
  };
}
