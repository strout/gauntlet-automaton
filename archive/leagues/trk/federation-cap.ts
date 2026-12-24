import { CONFIG } from "../../../config.ts";
import { countsAsLoss } from "./losses.ts";

/**
 * Weeks 5 and 6. Two matches that week are against the Borg. Any matches
 * left under the cumulative max, including ones carried over from an earlier
 * week, can be against players still in the Federation.
 */
export const FEDERATION_MATCH_WEEKS: ReadonlySet<number> = new Set([5, 6]);
export const BORG_MATCHES_REQUIRED = 2;

interface Standing {
  readonly Identification: string;
  readonly Losses: number;
  readonly "TOURNAMENT STATUS": string;
}

export interface WeekWindow {
  readonly fromDate: number;
  readonly toDate: number;
}

interface BorgMatch {
  readonly timestamp: number;
  readonly federationPlayer: string;
  /** Undefined when the winner cell is not a Borg or Federation result. */
  readonly federationWon: boolean | undefined;
  readonly announced: unknown;
}

/** True when this player is out of the league and plays as part of the Borg. */
export function playerIsEliminated(player: Standing): boolean {
  return player.Losses >= CONFIG.MAX_LOSSES ||
    player["TOURNAMENT STATUS"] === "Eliminated";
}

/** Identifications of players who are still in the league. */
export function livingPlayers(
  players: readonly Standing[],
): ReadonlySet<string> {
  const names = new Set<string>();
  for (const player of players) {
    if (!playerIsEliminated(player)) names.add(player.Identification);
  }
  return names;
}

/** Borg Matches this week in which this player represented the Federation. */
export function borgMatchesPlayed(
  identification: string,
  reports: readonly BorgMatch[],
  week: WeekWindow,
): number {
  let count = 0;
  for (const report of reports) {
    if (report.federationPlayer !== identification) continue;
    if (report.timestamp < week.fromDate || report.timestamp > week.toDate) {
      continue;
    }
    if (report.federationWon === undefined) continue;
    if (!countsAsLoss(report.announced)) continue;
    count++;
  }
  return count;
}

/** Borg matches still required this week. Extra matches already played do not add a debt. */
export function borgMatchesStillNeeded(played: number): number {
  return Math.max(0, BORG_MATCHES_REQUIRED - played);
}

/**
 * `remaining` is MATCHES <Max before this match is on the sheet. The match
 * fits when one Federation game would still leave the Borg matches unplayed.
 */
export function federationMatchFits(
  remaining: number,
  borgPlayed: number,
): boolean {
  return remaining > borgMatchesStillNeeded(borgPlayed);
}

/**
 * `remaining` already includes the reported match. The match overplayed the
 * Federation when fewer slots are left than Borg matches still required.
 */
export function federationMatchOverplayed(
  remaining: number,
  borgPlayed: number,
): boolean {
  return remaining < borgMatchesStillNeeded(borgPlayed);
}
