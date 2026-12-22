import { type LeagueSheet, upcomingSheet } from "../../standings.ts";

/** Column on the Matches tab set once a row has been announced. */
export const MATCH_ANNOUNCED_COLUMN = "Match Announced";

/** Booster Tutor set code for Mystery Booster. */
export const MB1_SET = "mb1";

/**
 * Pre-rolled pools. Pool # is the number players pass to `!unwrap`.
 * With a header on row 1, that number is one less than the sheet row.
 */
export const MB1_POOL_LIST_SHEET_ID =
  "1MPhS4MS64Z48zVwvcIt42V_UdxWlz_a6qCErU0b1DYQ";
export const MB1_POOL_LIST_TAB = "Sheet1";

/**
 * `!unwrap` and `!unwrap-surprise` work on or after 2:00 PM PST, December 22, 2026.
 * League Committee can use them before then.
 */
export const MB1_UNWRAP_OPENS_AT = Date.parse("2026-12-22T14:00:00-08:00");

/** One Mystery Booster pack for a non-eliminating loss. */
export const MB1_COMEBACK_PACK_CMD = `!${MB1_SET}`;

/**
 * Entropy announcer command. The announcer adds the leading `!`.
 */
export const MB1_ENTROPY_PACK_CMD = MB1_SET;

/**
 * MB1's spreadsheet. This is the upcoming league, so it reads
 * `UPCOMING_SHEET_ID`.
 */
export function mb1Sheet(): LeagueSheet {
  if (!upcomingSheet) {
    throw new Error("MB1 requires UPCOMING_SHEET_ID.");
  }
  return upcomingSheet;
}
