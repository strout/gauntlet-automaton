import { delay } from "@std/async";
import { Client, TextChannel } from "discord.js";
import { z } from "zod";
import { CONFIG } from "../../../config.ts";
import {
  getMatchAnnouncer,
  type MatchAnnouncer,
} from "../../../match_announcer.ts";
import { type LeagueSheet, MATCHTYPE, ROW, ROWNUM } from "../../../standings.ts";
import {
  checkTrkAssimilation,
  markedTrkAssimilationCards,
} from "./assimilation.ts";
import { type BorgReport, setBorgMatchCell } from "./borg-matches.ts";
import { addToTrkCollective } from "./collective.ts";
import {
  offerTrkPlanet,
  remindTrkBorgCard,
  resumeTrkPlanets,
  trkNeedsBorgCardReminder,
} from "./comeback.ts";
import { MATCH_ANNOUNCED_COLUMN, trkSheet } from "./constants.ts";
import { assignTrkEntropy } from "./entropy.ts";
import {
  borgMatchesPlayed,
  borgMatchesStillNeeded,
  FEDERATION_MATCH_WEEKS,
  federationMatchOverplayed,
  livingPlayers,
  playerIsEliminated,
} from "./federation-cap.ts";
import { lossAnnounced, lossOrdinals, readTrkLossSheets } from "./losses.ts";
import type { TrkLoss } from "./losses.ts";

const POLL_MS = 30_000;
/** Assimilation is checked on every other match poll, so about once a minute. */
const ASSIMILATION_EVERY = 2;
/** Entropy week check. Weeks end on a clock, so this does not need the match poll. */
const ENTROPY_EVERY = 20;

/** Player Database column: matches still allowed under this week's max. */
const MATCHES_UNDER_MAX = "MATCHES <Max";
/**
 * Written when a reported Federation match used a slot reserved for the Borg.
 * The Player Database formula sets MATCHES <Max to 0 at 11 losses, so an
 * eliminating loss used to be marked with this and then skipped.
 */
const FEDERATION_OVERPLAY_MARK = "Rejected: Federation overplay";

const playerExtras = {
  [MATCHES_UNDER_MAX]: z.unknown().transform((value): number | null => {
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim() !== "") {
      const parsed = Number(value);
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  }),
};

/** Poll TRK matches, and assimilation on every other pass. */
export async function watchTrkMatches(client: Client): Promise<never> {
  const sheet = trkSheet();
  const announcer = getMatchAnnouncer(sheet, "trk");
  let polls = 0;
  while (true) {
    const assimilation = polls % ASSIMILATION_EVERY === 0;
    console.log(
      assimilation
        ? "[trk] Checking matches and assimilation…"
        : "[trk] Checking matches…",
    );
    if (polls % ENTROPY_EVERY === 0) {
      try {
        await assignTrkEntropy(sheet);
      } catch (err) {
        console.error("[trk] entropy assignment error:", err);
      }
    }
    try {
      await announceTrkMatches(client, announcer);
    } catch (err) {
      console.error("[trk] match watch error:", err);
    }
    if (assimilation) {
      try {
        await checkTrkAssimilation(client, sheet);
      } catch (err) {
        console.error("[trk] assimilation watch error:", err);
      }
    }
    polls++;
    await delay(POLL_MS);
  }
}

/**
 * Unannounced match losses: announce the result and, unless the loser is
 * eliminated, ask them to station a planet once they have a valid Borg card.
 * A first loss with no valid Assimilation row asks them to pick that card,
 * and the planet and pack stay held until they do.
 */
export async function announceTrkMatches(
  client: Client,
  announcer: MatchAnnouncer,
): Promise<void> {
  try {
    const sheet = announcer.sheet;
    const [players, quotas, loaded] = await Promise.all([
      sheet.getPlayers(playerExtras),
      sheet.getQuotas(),
      readTrkLossSheets(sheet),
    ]);
    const matchTable = loaded.matches;
    const losses = loaded.losses;
    const living = livingPlayers(players.rows);

    const matches = {
      rows: matchTable.rows,
      headers: {
        match: matchTable.headers,
        entropy: [] as string[],
      },
      headerColumns: {
        match: matchTable.headerColumns,
        entropy: {} as Record<string, number>,
      },
      sheetName: {
        match: "Matches" as const,
        entropy: "Entropy" as const,
      },
    };

    const packGenChannel = await client.channels.fetch(
      CONFIG.PACKGEN_CHANNEL_ID,
    );
    if (!(packGenChannel instanceof TextChannel)) {
      console.error("[trk] Could not find pack generation channel");
      return;
    }

    await resumeTrkPlanets(client, sheet, packGenChannel, losses);
    const assimilationCard = assimilationCards(sheet);

    for (const match of matches.rows) {
      if (match[MATCHTYPE] !== "match") continue;
      const announcedColumn =
        matches.headerColumns.match[MATCH_ANNOUNCED_COLUMN];
      const announcedRaw = announcedColumn === undefined
        ? undefined
        : match[ROW][announcedColumn];
      // An earlier pass rejected this row because 11 losses zeros MATCHES <Max.
      // Open it again so the elimination can still be announced.
      const reopenElimination = announcedRaw === FEDERATION_OVERPLAY_MARK;
      if (match[MATCH_ANNOUNCED_COLUMN] && !reopenElimination) continue;

      const winnerName = match["Your Name"];
      const loserName = match["Loser Name"];
      const timestamp = match.Timestamp;

      const winnerInfo = players.rows.find((p) =>
        p.Identification === winnerName
      );
      const loserInfo = players.rows.find((p) =>
        p.Identification === loserName
      );

      if (!winnerInfo || !loserInfo) {
        console.warn(
          `[trk] [Row ${
            match[ROWNUM]
          }] Missing player info: ${winnerName} vs ${loserName}`,
        );
        await packGenChannel.send(
          `Error (Row ${
            match[ROWNUM]
          }): could not find standings info for match: ${winnerName} vs ${loserName}. CC: <@!${CONFIG.OWNER_ID}>`,
        );
        await announcer.markMatchHandled(
          matches,
          match,
          MATCH_ANNOUNCED_COLUMN,
          "Error: Missing Player Info",
        );
        continue;
      }

      const winnerId = winnerInfo["Discord ID"];
      const loserId = loserInfo["Discord ID"];
      if (!winnerId || !loserId) {
        console.warn(
          `[trk] [Row ${
            match[ROWNUM]
          }] Missing Discord ID: ${winnerName} vs ${loserName}`,
        );
        await packGenChannel.send(
          `Error (Row ${
            match[ROWNUM]
          }): could not find discord ID for match: ${winnerName} vs ${loserName}. CC: <@!${CONFIG.OWNER_ID}>`,
        );
        await announcer.markMatchHandled(
          matches,
          match,
          MATCH_ANNOUNCED_COLUMN,
          "Error: Missing Discord ID",
        );
        continue;
      }

      const winnerMention = `<@!${winnerId}>`;
      const loserMention = `<@!${loserId}>`;
      const eliminated = loserInfo.Losses >= CONFIG.MAX_LOSSES;
      if (reopenElimination && !eliminated) continue;

      const currentQuota = quotas.find((q) =>
        q.fromDate <= timestamp && q.toDate >= timestamp
      );

      const alreadyPlayed = currentQuota
        ? matches.rows.some((m) => {
          if (m[MATCHTYPE] !== "match") return false;
          if (m[ROWNUM] === match[ROWNUM]) return false;
          if (
            m.Timestamp < currentQuota.fromDate ||
            m.Timestamp > currentQuota.toDate
          ) return false;
          return (
            (m["Your Name"] === winnerName && m["Loser Name"] === loserName) ||
            (m["Your Name"] === loserName && m["Loser Name"] === winnerName)
          );
        })
        : false;

      if (alreadyPlayed) {
        await packGenChannel.send(
          `Match report rejected (Row ${
            match[ROWNUM]
          }):\n* ${loserMention} and ${winnerMention} have already played this week.`,
        );
        await announcer.markMatchHandled(
          matches,
          match,
          MATCH_ANNOUNCED_COLUMN,
          "Rejected: Duplicate",
        );
        continue;
      }

      // The column already includes this match. Zero is the match that
      // fills the cap. A negative value means the player was already there.
      const overLimit = [winnerInfo, loserInfo].filter((player) => {
        const remaining = player[MATCHES_UNDER_MAX];
        return remaining !== null && remaining < 0;
      });
      const federationOverplay = currentQuota &&
          FEDERATION_MATCH_WEEKS.has(currentQuota.week)
        ? [winnerInfo, loserInfo].filter((player) => {
          // 11 losses forces MATCHES <Max to 0. That is not a Borg reservation.
          if (playerIsEliminated(player)) return false;
          const opponentName = player.Identification === winnerName
            ? loserName
            : winnerName;
          if (!living.has(opponentName)) return false;
          const remaining = player[MATCHES_UNDER_MAX];
          if (remaining === null) return false;
          const borgPlayed = borgMatchesPlayed(
            player.Identification,
            loaded.borg,
            currentQuota,
          );
          return federationMatchOverplayed(remaining, borgPlayed);
        })
        : [];
      if (federationOverplay.length > 0) {
        const lines = federationOverplay.map((player) =>
          `* <@!${
            player["Discord ID"]
          }> has to save their remaining matches for the Borg.`
        );
        await packGenChannel.send(
          `Match report rejected (Row ${match[ROWNUM]}):\n${lines.join("\n")}`,
        );
        await announcer.markMatchHandled(
          matches,
          match,
          MATCH_ANNOUNCED_COLUMN,
          FEDERATION_OVERPLAY_MARK,
        );
        continue;
      }
      if (overLimit.length > 0) {
        const lines = overLimit.map((player) =>
          `* <@!${player["Discord ID"]}> is at their match limit for the week.`
        );
        await packGenChannel.send(
          `Match report rejected (Row ${match[ROWNUM]}):\n${lines.join("\n")}`,
        );
        await announcer.markMatchHandled(
          matches,
          match,
          MATCH_ANNOUNCED_COLUMN,
          "Rejected: Match limit",
        );
        continue;
      }

      const remindBorg = await trkNeedsBorgCardReminder(
        sheet,
        loserName,
        loserInfo.Losses,
      );
      let message = eliminated
        ? assimilationMessage(
          loserMention,
          winnerMention,
          givenName(loserInfo.Name || loserName),
          await assimilationCard(loserName),
        )
        : `${loserMention} was defeated ${match.Result} by ${winnerMention}.`;

      if (match.Notes) {
        message += `\n> ${escapeMarkdown(match.Notes)}`;
      }

      if ((winnerInfo.Streak ?? 0) >= 5) {
        message +=
          `\n${winnerMention} is on a ${winnerInfo.Streak} win streak!`;
      }

      message += weekCapLine(
        winnerMention,
        winnerName,
        winnerInfo.Wins + winnerInfo.Losses,
        winnerInfo[MATCHES_UNDER_MAX],
        currentQuota,
        living.has(loserName),
        loaded.borg,
      );
      message += weekCapLine(
        loserMention,
        loserName,
        loserInfo.Wins + loserInfo.Losses,
        loserInfo[MATCHES_UNDER_MAX],
        currentQuota,
        living.has(winnerName),
        loaded.borg,
      );

      try {
        await packGenChannel.send(message);
        if (eliminated) {
          try {
            await addToTrkCollective(sheet, loserName);
          } catch (err) {
            console.error(
              `[trk] collective update failed for ${loserName}:`,
              err,
            );
          }
        } else {
          await offerTrkPlanet({
            client,
            channel: packGenChannel,
            sheet,
            identification: loserName,
            discordId: loserId,
            opponent: winnerName,
            matchRow: match[ROWNUM],
            losses,
          });
        }
        if (remindBorg) {
          await remindTrkBorgCard(client, loserId, packGenChannel);
        }
      } catch (err) {
        console.error("[trk] Failed to send match announcement:", err);
        continue;
      }

      await announcer.markMatchHandled(
        matches,
        match,
        MATCH_ANNOUNCED_COLUMN,
        true,
      );
    }
    await announceTrkBorgMatches(
      client,
      sheet,
      packGenChannel,
      players.rows,
      loaded.borg,
      losses,
      assimilationCard,
    );
    await announceTrkEntropy(
      client,
      sheet,
      packGenChannel,
      players.rows,
      losses,
      assimilationCard,
    );
  } catch (e) {
    console.error("[trk] Error in announceTrkMatches:", e);
  }
}

/**
 * Borg Matches. A win by the player still in the league is only announced.
 * A loss is a normal loss: comeback pack, planet, and elimination.
 */
async function announceTrkBorgMatches(
  client: Client,
  sheet: LeagueSheet,
  channel: TextChannel,
  players: readonly {
    Identification: string;
    Name: string;
    Losses: number;
    "Discord ID": string;
  }[],
  reports: readonly BorgReport[],
  losses: readonly TrkLoss[],
  assimilationCard: (name: string) => Promise<string | undefined>,
): Promise<void> {
  for (const report of reports) {
    if (lossAnnounced(report.announced)) continue;
    const federation = players.find((player) =>
      player.Identification === report.federationPlayer
    );
    const federationId = `${federation?.["Discord ID"] ?? ""}`.trim();
    if (!federation || !federationId) {
      console.warn(
        `[trk] Borg Matches row ${report.sheetRow}: missing player info for ${report.federationPlayer}`,
      );
      await channel.send(
        `Error (Borg Matches row ${report.sheetRow}): could not find standings info for ${report.federationPlayer}. CC: <@!${CONFIG.OWNER_ID}>`,
      );
      await setBorgMatchCell(
        sheet,
        report.sheetRow,
        "Match Announced",
        "Error: Missing Player Info",
      );
      continue;
    }
    if (report.federationWon === undefined) {
      await channel.send(
        `Error (Borg Matches row ${report.sheetRow}): could not tell who won (${report.federationPlayer} vs ${report.borgPlayer}). CC: <@!${CONFIG.OWNER_ID}>`,
      );
      await setBorgMatchCell(
        sheet,
        report.sheetRow,
        "Match Announced",
        "Error: Unknown winner",
      );
      continue;
    }

    const borg = players.find((player) =>
      player.Identification === report.borgPlayer
    );
    const borgId = `${borg?.["Discord ID"] ?? ""}`.trim();
    const federationMention = `<@!${federationId}>`;
    const borgMention = borgId ? `<@!${borgId}>` : report.borgPlayer;
    const eliminated = !report.federationWon &&
      federation.Losses >= CONFIG.MAX_LOSSES;
    const borgSide = `${borgMention} of the Borg`;
    const federationSide = `${federationMention} of the Federation`;
    let message = eliminated
      ? assimilationMessage(
        federationSide,
        borgSide,
        givenName(federation.Name || report.federationPlayer),
        await assimilationCard(report.federationPlayer),
      )
      : report.federationWon
      ? `${borgSide} was defeated ${report.result} by ${federationSide}.`
      : `${federationSide} was defeated ${report.result} by ${borgSide}.`;
    if (report.notes) {
      message += `\n> ${escapeMarkdown(report.notes)}`;
    }

    try {
      await channel.send(message);
      if (!report.federationWon) {
        const remindBorg = await trkNeedsBorgCardReminder(
          sheet,
          report.federationPlayer,
          federation.Losses,
        );
        if (eliminated) {
          try {
            await addToTrkCollective(sheet, report.federationPlayer);
          } catch (err) {
            console.error(
              `[trk] collective update failed for ${report.federationPlayer}:`,
              err,
            );
          }
        } else {
          await offerTrkPlanet({
            client,
            channel,
            sheet,
            identification: report.federationPlayer,
            discordId: federationId,
            opponent: report.borgPlayer,
            matchRow: report.matchRow,
            losses,
          });
        }
        if (remindBorg) {
          await remindTrkBorgCard(client, federationId, channel);
        }
      }
    } catch (err) {
      console.error("[trk] Failed to send Borg match announcement:", err);
      continue;
    }
    await setBorgMatchCell(sheet, report.sheetRow, "Match Announced", true);
  }
}

/**
 * Unannounced Entropy rows. The loss counts in the same odd/even pack order
 * as a match, and a non-eliminating loss gets a planet menu.
 */
async function announceTrkEntropy(
  client: Client,
  sheet: ReturnType<typeof trkSheet>,
  channel: TextChannel,
  players: readonly {
    Identification: string;
    Name: string;
    Losses: number;
    "Discord ID": string;
  }[],
  losses: readonly TrkLoss[],
  assimilationCard: (name: string) => Promise<string | undefined>,
): Promise<void> {
  const ordinals = lossOrdinals(losses);
  for (const loss of losses) {
    if (loss[ROWNUM] >= 0) continue;
    if (lossAnnounced(loss["Match Announced"])) continue;
    const sheetRow = -loss[ROWNUM];
    const loserName = loss["Loser Name"];
    const ordinal = ordinals.get(loss[ROWNUM]);
    const loserInfo = players.find((player) =>
      player.Identification === loserName
    );
    const loserId = `${loserInfo?.["Discord ID"] ?? ""}`.trim();
    if (!loserInfo || !loserId || ordinal === undefined) {
      console.warn(
        `[trk] Entropy row ${sheetRow}: missing player info for ${loserName}`,
      );
      await channel.send(
        `Error (Entropy row ${sheetRow}): could not find standings info for ${loserName}. CC: <@!${CONFIG.OWNER_ID}>`,
      );
      await sheet.setEntropyCell(
        sheetRow,
        "Match Announced",
        "Error: Missing Player Info",
      );
      continue;
    }

    const mention = `<@!${loserId}>`;
    const eliminated = ordinal >= CONFIG.MAX_LOSSES;
    const message = eliminated
      ? assimilationMessage(
        mention,
        "ENTROPY",
        givenName(loserInfo.Name || loserName),
        await assimilationCard(loserName),
      )
      : `${mention} was defeated by ENTROPY.`;
    try {
      await channel.send(message);
      if (eliminated) {
        try {
          await addToTrkCollective(sheet, loserName);
        } catch (err) {
          console.error(
            `[trk] collective update failed for ${loserName}:`,
            err,
          );
        }
      } else {
        await offerTrkPlanet({
          client,
          channel,
          sheet,
          identification: loserName,
          discordId: loserId,
          opponent: "ENTROPY",
          matchRow: loss[ROWNUM],
          losses,
        });
      }
      if (ordinal === 1) {
        const remind = await trkNeedsBorgCardReminder(
          sheet,
          loserName,
          ordinal,
        );
        if (remind) await remindTrkBorgCard(client, loserId, channel);
      }
    } catch (err) {
      console.error("[trk] Failed to send entropy announcement:", err);
      continue;
    }
    await sheet.setEntropyCell(sheetRow, "Match Announced", true);
  }
}

/**
 * `<@loser> was eliminated by <@winner>. The Borg have assimilated James and acquired their [Card](scryfall).`
 * The link is a Scryfall exact-name search, `!"Card Name"`, so it opens in a browser.
 * With no marked Assimilation card, the acquisition clause is left off.
 */
function assimilationMessage(
  loser: string,
  winner: string,
  name: string,
  card: string | undefined,
): string {
  const line = `${loser} was eliminated by ${winner}.`;
  if (!name) return line;
  if (!card) return `${line} The Borg have assimilated ${name}.`;
  return `${line} The Borg have assimilated ${name} and acquired their ${
    scryfallCardLink(card)
  }.`;
}

/** First word of the player Name column, so "Aaron B" is "Aaron". */
function givenName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? "";
}

/** One Assimilation read, shared by every elimination in this pass. */
function assimilationCards(
  sheet: ReturnType<typeof trkSheet>,
): (name: string) => Promise<string | undefined> {
  let cards: ReadonlyMap<string, string> | undefined;
  return async (name) => {
    if (!cards) {
      try {
        cards = await markedTrkAssimilationCards(sheet);
      } catch (err) {
        console.error("[trk] could not read Assimilation cards:", err);
        cards = new Map();
      }
    }
    return cards.get(name);
  };
}

/**
 * Weeks 5 and 6 say when every match still under the max has to be against
 * the Borg. Other weeks keep the cumulative weekly max.
 * `remaining` already includes the match being announced.
 */
function weekCapLine(
  mention: string,
  identification: string,
  matchesPlayed: number,
  remaining: number | null,
  quota:
    | { week: number; fromDate: number; toDate: number; matchesMax: number }
    | undefined,
  againstFederation: boolean,
  reports: readonly BorgReport[],
): string {
  if (!quota) return "";
  if (FEDERATION_MATCH_WEEKS.has(quota.week)) {
    if (!againstFederation || remaining === null || remaining <= 0) {
      if (matchesPlayed >= quota.matchesMax) {
        return `\n${mention} is done for the week.`;
      }
      return "";
    }
    const stillNeeded = borgMatchesStillNeeded(
      borgMatchesPlayed(identification, reports, quota),
    );
    if (remaining > stillNeeded) return "";
    return `\n${mention} has no Federation matches remaining. Their other matches must be against the Borg.`;
  }
  if (matchesPlayed >= quota.matchesMax) {
    return `\n${mention} is done for the week.`;
  }
  return "";
}

/** Discord link to the Scryfall search `!"card name"`. */
function scryfallCardLink(card: string): string {
  const query = `!"${card.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const url = `https://scryfall.com/search?q=${encodeURIComponent(query)}`;
  const label = card.replaceAll("\\", "\\\\").replaceAll("]", "\\]");
  return `[${label}](${url})`;
}

function escapeMarkdown(str: string): string {
  return str.replace(
    /([^a-zA-Z0-9 ])/g,
    (x) => (x.charCodeAt(0) > 127 ? x : "\\" + x),
  );
}
