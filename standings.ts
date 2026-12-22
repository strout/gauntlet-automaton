import { CONFIG } from "./config.ts";
import {
  fetchSealedDeck,
  makeSealedDeck,
  splitCardNames,
} from "./sealeddeck.ts";
import {
  columnIndex,
  getSheetTimeZoneOffsetMs,
  readSheetsDate,
  sheets,
  sheetsAppend,
  sheetsDeleteRow,
  sheetsRead,
  sheetsWrite,
  writeSheetsDate,
} from "./sheets.ts";
import { z } from "zod";

// TODO read column names from the header row instead of hardcoding

// Would like these to be symbols but Zod eats them https://github.com/colinhacks/zod/issues/2734
export const ROW = "ROW";
export const ROWNUM = "ROWNUM";
export const MATCHTYPE = "MATCHTYPE";
export type MatchType = "match" | "entropy";

const POOL_CHANGES_SHEET_NAME = "Pool Changes";

const playerShape = {
  Identification: z.string(),
  Name: z.string(),
  "Arena ID": z.string(),
  "Discord ID": z.coerce.string(),
  "Matches played": z.number(),
  Wins: z.number(),
  Losses: z.number(),
  "MATCHES TO PLAY STATUS": z.string(),
  "TOURNAMENT STATUS": z.string(),
  "Survey Sent": z.coerce.boolean(),
  Streak: z.coerce.number().optional(),
};

export type Player<S extends z.ZodRawShape = Record<never, never>> = z.infer<
  z.ZodObject<typeof playerShape & S>
>;

/** Columns shared by Matches and Dragon Matches tabs. */
const matchCoreShape = {
  Timestamp: z.number(),
  "Your Name": z.string(),
  "Loser Name": z.string(),
  Result: z.string(),
  "Match Announced": z.coerce.boolean(),
};

const matchInputShape = {
  ...matchCoreShape,
  Notes: z.string().optional(),
};

export type Match<S extends z.ZodRawShape = Record<never, never>> =
  & z.infer<
    z.ZodObject<typeof matchInputShape & S>
  >
  & { [MATCHTYPE]: "match"; WEEK: number };

const entropyInputShape = {
  WEEK: z.number(),
  Timestamp: z.number(),
  "PLAYER 1": z.string(),
  "PLAYER 2": z.string(),
  RESULT: z.string(),
};

export type Entropy<S extends z.ZodRawShape = Record<never, never>> =
  & z.infer<
    z.ZodObject<typeof entropyInputShape & S>
  >
  & Omit<Match<S>, typeof MATCHTYPE>
  & { [MATCHTYPE]: "entropy" };

export type Table<T> = {
  rows: (T & { [ROW]: unknown[]; [ROWNUM]: number })[];
  headers: string[];
  headerColumns: Partial<Record<string, number>> & Record<keyof T, number>;
};

type QuotaInfo = {
  matchesMin: number;
  matchesMax: number;
  week: number;
  fromDate: number;
  toDate: number;
};

export function tableSchema<
  S extends z.ZodRawShape,
>(rowShape: S) {
  const keys = Object.keys(rowShape) as (keyof S & string)[];
  const schema = z.object({
    rows: z.array(
      z.object({ ...rowShape, [ROW]: z.array(z.any()), [ROWNUM]: z.number() }),
    ),
    headers: z.array(z.string()).refine((s) =>
      keys.every((k) => s.includes(k))
    ),
    headerColumns: z.object(
      Object.fromEntries(keys.map((x) => [x, z.number()])),
    ).and(
      z.partialRecord(z.string(), z.number()),
    ),
  });
  return schema;
}

export function parseTable<S extends z.ZodRawShape>(
  rowShape: S,
  table: Awaited<ReturnType<LeagueSheet["readTable"]>>,
) {
  const schema = tableSchema(rowShape);
  return schema.parse(table);
}

const sheetCache = new Map<string, LeagueSheet>();

/** Returns a cached {@link LeagueSheet} for the given spreadsheet ID. */
export function getLeagueSheet(sheetId: string): LeagueSheet {
  let sheet = sheetCache.get(sheetId);
  if (!sheet) {
    sheet = new LeagueSheet(sheetId);
    sheetCache.set(sheetId, sheet);
  }
  return sheet;
}

/** Spreadsheet operations for a single league season. */
export class LeagueSheet {
  #quotas: QuotaInfo[] | undefined;
  #matchHeaders: any | null = null;
  #entropyColumns: { announced: string; dmSent: string } | null = null;

  constructor(readonly sheetId: string) {}

  // TODO use this & something to assert particular columns exist, rather than relying on changing column indices over and over.
  async readTable(range: string, headerRowNum = 1) {
    const data = await sheetsRead(
      sheets,
      this.sheetId,
      range,
      "UNFORMATTED_VALUE",
    );
    const [headerRow, ...rows] = data.values!;
    const parsedRows = rows.map((r, rowOffset) => {
      const ret: {
        [key: string]: unknown;
        [ROW]: unknown[];
        [ROWNUM]: number;
      } = {
        [ROW]: r,
        [ROWNUM]: rowOffset + 1 + headerRowNum,
      };
      for (let i = 0; i < r.length && i < headerRow.length; i++) {
        ret[headerRow[i]] ??= r[i];
      }
      return ret;
    });
    const headers = headerRow;
    const headerColumns: Record<string, number> = {};
    for (let i = 0; i < headers.length; i++) {
      headerColumns[headerRow[i]] ??= i;
    }
    return { rows: parsedRows, headers, headerColumns };
  }

  /** Gets the current week number. */
  getCurrentWeek() {
    return this.calculateCurrentWeek();
  }

  /**
   * Calculates the current week based on the current time and quota ranges.
   * Returns:
   * - 0 if the league hasn't started or quotas are empty.
   * - The week number if we are within a quota range.
   * - The last week + 1 if the league is officially over.
   */
  async calculateCurrentWeek(): Promise<number> {
    const quotas = await this.getQuotas();
    if (quotas.length === 0) return 0;

    const offsetMs = await getSheetTimeZoneOffsetMs(this.sheetId);
    const now = Date.now();

    for (const quota of quotas) {
      const fromDate = readSheetsDate(quota.fromDate, offsetMs).getTime();
      const toDate = readSheetsDate(quota.toDate, offsetMs).getTime();
      if (now >= fromDate && now <= toDate) {
        return quota.week;
      }
    }

    const firstQuota = quotas[0];
    const firstFromDate = readSheetsDate(firstQuota.fromDate, offsetMs)
      .getTime();
    if (now < firstFromDate) {
      return 0;
    }

    // League is over: return last week + 1
    return quotas[quotas.length - 1].week + 1;
  }

  /** Gets the entropy week from the Quotas sheet. */
  async getEntropyWeek() {
    return z.tuple([z.tuple([z.coerce.number()])]).parse(
      (await sheetsRead(sheets, this.sheetId, "Quotas!D2")).values,
    )[0][0];
  }

  /** Sets the entropy week in the Quotas sheet. */
  async setEntropyWeek(week: number) {
    await sheetsWrite(
      sheets,
      this.sheetId,
      "Quotas!D2",
      [[week]],
      "RAW",
    );
  }

  /** Records an entropy loss in the Entropy sheet. */
  async addEntropyRow(
    playerName: string,
    week: number,
    announced = true,
  ) {
    const offsetMs = await getSheetTimeZoneOffsetMs(this.sheetId);
    const serialDate = writeSheetsDate(new Date(), offsetMs);
    await sheetsAppend(
      sheets,
      this.sheetId,
      "Entropy!A:I",
      [[
        0, // MATCH #
        week,
        "ENTROPY",
        playerName,
        "2",
        "0",
        "", // RESULT is vestigial
        announced,
        serialDate,
      ]],
      "RAW",
    );
  }

  /** Appends every entropy loss for a week in one request. */
  async addEntropyRows(
    entries: readonly { readonly playerName: string; readonly week: number }[],
    announced = true,
  ) {
    if (entries.length === 0) return;
    const offsetMs = await getSheetTimeZoneOffsetMs(this.sheetId);
    const serialDate = writeSheetsDate(new Date(), offsetMs);
    await sheetsAppend(
      sheets,
      this.sheetId,
      "Entropy!A:I",
      entries.map((entry) => [
        0,
        entry.week,
        "ENTROPY",
        entry.playerName,
        "2",
        "0",
        "",
        announced,
        serialDate,
      ]),
      "RAW",
    );
  }

  /**
   * Writes Match Announced or DM Sent on an Entropy row. The header is read
   * once per process.
   */
  async setEntropyCell(
    rowNum: number,
    column: "Match Announced" | "DM Sent",
    value: boolean | string,
  ) {
    if (!this.#entropyColumns) {
      const table = await this.readTable("Entropy!A4:Z4", 4);
      const announced = table.headerColumns["Match Announced"];
      const dmSent = table.headerColumns["DM Sent"];
      if (announced === undefined || dmSent === undefined) {
        throw new Error(
          "Entropy tab is missing Match Announced or DM Sent",
        );
      }
      this.#entropyColumns = {
        announced: this.indexToColumnLetter(announced),
        dmSent: this.indexToColumnLetter(dmSent),
      };
    }
    const letter = column === "Match Announced"
      ? this.#entropyColumns.announced
      : this.#entropyColumns.dmSent;
    await sheetsWrite(
      sheets,
      this.sheetId,
      `Entropy!${letter}${rowNum}`,
      [[value]],
      "RAW",
    );
  }

  /** Writes one cell on a tab, resolving the column from that tab's header row. */
  async updateTabCell(
    sheetName: string,
    headerRow: number,
    rowNum: number,
    colName: string,
    value: string | boolean | number,
  ) {
    const table = await this.readTable(
      `${sheetName}!A${headerRow}:Z${headerRow}`,
      headerRow,
    );
    const colIdx = table.headerColumns[colName];
    if (colIdx === undefined) {
      throw new Error(`Column ${colName} not found on ${sheetName}`);
    }
    await sheetsWrite(
      sheets,
      this.sheetId,
      `${sheetName}!${this.indexToColumnLetter(colIdx)}${rowNum}`,
      [[value]],
      "RAW",
    );
  }

  addPoolChange(
    name: string,
    type: string,
    value: string,
    comment: string,
    newPoolId?: string,
    sheetName = POOL_CHANGES_SHEET_NAME,
  ) {
    return this.addPoolChanges(
      [[
        name,
        type,
        value,
        comment,
        ...[newPoolId].filter(Boolean) as [newPoolId?: string],
      ]],
      sheetName,
    );
  }

  async addPoolChanges(
    changes: [
      name: string,
      type: string,
      value: string,
      comment: string,
      newPoolId?: string,
    ][],
    sheetName = POOL_CHANGES_SHEET_NAME,
  ) {
    const timestamp = new Date().toISOString();
    await sheetsAppend(
      sheets,
      this.sheetId,
      `${sheetName}!A1:F`,
      changes.map((c) => [timestamp, ...c as string[]]),
    );
  }

  async deletePoolChange(
    rowNum: number,
    sheetName = POOL_CHANGES_SHEET_NAME,
  ) {
    return await sheetsDeleteRow(
      sheets,
      this.sheetId,
      sheetName,
      rowNum,
    );
  }

  /**
   * Marks an existing Pool Changes row as unused in place (keeps Value for audit).
   * Type → "unused pack"; Comment updated; Full Pool optionally rewritten.
   */
  async invalidatePoolChange(
    rowNum: number,
    comment: string,
    fullPoolId?: string,
    sheetName = POOL_CHANGES_SHEET_NAME,
  ) {
    await sheetsWrite(
      sheets,
      this.sheetId,
      `${sheetName}!C${rowNum}`,
      [["unused pack"]],
      "RAW",
    );
    await sheetsWrite(
      sheets,
      this.sheetId,
      `${sheetName}!E${rowNum}`,
      [[comment]],
      "RAW",
    );
    if (fullPoolId !== undefined) {
      await sheetsWrite(
        sheets,
        this.sheetId,
        `${sheetName}!F${rowNum}`,
        [[fullPoolId]],
        "RAW",
      );
    }
  }

  async getPoolChanges<S extends z.ZodRawShape>(
    sheetName = POOL_CHANGES_SHEET_NAME,
    extras?: z.ZodObject<S>,
  ) {
    const table = await this.readTable(`${sheetName}!A:G`, 1);
    return parseTable(
      {
        Timestamp: z.union([z.string(), z.number()]),
        Name: z.string(),
        Type: z.string(), // TODO maybe enforce known types?
        Value: z.string(),
        Comment: z.string().nullable(),
        "Full Pool": z.string().nullable().optional(),
        ...extras?.shape,
      },
      table,
    );
  }

  async getPlayers<
    S extends z.ZodRawShape = Record<string, never>,
  >(
    ...[extras]: S extends Record<string, never> ? [S?] : [S]
  ): Promise<Table<Player<S>>> {
    const LAST_COLUMN = "AI";
    const table = await this.readTable("Player Database!A:" + LAST_COLUMN, 1);
    const schema = tableSchema({
      ...playerShape,
      ...extras as S,
    });
    table.rows = table.rows.filter((x) =>
      typeof x.Identification === "string" &&
      typeof x["Matches Played"] !== "number" && x.Identification.length > 4
    );
    return schema.parse(table) as Table<Player<S>>;
  }

  /** Gets quota information for different weeks. */
  async getQuotas() {
    if (this.#quotas) return this.#quotas;
    // Header on row 7. Week 0 (registration) and each league week follow.
    // Rows 8–11 only covered a 3-week league, so week 4+ never loaded.
    const table = await this.readTable("Quotas!A7:E", 7);
    // Skip leftover notes / blank rows under the quota block.
    const filtered = {
      ...table,
      rows: table.rows.filter((r) => typeof r.WEEK === "number"),
    };
    const parsed = parseTable({
      WEEK: z.number(),
      FROM: z.union([z.number(), z.literal("Registration")]),
      TO: z.number(),
      MIN: z.number(),
      MAX: z.number(),
    }, filtered);
    this.#quotas = parsed.rows.filter((x) => x.WEEK > 0).map((x) => ({
      week: x.WEEK,
      fromDate: x.FROM === "Registration" ? 0 : x.FROM,
      toDate: x.TO,
      matchesMin: x.MIN,
      matchesMax: x.MAX,
    }));
    return this.#quotas;
  }

  /** Checks if the league is officially over based on the last quota's end date. */
  async isLeagueOver() {
    const allQuotas = await this.getQuotas();
    if (allQuotas.length === 0) return false;
    const lastQuota = allQuotas[allQuotas.length - 1];

    const offsetMs = await getSheetTimeZoneOffsetMs(this.sheetId);
    const endDateTime = readSheetsDate(lastQuota.toDate, offsetMs);

    return Date.now() > endDateTime.getTime();
  }

  async getMatches<S extends z.ZodRawShape>(
    extras?: S,
    quotasOverride?: QuotaInfo[],
  ) {
    return await this.getMatchesFromSheet("Matches", extras, quotasOverride);
  }

  /** Reads a Matches-shaped table from an arbitrary sheet tab. */
  async getMatchesFromSheet<S extends z.ZodRawShape>(
    sheetName: string,
    extras?: S,
    quotasOverride?: QuotaInfo[],
  ) {
    return await this.#parseMatchesSheet(
      sheetName,
      matchInputShape,
      extras,
      quotasOverride,
    );
  }

  /**
   * Reads a match report tab that has the core match columns but not Notes
   * (e.g. Dragon Matches).
   */
  async getCoreMatchesFromSheet(
    sheetName: string,
    quotasOverride?: QuotaInfo[],
  ) {
    return await this.#parseMatchesSheet(
      sheetName,
      matchCoreShape,
      undefined,
      quotasOverride,
    );
  }

  async #parseMatchesSheet<
    C extends z.ZodRawShape,
    S extends z.ZodRawShape | undefined,
  >(
    sheetName: string,
    columns: C,
    extras: S,
    quotasOverride?: QuotaInfo[],
  ) {
    const quotaTask = quotasOverride ?? this.getQuotas();
    const LAST_COLUMN = "L";
    const table = await this.readTable(`${sheetName}!A:` + LAST_COLUMN);
    const parsed = parseTable({
      ...columns,
      ...(extras ?? {}),
    }, table);
    const resolvedQuotas = await quotaTask;
    return {
      ...parsed,
      rows: parsed.rows.map((r) => ({
        ...r,
        [MATCHTYPE]: "match" as const,
        WEEK:
          resolvedQuotas.findLast((q) =>
            q.fromDate <= (r as { Timestamp: number }).Timestamp
          )?.week ?? 0,
      })),
    };
  }

  /** Converts a 0-indexed column number to A1 notation (e.g., 0 -> A, 26 -> AA). */
  indexToColumnLetter(index: number): string {
    let letter = "";
    while (index >= 0) {
      letter = String.fromCharCode((index % 26) + 65) + letter;
      index = Math.floor(index / 26) - 1;
    }
    return letter;
  }

  async updateMatchCell(rowNum: number, colName: string, value: any) {
    if (!this.#matchHeaders) {
      this.#matchHeaders = await this.readTable("Matches!A1:Z1", 1);
    }
    const colIdx = this.#matchHeaders.headerColumns[colName];
    if (colIdx === undefined) throw new Error(`Column ${colName} not found`);

    const colLetter = this.indexToColumnLetter(colIdx);
    await sheetsWrite(
      sheets,
      this.sheetId,
      `Matches!${colLetter}${rowNum}`,
      [[value]],
      "RAW",
    );
  }

  /** Writes a single cell in Player Database by header name. */
  async updatePlayerCell(
    rowNum: number,
    colName: string,
    value: string | boolean | number,
    headerColumns: Partial<Record<string, number>>,
  ) {
    const colIdx = headerColumns[colName];
    if (colIdx === undefined) {
      throw new Error(`Column ${colName} not found in Player Database`);
    }
    await sheetsWrite(
      sheets,
      this.sheetId,
      `Player Database!R${rowNum}C${colIdx + 1}`,
      [[value]],
      "RAW",
    );
  }

  async getEntropy<S extends z.ZodRawShape>(
    extras?: S,
  ) {
    const LAST_COLUMN = "L";
    const table = await this.readTable("Entropy!A4:" + LAST_COLUMN, 4);
    // A test sheet, or an older Entropy tab, may not have every extra column.
    const presentExtras = Object.fromEntries(
      Object.entries(extras ?? {}).filter(([key]) =>
        table.headers.includes(key)
      ),
    ) as z.ZodRawShape;
    const parsed = parseTable({
      ...entropyInputShape,
      ...presentExtras,
    }, { ...table, rows: table.rows.filter((r) => r["PLAYER 2"]) });
    return {
      ...parsed,
      rows: parsed.rows.map((r) => ({
        ...r,
        "Your Name": r["PLAYER 1"],
        "Loser Name": r["PLAYER 2"],
        // Sheets that don't track this column are already finished announcing.
        "Match Announced": "Match Announced" in r ? r["Match Announced"] : true,
        "Result": r["RESULT"],
        [MATCHTYPE]: "entropy" as const,
      })),
    };
  }

  /** Get all matches and entropy, sorted by timestamp. */
  async getAllMatches<
    SM extends z.ZodRawShape,
    SE extends z.ZodRawShape,
  >(
    matchExtras?: SM,
    entropyExtras?: SE,
    quotasOverride?: QuotaInfo[],
  ) {
    const [matches, entropy] = await Promise.all([
      this.getMatches(matchExtras, quotasOverride),
      this.getEntropy(entropyExtras),
    ]);
    const rows = [...matches.rows, ...entropy.rows].sort((a, b) =>
      a.Timestamp - b.Timestamp
    );
    return {
      rows,
      headers: {
        entropy: entropy.headers,
        match: matches.headers,
      },
      headerColumns: {
        entropy: entropy.headerColumns,
        match: matches.headerColumns,
      },
      sheetName: {
        match: "Matches",
        entropy: "Entropy",
      },
    };
  }

  /**
   * @deprecated {@link getPoolChanges} now includes the pool ID with most entries and programmatic access to the Pools sheet is discouraged.
   */
  async getPools() {
    const range = await sheetsRead(
      sheets,
      this.sheetId,
      "Pools!C7:H",
    );
    return range.values?.map((row, i) => ({
      rowNum: i + 7,
      name: row[columnIndex("D", "C")] as string,
      id: row[columnIndex("C", "C")] as string,
      wins: +row[columnIndex("E", "C")] as number,
      losses: +row[columnIndex("F", "C")] as number,
      currentPoolLink: row[columnIndex("H", "C")] as string,
      initialPoolLink: row[columnIndex("I", "C")] as string,
      row,
    })).filter((x) => x.id) ?? [];
  }

  /** Latest sealeddeck.tech URL recorded in the pool change log for a player. */
  getCurrentPoolLink(
    name: string,
    poolChanges: Awaited<ReturnType<LeagueSheet["getPoolChanges"]>>,
  ): string | undefined {
    const poolId = poolChanges.rows.filter((c) => c.Name === name).findLast(
      (c) => c["Full Pool"],
    )?.["Full Pool"];
    return poolId ? "https://sealeddeck.tech/" + poolId : undefined;
  }

  async getExpectedPool(
    name: string,
    poolsChangesSheet?: Awaited<ReturnType<LeagueSheet["getPoolChanges"]>>,
  ) {
    poolsChangesSheet ??= await this.getPoolChanges();
    const changesForName = poolsChangesSheet.rows.filter((x) =>
      x.Name === name
    );
    const currentPoolId = changesForName.findLast((c) => c["Full Pool"])?.[
      "Full Pool"
    ];
    const expected = await rebuildPoolContents(
      changesForName.map((x) => [x.Timestamp, x.Name, x.Type, x.Value]),
    );
    const actual = currentPoolId ? await fetchSealedDeck(currentPoolId) : null;
    const expectedMap = Map.groupBy(
      expected.flatMap((x) => new Array<string>(x.count).fill(x.name)),
      (x) => x,
    );
    const actualMap = actual && Map.groupBy(
      actual.sideboard.flatMap((x) => new Array<string>(x.count).fill(x.name)),
      (x) => x,
    );
    let ok = true;
    for (
      const cardName of new Set([
        ...expectedMap.keys(),
        ...actualMap?.keys() ?? [],
      ])
    ) {
      const exp = expectedMap.get(cardName)?.length ?? 0;
      const act = actualMap?.get(cardName)?.length ?? 0;
      if (exp !== act) {
        console.log(cardName + ": Expected " + exp + " but got " + act);
        ok = false;
      }
    }
    const poolId = ok
      ? currentPoolId
      : (await makeSealedDeck({ sideboard: expected }));
    return "https://sealeddeck.tech/" + poolId;
  }

  async recordPackAddition(
    name: string,
    pack: import("./sealeddeck.ts").SealedDeckPool,
    comment: string,
    poolChangesOverride?: Awaited<ReturnType<this["getPoolChanges"]>>,
  ) {
    const poolChanges = poolChangesOverride ?? await this.getPoolChanges();
    const playerChanges = poolChanges.rows.filter((c) => c.Name === name);
    const currentPoolId = playerChanges.findLast((c) => c["Full Pool"])
      ?.["Full Pool"];

    const newPoolId = await makeSealedDeck(
      { sideboard: pack.sideboard },
      currentPoolId ?? undefined,
    );

    await this.addPoolChange(
      name,
      "add pack",
      pack.poolId,
      comment,
      newPoolId,
    );
  }
}

export const liveSheet = getLeagueSheet(CONFIG.LIVE_SHEET_ID);
export const upcomingSheet = CONFIG.UPCOMING_SHEET_ID
  ? getLeagueSheet(CONFIG.UPCOMING_SHEET_ID)
  : undefined;
export const archiveSheets = (CONFIG.ARCHIVE_SHEET_IDS ?? []).map(
  getLeagueSheet,
);

// --- Backward-compatible module-level wrappers (default to the live league) ---

export async function readTable(
  range: string,
  headerRowNum = 1,
  sheetId = CONFIG.LIVE_SHEET_ID,
) {
  return await getLeagueSheet(sheetId).readTable(range, headerRowNum);
}

export async function getCurrentWeek(sheetId = CONFIG.LIVE_SHEET_ID) {
  return await getLeagueSheet(sheetId).getCurrentWeek();
}

export async function getEntropyWeek(sheetId = CONFIG.LIVE_SHEET_ID) {
  return await getLeagueSheet(sheetId).getEntropyWeek();
}

export async function setEntropyWeek(
  week: number,
  sheetId = CONFIG.LIVE_SHEET_ID,
) {
  return await getLeagueSheet(sheetId).setEntropyWeek(week);
}

export async function addEntropyRow(
  playerName: string,
  week: number,
  sheetId = CONFIG.LIVE_SHEET_ID,
) {
  return await getLeagueSheet(sheetId).addEntropyRow(playerName, week);
}

export const addPoolChange = (
  name: string,
  type: string,
  value: string,
  comment: string,
  newPoolId?: string,
  sheetId = CONFIG.LIVE_SHEET_ID,
  sheetName = POOL_CHANGES_SHEET_NAME,
) =>
  getLeagueSheet(sheetId).addPoolChange(
    name,
    type,
    value,
    comment,
    newPoolId,
    sheetName,
  );

export async function addPoolChanges(
  changes: [
    name: string,
    type: string,
    value: string,
    comment: string,
    newPoolId?: string,
  ][],
  sheetId = CONFIG.LIVE_SHEET_ID,
  sheetName = POOL_CHANGES_SHEET_NAME,
) {
  return await getLeagueSheet(sheetId).addPoolChanges(changes, sheetName);
}

export async function deletePoolChange(
  rowNum: number,
  sheetId = CONFIG.LIVE_SHEET_ID,
  sheetName = POOL_CHANGES_SHEET_NAME,
) {
  return await getLeagueSheet(sheetId).deletePoolChange(rowNum, sheetName);
}

export async function getPoolChanges<S extends z.ZodRawShape>(
  sheetId = CONFIG.LIVE_SHEET_ID,
  sheetName = POOL_CHANGES_SHEET_NAME,
  extras?: z.ZodObject<S>,
) {
  return await getLeagueSheet(sheetId).getPoolChanges(sheetName, extras);
}

export function getPlayers<
  S extends z.ZodRawShape = Record<string, never>,
>(
  sheetId = CONFIG.LIVE_SHEET_ID,
  ...extras: S extends Record<string, never> ? [S?] : [S]
): Promise<Table<Player<S>>> {
  return getLeagueSheet(sheetId).getPlayers<S>(...extras);
}

export async function getQuotas(sheetId = CONFIG.LIVE_SHEET_ID) {
  return await getLeagueSheet(sheetId).getQuotas();
}

export async function isLeagueOver(sheetId = CONFIG.LIVE_SHEET_ID) {
  return await getLeagueSheet(sheetId).isLeagueOver();
}

export async function getMatches<S extends z.ZodRawShape>(
  extras?: S,
  quotas?: QuotaInfo[],
  sheetId = CONFIG.LIVE_SHEET_ID,
) {
  return await getLeagueSheet(sheetId).getMatches(extras, quotas);
}

export async function getEntropy<S extends z.ZodRawShape>(
  extras?: S,
  sheetId = CONFIG.LIVE_SHEET_ID,
) {
  return await getLeagueSheet(sheetId).getEntropy(extras);
}

export async function getAllMatches<
  SM extends z.ZodRawShape,
  SE extends z.ZodRawShape,
>(
  matchExtras?: SM,
  entropyExtras?: SE,
  quotas?: QuotaInfo[],
  sheetId = CONFIG.LIVE_SHEET_ID,
) {
  return await getLeagueSheet(sheetId).getAllMatches(
    matchExtras,
    entropyExtras,
    quotas,
  );
}

export async function getPools(sheetId = CONFIG.LIVE_SHEET_ID) {
  return await getLeagueSheet(sheetId).getPools();
}

export async function getExpectedPool(
  name: string,
  poolsChangesSheet?: Awaited<ReturnType<typeof getPoolChanges>>,
  sheetId = CONFIG.LIVE_SHEET_ID,
) {
  return await getLeagueSheet(sheetId).getExpectedPool(
    name,
    poolsChangesSheet,
  );
}

export async function recordPackAddition(
  name: string,
  pack: import("./sealeddeck.ts").SealedDeckPool,
  comment: string,
  sheetId = CONFIG.LIVE_SHEET_ID,
) {
  return await getLeagueSheet(sheetId).recordPackAddition(name, pack, comment);
}

/**
 * Rebuilds a sealed deck pool based on a series of changes and optional base pool.
 * @param entries - Timestamped pool change entries. The timestamps are for type compatibility with {@link getPoolChanges} and are ignored.
 * @param basePoolId - Optional base pool ID to start from
 * @returns The complete rebuilt SealedDeck pool with all sections
 */
export async function rebuildPool(
  entries: [timestamp: number, name: string, type: string, value: string][],
  basePoolId?: string | undefined,
) {
  const sideboard = await rebuildPoolContents(entries);
  const poolId = await makeSealedDeck({ sideboard }, basePoolId);
  return await fetchSealedDeck(poolId);
}

/**
 * Rebuilds pool contents (sideboard) based on a series of changes.
 * Processes pack additions/removals and individual card changes.
 * @param entries - Array of timestamped pool change entries
 * @returns Cards with their counts for the sideboard
 */
export async function rebuildPoolContents(
  entries: [
    timestamp: number | string,
    name: string,
    type: string,
    value: string,
  ][],
) {
  const packs: string[] = [];
  const removedPacks: string[] = [];
  const cards = new Map<string, number>();
  for (const e of entries) {
    switch (e[2]) {
      case "starting pool":
      case "add pack":
      case "loss pack": {
        if (e[2] === "loss pack" && e[3] === "pending") break;
        packs.push(e[3]);
        break;
      }
      case "remove pack": {
        const idx = packs.indexOf(e[3]);
        if (idx >= 0) packs.splice(idx, 1);
        else removedPacks.push(e[3]);
        break;
      }
      case "add card": {
        const cardName = splitCardNames.has(e[3].split(" //")[0])
          ? e[3]
          : e[3].split(" //")[0];
        cards.set(cardName, (cards.get(cardName) ?? 0) + 1);
        break;
      }
      case "remove card": {
        const cardName = splitCardNames.has(e[3].split(" //")[0])
          ? e[3]
          : e[3].split(" //")[0];
        cards.set(cardName, (cards.get(cardName) ?? 0) - 1);
        break;
      }
    }
  }
  for (const p of packs) {
    const contents = await fetchSealedDeck(p);
    for (
      const card of [
        ...contents.deck,
        ...contents.sideboard,
        ...contents.hidden,
      ]
    ) {
      cards.set(card.name, (cards.get(card.name) ?? 0) + card.count);
    }
  }
  for (const p of removedPacks) {
    const contents = await fetchSealedDeck(p);
    for (
      const card of [
        ...contents.deck,
        ...contents.sideboard,
        ...contents.hidden,
      ]
    ) {
      cards.set(card.name, (cards.get(card.name) ?? 0) - card.count);
    }
  }
  const sideboard = [...cards.entries()].filter((x) => x[1] > 0).map((
    [cardName, count],
  ) => ({
    name: cardName,
    count,
  }));
  return sideboard;
}
