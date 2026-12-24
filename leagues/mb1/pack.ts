import * as djs from "discord.js";
import { CONFIG } from "../../config.ts";
import { withPending } from "../../pending.ts";
import { type ScryfallCard, scryfallFetch } from "../../scryfall.ts";
import {
  fetchSealedDeck,
  makeSealedDeck,
  type SealedDeckEntry,
  type SealedDeckPool,
} from "../../sealeddeck.ts";

/**
 * Booster Tutor Mystery Booster lines look like:
 * `1 Violent Ultimatum (PLST) ALA-206`
 * A normal set line looks like `1 Card Name (EOE) 81`.
 */
const PACK_LINE =
  /^(?<count>\d+)\s+(?<name>.+?)\s+\((?<set>[A-Za-z0-9]+)\)(?:\s+(?:(?<origSet>[A-Za-z0-9]+)-(?<origNum>[^\s]+)|(?<num>[^\s]+)))?$/;

/**
 * Follow-up posted after a Mystery Booster is recorded.
 * The bare sealeddeck.tech URL stays on its own so Discord can preview it.
 */
export function mb1PackLinkMessage(mention: string, poolId: string): string {
  return `${mention} cracks a Mystery Booster. Cards from across Magic spill onto the table:\nhttps://sealeddeck.tech/${poolId}`;
}

interface ParsedPackCard {
  readonly count: number;
  readonly name: string;
  readonly set: string;
  readonly lookupSet: string;
  readonly lookupNumber?: string;
}

/**
 * Reads the card list out of a Booster Tutor pack report.
 * Returns undefined when the message does not yet contain a pack list.
 */
export function parseBoosterTutorPack(
  message: djs.Message,
): readonly ParsedPackCard[] | undefined {
  const description = message.embeds.map((embed) => embed.description).find((
    text,
  ) => text?.includes("```"));
  if (!description) return undefined;

  const body = description.replace(/\s*```\s*/g, "").trim();
  const cards: ParsedPackCard[] = [];
  for (const raw of body.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const match = PACK_LINE.exec(line);
    if (!match?.groups) {
      console.warn(`[mb1] Could not parse pack line: ${line}`);
      continue;
    }
    const set = match.groups.set;
    const origSet = match.groups.origSet;
    const origNum = match.groups.origNum;
    const num = match.groups.num;
    cards.push({
      count: Number(match.groups.count),
      name: match.groups.name,
      set,
      lookupSet: origSet ?? set,
      lookupNumber: origNum ?? num,
    });
  }
  return cards.length > 0 ? cards : undefined;
}

/**
 * Builds a sealeddeck.tech pool from the cards named in a Booster Tutor report.
 */
export async function sealedDeckFromBoosterTutorReport(
  message: djs.Message,
): Promise<SealedDeckPool> {
  const parsed = parseBoosterTutorPack(message);
  if (!parsed) {
    throw new Error("Booster Tutor reply had no pack list");
  }
  const sideboard = await resolvePackCards(parsed);
  const poolId = await makeSealedDeck({ sideboard });
  return await fetchSealedDeck(poolId);
}

/**
 * Waits for Booster Tutor's pack report, then creates our own sealeddeck pool
 * from the listed cards. A single `!mb1` pack has no SealedDeck.Tech ID.
 */
export function waitForMb1Pack(
  reference: Promise<djs.Message>,
): Promise<{ success: SealedDeckPool } | { error: string }> {
  return withPending<
    { success: SealedDeckPool } | { error: string }
  >(async (message, handle) => {
    if (message.author.id !== CONFIG.BOOSTER_TUTOR_USER_ID) return;
    const ref = await reference;
    if (message.reference?.messageId !== ref.id) return;
    if (message.content.startsWith(":warning:")) {
      handle.claim();
      return { done: { error: message.content } };
    }
    if (!parseBoosterTutorPack(message)) return;
    handle.claim();
    const pool = await sealedDeckFromBoosterTutorReport(message);
    return { done: { success: pool } };
  });
}

async function resolvePackCards(
  cards: readonly ParsedPackCard[],
): Promise<SealedDeckEntry[]> {
  const found = await lookupPrintings(cards);
  return cards.map((card) => {
    const printing = card.lookupNumber
      ? found.get(printingKey(card.lookupSet, card.lookupNumber))
      : undefined;
    return {
      name: printing?.name ?? card.name,
      count: card.count,
      set: (printing?.set ?? card.lookupSet).toLowerCase(),
    };
  });
}

async function lookupPrintings(
  cards: readonly ParsedPackCard[],
): Promise<Map<string, ScryfallCard>> {
  const identifiers = cards.flatMap((card) =>
    card.lookupNumber
      ? [{
        set: card.lookupSet.toLowerCase(),
        collector_number: card.lookupNumber,
      }]
      : []
  );
  const found = new Map<string, ScryfallCard>();
  if (identifiers.length === 0) return found;

  const response = await scryfallFetch(
    "https://api.scryfall.com/cards/collection",
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ identifiers }),
    },
  );
  if (!response.ok) {
    throw new Error(
      `Scryfall collection error: ${response.status} ${response.statusText}`,
    );
  }
  const body = await response.json() as {
    data?: readonly ScryfallCard[];
    not_found?: readonly { set?: string; collector_number?: string }[];
  };
  for (const card of body.data ?? []) {
    found.set(printingKey(card.set, card.collector_number), card);
  }
  for (const missing of body.not_found ?? []) {
    console.warn(
      `[mb1] Scryfall missed ${missing.set ?? "?"} ${
        missing.collector_number ?? "?"
      }`,
    );
  }
  return found;
}

function printingKey(set: string, collectorNumber: string): string {
  return `${set.toLowerCase()}/${collectorNumber.toLowerCase()}`;
}
