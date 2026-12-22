import { sheets, sheetsRead, sheetsWrite } from "../../sheets.ts";
import { MB1_POOL_LIST_SHEET_ID, MB1_POOL_LIST_TAB } from "./constants.ts";

const POOL_NUMBER = "Pool #";
const LINK = "Link";
const ASSIGNED_TO = "Assigned To";
const EXCHANGED = "Exchanged";

export interface WrappedPool {
  readonly sheetRow: number;
  readonly number: number;
  readonly link: string;
  readonly poolId: string | undefined;
  readonly assignedTo: string;
  readonly exchanged: boolean;
}

export interface PoolList {
  readonly pools: readonly WrappedPool[];
  readonly assignedColumn: number;
  readonly exchangedColumn: number;
}

/** Reads Sheet1. The Exchanged column has to already be on the header row. */
export async function readPoolList(): Promise<PoolList> {
  const data = await sheetsRead(
    sheets,
    MB1_POOL_LIST_SHEET_ID,
    `${MB1_POOL_LIST_TAB}!A:Z`,
    "UNFORMATTED_VALUE",
  );
  const [headerRow, ...body] = data.values ?? [];
  if (!headerRow) throw new Error("MB1 pool list has no header row");
  const headers = headerRow.map((cell) => `${cell ?? ""}`.trim());
  const numberColumn = headers.indexOf(POOL_NUMBER);
  const linkColumn = headers.indexOf(LINK);
  const assignedColumn = headers.indexOf(ASSIGNED_TO);
  if (numberColumn < 0 || linkColumn < 0 || assignedColumn < 0) {
    throw new Error(
      `MB1 pool list is missing ${POOL_NUMBER}, ${LINK}, or ${ASSIGNED_TO}`,
    );
  }
  const exchangedColumn = headers.indexOf(EXCHANGED);
  if (exchangedColumn < 0) {
    throw new Error(`MB1 pool list is missing an "${EXCHANGED}" column`);
  }

  const pools: WrappedPool[] = [];
  for (let i = 0; i < body.length; i++) {
    const row = body[i] ?? [];
    const number = typeof row[numberColumn] === "number"
      ? row[numberColumn]
      : Number(`${row[numberColumn] ?? ""}`.trim());
    if (!Number.isInteger(number) || number <= 0) continue;
    const link = `${row[linkColumn] ?? ""}`.trim();
    pools.push({
      sheetRow: i + 2,
      number,
      link,
      poolId: poolIdFromLink(link),
      assignedTo: `${row[assignedColumn] ?? ""}`.trim(),
      exchanged: isTrue(row[exchangedColumn]),
    });
  }
  return { pools, assignedColumn, exchangedColumn };
}

/** Writes the player's identification into Assigned To. An empty string clears it. */
export function assignPool(
  pool: WrappedPool,
  column: number,
  identification: string,
): Promise<unknown> {
  return writeCell(pool.sheetRow, column, identification);
}

/** Sets or clears Exchanged. An empty cell is not exchanged. */
export function setPoolExchanged(
  pool: WrappedPool,
  column: number,
  exchanged: boolean,
): Promise<unknown> {
  return writeCell(pool.sheetRow, column, exchanged ? true : "");
}

function writeCell(
  row: number,
  column: number,
  value: unknown,
): Promise<unknown> {
  return sheetsWrite(
    sheets,
    MB1_POOL_LIST_SHEET_ID,
    `${MB1_POOL_LIST_TAB}!${columnLetter(column)}${row}`,
    [[value]],
    "RAW",
  );
}

/** Pool # lives in the column. It is the sheet row minus one while the header occupies row 1. */
function poolIdFromLink(link: string): string | undefined {
  const match = link.match(
    /sealeddeck\.tech\/(?:api\/pools\/)?([A-Za-z0-9]+)/i,
  );
  return match?.[1];
}

function isTrue(value: unknown): boolean {
  return value === true || `${value ?? ""}`.trim().toUpperCase() === "TRUE";
}

function columnLetter(index: number): string {
  let letter = "";
  let n = index;
  while (n >= 0) {
    letter = String.fromCharCode((n % 26) + 65) + letter;
    n = Math.floor(n / 26) - 1;
  }
  return letter;
}
