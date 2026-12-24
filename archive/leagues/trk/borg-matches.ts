import { sheets, sheetsTabTitles, sheetsWrite } from "../../../sheets.ts";
import { type LeagueSheet, ROWNUM } from "../../../standings.ts";

const TAB = "Borg Matches";
/** Sheet row 2 becomes match id 1_000_002, clear of Matches rows and Entropy's negatives. */
export const BORG_MATCH_ROW_BASE = 1_000_000;

const FEDERATION_WINS = "federation wins";
const BORG_WINS = "borg wins";

export interface BorgReport {
  readonly sheetRow: number;
  /** Id used by planet menus and loss packs. Not the sheet row. */
  readonly matchRow: number;
  readonly timestamp: number;
  readonly borgPlayer: string;
  readonly federationPlayer: string;
  /** True when the player still in the league won. Undefined if the cell is unrecognized. */
  readonly federationWon: boolean | undefined;
  readonly result: string;
  readonly notes: string;
  readonly announced: unknown;
  readonly dmSent: unknown;
}

interface BorgColumns {
  readonly announced: number;
  readonly dmSent: number;
}

const columnCache = new Map<string, BorgColumns>();

/** Match-list id for a Borg Matches sheet row. */
export function borgMatchRow(sheetRow: number): number {
  return BORG_MATCH_ROW_BASE + sheetRow;
}

/** Sheet row for a Borg match id, or undefined when the id is a Matches or Entropy row. */
export function borgSheetRow(matchRow: number): number | undefined {
  if (matchRow <= BORG_MATCH_ROW_BASE) return undefined;
  return matchRow - BORG_MATCH_ROW_BASE;
}

/**
 * Borg Matches rows. An absent tab yields an empty list so the rest of the
 * poll still runs. Match Announced and DM Sent are added when the form does
 * not have them yet.
 */
export async function readBorgReports(
  sheet: LeagueSheet,
): Promise<readonly BorgReport[]> {
  try {
    const titles = await sheetsTabTitles(sheets, sheet.sheetId);
    if (!titles.includes(TAB)) return [];
    await ensureBorgColumns(sheet);
    const table = await sheet.readTable(`'${TAB}'!A:Z`);
    const reports: BorgReport[] = [];
    for (const row of table.rows) {
      const timestamp = sheetSerial(row.Timestamp);
      const federationPlayer = cellText(row["Federation Player"]);
      const borgPlayer = cellText(row["Borg Player"]);
      if (timestamp === undefined || !federationPlayer || !borgPlayer) continue;
      reports.push({
        sheetRow: row[ROWNUM],
        matchRow: borgMatchRow(row[ROWNUM]),
        timestamp,
        borgPlayer,
        federationPlayer,
        federationWon: federationWon(cellText(row["Who won the match?"])),
        result: cellText(row.Result),
        notes: cellText(row.Notes),
        announced: row["Match Announced"],
        dmSent: row["DM Sent"],
      });
    }
    return reports;
  } catch (err) {
    console.error("[trk] could not read Borg Matches:", err);
    return [];
  }
}

/** Writes Match Announced or DM Sent on a Borg Matches row. */
export async function setBorgMatchCell(
  sheet: LeagueSheet,
  sheetRow: number,
  column: "Match Announced" | "DM Sent",
  value: boolean | string,
): Promise<void> {
  const columns = await ensureBorgColumns(sheet);
  const index = column === "Match Announced"
    ? columns.announced
    : columns.dmSent;
  const letter = sheet.indexToColumnLetter(index);
  await sheetsWrite(
    sheets,
    sheet.sheetId,
    `'${TAB}'!${letter}${sheetRow}`,
    [[value]],
    "RAW",
  );
}

async function ensureBorgColumns(sheet: LeagueSheet): Promise<BorgColumns> {
  const cached = columnCache.get(sheet.sheetId);
  if (cached) return cached;
  const table = await sheet.readTable(`'${TAB}'!A1:Z1`);
  if (Object.keys(table.headerColumns).length === 0) {
    throw new Error(`'${TAB}' has no headers`);
  }
  let announced = table.headerColumns["Match Announced"];
  let dmSent = table.headerColumns["DM Sent"];
  let next = 0;
  for (const index of Object.values(table.headerColumns)) {
    if (typeof index === "number" && index >= next) next = index + 1;
  }
  const writes: { readonly index: number; readonly name: string }[] = [];
  if (announced === undefined) {
    announced = next;
    writes.push({ index: next, name: "Match Announced" });
    next++;
  }
  if (dmSent === undefined) {
    dmSent = next;
    writes.push({ index: next, name: "DM Sent" });
  }
  for (const write of writes) {
    await sheetsWrite(
      sheets,
      sheet.sheetId,
      `'${TAB}'!${sheet.indexToColumnLetter(write.index)}1`,
      [[write.name]],
      "RAW",
    );
  }
  const columns = { announced, dmSent };
  columnCache.set(sheet.sheetId, columns);
  return columns;
}

function federationWon(value: string): boolean | undefined {
  const text = value.trim().toLowerCase();
  if (text === FEDERATION_WINS) return true;
  if (text === BORG_WINS) return false;
  return undefined;
}

function sheetSerial(value: unknown): number | undefined {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}

function cellText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (value === null || value === undefined) return "";
  return String(value).trim();
}
