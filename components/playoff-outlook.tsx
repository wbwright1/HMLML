import { FranchiseLogo } from "@/components/franchise-logo";
import { TeamLink } from "@/components/team-link";
import { PlayoffBracketStage } from "@/components/playoff-bracket-stage";
import {
  scenarioPaths,
  targetText,
  type ClinchStatus,
  type TeamScenario,
} from "@/lib/playoff-scenarios";
import { ordinal } from "@/lib/playoff-bracket";
import type { OutlookTeam, PlayoffOutlook } from "@/lib/queries/playoff-outlook";

// The regular-season half of /playoffs/[seasonYear]: the bracket if the
// season ended today, then every team's scenarios. Server component, no
// client JS; it renders only until Sleeper's real bracket exists.

function record(t: { wins: number; losses: number; ties: number }): string {
  return `${t.wins}-${t.losses}${t.ties > 0 ? `-${t.ties}` : ""}`;
}

function Num({ children }: { children: React.ReactNode }) {
  return <span className="font-mono tabular-nums">{children}</span>;
}

function ClinchText({ clinch }: { clinch: ClinchStatus }) {
  const tone = clinch.kind === "eliminated" ? "text-accent-warm" : "text-accent-green";
  return (
    <span data-testid="scenario-clinch" className={`text-body-sm font-semibold ${tone}`}>
      {clinch.label}
    </span>
  );
}

/** "Can finish 2nd to 4th", "Can finish 4th or miss the playoffs", ... */
function rangeText(s: TeamScenario): React.ReactNode {
  if (s.bestSeed == null) return "Out of the playoffs";
  if (s.worstSeed == null) {
    return (
      <>
        Can finish as high as <Num>{ordinal(s.bestSeed)}</Num>, or miss the playoffs
      </>
    );
  }
  if (s.bestSeed === s.worstSeed) {
    return (
      <>
        Finishes <Num>{ordinal(s.bestSeed)}</Num>
      </>
    );
  }
  return (
    <>
      Can finish <Num>{ordinal(s.bestSeed)}</Num> to <Num>{ordinal(s.worstSeed)}</Num>
    </>
  );
}

/**
 * Alternatives, one per row, with an explicit "or" between rows so a reader
 * never has to guess whether the rows are AND or OR. Inside a row, "and"
 * means both.
 */
function PathList({ lines }: { lines: string[] }) {
  return (
    <ul data-testid="scenario-paths" className="space-y-1 text-body-sm text-text-secondary">
      {lines.map((l, i) => (
        <li key={i}>
          {i > 0 && <span className="mr-1 text-caption font-semibold text-text-tertiary">or</span>}
          {l}
        </li>
      ))}
    </ul>
  );
}

function ScenarioCard({
  team,
  scenario,
  nameOf,
}: {
  team: OutlookTeam;
  scenario: TeamScenario;
  nameOf: (id: string) => string;
}) {
  const settled = scenario.targets.length === 0 && scenario.eliminatedIf.length === 0;
  return (
    <li data-testid="scenario-card" data-franchise={team.franchiseSlug} className="card-surface p-4 space-y-3">
      <div className="flex items-center gap-3">
        <FranchiseLogo
          slug={team.franchiseSlug}
          name={team.franchiseName}
          abbreviation={team.franchiseAbbreviation ?? undefined}
          brandingColor={team.franchiseBrandingColor ?? undefined}
          avatarUrl={team.avatarUrl}
          size={28}
          decorative
        />
        <div className="min-w-0 flex-1">
          <TeamLink
            slug={team.franchiseSlug}
            className="block truncate text-body font-semibold text-text-primary"
          >
            {team.franchiseName}
          </TeamLink>
          <span className="block text-caption text-text-tertiary">{rangeText(scenario)}</span>
        </div>
        <span className="shrink-0 font-mono text-body-sm tabular-nums text-text-secondary">
          {record(team)}
        </span>
      </div>

      {scenario.clinch && <ClinchText clinch={scenario.clinch} />}

      {scenario.targets.map((t) =>
        t.conditions.length > 0 || t.pointsInPlay ? (
          <div key={t.target} className="space-y-1">
            <p className="text-body-sm font-semibold text-text-primary">
              Clinches {targetText(t.target)} with
            </p>
            {t.conditions.length > 0 && (
              <PathList lines={scenarioPaths(t.conditions, team.franchiseId, nameOf)} />
            )}
            {t.pointsInPlay && (
              <p className="text-caption text-text-tertiary">
                {t.conditions.length > 0 ? "Other paths" : "Every path"} come down to a points tiebreak.
              </p>
            )}
          </div>
        ) : null
      )}

      {scenario.eliminatedIf.length > 0 && (
        <div className="space-y-1">
          <p className="text-body-sm font-semibold text-text-primary">Eliminated with</p>
          <PathList lines={scenarioPaths(scenario.eliminatedIf, team.franchiseId, nameOf)} />
        </div>
      )}

      {settled && !scenario.clinch && !scenario.certain && (
        <p className="text-caption text-text-tertiary">Depends on a points tiebreak.</p>
      )}
    </li>
  );
}

export function PlayoffOutlookSection({
  outlook,
  seasonYear,
  totalRosters,
}: {
  outlook: PlayoffOutlook;
  seasonYear: number;
  totalRosters: number | null;
}) {
  const { teams, bracket, scenarios, remainingWeeks } = outlook;
  const nameOf = (id: string) => teams.find((t) => t.franchiseId === id)?.franchiseName ?? "TBD";
  const scenarioOf = new Map((scenarios?.teams ?? []).map((s) => [s.franchiseId, s]));
  const seeded = teams.filter((t) => t.seed != null);

  // Teams still in play first (by seed, then record), settled ones after.
  const ordered = [...teams].sort((a, b) => {
    const sa = scenarioOf.get(a.franchiseId);
    const sb = scenarioOf.get(b.franchiseId);
    const outA = sa?.clinch?.kind === "eliminated" ? 1 : 0;
    const outB = sb?.clinch?.kind === "eliminated" ? 1 : 0;
    return outA - outB || (a.seed ?? 99) - (b.seed ?? 99) || b.wins - a.wins;
  });

  const weekLabel =
    remainingWeeks.length === 1 ? (
      <>
        Week <Num>{remainingWeeks[0]}</Num>
      </>
    ) : (
      "the last two weeks"
    );

  return (
    <section className="pb-8 md:pb-12 space-y-10" data-testid="playoff-outlook">
      <div className="space-y-4">
        <div>
          <p className="text-kicker text-accent-gold mb-1.5">If the season ended today</p>
          <h2 className="text-h2 text-text-primary">The projected bracket</h2>
          <p className="mt-1 text-body-sm text-text-secondary max-w-prose">
            Seeded from the current standings with the league&rsquo;s NFL tiebreakers. Division winners take
            seeds <Num>1</Num> to <Num>3</Num>; seeds <Num>1</Num> and <Num>2</Num> skip the first round.
          </p>
        </div>
        {bracket.length > 0 && (
          <PlayoffBracketStage
            rounds={bracket}
            bracketType="winners"
            seasonYear={seasonYear}
            totalRosters={totalRosters}
          />
        )}
        <ol data-testid="projected-seeds" className="card-surface divide-y divide-divider overflow-hidden">
          {seeded.map((t) => {
            const clinch = scenarioOf.get(t.franchiseId)?.clinch ?? null;
            return (
              <li key={t.franchiseId} className="flex min-h-[52px] items-center gap-3 px-4 py-2">
                <span
                  className={`w-6 shrink-0 text-center font-mono text-body-sm font-bold tabular-nums ${
                    t.seed === 1 ? "text-accent-gold" : "text-text-secondary"
                  }`}
                >
                  {t.seed}
                </span>
                <FranchiseLogo
                  slug={t.franchiseSlug}
                  name={t.franchiseName}
                  abbreviation={t.franchiseAbbreviation ?? undefined}
                  brandingColor={t.franchiseBrandingColor ?? undefined}
                  avatarUrl={t.avatarUrl}
                  size={28}
                  decorative
                />
                <span className="min-w-0 flex-1">
                  <TeamLink
                    slug={t.franchiseSlug}
                    className="block truncate text-body-sm font-semibold text-text-primary"
                  >
                    {t.franchiseName}
                  </TeamLink>
                  {clinch ? (
                    <span
                      className={`block text-caption font-semibold ${
                        clinch.kind === "eliminated" ? "text-accent-warm" : "text-accent-green"
                      }`}
                    >
                      {clinch.label}
                    </span>
                  ) : (
                    <span className="block text-caption text-text-tertiary">
                      {t.isDivisionWinner ? `${t.divisionName ?? "Division"} leader` : "Wild card"}
                    </span>
                  )}
                </span>
                <span className="shrink-0 font-mono text-body-sm tabular-nums text-text-secondary">
                  {record(t)}
                </span>
              </li>
            );
          })}
        </ol>
      </div>

      <div className="space-y-4">
        <div>
          <p className="text-kicker mb-1.5">Playoff scenarios</p>
          <h2 className="text-h2 text-text-primary">What everyone needs</h2>
          {scenarios ? (
            <p className="mt-1 text-body-sm text-text-secondary max-w-prose">
              Every way {weekLabel} can go (<Num>{scenarios.outcomes.toLocaleString("en-US")}</Num> outcomes),
              run through the tiebreakers. A clinch only shows when it holds in all of them.
            </p>
          ) : (
            <p className="mt-1 text-body-sm text-text-secondary max-w-prose">
              Scenarios open up with two weeks left in the regular season.
            </p>
          )}
        </div>
        {scenarios && (
          <ul className="grid gap-3 md:grid-cols-2">
            {ordered.map((t) => {
              const s = scenarioOf.get(t.franchiseId);
              return s ? <ScenarioCard key={t.franchiseId} team={t} scenario={s} nameOf={nameOf} /> : null;
            })}
          </ul>
        )}
      </div>
    </section>
  );
}
