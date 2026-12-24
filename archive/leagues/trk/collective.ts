import { withRetry } from "../../../retry.ts";
import {
  fetchSealedDeck,
  makeSealedDeck,
  type SealedDeckEntry,
  type SealedDeckPool,
  type SealedDeckPoolRequest,
} from "../../../sealeddeck.ts";
import {
  columnIndex,
  sheets,
  sheetsRead,
  sheetsTabTitles,
  sheetsWrite,
} from "../../../sheets.ts";
import { type LeagueSheet, upcomingSheet } from "../../../standings.ts";
import { markedTrkAssimilationCards } from "./assimilation.ts";

const TAB = "Borg Collective";
const ABSORBED_HEADER = "Absorbed";
/**
 * The dashboard owns columns A–I (title, standings query, and the H2 link).
 * Absorbed names go in a hidden column J so a repeat elimination does not
 * add the card twice.
 */
const RECORD_COLUMN = "J";
const LINK_CELL = `'${TAB}'!H2`;
const RECORD_HEADER_CELL = `'${TAB}'!${RECORD_COLUMN}1`;

interface Printing {
  readonly name: string;
  readonly set?: string;
}

/**
 * Adds this eliminated player's valid, marked Assimilation card to the
 * sealeddeck pool linked from Borg Collective!H2. A hidden column J records
 * who has already been added, so announcing the same elimination again does
 * not add the card twice. Columns A–I of that tab are the standings dashboard
 * and are left alone.
 */
export async function addToTrkCollective(
  sheet: LeagueSheet,
  identification: string,
): Promise<void> {
  const name = identification.trim();
  if (!name) return;

  const target = await collectiveSheet(sheet);
  const absorbed = await readAbsorbed(target);
  if (absorbed.names.has(name)) return;

  const [cards, changes] = await Promise.all([
    markedTrkAssimilationCards(target),
    target.getPoolChanges(),
  ]);
  const submitted = cards.get(name);
  if (!submitted) {
    console.log(
      `[trk] ${name} is eliminated, but no valid Assimilation card is marked for the pool`,
    );
    return;
  }
  const printing = await printingFor(changes.rows, name, submitted);
  const poolId = await extendCollective(
    await readCollectivePoolId(target),
    printing,
  );
  await writeCollective(target, poolId, name, absorbed.nextRow);
  console.log(
    `[trk] ${name} joined the Borg collective with ${printing.name}: https://sealeddeck.tech/${poolId}`,
  );
}

/** The workbook whose Borg Collective tab holds the H2 link. */
async function collectiveSheet(sheet: LeagueSheet): Promise<LeagueSheet> {
  if (await hasCollectiveTab(sheet.sheetId)) return sheet;
  if (
    upcomingSheet &&
    upcomingSheet.sheetId !== sheet.sheetId &&
    await hasCollectiveTab(upcomingSheet.sheetId)
  ) {
    console.log(
      "[trk] Borg Collective is on the upcoming sheet; updating that workbook.",
    );
    return upcomingSheet;
  }
  throw new Error(`No "${TAB}" tab to update.`);
}

async function hasCollectiveTab(sheetId: string): Promise<boolean> {
  const titles = await sheetsTabTitles(sheets, sheetId);
  return titles.includes(TAB);
}

async function printingFor(
  rows: readonly {
    Name: string;
    Type: string;
    Value: string;
    "Full Pool"?: string | null;
  }[],
  name: string,
  submitted: string,
): Promise<Printing> {
  const poolId = startingPoolId(rows, name);
  if (!poolId) return { name: submitted };
  try {
    const pool = await fetchSealedDeck(poolId);
    return findPrinting(pool, submitted) ?? { name: submitted };
  } catch (err) {
    console.error(
      `[trk] could not read ${name}'s starting pool for the collective:`,
      err,
    );
    return { name: submitted };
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
): string | undefined {
  const row = rows.findLast((change) =>
    change.Name === name && change.Type === "starting pool"
  );
  const raw = `${row?.["Full Pool"] || row?.Value || ""}`.trim();
  return poolIdFrom(raw);
}

function findPrinting(
  pool: SealedDeckPool,
  submitted: string,
): Printing | undefined {
  const want = normalizeName(submitted);
  const match = [...pool.sideboard, ...pool.deck, ...pool.hidden].find(
    (card) => {
      const have = normalizeName(card.name);
      return have === want || have.startsWith(`${want} //`) ||
        have.startsWith(`${want} /`);
    },
  );
  if (!match) return undefined;
  return { name: match.name, set: match.set };
}

async function extendCollective(
  poolId: string | undefined,
  card: Printing,
): Promise<string> {
  if (!poolId) {
    return await makeSealedDeck({
      sideboard: [{ name: card.name, set: card.set, count: 1 }],
    });
  }
  const pool = await fetchSealedDeck(poolId);
  return await makeSealedDeck(withAddedCard(pool, card));
}

function withAddedCard(
  pool: SealedDeckPool,
  card: Printing,
): SealedDeckPoolRequest {
  const want = normalizeName(card.name);
  const bump = (
    cards: readonly SealedDeckEntry[],
  ): {
    readonly cards: readonly SealedDeckEntry[];
    readonly found: boolean;
  } => {
    const index = cards.findIndex((entry) =>
      normalizeName(entry.name) === want
    );
    if (index < 0) return { cards, found: false };
    const next = cards.slice();
    const current = next[index];
    next[index] = {
      name: current.name,
      set: current.set,
      count: current.count + 1,
    };
    return { cards: next, found: true };
  };
  const deck = bump(pool.deck);
  if (deck.found) {
    return { deck: deck.cards, sideboard: pool.sideboard, hidden: pool.hidden };
  }
  const hidden = bump(pool.hidden);
  if (hidden.found) {
    return { deck: pool.deck, sideboard: pool.sideboard, hidden: hidden.cards };
  }
  const sideboard = bump(pool.sideboard);
  if (sideboard.found) {
    return { deck: pool.deck, sideboard: sideboard.cards, hidden: pool.hidden };
  }
  return {
    deck: pool.deck,
    hidden: pool.hidden,
    sideboard: [
      ...pool.sideboard,
      { name: card.name, set: card.set, count: 1 },
    ],
  };
}

async function readAbsorbed(
  sheet: LeagueSheet,
): Promise<{ readonly names: ReadonlySet<string>; readonly nextRow: number }> {
  await ensureRecordColumn(sheet.sheetId);
  const data = await sheetsRead(
    sheets,
    sheet.sheetId,
    `'${TAB}'!${RECORD_COLUMN}:${RECORD_COLUMN}`,
  );
  const rows = data.values ?? [];
  const header = String(rows[0]?.[0] ?? "").trim();
  if (header && header.toLowerCase() !== ABSORBED_HEADER.toLowerCase()) {
    throw new Error(
      `${TAB}!${RECORD_COLUMN}1 is "${header}". Absorbed player names belong under an "${ABSORBED_HEADER}" header.`,
    );
  }
  if (!header) {
    await sheetsWrite(sheets, sheet.sheetId, RECORD_HEADER_CELL, [[
      ABSORBED_HEADER,
    ]]);
  }
  const names = new Set<string>();
  let last = 1;
  for (let i = 1; i < rows.length; i++) {
    const name = String(rows[i]?.[0] ?? "").trim();
    if (!name) continue;
    names.add(name);
    last = i + 1;
  }
  return { names, nextRow: last + 1 };
}

async function readCollectivePoolId(
  sheet: LeagueSheet,
): Promise<string | undefined> {
  const formula = await sheetsRead(
    sheets,
    sheet.sheetId,
    LINK_CELL,
    "FORMULA",
  );
  const fromFormula = poolIdFrom(String(formula.values?.[0]?.[0] ?? ""));
  if (fromFormula) return fromFormula;
  const shown = await sheetsRead(sheets, sheet.sheetId, LINK_CELL);
  return poolIdFrom(String(shown.values?.[0]?.[0] ?? ""));
}

async function writeCollective(
  sheet: LeagueSheet,
  poolId: string,
  name: string,
  row: number,
): Promise<void> {
  const url = `https://sealeddeck.tech/${poolId}`;
  await withRetry(async (disable) => {
    try {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: sheet.sheetId,
        requestBody: {
          valueInputOption: "USER_ENTERED",
          data: [
            {
              range: LINK_CELL,
              values: [[`=HYPERLINK("${url}","${url}")`]],
            },
            {
              range: `'${TAB}'!${RECORD_COLUMN}${row}`,
              values: [[sheetText(name)]],
            },
          ],
        },
      });
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 400) disable();
      throw err;
    }
  });
}

/** Column J is past the dashboard grid, so add it and keep it hidden. */
async function ensureRecordColumn(spreadsheetId: string): Promise<void> {
  const index = columnIndex(RECORD_COLUMN);
  const res = await sheets.spreadsheets.get({
    spreadsheetId,
    fields: "sheets.properties(title,sheetId,gridProperties.columnCount)",
  });
  const tab = res.data.sheets?.find((entry) => entry.properties?.title === TAB);
  const tabId = tab?.properties?.sheetId;
  const columns = tab?.properties?.gridProperties?.columnCount ?? 0;
  if (tabId === undefined || tabId === null) {
    throw new Error(`No "${TAB}" tab to update.`);
  }
  if (columns > index) return;
  await withRetry(async (disable) => {
    try {
      await sheets.spreadsheets.batchUpdate({
        spreadsheetId,
        requestBody: {
          requests: [
            {
              updateSheetProperties: {
                properties: {
                  sheetId: tabId,
                  gridProperties: { columnCount: index + 1 },
                },
                fields: "gridProperties.columnCount",
              },
            },
            {
              updateDimensionProperties: {
                range: {
                  sheetId: tabId,
                  dimension: "COLUMNS",
                  startIndex: index,
                  endIndex: index + 1,
                },
                properties: { hiddenByUser: true },
                fields: "hiddenByUser",
              },
            },
          ],
        },
      });
    } catch (err) {
      const code = (err as { code?: number }).code;
      if (code === 400) disable();
      throw err;
    }
  });
}

function sheetText(name: string): string {
  return /^[=+\-@]/.test(name) ? `'${name}` : name;
}

function poolIdFrom(raw: string): string | undefined {
  const text = raw.trim();
  const match = text.match(
    /sealeddeck\.tech\/(?:api\/pools\/)?([A-Za-z0-9]+)/i,
  );
  return match?.[1];
}

function normalizeName(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, " ");
}
