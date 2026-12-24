import { Client, TextChannel } from "discord.js";
import { CONFIG } from "../../../config.ts";
import { choice } from "../../../random.ts";
import { fetchSealedDeck, type SealedDeckPool } from "../../../sealeddeck.ts";
import { sheets, sheetsWrite } from "../../../sheets.ts";
import { type LeagueSheet, ROWNUM } from "../../../standings.ts";

const ASSIMILATION_SHEET = "Assimilation";
const PLAYER_COLUMN = "Your Name";
const CARD_COLUMN = "Card to be added to Borg pool upon assimilation";
const VALID_COLUMN = "Valid?";
const MARKED_COLUMN = "Marked for pool";

const SHAMES = [
  "Your compliance has been found wanting. The Collective is disappointed.",
  "Your submission has been deemed unworthy of assimilation. Shame is now part of your designation.",
  "You have failed to meet the Collective's standards. Your inadequacy has been noted.",
  "Resistance was futile. Compliance was apparently optional.",
  "Your biological distinctiveness is no excuse for such a failure.",
  "The Collective has detected a defect. Your shame will be remembered across all drones.",
] as const;

type AssimilationRow = Awaited<
  ReturnType<LeagueSheet["readTable"]>
>["rows"][number];

/**
 * An empty Valid? cell is checked against that player's starting pool.
 * Marked for pool stays on their latest valid card. A newer valid card
 * replaces it. An invalid card does not.
 */
export async function checkTrkAssimilation(
  client: Client,
  sheet: LeagueSheet,
): Promise<void> {
  const [table, players, poolChanges] = await Promise.all([
    sheet.readTable(`${ASSIMILATION_SHEET}!A:F`),
    sheet.getPlayers(),
    sheet.getPoolChanges(),
  ]);
  const validColumn = table.headerColumns[VALID_COLUMN];
  const markedColumn = table.headerColumns[MARKED_COLUMN];
  if (validColumn === undefined) {
    throw new Error(`Assimilation tab has no "${VALID_COLUMN}" column`);
  }
  if (markedColumn === undefined) {
    throw new Error(`Assimilation tab has no "${MARKED_COLUMN}" column`);
  }

  for (const row of table.rows) {
    if (!isBlank(row[VALID_COLUMN])) continue;
    const name = cellText(row[PLAYER_COLUMN]);
    const card = cellText(row[CARD_COLUMN]);
    if (!name || !card) continue;

    const player = players.rows.find((p) => p.Identification === name);
    if (!player) {
      console.warn(
        `[trk] Assimilation row ${row[ROWNUM]}: no player named ${name}`,
      );
      continue;
    }
    const discordId = `${player["Discord ID"] ?? ""}`.trim();
    if (!discordId) {
      console.warn(
        `[trk] Assimilation row ${row[ROWNUM]}: ${name} has no Discord ID`,
      );
      continue;
    }

    const poolId = startingPoolId(poolChanges.rows, name);
    if (!poolId) {
      console.warn(
        `[trk] Assimilation row ${row[ROWNUM]}: ${name} has no starting pool`,
      );
      continue;
    }

    let pool: SealedDeckPool;
    try {
      pool = await fetchSealedDeck(poolId);
    } catch (err) {
      console.error(
        `[trk] Assimilation row ${row[ROWNUM]}: could not read pool ${poolId}:`,
        err,
      );
      continue;
    }

    const valid = cardInPool(pool, card);
    if (!valid) {
      const channel = await client.channels.fetch(
        CONFIG.GENERAL_CHAT_CHANNEL_ID,
      );
      if (!(channel instanceof TextChannel)) {
        console.error("[trk] Could not find general chat");
        return;
      }
      const line = choice(SHAMES) ?? SHAMES[0];
      await channel.send(
        `<@${discordId}> ${line}\nYou did not select a card that is in your starting pool. (**${card}**)`,
      );
    }
    await writeCell(sheet, row[ROWNUM], validColumn, valid);
    row[VALID_COLUMN] = valid;
  }

  await syncMarkedForPool(sheet, table.rows, markedColumn);
}

/** True when this player has a row whose Valid? cell is true. */
export async function hasValidTrkAssimilation(
  sheet: LeagueSheet,
  identification: string,
): Promise<boolean> {
  const valid = await validTrkAssimilations(sheet);
  return valid.has(identification);
}

/** Identifications with a Valid? assimilation row. One sheet read. */
export async function validTrkAssimilations(
  sheet: LeagueSheet,
): Promise<ReadonlySet<string>> {
  const table = await sheet.readTable(`${ASSIMILATION_SHEET}!A:F`);
  const names = new Set<string>();
  for (const row of table.rows) {
    const name = cellText(row[PLAYER_COLUMN]);
    if (name && isTrue(row[VALID_COLUMN])) names.add(name);
  }
  return names;
}

/**
 * Latest card per player that is both valid and marked for the Borg pool.
 * One sheet read.
 */
export async function markedTrkAssimilationCards(
  sheet: LeagueSheet,
): Promise<ReadonlyMap<string, string>> {
  const table = await sheet.readTable(`${ASSIMILATION_SHEET}!A:F`);
  const byPlayer = new Map<string, AssimilationRow[]>();
  for (const row of table.rows) {
    const name = cellText(row[PLAYER_COLUMN]);
    if (!name) continue;
    const group = byPlayer.get(name) ?? [];
    group.push(row);
    byPlayer.set(name, group);
  }
  const cards = new Map<string, string>();
  for (const [name, group] of byPlayer) {
    const row = group.findLast((entry) =>
      isTrue(entry[VALID_COLUMN]) && isTrue(entry[MARKED_COLUMN])
    );
    const card = row ? cellText(row[CARD_COLUMN]) : "";
    if (card) cards.set(name, card);
  }
  return cards;
}

/**
 * One marked card per player: their latest valid submission. A newer valid
 * card clears the previous mark. An invalid card does not.
 */
async function syncMarkedForPool(
  sheet: LeagueSheet,
  rows: readonly AssimilationRow[],
  markedColumn: number,
): Promise<void> {
  const byPlayer = new Map<string, AssimilationRow[]>();
  for (const row of rows) {
    const name = cellText(row[PLAYER_COLUMN]);
    if (!name) continue;
    const group = byPlayer.get(name) ?? [];
    group.push(row);
    byPlayer.set(name, group);
  }

  for (const group of byPlayer.values()) {
    const keep = group.findLast((row) => isTrue(row[VALID_COLUMN]));
    for (const row of group) {
      const want = row === keep;
      if (isTrue(row[MARKED_COLUMN]) === want) continue;
      await writeCell(sheet, row[ROWNUM], markedColumn, want ? true : "");
      row[MARKED_COLUMN] = want ? true : "";
    }
  }
}

function startingPoolId(
  rows: readonly {
    Name: string;
    Type: string;
    Value: string;
    "Full Pool"?: string | null;
  }[],
  name: string,
): string {
  const row = rows.findLast((change) =>
    change.Name === name && change.Type === "starting pool"
  );
  const raw = `${row?.["Full Pool"] || row?.Value || ""}`.trim();
  const fromUrl = raw.match(
    /sealeddeck\.tech\/(?:api\/pools\/)?([A-Za-z0-9]+)/,
  );
  return fromUrl?.[1] ?? raw;
}

function cardInPool(pool: SealedDeckPool, submitted: string): boolean {
  const want = normalizeName(submitted);
  const names = [
    ...pool.sideboard,
    ...pool.deck,
    ...pool.hidden,
  ].map((card) => card.name);
  return names.some((name) => {
    const have = normalizeName(name);
    return have === want ||
      have.startsWith(`${want} //`) ||
      have.startsWith(`${want} /`);
  });
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}

function cellText(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function isBlank(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === "string") return value.trim() === "";
  return false;
}

function isTrue(value: unknown): boolean {
  return value === true || String(value ?? "").trim().toUpperCase() === "TRUE";
}

function writeCell(
  sheet: LeagueSheet,
  rowNum: number,
  column: number,
  value: boolean | string,
): Promise<unknown> {
  return sheetsWrite(
    sheets,
    sheet.sheetId,
    `${ASSIMILATION_SHEET}!R${rowNum}C${column + 1}`,
    [[value]],
    "RAW",
  );
}
