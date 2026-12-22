import { delay } from "@std/async";
import { Buffer } from "node:buffer";
import * as djs from "discord.js";
import { CONFIG } from "../../config.ts";
import { Handler } from "../../dispatch.ts";
import {
  fetchCardsByIdentifier,
  type ScryfallCard,
  tileRareImages,
} from "../../scryfall.ts";
import { fetchSealedDeck, type SealedDeckEntry } from "../../sealeddeck.ts";
import { MB1_UNWRAP_OPENS_AT, mb1Sheet } from "./constants.ts";
import {
  assignPool,
  readPoolList,
  setPoolExchanged,
  type WrappedPool,
} from "./pool-list.ts";

const RARE_RARITIES = new Set(["rare", "mythic", "special", "bonus"]);
/** Gap between pool commands, so a rush at open does not hit the Sheets quota. */
const QUEUE_GAP_MS = 5000;

interface QueuedCommand {
  readonly message: djs.Message;
  readonly command: string;
}

const queue: QueuedCommand[] = [];
let pumping = false;

/**
 * `!unwrap <number>` in #general-chat claims a pre-rolled pool.
 * `!unwrap-surprise` claims a random pool that is still wrapped.
 * `!exchange` and `!cancel-exchange` in a DM mark or clear Exchanged.
 */
export const mb1UnwrapHandler: Handler<djs.Message> = async (
  message,
  handle,
) => {
  if (message.author.bot) return;
  const command = message.content.trim().split(/\s+/)[0]?.toLowerCase();
  if (
    command !== "!unwrap" && command !== "!unwrap-surprise" &&
    command !== "!exchange" && command !== "!cancel-exchange"
  ) return;
  handle.claim();
  if (
    (command === "!unwrap" || command === "!unwrap-surprise") &&
    Date.now() < MB1_UNWRAP_OPENS_AT &&
    !await isLeagueCommittee(message)
  ) {
    const opensAt = Math.floor(MB1_UNWRAP_OPENS_AT / 1000);
    await message.reply(
      `Pools open <t:${opensAt}:F>. Come back then to unwrap.`,
    );
    return;
  }
  const waiting = pumping || queue.length > 0;
  queue.push({ message, command });
  if (waiting) {
    await message.reply("You're in line. I'll get to this in a moment.")
      .catch((err) => {
        console.error("[mb1] queue reply failed:", err);
      });
  }
  void pump();
};

/** Runs queued pool commands one at a time, with a pause between them. */
async function pump(): Promise<void> {
  if (pumping) return;
  pumping = true;
  try {
    while (queue.length > 0) {
      const next = queue.shift();
      if (!next) break;
      try {
        if (next.command === "!unwrap") await unwrap(next.message, false);
        else if (next.command === "!unwrap-surprise") {
          await unwrap(next.message, true);
        } else {
          await exchange(next.message, next.command === "!exchange");
        }
      } catch (err) {
        console.error("[mb1] pool command failed:", err);
        await next.message.reply(
          "I couldn't finish that. Try again in a moment.",
        ).catch((replyErr) => {
          console.error("[mb1] pool command reply failed:", replyErr);
        });
      }
      if (queue.length > 0) await delay(QUEUE_GAP_MS);
    }
  } finally {
    pumping = false;
    if (queue.length > 0) void pump();
  }
}

async function isLeagueCommittee(message: djs.Message): Promise<boolean> {
  if (message.member?.roles.cache.has(CONFIG.LEAGUE_COMMITTEE_ROLE_ID)) {
    return true;
  }
  try {
    const guild = message.guild ??
      await message.client.guilds.fetch(CONFIG.GUILD_ID);
    const member = await guild.members.fetch(message.author.id);
    return member.roles.cache.has(CONFIG.LEAGUE_COMMITTEE_ROLE_ID);
  } catch {
    return false;
  }
}

async function unwrap(message: djs.Message, surprise: boolean): Promise<void> {
  if (message.channelId !== CONFIG.GENERAL_CHAT_CHANNEL_ID) {
    await message.reply(
      `Unwrap a pool in <#${CONFIG.GENERAL_CHAT_CHANNEL_ID}>.`,
    );
    return;
  }
  let number: number | undefined;
  if (surprise) {
    if (!/^!unwrap-surprise$/i.test(message.content.trim())) {
      await message.reply("Usage: `!unwrap-surprise`.");
      return;
    }
  } else {
    const match = message.content.trim().match(/^!unwrap\s+(\d+)$/i);
    if (!match) {
      await message.reply("Usage: `!unwrap <number>`.");
      return;
    }
    number = Number(match[1]);
  }
  const sheet = mb1Sheet();
  const players = await sheet.getPlayers();
  const player = players.rows.find((row) =>
    `${row["Discord ID"]}`.trim() === message.author.id
  );
  if (!player) {
    await message.reply(
      "I don't have you on the Mystery Booster roster, so I can't hand you a pool yet.",
    );
    return;
  }

  const list = await readPoolList();
  const mine = list.pools.find((pool) =>
    pool.assignedTo === player.Identification
  );
  if (mine) {
    await message.reply(
      number !== undefined && mine.number !== number
        ? `You already unwrapped pool **${mine.number}**. One present each.`
        : `You already unwrapped pool **${mine.number}**.`,
    );
    return;
  }
  const poolChanges = await sheet.getPoolChanges();
  if (
    poolChanges.rows.some((row) =>
      row.Name === player.Identification && row.Type === "starting pool"
    )
  ) {
    await message.reply("You already have a starting pool on file.");
    return;
  }

  const open = list.pools.filter((row) => !row.assignedTo && row.poolId);
  let pool: WrappedPool | undefined;
  if (surprise) {
    if (open.length === 0) {
      await message.reply("Every pool has already been unwrapped.");
      return;
    }
    pool = open[Math.floor(Math.random() * open.length)];
  } else {
    pool = list.pools.find((row) => row.number === number);
    if (!pool) {
      const highest = list.pools.reduce(
        (max, row) => Math.max(max, row.number),
        0,
      );
      await message.reply(
        highest > 0
          ? `There is no pool **${number}**. The pools are numbered **1** through **${highest}**.`
          : `There is no pool **${number}**.`,
      );
      return;
    }
    if (pool.assignedTo) {
      await message.reply(alreadyUnwrapped(open));
      return;
    }
    if (!pool.poolId) {
      await message.reply(`Pool **${number}** isn't ready to unwrap yet.`);
      return;
    }
  }
  if (!pool?.poolId) return;
  const claimed = pool.number;

  const ack = await message.reply(
    surprise ? "Picking a surprise pool…" : `Unwrapping pool **${claimed}**…`,
  );
  await assignPool(pool, list.assignedColumn, player.Identification);
  try {
    await sheet.addPoolChange(
      player.Identification,
      "starting pool",
      pool.poolId,
      `MB1 pool ${claimed}`,
      pool.poolId,
    );
  } catch (err) {
    console.error(`[mb1] recording pool ${claimed} failed:`, err);
    try {
      await assignPool(pool, list.assignedColumn, "");
      await ack.edit(
        "I couldn't record that pool. It's still wrapped. Try again.",
      );
    } catch (clearErr) {
      console.error("[mb1] could not clear Assigned To:", clearErr);
      await ack.edit(
        "I couldn't record that pool, and your name may still be on it. Please tell the committee.",
      );
    }
    return;
  }

  const posted = await postUnwrappedPool(message, player.Identification, pool);
  const channel = `<#${CONFIG.STARTING_POOL_CHANNEL_ID}>`;
  const link = pool.link || `https://sealeddeck.tech/${pool.poolId}`;
  await ack.edit(
    posted
      ? `Ho ho ho! Pool **${claimed}** is yours, <@${message.author.id}>. I set it down in ${channel}.`
      : `Pool **${claimed}** is yours, <@${message.author.id}>, and it's on your sheet. I couldn't post it in ${channel}. ${link}`,
  );
}

async function exchange(message: djs.Message, mark: boolean): Promise<void> {
  if (message.inGuild()) {
    await message.reply(
      mark
        ? "DM me `!exchange` to mark your pool for exchange."
        : "DM me `!cancel-exchange` to undo an exchange.",
    );
    return;
  }
  const sheet = mb1Sheet();
  const players = await sheet.getPlayers();
  const player = players.rows.find((row) =>
    `${row["Discord ID"]}`.trim() === message.author.id
  );
  if (!player) {
    await message.reply(
      "I don't have you on the Mystery Booster roster.",
    );
    return;
  }
  const list = await readPoolList();
  const pool = list.pools.find((row) =>
    row.assignedTo === player.Identification
  );
  if (!pool) {
    await message.reply(
      `You haven't unwrapped a pool yet. Post \`!unwrap <number>\` in <#${CONFIG.GENERAL_CHAT_CHANNEL_ID}>.`,
    );
    return;
  }
  if (mark && pool.exchanged) {
    await message.reply(
      `Pool **${pool.number}** is already marked for exchange. \`!cancel-exchange\` will undo that.`,
    );
    return;
  }
  if (!mark && !pool.exchanged) {
    await message.reply(
      `Pool **${pool.number}** isn't marked for exchange.`,
    );
    return;
  }
  await setPoolExchanged(pool, list.exchangedColumn, mark);
  await message.reply(
    mark
      ? `Pool **${pool.number}** is marked for exchange. \`!cancel-exchange\` will undo that.`
      : `Exchange cancelled. Pool **${pool.number}** is still yours.`,
  );
}

function alreadyUnwrapped(open: readonly WrappedPool[]): string {
  const numbers = [...new Set(open.map((pool) => pool.number))];
  if (numbers.length === 0) {
    return "Sorry, that pool has already been unwrapped. Every pool has been claimed.";
  }
  const picked = pick(numbers, 3).sort((a, b) => a - b);
  const labels = picked.map((number) => `**${number}**`);
  const choices = labels.length === 1
    ? labels[0]
    : labels.length === 2
    ? `${labels[0]} and ${labels[1]}`
    : `${labels[0]}, ${labels[1]}, and ${labels[2]}`;
  return `Sorry, that pool has already been unwrapped. Choose a different number. Still wrapped: ${choices}.`;
}

function pick(numbers: readonly number[], count: number): number[] {
  const copy = [...numbers];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const swap = copy[i];
    copy[i] = copy[j];
    copy[j] = swap;
  }
  return copy.slice(0, count);
}

async function postUnwrappedPool(
  message: djs.Message,
  identification: string,
  pool: WrappedPool,
): Promise<boolean> {
  try {
    const channel = await message.client.channels.fetch(
      CONFIG.STARTING_POOL_CHANNEL_ID,
    );
    if (!(channel instanceof djs.TextChannel)) {
      throw new Error("Starting pools channel is not a text channel");
    }
    const link = pool.link || `https://sealeddeck.tech/${pool.poolId}`;
    const rares = pool.poolId ? await rarePreview(pool.poolId) : undefined;
    const embed = new djs.EmbedBuilder()
      .setTitle(`Pool ${pool.number}`)
      .setColor(0x146B3A)
      .setDescription(
        `${identification} unwrapped this one.\n\n[Open the pool](${link})`,
      );
    if (message.member) {
      embed.setThumbnail(message.member.displayAvatarURL({ size: 256 }));
    }
    const files: djs.AttachmentBuilder[] = [];
    if (rares) {
      files.push(rares);
      embed.setImage("attachment://rares.png");
    }
    await channel.send({
      content:
        `<@${message.author.id}> tore the wrapping off pool **${pool.number}**. The rares are out on the table.`,
      embeds: [embed],
      files,
    });
    return true;
  } catch (err) {
    console.error(`[mb1] posting pool ${pool.number} failed:`, err);
    return false;
  }
}

async function rarePreview(
  poolId: string,
): Promise<djs.AttachmentBuilder | undefined> {
  try {
    const deck = await fetchSealedDeck(poolId);
    const entries = [
      ...deck.sideboard,
      ...deck.deck,
      ...deck.hidden,
    ];
    const found = await fetchCardsByIdentifier(
      entries.map((entry) => ({ name: entry.name, set: entry.set })),
    );
    const rares = rareCards(entries, found);
    if (rares.length === 0) return undefined;
    const blob = await tileRareImages(rares, "small");
    return new djs.AttachmentBuilder(Buffer.from(await blob.arrayBuffer()), {
      name: "rares.png",
      description: "Rare and mythic cards from this pool",
    });
  } catch (err) {
    console.error(`[mb1] rare preview failed for ${poolId}:`, err);
    return undefined;
  }
}

function rareCards(
  entries: readonly SealedDeckEntry[],
  found: ReadonlyMap<string, ScryfallCard>,
): ScryfallCard[] {
  const cards = [...found.values()];
  const rares: ScryfallCard[] = [];
  for (const entry of entries) {
    const wanted = entry.name.split(" //")[0].toLowerCase();
    const card = found.get(entry.name.toLowerCase()) ??
      found.get(wanted) ??
      cards.find((candidate) => {
        const name = candidate.name.toLowerCase();
        return name === entry.name.toLowerCase() ||
          name.split(" //")[0] === wanted;
      });
    if (!card || !RARE_RARITIES.has(card.rarity.toLowerCase())) continue;
    for (let copy = 0; copy < entry.count; copy++) rares.push(card);
  }
  return rares;
}
