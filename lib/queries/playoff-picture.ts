import { getSeasonStandings } from "@/lib/queries/seasons";
import { getPlayoffProjection, type ProjectedTeam } from "@/lib/queries/divisions";
import { computeStandingsRaceTags, type PlayoffRaceTag } from "@/lib/queries/playoff-race";
import { buildDraftWatch, showPlayoffPicture } from "@/lib/hub/playoff-picture";
import { getPickOwners } from "@/lib/queries/pick-ownership";
import { ownerOf } from "@/lib/pick-ownership";
import { getPlayoffOutlook } from "@/lib/queries/playoff-outlook";
import type { ClinchStatus } from "@/lib/playoff-scenarios";

/**
 * Detailed clinch labels ("Locked 1st seed and bye") need every remaining
 * outcome enumerated, which is only feasible in the last two weeks.
 */
const CLINCH_DETAIL_WEEKS = 2;

export interface PlayoffPictureTeam {
  franchiseId: string;
  slug: string;
  name: string;
  abbreviation: string | null;
  brandingColor: string | null;
  avatarUrl: string | null;
  wins: number;
  losses: number;
  ties: number;
  /**
   * The exact clinch, from every remaining outcome, when it can be enumerated
   * (last two weeks). It supersedes `tag` wherever it is set.
   */
  clinch: ClinchStatus | null;
}

export interface PlayoffPictureFieldRow extends PlayoffPictureTeam {
  seed: number;
  isDivisionWinner: boolean;
  tag: PlayoffRaceTag | null;
}

export interface PlayoffPictureDraftRow extends PlayoffPictureTeam {
  pick: number;
  /** Max PF of the slot's original team (it decides the pick position). */
  maxPointsFor: number | null;
  tag: PlayoffRaceTag | null;
  /** Who holds the first-round pick now, or null when it was never traded. */
  owner: PlayoffPictureTeam | null;
}

export interface PlayoffPicture {
  seasonYear: number;
  field: PlayoffPictureFieldRow[];
  firstOut: (PlayoffPictureTeam & { tag: PlayoffRaceTag | null }) | null;
  draftWatch: PlayoffPictureDraftRow[];
  bracketPicks: { from: number; to: number } | null;
}

function teamOf(t: ProjectedTeam, clinch: ClinchStatus | null): PlayoffPictureTeam {
  return {
    clinch,
    franchiseId: t.franchiseId,
    slug: t.slug,
    name: t.name,
    abbreviation: t.abbreviation ?? null,
    brandingColor: t.brandingColor ?? null,
    avatarUrl: t.avatarUrl ?? null,
    wins: t.wins,
    losses: t.losses,
    ties: t.ties,
  };
}

/**
 * The midseason hub's "Playoff picture": the projected playoff field (with
 * the provably-correct race tags) and the rookie draft order if the season
 * ended today. Null before week 8, after the regular season, or when there is
 * no projected field to show. DB errors propagate to the caller's
 * rethrowUnlessTolerable guard.
 */
export async function getPlayoffPicture(
  seasonId: number,
  seasonYear: number,
  week: number,
  playoffWeekStart: number | null | undefined,
): Promise<PlayoffPicture | null> {
  if (!showPlayoffPicture(week, playoffWeekStart)) return null;

  // The rookie draft after this season is keyed to next season's year.
  const wantDetail =
    playoffWeekStart != null && week >= playoffWeekStart - CLINCH_DETAIL_WEEKS;
  const [standings, projection, pickOwners, outlook] = await Promise.all([
    getSeasonStandings(seasonId),
    getPlayoffProjection(seasonId),
    getPickOwners(seasonYear + 1),
    wantDetail ? getPlayoffOutlook(seasonId, playoffWeekStart ?? null, null) : Promise.resolve(null),
  ]);
  const clinchById = new Map(
    (outlook?.scenarios?.teams ?? []).map((t) => [t.franchiseId, t.clinch])
  );
  const clinchOf = (id: string) => clinchById.get(id) ?? null;
  const field = projection.field.filter((t) => t.isIn && t.seed != null);
  if (standings.length === 0 || field.length === 0) return null;

  const raceTags = computeStandingsRaceTags(standings, { week, playoffWeekStart });
  const tagOf = (id: string) => raceTags.get(id) ?? null;

  const watch = buildDraftWatch(
    standings.map((s) => ({
      franchiseId: s.franchiseId,
      wins: s.wins ?? 0,
      losses: s.losses ?? 0,
      ties: s.ties ?? 0,
      maxPointsFor: s.maxPointsFor ?? null,
    })),
    field.map((t) => t.franchiseId),
  );
  const standingById = new Map(standings.map((s) => [s.franchiseId, s]));
  const standingByRoster = new Map(standings.map((s) => [Number(s.rosterId), s]));
  const asTeam = (s: (typeof standings)[number]): PlayoffPictureTeam => ({
    franchiseId: s.franchiseId,
    slug: s.franchiseSlug,
    name: s.franchiseName,
    abbreviation: s.franchiseAbbreviation ?? null,
    brandingColor: s.franchiseBrandingColor ?? null,
    avatarUrl: s.avatarUrl ?? null,
    wins: s.wins ?? 0,
    losses: s.losses ?? 0,
    ties: s.ties ?? 0,
    clinch: clinchOf(s.franchiseId),
  });

  return {
    seasonYear,
    field: [...field]
      .sort((a, b) => (a.seed ?? 99) - (b.seed ?? 99))
      .map((t) => ({
        ...teamOf(t, clinchOf(t.franchiseId)),
        seed: t.seed as number,
        isDivisionWinner: t.isDivisionWinner,
        tag: tagOf(t.franchiseId),
      })),
    firstOut: projection.firstOut
      ? { ...teamOf(projection.firstOut, clinchOf(projection.firstOut.franchiseId)), tag: tagOf(projection.firstOut.franchiseId) }
      : null,
    draftWatch: watch.entries.flatMap((e) => {
      const s = standingById.get(e.franchiseId);
      if (!s) return [];
      const ownerRoster = ownerOf(pickOwners, 1, Number(s.rosterId));
      const ownerStanding =
        ownerRoster !== Number(s.rosterId) ? standingByRoster.get(ownerRoster) : undefined;
      return [
        {
          ...asTeam(s),
          pick: e.pick,
          maxPointsFor: e.maxPointsFor,
          tag: tagOf(s.franchiseId),
          owner: ownerStanding ? asTeam(ownerStanding) : null,
        },
      ];
    }),
    bracketPicks: watch.bracketPicks,
  };
}
