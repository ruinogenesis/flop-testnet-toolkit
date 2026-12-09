// Waits for the network's fee level to dip, then runs ONE paid session.
//
// Why: the fee to open a session is set by the fee level of the block the
// open lands in. That level swings several-fold every minute or two, and it
// climbs about 3% a second right after each dip. So the cost depends on
// starting within a second of a dip, which a person can't do by hand.
//
// You start it, read the plan it prints, type yes, and leave the window open.
// It never reads your password: at the right moment it starts the same
// launcher command you would type (npm run flop -- --wallet session run ...).
//
//   npm run auto                      watch for up to 3 hours
//   npm run auto -- --dry-run         check everything now and spend nothing
//   npm run auto -- --hours 6         watch for longer (at most 24)
//   npm run auto -- --until 08:30     or until a clock time (24-hour, local)
//
//   other options: --max-level 50    never open above this fee level (FLOP's CLI refuses above 50)
//                  --max-flop 9.6    cap the escrow
//                  --min-flop 3      smallest escrow worth opening
//                  --model qwen/qwen3-8b   only miners serving this model
//                  --prefer <miner>[,<miner>]   try these miners first
//                  --prompt-file notes.txt   have the model read part of a text file of yours
//                  --document 1500   with --prompt-file: the most tokens of it to send (at most 3000)
//                  --yes             skip the question at the start

import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import {
  DIRECTORY, ENDPOINT, FEE_KEY, FLOPSCAN, HASH, OFFERS, REPLY_TOKENS, RPC, SS58,
  blake2b, checkProof, clean, decodeFixedU128, getJson, hex, infoProof, plainName, sessionKey, shortPrompt, ss58PublicKey, unhex, units,
} from "./scout.mjs";

// ---------- what the chain charges (measured on Testnet runtime 1014049, 7 Dec 2026) ----------

export const OPEN_FEE = 0.01214; // FLOP to open with a signed offer, per 1x of fee level
export const REFUND_FEE = 0.01403; // FLOP for the refund after a failed session, per 1x
export const CLI_CEILING = 50; // FLOP's CLI refuses to open above this fee level, from runtime 1014049 on
const RISE = 1.033; // the fee level can grow by at most this factor each second
const SETTLE_LAG = 8; // seconds a dip usually lasts before the climb starts

// ---------- what the session asks ----------

// A session sends one prompt and gets one reply. The reply stays short:
// FLOP's CLI gives it 60 seconds, and a slow miner can need 40 of them for
// 256 tokens. By default the prompt is a short question (see shortPrompt in
// scout.mjs). Nothing from this project is ever sent: its text is public, so
// it would tell the miner which program a wallet runs. With --prompt-file the
// session has the model read part of a text file of your own and do one of
// these tasks with it; reading costs the miner a second or two and is metered
// like writing. Where the part starts and ends, the task, the number in it
// and a closing note are picked at random for each session, so two sessions
// seldom send the same text. `c(n)` picks a whole number from 0 to n - 1.
const TASKS = [
  (c) => `Summarize the excerpt above in ${3 + c(4)} bullet points, then name its single most important point.`,
  (c) => `Write a short FAQ with ${3 + c(3)} questions and answers for someone reading the excerpt above for the first time.`,
  (c) => `Explain the excerpt above to a beginner in plain language, in about ${100 + 10 * c(11)} words.`,
  (c) => `List up to ${3 + c(4)} risks or caveats the excerpt above describes, most serious first.`,
  (c) => `Write an abstract of the excerpt above in at most ${60 + 10 * c(7)} words, then suggest a clearer title for it.`,
  (c) => `Pick out up to ${3 + c(5)} key numbers in the excerpt above and say what each one means.`,
  (c) => `Outline the excerpt above in at most ${4 + c(5)} numbered lines.`,
  (c) => `Write ${2 + c(3)} questions a careful reader might still have after the excerpt above, and answer each from the text.`,
  (c) => `Turn what the excerpt above tells its reader to do into a checklist of at most ${4 + c(5)} items.`,
  (c) => `Say which part of the excerpt above is the easiest to get wrong, and why, in ${2 + c(3)} sentences.`,
];
const TASK_NOTES = ["", " Keep it brief.", " Use plain language.", " Quote the excerpt where it helps.", " Write for someone new to the subject."];
// The excerpt goes between these lines, so that the model can tell it from the task after it.
const EXCERPT_START = "Here is an excerpt from a document.\n\n----- excerpt -----";
const EXCERPT_END = "----- end of excerpt -----";
// The most of a file that is read. What is sent is far less: at most 3,000
// tokens, about 9,000 characters, well inside what a Windows command line allows.
const SOURCE_CHARS = 100_000;
const ALWAYS_TOKENS = 300; // the least room worth sending a document in; with less, the session asks a short question

// A cautious count of the tokens a text becomes: one for every 3 plain
// characters, two for every other character.
export function tokensIn(text) {
  let plain = 0;
  let other = 0;
  for (const char of text) {
    if (char.codePointAt(0) < 128) plain += 1;
    else other += 1;
  }
  return Math.ceil(plain / 3) + other * 2;
}

// A file's text as plain lines: no control characters, no long runs of blank lines.
export const plainText = (raw) =>
  String(raw ?? "")
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, SOURCE_CHARS)
    .toWellFormed();

// The longest start of `text` that fits in `tokens`, ended at a line or a word where it can be.
function cutTo(text, tokens) {
  if (tokensIn(text) <= tokens) return text;
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = (low + high + 1) >> 1;
    if (tokensIn(text.slice(0, middle)) <= tokens) low = middle;
    else high = middle - 1;
  }
  const part = text.slice(0, low);
  const at = Math.max(part.lastIndexOf("\n"), part.lastIndexOf(" "));
  return (at > low * 0.8 ? part.slice(0, at) : part).trimEnd().toWellFormed();
}

// A code block left open at the end of `part` is closed if that fits in `tokens`, else left out.
function closeBlock(part, tokens) {
  if ((part.match(/^```/gm)?.length ?? 0) % 2 === 0) return part;
  const closed = `${part}\n\`\`\``;
  if (tokensIn(closed) <= tokens) return closed;
  return part.slice(0, Math.max(0, part.lastIndexOf("\n```"))).trimEnd();
}

// The longest start of `text` made of whole lines that fits in `tokens`. It
// doesn't end on a heading or in an open code block. When a long paragraph
// would leave less than half the room, it is cut at a word instead.
export function cutLines(text, tokens) {
  if (tokensIn(text) <= tokens) return text;
  let plain = 0;
  let other = 0;
  let kept = 0; // lines
  let end = 0; // characters
  for (const line of text.split("\n")) {
    let p = kept > 0 ? 1 : 0; // the line break in front of it
    let o = 0;
    for (const char of line) {
      if (char.codePointAt(0) < 128) p += 1;
      else o += 1;
    }
    if (Math.ceil((plain + p) / 3) + (other + o) * 2 > tokens) break;
    plain += p;
    other += o;
    end += (kept > 0 ? 1 : 0) + line.length;
    kept += 1;
  }
  // Not on a heading, a table's header with no rows, or blank lines, also once a code block is left out.
  const tidy = (t) => t.replace(/(\n#{1,6} [^\n]*|\n\|[^\n]*\n\|[-:| ]+\||\n[ \t]*)+$/, "").trimEnd();
  let part = tidy(closeBlock(tidy(text.slice(0, end)), tokens));
  if (tokensIn(part) * 2 < tokens) {
    // The "..." shows that the text goes on; 4 tokens are left for it and a closing fence.
    const cut = cutTo(text, tokens - 4);
    part = cut ? closeBlock(`${cut}...`, tokens) : "";
  }
  return part.toWellFormed();
}

// Where a document can be read from: the first line of each paragraph,
// heading, table and list item, outside code blocks.
export function startsOf(lines) {
  const starts = [];
  let fenced = false;
  lines.forEach((line, i) => {
    if (!fenced && line.trim() && (i === 0 || !lines[i - 1].trim() || /^(- |\* |\d+\. )/.test(line))) starts.push(i);
    if (line.startsWith("```")) fenced = !fenced;
  });
  return starts.length ? starts : [0];
}

// How many tokens of document one turn may carry on this miner. A channel can
// only settle work as fast as the miner's calibrated rate, `cap` G_n a second,
// and not at all past its 20 minutes. So the whole turn is kept to what settles
// within cfg.settleSeconds, a twentieth of that, and its tariff (price times
// work) to a tenth of the escrow. If any of the figures is unknown: none.
export function documentRoom({ cap, gnPerToken, price, escrow }, cfg) {
  const known = [cap, gnPerToken, price, escrow].every((n) => typeof n === "number" && Number.isFinite(n));
  if (!known || cap <= 0 || gnPerToken <= 0 || price < 0 || escrow <= 0) return 0;
  const byTime = (cap * cfg.settleSeconds) / gnPerToken;
  const byTariff = price > 0 ? (escrow * 0.1) / (price * gnPerToken) : Infinity;
  return Math.max(0, Math.min(cfg.documentTokens, Math.floor(Math.min(byTime, byTariff)) - REPLY_TOKENS - 64));
}

// The prompt for one session. `source` is { text, name }: the text of the file
// given to --prompt-file, or null. The text is read from a paragraph picked at
// random onwards, round to its start if there is room, and cut at the end of a
// line, somewhere in the last tenth of the room; a task picked at random comes
// after it. With no document, or too little room for one, it asks a short
// question. `choose(n)` picks a whole number from 0 to n - 1; tests pass their own.
export function promptFor(room, source, choose = randomInt) {
  const short = () => {
    const question = shortPrompt(choose);
    return { prompt: question, tokens: tokensIn(question), document: null };
  };
  if (!source?.text || !(room >= ALWAYS_TOKENS)) return short();
  const lines = source.text.split("\n");
  const starts = startsOf(lines);
  const first = starts[choose(starts.length)];
  const text = (first === 0 ? lines : [...lines.slice(first), "", ...lines.slice(0, first)]).join("\n");
  const task = `${TASKS[choose(TASKS.length)](choose)}${TASK_NOTES[choose(TASK_NOTES.length)]}`;
  const frame = (excerpt) => `${EXCERPT_START}\n${excerpt}\n${EXCERPT_END}\n\n${task}`;
  const most = room - tokensIn(frame("")) - 1; // the 1 covers rounding when the counts are added
  const excerpt = cutLines(text, most - choose(Math.floor(most / 10) + 1));
  if (!excerpt) return short();
  const prompt = frame(excerpt);
  return { prompt, tokens: tokensIn(prompt), document: source.name, whole: excerpt.length === text.length };
}

// ---------- pure decisions (no network, no clock) ----------

// The fee level at or below which to open right now. It is the lowest few
// percent of recent readings: deeper dips are rare and gain little, because
// the delay before the open lands matters more than the depth of the dip.
// Near the deadline it relaxes, up to cfg.maxLevel in the last minutes.
export function targetLevel(levels, secondsLeft, cfg) {
  if (levels.length < 30) return cfg.good; // too little history to judge
  const sorted = [...levels].sort((a, b) => a - b);
  const share = Math.min(1, Math.max(cfg.share, (cfg.patienceMin * 60) / Math.max(1, secondsLeft)));
  const pick = sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
  return Math.min(cfg.maxLevel, Math.max(cfg.good, pick));
}

// The fee level the open could land at, at worst, `lag` seconds after starting.
export const worstLevel = (level, lag) => level * RISE ** Math.max(25, lag + 15);
// What it usually lands at.
export const likelyLevel = (level, lag) => level * 1.03 ** Math.max(0, lag - SETTLE_LAG);

// The escrow to lock: everything except the worst-case fee and a small reserve.
// If the fee came to more than what's kept back, the open would fail and
// still cost the fee, so the reserve is generous. What isn't spent stays in
// the wallet for the next session.
export function escrowFor(balance, level, lag, cfg) {
  const reserve = OPEN_FEE * worstLevel(level, lag) + cfg.keep;
  return Math.floor(Math.min(cfg.maxFlop, balance - reserve) * 100) / 100;
}

// The highest fee level at which `escrow` FLOP can be locked with the worst-case fee still kept back.
export const levelFor = (balance, escrow, lag, cfg) => (balance - cfg.keep - escrow) / (OPEN_FEE * worstLevel(1, lag));

// `need` is the smallest escrow a ready miner accepts. Miners set it to cover
// their own settlement fee, so it rises with the fee level. The open goes at
// a dip (the lowest few percent of recent readings), or lower still if that
// is what it takes to afford both the miner's minimum and the worst-case fee.
export function decide({ level, previous, levels, secondsLeft, balance, lag, cfg, need = 0 }) {
  const least = Math.max(cfg.minFlop, need);
  const dip = targetLevel(levels, secondsLeft, cfg);
  const target = Math.min(dip, levelFor(balance, least, lag, cfg));
  if (level > target) return { go: false, target, why: level > dip ? "above the target" : "the balance is too small at this fee level" };
  if (previous !== null && level > previous && level > cfg.good) return { go: false, target, why: "already climbing" };
  const amount = escrowFor(balance, level, lag, cfg);
  if (amount < least) return { go: false, target, why: "the balance is too small at this fee level" };
  return { go: true, target, amount };
}

// A miner's recent record from FLOPScan's own session list for it, which
// covers every session whichever account signed the settlement. Only
// sessions of `low` to `high` FLOP count: a miner can settle large sessions
// and still let small ones lapse.
export function recordFrom(sessions, low, high, now) {
  const judged = (sessions ?? []).filter((s) => {
    const age = (now - Number(s.openedAt)) / 60_000;
    const flop = Number(s.escrow) / 1e18;
    return age >= 4 && age <= 60 && flop >= low && flop <= high;
  });
  const settled = judged.filter((s) => s.status === "settled");
  const seconds = settled.map((s) => (Number(s.updatedAt) - Number(s.openedAt)) / 1000).sort((a, b) => a - b);
  return { judged: judged.length, settled: settled.length, median: seconds.length ? Math.round(seconds[Math.floor(seconds.length / 2)]) : null };
}
// At least 3 recent sessions of this size, at least 9 in 10 settled.
export const goodRecord = (r) => r.judged >= 3 && r.settled * 10 >= r.judged * 9;

// The CLI prints one JSON object, possibly after notice lines.
export function parseJson(output) {
  const lines = String(output ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trimStart().startsWith("{")) continue;
    try {
      return JSON.parse(lines.slice(i).join("\n"));
    } catch {
      // Not the start of the object; keep looking.
    }
  }
  return undefined;
}

// ---------- reading the chain (read-only, signs nothing) ----------

// A small JSON-RPC client that reconnects by itself.
export function chain(url = RPC) {
  let socket = null;
  let opening = null;
  let nextId = 0;
  const waiting = new Map();
  const failAll = (why) => {
    for (const entry of waiting.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(why));
    }
    waiting.clear();
  };
  const connect = () => {
    if (socket?.readyState === 1) return Promise.resolve(socket);
    if (opening) return opening;
    opening = new Promise((resolve, reject) => {
      let s;
      const timer = setTimeout(() => {
        try {
          s?.close();
        } catch {}
        reject(new Error("FLOP's node did not answer"));
      }, 15_000);
      try {
        s = new WebSocket(url);
      } catch (error) {
        clearTimeout(timer);
        reject(error);
        return;
      }
      s.onopen = () => {
        clearTimeout(timer);
        socket = s;
        resolve(s);
      };
      s.onerror = () => {
        clearTimeout(timer);
        reject(new Error("could not reach FLOP's node"));
      };
      s.onclose = () => {
        if (socket === s) socket = null;
        failAll("the connection to FLOP's node closed");
      };
      s.onmessage = (event) => {
        let body;
        try {
          body = JSON.parse(String(event.data));
        } catch {
          return;
        }
        const entry = waiting.get(body.id);
        if (!entry) return;
        waiting.delete(body.id);
        clearTimeout(entry.timer);
        if (body.error) entry.reject(new Error(String(body.error.message ?? "node error")));
        else entry.resolve(body.result);
      };
    }).finally(() => {
      opening = null;
    });
    return opening;
  };
  const call = async (method, params = [], timeoutMs = 15_000) => {
    const s = await connect();
    return new Promise((resolve, reject) => {
      nextId += 1;
      const id = nextId;
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`${method}: no answer`));
      }, timeoutMs);
      waiting.set(id, { resolve, reject, timer });
      try {
        s.send(JSON.stringify({ id, jsonrpc: "2.0", method, params }));
      } catch (error) {
        waiting.delete(id);
        clearTimeout(timer);
        reject(error);
      }
    });
  };
  const close = () => {
    try {
      socket?.close();
    } catch {}
    socket = null;
  };
  return { call, close };
}

// Storage key of System.Account for one address:
// twox128("System") + twox128("Account") + blake2b-128(public key) + public key
export function accountKey(address) {
  const key = ss58PublicKey(address);
  return `0x26aa394eea5630e07c48ae0c9558cef7b99d880ec681799c0cf30e8886371da9${hex(blake2b(key, 16))}${hex(key)}`;
}

// AccountInfo: nonce (u32), three u32 counters, then the free balance (u128, little-endian).
export function decodeAccount(text) {
  if (text === null || text === undefined) return { nonce: 0, free: 0 }; // an account that never held FLOP
  const bytes = unhex(String(text));
  if (bytes.length < 32) throw new Error("unexpected account data");
  let free = 0n;
  for (let i = 31; i >= 16; i -= 1) free = (free << 8n) | BigInt(bytes[i]);
  const nonce = bytes[0] | (bytes[1] << 8) | (bytes[2] << 16) | (bytes[3] << 24);
  return { nonce: nonce >>> 0, free: Number(free / 10n ** 12n) / 1e6 };
}

export const readLevel = async (node) => decodeFixedU128(await node.call("state_getStorage", [FEE_KEY]));
export const readHead = async (node) => parseInt((await node.call("chain_getHeader")).number, 16);
export const readAccount = async (node, address) => decodeAccount(await node.call("state_getStorage", [accountKey(address)]));

// Fee levels of the last `hours`, one every `every` seconds, oldest first.
// The public node allows about 20 requests a second, so this is paced.
export async function pastLevels(node, head, { hours, every, sleep }) {
  const numbers = [];
  for (let back = Math.round(hours * 3600); back > 0; back -= every) numbers.push(head - back);
  const levels = [];
  for (let i = 0; i < numbers.length; i += 18) {
    const part = numbers.slice(i, i + 18).filter((n) => n > 0);
    try {
      const hashes = await node.call("chain_getBlockHash", [part]);
      const values = await Promise.all(hashes.map((hash) => (hash ? node.call("state_getStorage", [FEE_KEY, hash]).catch(() => null) : null)));
      for (const value of values) if (value) levels.push(decodeFixedU128(value));
    } catch {
      // A missed batch only thins the history.
    }
    await sleep(1100);
  }
  return levels;
}

// ---------- finding miners (public pages, treated as data) ----------

async function pooled(items, limit, work) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const at = next;
        next += 1;
        results[at] = await work(items[at]).catch(() => null);
      }
    }),
  );
  return results;
}

// Of a miner's signed offers, those that would take `amount` FLOP for 20
// minutes and don't expire within about 2 minutes. Cheapest first.
export const fitting = (rows, miner, amount, head) =>
  (rows ?? [])
    .filter((row) => row?.offer?.miner === miner && Number(units(row.offer.minEscrow)) / 1e18 <= amount)
    .filter((row) => Number(units(row.offer.maxDuration)) >= 1200 && (!head || Number(units(row.offer.expiry)) > head + 120))
    .sort((a, b) => Number(units(a.offer.minEscrow) - units(b.offer.minEscrow)));

// One miner's offers, straight from FLOP's offer feed.
export async function fittingOffers(miner, amount, head) {
  const body = await getJson(`${OFFERS}?miner=${miner}&limit=50`, { tries: 3 });
  return fitting(body.data, miner, amount, head);
}

// Every live signed offer, by miner. The feed is paged, 100 offers at a time.
export async function allOffers() {
  const page = (offset) => getJson(`${OFFERS}?limit=100&offset=${offset}`, { tries: 3 });
  const first = await page(0);
  const total = Math.min(30_000, Number(first?.pagination?.total) || 0);
  const offsets = [];
  for (let offset = 100; offset < total; offset += 100) offsets.push(offset);
  const rest = await pooled(offsets, 4, page);
  const byMiner = new Map();
  let missed = 0;
  for (const body of [first, ...rest]) {
    if (!body) {
      missed += 1; // a page that didn't load only thins the picture
      continue;
    }
    for (const row of Array.isArray(body.data) ? body.data : []) {
      const miner = row?.offer?.miner;
      if (typeof miner !== "string" || !SS58.test(miner)) continue;
      if (!byMiner.has(miner)) byMiner.set(miner, []);
      byMiner.get(miner).push(row);
    }
  }
  return { byMiner, missed };
}

// Asks the miner's endpoint for a signed proof and checks it. The proof has
// to answer a challenge made up here, be signed with one of `keys` (the
// session keys in the miner's own signed offers), say it is ready, and name
// the exact model. Returns what it proves, or null.
export async function proves(pick, keys) {
  return checkProof(await infoProof(pick.endpoint), pick.miner, keys);
}

// The session keys a miner's signed offers name.
const keysOf = (rows) => new Set(rows.map((row) => sessionKey(row?.offer?.enclaveKey)).filter(Boolean));
// Of some offers, those for the model and precision a pick proved. None at
// all if one of them names another session key: FLOP's CLI takes whichever
// offer it finds first, and would then lock the escrow in a channel for a key
// this endpoint doesn't hold.
const usable = (rows, pick) => {
  const same = rows.filter((row) => String(row.offer.modelHash).toLowerCase() === pick.modelHash && Number(row.offer.precision) === pick.precision);
  return same.every((row) => sessionKey(row.offer.enclaveKey) === pick.enclaveKey) ? same : [];
};

// What FLOPScan lists for each registered model: its G_n per token and the price of a G_n in FLOP.
// FLOPScan often answers 503 for a moment, so it is asked as many times as for a miner's record.
export async function modelRates() {
  const body = await getJson(`${FLOPSCAN}/api/models`, { tries: 5 });
  const rates = new Map();
  for (const m of Array.isArray(body?.models) ? body.models : []) {
    const hash = String(m?.modelHash ?? "").toLowerCase();
    const gnPerToken = Number(m?.metadata?.gflopsPerToken);
    const raw = String(m?.epochPricePerGflop ?? "");
    if (!HASH.test(hash) || !(gnPerToken >= 1 && gnPerToken <= 100_000) || !/^\d{1,30}$/.test(raw)) continue;
    rates.set(hash, { gnPerToken, price: Number(BigInt(raw)) / 1e18 });
  }
  return rates;
}

// The lowest calibrated rate, in G_n a second, among a miner's channels of the last hour. 0 if unknown.
export function capFrom(sessions, now) {
  const caps = (sessions ?? [])
    .filter((s) => now - Number(s.openedAt) <= 3_600_000)
    .map((s) => Number(s.capGflopsPerSec))
    .filter((n) => Number.isFinite(n) && n > 0);
  return caps.length ? Math.min(...caps) : 0;
}

const flopOf = (row) => Number(units(row.offer.minEscrow)) / 1e18;
const half = (flop) => Math.round(flop * 2) / 2; // miners price in steps; 4.5 and 4.6 are the same tier
const ratio = (pick) => pick.record.settled / (pick.record.judged + 1);

// Finds miners to open with. `amount` is the most that could be locked, at
// the deepest dip seen lately. A miner needs a signed offer asking that much
// or less, a good recent record at this size, and a live proof. The record
// counts sessions from just under the miner's minimum up to just over
// `amount`: the sizes this could lock.
//
// Which of the suitable miners is taken is left to chance. A miner whose
// minimum is at most half of `amount` has room to spare at any fee level this
// would open at, so those are all as good as each other, and the ones looked
// at are drawn from them at random. Otherwise every copy of this script
// running at the same time would work out the same "best" miner and open with
// it. Only when the balance is small, and few minimums fit comfortably, do the
// cheapest asks come first: a lower minimum can then be afforded at more moments.
// `knownRates` are the model rates an earlier search read, used if FLOPScan's
// model list doesn't load this time. `choose(n)` picks a whole number from 0
// to n - 1; tests pass their own.
export async function findMiners({ amount, head, wantModel, prefer, keep, now, log, knownRates, choose = randomInt }) {
  const body = await getJson(DIRECTORY, { tries: 3 });
  const listed = (Array.isArray(body) ? body : body.miners ?? body.data ?? []).filter(
    (m) => SS58.test(String(m?.miner)) && ENDPOINT.test(String(m.endpoint ?? "")) && m.ready !== false && m.gasPaused !== true,
  );
  const wanted = listed.filter((m) => !wantModel || String(m.model).toLowerCase() === wantModel);
  const first = new Set([...prefer, ...keep]);
  const feed = await allOffers();
  // Without the rates no document can be sized, and a session sends only a short prompt.
  const read = await modelRates().catch(() => new Map());
  const rates = read.size ? read : knownRates?.size ? knownRates : read;

  const candidates = [];
  let cheapestAsk = null; // the lowest minimum any listed miner asks, whatever we can afford
  for (const m of wanted) {
    let offers = [];
    try {
      offers = fitting(feed.byMiner.get(m.miner), m.miner, Infinity, head);
    } catch {
      continue; // a malformed offer; skip this miner
    }
    if (offers.length === 0) continue;
    if (!cheapestAsk || flopOf(offers[0]) < cheapestAsk.flop) cheapestAsk = { flop: flopOf(offers[0]), m, offer: offers[0].offer };
    const fits = offers.filter((row) => flopOf(row) <= amount);
    if (fits.length === 0 || (!first.has(m.miner) && !((Number(m.capacity_free_slots) || 0) > 0))) continue;
    const paid = Math.max(0, ...feed.byMiner.get(m.miner).map((row) => Number(row?.onChainFacts?.recentPaidSettlementAt) || 0));
    const cheapest = flopOf(fits[0]);
    candidates.push({ m, offers: fits, cheapest, paid, roomy: cheapest <= amount / 2 ? 1 : 0, draw: choose(2 ** 30) });
  }
  // Asked for first, then miners paid for a session in the last 30 minutes, then
  // the ones with room to spare in an order left to chance, then the lowest minimum.
  const asked = (c) => (first.has(c.m.miner) ? 1 : 0);
  const lately = (c) => (now() - c.paid <= 30 * 60_000 ? 1 : 0);
  candidates.sort(
    (a, b) => asked(b) - asked(a) || lately(b) - lately(a) || b.roomy - a.roomy || (a.roomy ? a.draw - b.draw : half(a.cheapest) - half(b.cheapest) || b.paid - a.paid),
  );
  // At most 4 from one operator, so one fleet's bad hour can't use up every check.
  const perOperator = new Map();
  const checked = candidates
    .filter((c) => {
      const operator = String(c.m.operator ?? c.m.miner);
      perOperator.set(operator, (perOperator.get(operator) ?? 0) + 1);
      return asked(c) || perOperator.get(operator) <= 4;
    })
    .slice(0, 14);
  const records = await pooled(checked, 4, async (c) => {
    const sessions = (await getJson(`${FLOPSCAN}/api/miners/${c.m.miner}`, { tries: 5 }))?.work?.recentSessions;
    return { record: recordFrom(sessions, c.cheapest * 0.8, amount * 1.1, now()), cap: capFrom(sessions, now()) };
  });

  const ranked = checked
    .map((c, i) => ({ ...c, record: records[i]?.record, cap: records[i]?.cap ?? 0 }))
    .filter((c) => c.record && goodRecord(c.record))
    // Among miners with room to spare, the better record first (in steps of a tenth), then chance.
    .sort(
      (a, b) =>
        asked(b) - asked(a) || b.roomy - a.roomy || (a.roomy ? Math.floor(ratio(b) * 10) - Math.floor(ratio(a) * 10) || a.draw - b.draw : half(a.cheapest) - half(b.cheapest) || ratio(b) - ratio(a)),
    );

  const wellFormed = (offer) => HASH.test(String(offer.modelHash)) && [0, 1, 2, 3, 4, 5].includes(Number(offer.precision));
  const named = (m) => ({ miner: m.miner, endpoint: String(m.endpoint).replace(/\/+$/, ""), name: plainName(m.name) });
  const picks = [];
  for (const c of ranked) {
    if (picks.length >= 3) break;
    const pick = named(c.m);
    // The proof has to be signed with a session key that one of the miner's signed offers names.
    const keys = keysOf(c.offers);
    const proof = keys.size ? await proves(pick, keys).catch(() => null) : null;
    if (!proof) continue;
    // Only well-formed offers for the model the endpoint proved, all naming the session key it proved.
    const mine = usable(c.offers.filter((row) => wellFormed(row.offer)), proof);
    if (mine.length === 0) continue;
    const rate = rates.get(proof.modelHash);
    picks.push({
      ...pick,
      slug: proof.slug,
      modelHash: proof.modelHash,
      precision: proof.precision,
      enclaveKey: proof.enclaveKey,
      minEscrow: flopOf(mine[0]),
      fitting: mine.length,
      record: c.record,
      cap: c.cap, // for sizing the document: see documentRoom
      gnPerToken: rate?.gnPerToken ?? null,
      price: rate?.price ?? null,
      checkedAt: now(),
      cli: null, // set by the CLI check below
    });
  }
  // A miner to time FLOP's CLI on when none qualified. It is never opened with.
  if (cheapestAsk && wellFormed(cheapestAsk.offer)) {
    picks.spare = { ...named(cheapestAsk.m), modelHash: String(cheapestAsk.offer.modelHash).toLowerCase(), precision: Number(cheapestAsk.offer.precision), minEscrow: cheapestAsk.flop };
  }
  log?.(`  ${listed.length} listed, ${candidates.length} asking ${amount.toFixed(2)} FLOP or less, ${ranked.length} of the ${checked.length} checked have a good record, ${picks.length} proved live`);
  if (candidates.length === 0 && cheapestAsk) log?.(`  The lowest minimum any listed miner asks right now is ${cheapestAsk.flop.toFixed(2)} FLOP.`);
  if (feed.missed > 0) log?.(`  (${feed.missed} page${feed.missed > 1 ? "s" : ""} of the offer feed did not load)`);
  if (read.size === 0) {
    log?.(rates.size ? "  (FLOPScan's model list did not load; the one from the last search is used)" : "  (FLOPScan's model list did not load, so a session sends only a short prompt until a later search reads it)");
  }
  picks.rates = rates;
  return picks;
}

// ---------- running FLOP's CLI through the launcher ----------

const projectFile = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const launcher = projectFile("scripts/flop.mjs");

// Runs `node scripts/flop.mjs <args>` and waits for it.
//   killAfterMs: only for wallet-free checks, which are safe to stop.
//   A command with the wallet is never stopped. If it has printed its final
//   result but hasn't exited after 30 seconds, this stops waiting and leaves it alone.
// The command runs apart from the terminal, so that Ctrl+C here can't cut a
// session off half-way: on macOS and Linux in its own process group, on
// Windows without a console of its own to receive the key press.
export function launch(args, { echo, killAfterMs, file = launcher } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    const apart = process.platform !== "win32";
    const child = spawn(process.execPath, [file, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: apart });
    let stdout = "";
    let stderr = "";
    let done = false;
    let lingering = null;
    const finish = (code) => {
      if (done) return;
      done = true;
      clearTimeout(killer);
      clearTimeout(lingering);
      resolve({ code, stdout, stderr, seconds: (Date.now() - started) / 1000 });
    };
    const killer = killAfterMs
      ? setTimeout(() => {
          stderr += "\nno answer in time";
          try {
            if (apart) process.kill(-child.pid); // the launcher and the CLI it started
            else child.kill();
          } catch {}
          finish(1);
        }, killAfterMs)
      : null;
    const sawResult = () => {
      if (killAfterMs || lingering) return;
      const result = parseJson(stdout) ?? parseJson(stderr);
      if (result === undefined || (result.ok !== false && result.cooperative === undefined)) return;
      lingering = setTimeout(() => {
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish(result.ok === false ? 1 : 0);
      }, 30_000);
    };
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (echo) process.stdout.write(chunk);
      sawResult();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (echo) process.stderr.write(chunk);
      sawResult();
    });
    child.on("error", (error) => {
      stderr += `\n${error.message}`;
      finish(1);
    });
    child.on("close", (code) => finish(code ?? 1));
  });
}

// FLOP's own check, without a wallet: does this miner have an unused signed
// offer that fits, as of the last finalized block? Also times the CLI.
const cliOffers = (pick, amount) =>
  launch(["--network", "testnet", "session", "offers", "--miner", pick.miner, "--model-hash", pick.modelHash, "--precision", String(pick.precision), "--max-flop", amount.toFixed(2), "--json"], { killAfterMs: 90_000 });

export const sessionArgs = (pick, amount, prompt = shortPrompt()) => [
  "--wallet", "--network", "testnet", "session", "run", "--via", "offer",
  "--miner", pick.miner, "--endpoint", pick.endpoint, "--model", pick.slug,
  "--max-flop", amount.toFixed(2), "--max-tokens", String(REPLY_TOKENS), "--max-duration", "1200",
  "--prompt", prompt, "--json",
];
const runSession = (pick, amount, prompt) => launch(sessionArgs(pick, amount, prompt), { echo: true });

// ---------- the watcher ----------

const clock = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour12: false });
const x = (level) => `${level < 10 ? level.toFixed(1) : Math.round(level)}x`;
const flop = (n) => `${n.toFixed(2)} FLOP`;

export async function watch(cfg, deps) {
  const { node, now, sleep, log } = deps;
  const state = {
    levels: [], // one reading every 15 seconds, for the last cfg.lookbackHours
    lastKept: 0,
    previous: null,
    lowest: Infinity,
    account: null,
    accountAt: 0,
    head: 0,
    headAt: 0,
    picks: [],
    planned: 0, // the most that could be locked; miners asking more are left out
    timed: false, // whether FLOP's CLI has been timed yet
    picksAt: 0,
    freshAt: 0,
    searching: false, // the full miner search is running
    busy: false, // a quick background check is running
    lag: null, // seconds the CLI needs before its open can land, estimated from its offer check
    realLag: null, // the same, measured on a real open
    cooling: new Map(), // miner -> time it may be tried again
    attempts: 0,
    lastBeat: 0,
    lastTick: now(),
    misses: 0,
    noMinerSaidAt: 0,
    rates: null, // FLOPScan's model rates from the last search that read them
  };

  const refreshAccount = async () => {
    state.account = await readAccount(node, cfg.address);
    state.accountAt = now();
  };
  const refreshHead = async () => {
    state.head = await readHead(node);
    state.headAt = now();
  };
  const headNow = () => state.head + Math.round((now() - state.headAt) / 1000); // blocks come once a second

  // The full search for miners, then FLOP's own offer check on the best ones.
  const lagNow = () => state.realLag ?? state.lag ?? 20;
  const timedLag = (seconds) => Math.max(4, seconds) + 4; // plus looking up the model, signing and getting into a block
  const refreshPicks = async (quiet) => {
    state.picksAt = now(); // stamped first, so a failure isn't retried every second
    // The most that could ever be locked: what the balance leaves at a dip a little
    // deeper than any seen lately, with a fast CLI. Asking for too much here costs
    // nothing: a miner whose minimum can't be afforded at the moment is simply not used.
    const deepest = Math.max(cfg.good, Math.min(...state.levels) * 0.9);
    const amount = Math.max(cfg.minFlop, escrowFor(state.account.free, deepest, 0, cfg));
    state.planned = amount;
    if (!quiet) log(`Looking for miners whose signed offers ask ${flop(amount)} or less (the most this balance could lock at a deep dip)...`);
    const picks = await findMiners({ amount, head: headNow(), wantModel: cfg.model, prefer: cfg.prefer, keep: state.picks.map((p) => p.miner), now, log: quiet ? null : log, knownRates: state.rates, choose: deps.choose });
    if (picks.rates?.size) state.rates = picks.rates;
    let confirmed = 0;
    let slowest = 0;
    for (const pick of picks) {
      if (confirmed >= 2) break; // two confirmed miners are enough
      const check = await deps.cliOffers(pick, Math.max(pick.minEscrow, amount));
      const text = `${check.stdout}\n${check.stderr}`;
      if (/RUNTIME_INCOMPATIBLE/.test(text)) throw Object.assign(new Error("FLOP upgraded the network and this CLI is too old. Update the toolkit, then start again. Nothing was spent."), { fatal: true });
      const answer = parseJson(check.stdout);
      if (check.code === 0 && Array.isArray(answer?.offers)) {
        // FLOP's CLI has checked these offers' signatures and that they are unused, at a finalized
        // block. They have to name the session key the endpoint proved, every one of them.
        const signedKeys = answer.offers.map((row) => sessionKey(row?.offer?.enclaveKey)).filter(Boolean);
        pick.cli = signedKeys.length ? signedKeys.every((key) => key === pick.enclaveKey) : answer.offers.length > 0;
        slowest = Math.max(slowest, check.seconds);
        state.lag = timedLag(slowest);
        state.timed = true;
        if (!quiet) log(`  ${pick.name}: FLOP's CLI ${pick.cli ? `sees ${answer.offers.length} unused offer${answer.offers.length > 1 ? "s" : ""}` : "sees no unused offer"} (answered in ${check.seconds.toFixed(1)} s)`);
        if (pick.cli) confirmed += 1;
      } else if (!quiet || state.lag === null) {
        log(`  ${pick.name}: FLOP's CLI could not check its offers (${clean(parseJson(check.stderr)?.message ?? check.stderr, 160) || `exit ${check.code}`})`);
      }
    }
    // No miner qualified, so the CLI hasn't been timed. Time it on any miner with an offer: the check needs no wallet.
    // Many miners ask nothing at all, and the CLI refuses a maximum of 0, so ask about the planned amount.
    if (!state.timed && picks.spare) {
      const check = await deps.cliOffers(picks.spare, Math.max(picks.spare.minEscrow, amount));
      if (check.code === 0 && Array.isArray(parseJson(check.stdout)?.offers)) {
        state.lag = timedLag(check.seconds);
        state.timed = true;
        if (!quiet) log(`  Timed FLOP's CLI on ${picks.spare.name}: it answered in ${check.seconds.toFixed(1)} s`);
      }
    }
    state.picks = picks.filter((p) => p.cli === true);
    state.cheapestAsk = picks.spare?.minEscrow ?? null; // the lowest minimum any listed miner asks
    state.picksAt = now();
    state.freshAt = now();
  };

  // The quick re-check of the miners already chosen: offers and live proof.
  const refreshFresh = async () => {
    state.freshAt = now();
    for (const pick of state.picks.slice(0, 2)) {
      const [offers, proof] = await Promise.all([fittingOffers(pick.miner, state.planned, headNow()).catch(() => null), proves(pick, new Set([pick.enclaveKey])).catch(() => null)]);
      if (offers === null) continue; // the offer feed didn't answer; keep the last result
      const mine = usable(offers, pick);
      pick.fitting = mine.length;
      if (mine.length) pick.minEscrow = Number(units(mine[0].offer.minEscrow)) / 1e18;
      pick.checkedAt = proof && proof.slug === pick.slug && mine.length ? now() : 0;
    }
  };

  // Background work never holds up the readings. The full search and the
  // quick checks each run one at a time, in their own slot.
  const background = (slot, work) => {
    if (state[slot]) return;
    state[slot] = true;
    work()
      .catch((error) => {
        if (error?.fatal) state.fatal = error;
      })
      .finally(() => {
        state[slot] = false;
      });
  };

  // Confirmed by FLOP's CLI in the last full search, and re-proved within the last 90 seconds.
  const readyPicks = () => state.picks.filter((p) => p.fitting > 0 && now() - p.checkedAt <= 90_000 && (state.cooling.get(p.miner) ?? 0) <= now());
  const needOf = (ready) => (ready.length ? Math.min(...ready.map((p) => p.minEscrow)) : 0);

  // Other sessions use up a miner's signed offers within seconds, so the feed
  // gets one more look just before an open. True or false when it answers
  // within 4 seconds, null when it doesn't.
  const stillOffered = async (pick, amount) => {
    try {
      const body = await getJson(`${OFFERS}?miner=${pick.miner}&limit=50`, { tries: 1, timeoutMs: 4000 });
      return usable(fitting(body.data, pick.miner, amount, headNow()), pick).length > 0;
    } catch {
      return null;
    }
  };

  // The prompt for a session with this miner, and why it is only a short question when a document could have gone.
  const promptOf = (pick, amount) => {
    const asking = promptFor(documentRoom({ cap: pick.cap, gnPerToken: pick.gnPerToken, price: pick.price, escrow: amount }, cfg), cfg.source, deps.choose);
    if (!asking.document && cfg.source?.text && cfg.documentTokens > 0) {
      if (pick.gnPerToken === null || pick.price === null) asking.why = state.rates?.size ? "FLOPScan lists no rate for this miner's model" : "FLOPScan's model list did not load";
      else if (!(pick.cap > 0)) asking.why = "FLOPScan shows no recent rate for this miner";
      else asking.why = "this miner's channel has too little room for a document";
    }
    return asking;
  };
  const promptNote = (p) => {
    if (!p.document) return `a short question${p.why ? ` (${p.why})` : ""}`;
    return `a task about ${p.whole ? "" : "part of "}${p.document}, about ${p.tokens} tokens to read`;
  };

  // What FLOPScan shows for the channel an attempt opened. It is found by its
  // ID when the CLI printed one, else as this wallet's newest channel with
  // this miner since the attempt began. Null if there is none, undefined if
  // FLOPScan doesn't answer. With `settled`, it looks again while FLOPScan
  // still shows the channel as open.
  const lookUp = async (pick, startedAt, channel, settled = false) => {
    const id = HASH.test(String(channel ?? "")) ? String(channel).toLowerCase() : null;
    for (let i = 0; i < 3; i += 1) {
      try {
        const body = await getJson(`${FLOPSCAN}/api/compute-channels?agent=${cfg.address}&limit=20`, { tries: 2 });
        const mine = (Array.isArray(body?.data) ? body.data : [])
          .filter((c) => HASH.test(String(c?.channelId)) && c.agent === cfg.address && c.miner === pick.miner)
          .filter((c) => (id ? String(c.channelId).toLowerCase() === id : Number(c.openedAt) >= startedAt - 600_000)) // this PC's clock may be minutes off
          .sort((a, b) => Number(b.openedAt) - Number(a.openedAt))[0];
        const found = mine && { channelId: String(mine.channelId).toLowerCase(), status: clean(mine.status, 20) || "unknown", escrow: Number(units(mine.escrow)) / 1e18, gn: Number(units(mine.aggregateGn)) };
        if (found && (i === 2 || !settled || found.status === "settled")) return found;
        if (i === 2) return null;
      } catch {
        if (i === 2) return undefined;
      }
      await sleep(5000); // FLOPScan is a few seconds behind the chain
    }
    return undefined;
  };

  // ---- start-up ----
  await refreshHead();
  await refreshAccount();
  const first = await readLevel(node);
  log(`Fee level now: ${x(first)}. Reading the last ${cfg.lookbackHours} hours of fee levels (about ${Math.round(((cfg.lookbackHours * 3600) / 30 / 18) * 1.2)} s)...`);
  state.levels = await pastLevels(node, state.head, { hours: cfg.lookbackHours, every: 30, sleep });
  if (state.levels.length < 30) throw new Error("FLOP's node did not return enough fee history. Try again in a few minutes.");
  const sorted = [...state.levels].sort((a, b) => a - b);
  log(`  typical ${x(sorted[Math.floor(sorted.length / 2)])}, lowest ${x(sorted[0])}, highest ${x(sorted.at(-1))}`);
  await refreshPicks(false);

  const lag = lagNow();
  const ready = state.picks;
  // With no miner ready yet, plan by the lowest minimum any listed miner asks.
  const need = ready.length ? needOf(ready) : state.cheapestAsk ?? 0;
  const least = Math.max(cfg.minFlop, need);
  const whose = ready.length ? "a ready miner takes" : state.cheapestAsk ? "any listed miner asks" : "worth opening";
  const dip = targetLevel(state.levels, (cfg.deadline - now()) / 1000, cfg);
  const afford = levelFor(state.account.free, least, lag, cfg);
  const targetNow = Math.min(dip, afford);
  const planned = Math.max(least, escrowFor(state.account.free, Math.max(0, targetNow), lag, cfg));
  // Where the fee level is right now. When that is already low enough, the plan
  // gives the fee and escrow at this level, not at the highest level it would accept.
  const levelNow = await readLevel(node).catch(() => first);
  const lowNow = targetNow > 0 && levelNow <= targetNow;
  const plannedNow = lowNow ? Math.max(least, escrowFor(state.account.free, levelNow, lag, cfg)) : planned;
  // How often the last hours were that low. The history has one reading every 30 seconds, so short dips are missed.
  const times = state.levels.filter((level, i) => level <= targetNow && (i === 0 || state.levels[i - 1] > targetNow)).length;
  const plan = [
    "",
    `Wallet        ${cfg.address}`,
    `Balance       ${flop(state.account.free)}`,
    `Watching      until ${clock(cfg.deadline)} (${Math.round((cfg.deadline - now()) / 60_000)} min)`,
    `Miner         ${ready.length ? ready.map((p) => `${p.name} (asks ${flop(p.minEscrow)} or more, ${p.record.settled} of ${p.record.judged} recent sessions settled, ${p.slug})`).join("; ") : "none ready yet; it keeps looking"}`,
    `CLI delay     about ${Math.round(lag)} s from start to open${state.timed ? "" : " (a guess: FLOP's CLI could not be timed)"}`,
  ];
  const firstPrompt = ready[0] ? promptOf(ready[0], plannedNow) : null;
  plan.push(`Fee level     ${x(levelNow)} now`);
  if (targetNow <= 0) {
    plan.push(`Goes when     never with this balance: ${flop(least)} is the least ${whose}, and the fee has to fit on top of that`);
  } else {
    const reason =
      afford < dip
        ? `(the highest level at which ${flop(least)}, the least ${whose}, fits beside the worst-case fee)`
        : dip <= cfg.good
          ? `(${x(cfg.good)} or lower always counts as low enough)`
          : `(the lowest ${Math.round(cfg.share * 100)}% of recent readings; less picky as the time runs out, but never above ${x(Math.min(cfg.maxLevel, afford))})`;
    if (lowNow) {
      plan.push(
        `Goes when     the fee level is ${x(targetNow)} or lower and not climbing: it is now${ready.length ? "" : ", so it goes once a miner is ready"}`,
        `              ${reason}`,
        `Fee           about ${flop(OPEN_FEE * likelyLevel(levelNow, lag))} if it opens at this level`,
        `              ${flop(OPEN_FEE * worstLevel(levelNow, lag))} is kept back in case it lands late; what isn't used stays in the wallet`,
        `Escrow        ${flop(plannedNow)} at this level, less if the level rises first (paid to the miner when the session settles)`,
      );
    } else {
      plan.push(
        `Goes when     the fee level is ${x(targetNow)} or lower and not climbing`,
        `              ${reason}`,
        times > 0
          ? `              the level was that low at least ${times} time${times === 1 ? "" : "s"} in the last ${cfg.lookbackHours} hours`
          : `              the level has NOT been that low in the last ${cfg.lookbackHours} hours, so this may not find a moment`,
        `Fee           an open started at ${x(targetNow)} should land near ${x(likelyLevel(targetNow, lag))}: about ${flop(OPEN_FEE * likelyLevel(targetNow, lag))}`,
        `              ${flop(OPEN_FEE * worstLevel(targetNow, lag))} is kept back in case it lands late; what isn't used stays in the wallet`,
        `Escrow        ${flop(planned)} at ${x(targetNow)}, more if the dip is deeper (paid to the miner when the session settles)`,
      );
    }
    if (firstPrompt) plan.push(`Prompt        ${promptNote(firstPrompt)}, and a reply of up to ${REPLY_TOKENS} tokens`);
  }
  if (cfg.capped) plan.push(`Note          --max-level is treated as ${CLI_CEILING}: FLOP's CLI refuses to open above that.`);
  if (cfg.documentUnused) plan.push("Note          --document only applies with --prompt-file. This session asks a short question.");
  plan.push("Limits        ONE session. Signed offers only. It stops after any failed attempt that costs FLOP.", "");
  for (const line of plan) log(line, { plain: true });

  if (cfg.dryRun) {
    if (ready[0] && targetNow > 0) log(`Dry run: at the right moment it would run\n  npm run flop -- ${sessionArgs(ready[0], plannedNow, `<the prompt: ${promptNote(firstPrompt)}>`).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`, { plain: true });
    log("Dry run finished. Nothing was spent.");
    return { status: "dry-run", ready: ready.length, lag, timed: state.timed, target: targetNow, planned, times, level: levelNow, plannedNow };
  }
  if (!(await deps.confirm())) {
    log("Not started. Nothing was spent.");
    return { status: "declined" };
  }
  log("Watching. Leave this window open. Ctrl+C stops it; nothing is spent until it says a session is starting.");
  // The checks above may be minutes old by the time the question is answered.
  if (state.picks.length && now() - state.freshAt > 20_000) await refreshFresh().catch(() => {});
  // The search and the question took time on purpose; only a gap from here on is a pause.
  state.lastTick = now();

  // ---- the loop: one reading a second ----
  while (now() < cfg.deadline) {
    if (state.fatal) throw state.fatal;
    const tick = now();
    if (tick - state.lastTick > 90_000) log(`This PC or its connection paused for ${Math.round((tick - state.lastTick) / 60_000)} minutes.`);
    state.lastTick = tick;

    let level;
    try {
      level = await readLevel(node);
      state.misses = 0;
    } catch (error) {
      state.misses += 1;
      state.previous = null;
      if (state.misses % 30 === 1) log(`Can't read the fee level (${error.message}). Still trying.`);
      await sleep(Math.min(10_000, 1000 * state.misses));
      continue;
    }
    if (tick - state.lastKept >= 15_000) {
      state.levels.push(level);
      if (state.levels.length > cfg.lookbackHours * 240) state.levels.shift();
      state.lastKept = tick;
    }
    state.lowest = Math.min(state.lowest, level);

    const readyNow = readyPicks();
    const verdict = decide({ level, previous: state.previous, levels: state.levels, secondsLeft: (cfg.deadline - tick) / 1000, balance: state.account.free, lag: lagNow(), cfg, need: needOf(readyNow) });
    state.previous = level;
    state.target = verdict.target;

    if (verdict.go) {
      // Of the ready miners this escrow satisfies: one asked for with --prefer, else the best record.
      const asked = (p) => (cfg.prefer.includes(p.miner) ? 1 : 0);
      const fits = readyNow.filter((p) => p.minEscrow <= verdict.amount).sort((a, b) => asked(b) - asked(a) || ratio(b) - ratio(a));
      let pick = null;
      for (const candidate of fits.slice(0, 2)) {
        if ((await stillOffered(candidate, verdict.amount)) === false) {
          candidate.fitting = 0; // not ready again until the next re-check finds an offer
          log(`${candidate.name}'s signed offer was taken a moment ago. Nothing was sent.`);
          continue;
        }
        pick = candidate;
        break;
      }
      if (pick) {
        const outcome = await attempt(pick, verdict.amount, level);
        if (outcome.done) return outcome;
        await refreshAccount().catch(() => {});
        state.previous = null;
      } else if (fits.length) {
        state.previous = null; // the level moved while the feed was read
        background("busy", refreshFresh);
      } else {
        if (tick - state.noMinerSaidAt > 300_000) {
          state.noMinerSaidAt = tick;
          log(`Fee level ${x(level)} is low enough, but no miner is confirmed ready right now. Still looking.`);
        }
        if (tick - state.picksAt > 60_000) background("searching", () => refreshPicks(true));
      }
    }

    if (tick - state.picksAt > 600_000 || (state.picks.length === 0 && tick - state.picksAt > 120_000)) background("searching", () => refreshPicks(true));
    if (tick - state.freshAt > 40_000 && state.picks.length) background("busy", refreshFresh);
    else if (tick - state.accountAt > 300_000) background("busy", refreshAccount);
    else if (tick - state.headAt > 600_000) background("busy", refreshHead);

    if (tick - state.lastBeat >= cfg.beatMs) {
      state.lastBeat = tick;
      log(`fee level ${x(level)} | goes at ${x(Math.max(0, verdict.target))} or lower | lowest seen ${x(state.lowest)} | ${readyNow.length} miner${readyNow.length === 1 ? "" : "s"} ready | ${Math.round((cfg.deadline - tick) / 60_000)} min left`);
    }
    await sleep(1000);
  }
  log(`Time is up and no moment was good enough (lowest fee level seen ${x(state.lowest)}${state.target > 0 ? `, needed ${x(state.target)} with a miner ready` : ""}). Nothing was spent.`);
  return { status: "no-dip" };

  // ---- one attempt ----
  async function attempt(pick, amount, level) {
    state.attempts += 1;
    // Read alongside the start, not before it: every second before the open lands costs about 3%.
    const fresh = readAccount(node, cfg.address).catch(() => state.account);
    const startedAt = now();
    const asking = promptOf(pick, amount);
    const session = deps.runSession(pick, amount, asking.prompt);
    log(`SESSION STARTING at fee level ${x(level)}: ${flop(amount)} to ${pick.name} (${pick.slug}), with ${promptNote(asking)}.`);
    log("Do not press Ctrl+C or close this window until it prints the result. That can take 25 minutes if the miner fails.");
    let landed = null; // when our open got into a block, seen as the account's nonce going up
    let lastLevel = level;
    let running = true;
    let before = state.account;
    const spy = (async () => {
      before = await fresh;
      while (running && now() - startedAt < 180_000) {
        try {
          const [account, current] = await Promise.all([readAccount(node, cfg.address), readLevel(node)]);
          if (account.nonce !== before.nonce) {
            landed = { seconds: (now() - startedAt) / 1000, level: lastLevel };
            return;
          }
          lastLevel = current;
        } catch {}
        await sleep(1000);
      }
    })();
    const run = await session;
    running = false;
    await spy;
    if (landed) {
      state.realLag = Math.max(4, landed.seconds); // the real delay, for any later attempt
      log(`The open landed ${landed.seconds.toFixed(0)} s after starting, at a fee level near ${x(landed.level)}.`);
    }

    const result = parseJson(run.stdout) ?? parseJson(run.stderr);
    let after = before;
    for (let i = 0; i < 5; i += 1) {
      try {
        await sleep(i === 0 ? 3000 : 6000);
        after = await readAccount(node, cfg.address);
        if (after.nonce !== before.nonce || i >= 2) break;
      } catch {}
    }
    const spent = before.free - after.free;

    if (result?.cooperative === true && Number(result.verified_turns) >= 1) {
      const fee = spent - amount;
      log(`SETTLED. The ${flop(amount)} session was verified and paid out on-chain. Fee paid: ${flop(Math.max(0, fee))}. Balance now ${flop(after.free)}.`);
      log(`Settle transaction: ${clean(result.settle_tx ?? "?", 80)}`);
      const done = await lookUp(pick, startedAt, result.channel, true);
      if (done?.gn > 0) log(`FLOPScan shows ${done.gn.toLocaleString("en-US")} G_n of verified compute for this session.`);
      log(`Check it: ${FLOPSCAN}/account/${cfg.address}`);
      return { done: true, status: "settled", amount, fee, level, landed, miner: pick.miner, gn: done?.gn ?? null };
    }

    const message = clean(result?.message ?? run.stderr, 300);
    const code = clean(result?.code, 40);
    if (/RUNTIME_INCOMPATIBLE/.test(`${code} ${message}`)) {
      log("FLOP upgraded the network and this CLI is too old. Update the toolkit. Nothing was spent.");
      return { done: true, status: "stopped", reason: "cli-too-old" };
    }
    // Free to retry only when the CLI itself says it sent nothing, and the chain agrees.
    // That includes the CLI refusing to open because the fee level passed its own ceiling.
    const overCeiling = /refused: chain fee multiplier/i.test(message);
    if (result?.ok === false && !result.channel && (overCeiling || /no channel was submitted|nothing was submitted/i.test(message)) && Math.abs(spent) < 1e-6 && after.nonce === before.nonce) {
      log(`That attempt sent nothing and cost nothing (${message}).`);
      if (!overCeiling) state.cooling.set(pick.miner, now() + 600_000);
      if (state.attempts >= cfg.maxAttempts) {
        log(`Stopping after ${state.attempts} attempts. Nothing was spent.`);
        return { done: true, status: "stopped", reason: "attempts" };
      }
      log("Watching for the next dip.");
      return { done: false };
    }
    // No clear result from the CLI. FLOPScan shows what became of the channel, if one was opened.
    const seen = await lookUp(pick, startedAt, result?.channel);
    const channelText = seen ? `channel ${seen.channelId}` : result?.channel ? `channel ${clean(result.channel, 70)}` : "a channel on-chain";
    if (seen?.status === "settled" && Math.abs(seen.escrow - amount) < 0.011 && spent > amount * 0.9) {
      const fee = spent - amount;
      log(`SETTLED on-chain, though the CLI ended without saying so (${code || "no code"}: ${message || `exit ${run.code}`}).`);
      log(`FLOPScan shows ${channelText} settled: ${flop(seen.escrow)} paid out. Fee paid: ${flop(Math.max(0, fee))}. Balance now ${flop(after.free)}.`);
      log(`Check it: ${FLOPSCAN}/account/${cfg.address}`);
      return { done: true, status: "settled", amount, fee, level, landed, miner: pick.miner, gn: seen.gn, seenOn: "flopscan" };
    }
    log(`The session did NOT settle (${code || "no code"}: ${message || `the CLI ended without a result, exit ${run.code}`}).`);
    const locked = spent > amount * 0.9; // the escrow hasn't come back
    if (seen) log(`FLOPScan shows ${channelText} as ${seen.status}${seen.status === "open" ? ": the escrow stays locked until the miner settles it or the channel's 20 minutes pass" : ""}.`);
    else if (seen === null) log("FLOPScan shows no channel opened by this wallet with this miner since the attempt began.");
    else log("FLOPScan did not answer, so the channel could not be looked up.");
    if (locked) {
      log(`The escrow of ${flop(amount)} has not come back yet. It is locked in ${channelText}, not lost: it returns when the channel is refunded.`);
      log(`Fees so far: about ${flop(Math.max(0, spent - amount))}. Balance now ${flop(after.free)}.`);
    } else {
      log(`${spent > 1e-6 ? `It cost ${flop(spent)} in fees.` : "The balance has not changed."} Balance now ${flop(after.free)}.${result?.channel ? ` Channel ${clean(result.channel, 70)}.` : ""}`);
    }
    if (result?.diagnostics?.recovery?.outcome) log(`The CLI's recovery: ${clean(result.diagnostics.recovery.code, 40)} (${clean(result.diagnostics.recovery.outcome, 20)}).`);
    log("Stopping here so you can look before anything else is spent.");
    return { done: true, status: "stopped", reason: "failed", spent, locked: Boolean(locked), channel: seen?.channelId ?? result?.channel ?? null, seen: seen?.status ?? null };
  }
}

// ---------- the command-line tool ----------

function stop(message) {
  console.error(message);
  process.exit(1);
}

function numberOption(name, fallback, min, max) {
  const at = process.argv.indexOf(name);
  if (at < 0) return fallback;
  const value = Number(process.argv[at + 1]);
  if (!Number.isFinite(value) || value < min || value > max) stop(`${name} must be a number from ${min} to ${max}.`);
  return value;
}
const textOption = (name) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : String(process.argv[at + 1] ?? "");
};

// --until 08:30 means the next time the clock shows 08:30.
export function deadlineFrom(until, hours, now) {
  if (until === undefined) return now + hours * 3_600_000;
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(until);
  if (!match) return null;
  const at = new Date(now);
  at.setHours(Number(match[1]), Number(match[2]), 0, 0);
  if (at.getTime() <= now + 60_000) at.setDate(at.getDate() + 1);
  return at.getTime();
}

async function main() {
  const installed = ["node_modules/@flop-labs/cli/dist/cli.js", "node_modules/@flop-labs/sdk/package.json"].every((file) => existsSync(projectFile(file)));
  if (!existsSync(launcher) || !installed) stop("FLOP's CLI is not installed in this project. Run: npm install --ignore-scripts");
  if (typeof WebSocket !== "function") stop("This needs Node.js 22 or newer.");

  let settings;
  try {
    settings = parseEnv(readFileSync(projectFile(".env"), "utf8"));
  } catch {
    stop("No .env file found in the project folder.");
  }
  const keystore = settings.FLOP_KEYSTORE?.trim();
  if (!keystore) stop("Set FLOP_KEYSTORE in .env first.");
  // Only the public address is read from the wallet file. No password is needed or used here.
  let address;
  try {
    await cryptoWaitReady();
    address = new Keyring({ ss58Format: 42 }).addFromJson(JSON.parse(readFileSync(keystore, "utf8"))).address;
  } catch (error) {
    stop(`Could not read the wallet file at FLOP_KEYSTORE (${error.message}).`);
  }

  const deadline = deadlineFrom(textOption("--until"), numberOption("--hours", 3, 0.1, 24), Date.now());
  if (deadline === null) stop("--until must be a clock time such as 08:30.");
  const prefer = (textOption("--prefer") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  if (prefer.some((p) => !SS58.test(p))) stop("--prefer takes miner addresses separated by commas.");
  const model = textOption("--model")?.toLowerCase();
  if (model !== undefined && !/^[\w.\-/:]{1,80}$/.test(model)) stop("--model must be a model name such as qwen/qwen3-8b.");

  // The text a session has the model read: a file of your own, or none. It goes
  // to the miner that serves the session, so it should hold nothing private.
  // This project's own files are never sent: they are public, and would tell
  // the miner which program the wallet runs.
  const promptFile = textOption("--prompt-file");
  let source = null;
  if (promptFile !== undefined) {
    try {
      source = { text: plainText(readFileSync(promptFile, "utf8")), name: "your prompt file" };
    } catch (error) {
      stop(`Could not read the file given to --prompt-file (${error.message}).`);
    }
    if (!source.text) stop("The file given to --prompt-file is empty.");
  }
  const maxLevel = numberOption("--max-level", CLI_CEILING, 1, 5000);

  const cfg = {
    address,
    deadline,
    maxLevel: Math.min(CLI_CEILING, maxLevel),
    capped: maxLevel > CLI_CEILING,
    good: 30, // open straight away at or below this
    share: 0.03, // a level in the lowest 3% of recent readings counts as a dip
    patienceMin: 3, // the last minutes, when anything up to maxLevel is taken
    keep: 0.3, // FLOP always left in the wallet
    minFlop: numberOption("--min-flop", 3, 0.65, 1000),
    maxFlop: numberOption("--max-flop", 1000, 0.65, 1000),
    lookbackHours: 3,
    source,
    documentTokens: numberOption("--document", 1500, 0, 3000), // the most tokens of the prompt file a session sends
    documentUnused: process.argv.includes("--document") && source === null,
    settleSeconds: 60, // a session's work has to be settleable within this long: see documentRoom
    maxAttempts: 4,
    beatMs: 300_000,
    model,
    prefer,
    dryRun: process.argv.includes("--dry-run"),
  };
  if (cfg.minFlop > cfg.maxFlop) stop("--min-flop can't be more than --max-flop.");

  const logFile = projectFile("auto.log");
  const log = (line, { plain } = {}) => {
    const text = plain ? line : `[${clock(Date.now())}] ${line}`;
    console.log(text);
    try {
      appendFileSync(logFile, `${plain ? "" : `${new Date().toISOString().slice(0, 10)} `}${text}\n`);
    } catch {}
  };

  const node = chain();
  let sessionRunning = false;
  process.on("SIGINT", () => {
    if (sessionRunning) {
      console.log("\nA session is in progress, so this is not stopping. The CLI has to keep running to settle or refund it.");
      return;
    }
    console.log("\nStopped. Nothing was spent.");
    process.exit(130);
  });

  const deps = {
    node,
    now: () => Date.now(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    log,
    cliOffers,
    runSession: async (pick, amount, prompt) => {
      sessionRunning = true;
      try {
        return await runSession(pick, amount, prompt);
      } finally {
        sessionRunning = false;
      }
    },
    confirm: async () => {
      if (process.argv.includes("--yes")) return true;
      if (!process.stdin.isTTY) {
        console.log("Start it from a terminal, or add --yes.");
        return false;
      }
      const ask = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise((resolve) => {
        ask.on("SIGINT", () => resolve("")); // Ctrl+C at the question means no
        ask.on("close", () => resolve(""));
        ask.question("Type yes to start: ").then(resolve, () => resolve(""));
      });
      ask.close();
      return /^y(es)?$/i.test(String(answer).trim());
    },
  };

  log(`flop-testnet-toolkit auto-session${cfg.dryRun ? " (dry run)" : ""}`);
  try {
    const outcome = await watch(cfg, deps);
    node.close();
    process.exit(outcome.status === "settled" || outcome.status === "dry-run" ? 0 : outcome.status === "no-dip" || outcome.status === "declined" ? 2 : 3);
  } catch (error) {
    node.close();
    log(`Stopped: ${error.message}`);
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
