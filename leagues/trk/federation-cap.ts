import { CONFIG } from "../../config.ts";
import { countsAsLoss } from "./losses.ts";

/**
 * In these weeks a player still in the league may play only this many matches
 * against other players who are also still in. The rest of the weekly max is
 * played against the Borg and reported on Borg Matches.
 */
export const FEDERATION_MATCH_WEEKS: ReadonlySet<number> = new Set([5, 6]);
export const FEDERATION_MATCH_CAP = 3;

interface Standing {
  readonly Identification: string;
  readonly Losses: number;
  readonly "TOURNAMENT STATUS": string;
}

export interface FederationMatch {
  readonly Timestamp: number;
  readonly "Your Name": string;
  readonly "Loser Name": string;
  readonly "Match Announced": unknown;
}

export interface WeekWindow {
  readonly fromDate: number;
  readonly toDate: number;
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

/**
 * Matches on the Matches tab, in this week, against an opponent who is still
 * not eliminated. Rejected rows are left out. Borg Matches are not in this list.
 */
export function federationMatchesPlayed(
  identification: string,
  matches: readonly FederationMatch[],
  week: WeekWindow,
  living: ReadonlySet<string>,
): number {
  let count = 0;
  for (const match of matches) {
    if (match.Timestamp < week.fromDate || match.Timestamp > week.toDate) {
      continue;
    }
    if (!countsAsLoss(match["Match Announced"])) continue;
    const opponent = opponentOf(
      identification,
      match["Your Name"],
      match["Loser Name"],
    );
    if (!opponent || !living.has(opponent)) continue;
    count++;
  }
  return count;
}

function opponentOf(
  player: string,
  winner: string,
  loser: string,
): string | undefined {
  if (winner === player) return loser;
  if (loser === player) return winner;
  return undefined;
}
