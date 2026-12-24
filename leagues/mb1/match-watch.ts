import { delay } from "@std/async";
import { Client, TextChannel } from "discord.js";
import { CONFIG } from "../../config.ts";
import { getEntropyAnnouncer } from "../../entropy.ts";
import { getMatchAnnouncer } from "../../match_announcer.ts";
import { MATCHTYPE, ROWNUM } from "../../standings.ts";
import {
  MATCH_ANNOUNCED_COLUMN,
  MB1_COMEBACK_PACK_CMD,
  MB1_ENTROPY_PACK_CMD,
  mb1Sheet,
} from "./constants.ts";
import { mb1PackLinkMessage, waitForMb1Pack } from "./pack.ts";

const POLL_MS = 30_000;

/** Poll MB1 matches and entropy on the live sheet. */
export async function watchMb1Matches(client: Client): Promise<never> {
  const sheet = mb1Sheet();
  const announcer = getMatchAnnouncer(sheet, "mb1");
  const entropy = getEntropyAnnouncer(sheet, "mb1", MB1_ENTROPY_PACK_CMD, {
    waitForPack: waitForMb1Pack,
    packLinkMessage: mb1PackLinkMessage,
  });

  while (true) {
    try {
      await entropy.process(client);
      await announceMb1Matches(client, announcer);
    } catch (err) {
      console.error("[mb1] match watch error:", err);
    }
    await delay(POLL_MS);
  }
}

/**
 * Unannounced match losses: post `!mb1` for the loser (unless eliminated),
 * copy the cards from Booster Tutor's report into our own sealeddeck pool,
 * and record that pack on Pool Changes.
 */
export async function announceMb1Matches(
  client: Client,
  announcer: ReturnType<typeof getMatchAnnouncer>,
): Promise<void> {
  console.log("[mb1] Checking for matches to announce…");

  try {
    const sheet = announcer.sheet;
    const [quotas, matchTable] = await Promise.all([
      sheet.getQuotas(),
      sheet.getMatches(),
    ]);
    const players = await sheet.getPlayers();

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
      console.error("[mb1] Could not find pack generation channel");
      return;
    }

    let poolChanges = await sheet.getPoolChanges();

    for (const match of matches.rows) {
      if (match[MATCHTYPE] !== "match") continue;
      if (match[MATCH_ANNOUNCED_COLUMN]) continue;

      const winnerName = match["Your Name"];
      const loserName = match["Loser Name"];
      const result = match.Result;
      const note = match.Notes;
      const timestamp = match.Timestamp;

      const winnerInfo = players.rows.find((p) =>
        p.Identification === winnerName
      );
      const loserInfo = players.rows.find((p) =>
        p.Identification === loserName
      );

      if (!winnerInfo || !loserInfo) {
        console.warn(
          `[mb1] [Row ${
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
          `[mb1] [Row ${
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

      const eliminated = loserInfo.Losses >= CONFIG.MAX_LOSSES;
      let message = eliminated
        ? `${loserMention} was eliminated by ${winnerMention}.`
        : `${MB1_COMEBACK_PACK_CMD} ${loserMention} was defeated ${result} by ${winnerMention}.`;

      if (note) {
        message += `\n> ${escapeMarkdown(note)}`;
      }

      if ((winnerInfo.Streak ?? 0) >= 5) {
        message +=
          `\n${winnerMention} is on a ${winnerInfo.Streak} win streak!`;
      }

      const winnerMatchesPlayed = winnerInfo.Wins + winnerInfo.Losses;
      const loserMatchesPlayed = loserInfo.Wins + loserInfo.Losses;
      if (currentQuota && winnerMatchesPlayed >= currentQuota.matchesMax) {
        message += `\n${winnerMention} is done for the week.`;
      }
      if (currentQuota && loserMatchesPlayed >= currentQuota.matchesMax) {
        message += `\n${loserMention} is done for the week.`;
      }

      try {
        const sentMessage = await packGenChannel.send(message);

        if (!eliminated) {
          try {
            const packResult = await waitForMb1Pack(
              Promise.resolve(sentMessage),
            );
            if ("success" in packResult) {
              await sheet.recordPackAddition(
                loserName,
                packResult.success,
                `Loss against ${winnerName}`,
                poolChanges,
              );
              await packGenChannel.send(
                mb1PackLinkMessage(loserMention, packResult.success.poolId),
              );
            } else if ("error" in packResult) {
              console.error(
                `[mb1] Booster Tutor error for ${loserName}: ${packResult.error}`,
              );
            }
          } catch (e) {
            console.error(`[mb1] Failed to record pack for ${loserName}:`, e);
          }
          poolChanges = await sheet.getPoolChanges();
        }
      } catch (err) {
        console.error("[mb1] Failed to send pack generation command:", err);
        continue;
      }

      await announcer.markMatchHandled(
        matches,
        match,
        MATCH_ANNOUNCED_COLUMN,
        true,
      );
    }
  } catch (e) {
    console.error("[mb1] Error in announceMb1Matches:", e);
  }
}

function escapeMarkdown(str: string): string {
  return str.replace(
    /([^a-zA-Z0-9 ])/g,
    (x) => (x.charCodeAt(0) > 127 ? x : "\\" + x),
  );
}
