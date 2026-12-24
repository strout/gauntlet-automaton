import { Client } from "discord.js";
import { getMatchAnnouncer } from "../../match_announcer.ts";
import { LeagueSetup } from "../setup.ts";
import { mb1Sheet } from "./constants.ts";
import { watchMb1Matches } from "./match-watch.ts";
import { mb1UnwrapHandler } from "./unwrap.ts";

/** MB1 background watch: match reports and entropy on the live sheet. */
function watchMb1(client: Client): Promise<void> {
  return watchMb1Matches(client);
}

/**
 * Mystery Booster (MB1), the live league.
 * Players claim a pre-rolled pool with `!unwrap` in general chat.
 * A non-eliminating loss is one `!mb1` pack. The bot copies that report
 * into its own sealeddeck.tech pool and records the link.
 */
export function setup(): Promise<LeagueSetup> {
  const sheet = mb1Sheet();
  return Promise.resolve({
    name: "mb1",
    sheet,
    announcer: getMatchAnnouncer(sheet, "mb1"),
    watch: watchMb1,
    messageHandlers: [mb1UnwrapHandler],
    interactionHandlers: [],
  });
}
