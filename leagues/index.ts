import { setup as setupMb1 } from "./mb1/mb1.ts";
import { mirroredPackHandler } from "./mirrored-pack.ts";
import { setup as setupTrk } from "./trk/trk.ts";
import { CombinedLeagueSetup, combineSetups } from "./setup.ts";

export type { CombinedLeagueSetup, LeagueSetup } from "./setup.ts";
export { combineSetups, leagueByName } from "./setup.ts";

/** Active leagues. TRK is live. MB1 is the upcoming league. */
export async function setupLeagues(): Promise<CombinedLeagueSetup> {
  const setup = combineSetups([await setupTrk(), await setupMb1()]);
  return {
    ...setup,
    messageHandlers: [...setup.messageHandlers, mirroredPackHandler],
  };
}
