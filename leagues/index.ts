import { setup as setupMb1 } from "./mb1/mb1.ts";
import { mirroredPackHandler } from "./mirrored-pack.ts";
import { CombinedLeagueSetup, combineSetups } from "./setup.ts";

export type { CombinedLeagueSetup, LeagueSetup } from "./setup.ts";
export { combineSetups, leagueByName } from "./setup.ts";

/** Active leagues. MB1 is live. TRK is archived. */
export async function setupLeagues(): Promise<CombinedLeagueSetup> {
  const setup = combineSetups([await setupMb1()]);
  return {
    ...setup,
    messageHandlers: [...setup.messageHandlers, mirroredPackHandler],
  };
}
