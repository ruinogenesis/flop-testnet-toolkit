// Waits for the network's fee level to be low, then runs paid sessions one
// after another, each with a different miner where it can, while the balance
// lasts.
//
// Why wait: the fee to open a session is set by the fee level of the block
// the open lands in. When the network is busy that level swings several-fold
// every minute or two, and it climbs about 3% a second right after each dip.
// So the cost depends on starting within a second of a dip, which a person
// can't do by hand.
//
// Why several sessions, and what each locks: a session's escrow is paid out
// whole when it settles, whatever compute the turn did, and FLOP's faucet
// refills a wallet with twice what its sessions spent since the last grant.
// What a run leaves in the wallet earns no refill. So each session locks its
// share of the balance: what could be locked, divided by the sessions the
// run can still do, and never less than the miner's minimum. Several sessions
// with different miners also do more verified compute than one, and one miner
// that fails then holds up only its share. --spend least locks just each
// miner's minimum instead, as up to 0.4.9.
//
// You start it, read the plan it prints, type yes, and leave the window open.
// It never reads your password: at the right moment it starts the same
// launcher command you would type (npm run flop -- --wallet session run ...).
//
//   npm run auto                      run for up to 3 hours
//   npm run auto -- --dry-run         check everything now and spend nothing
//   npm run auto -- --hours 6         keep going for longer (at most 24)
//   npm run auto -- --until 08:30     or until a clock time (24-hour, local)
//
//   other options: --sessions 20     the most sessions in one run (1 to 40)
//                  --prompt-file book.txt   have the model read part of a text file of yours
//                  --document 9000   with --prompt-file: the most tokens of it to send (at most 9000)
//                  --max-level 50    never open above this fee level (FLOP's CLI refuses above 50)
//                  --open-at 50      open at this fee level or lower from the start, above 30 only when it isn't climbing (30 to 50, 30 unless set)
//                  --spend least     lock only each miner's minimum (the default, --spend all, spreads the balance over the run's sessions)
//                  --max-flop 2      never lock more than this in a session; miners whose minimum is above it are left out
//                  --min-flop 1      never lock less than this in a session
//                  --model qwen/qwen3-32b-fp8   only miners serving this model
//                  --prefer <miner>[,<miner>]   try these miners first
//                  --yes             skip the question at the start
//                  --plain           no colours and no panel at the bottom of the window (see display.mjs)

import { spawn } from "node:child_process";
import { randomInt } from "node:crypto";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import {
  DIRECTORY, ENDPOINT, FEE_KEY, FLOPSCAN, HASH, OFFERS, REPLY_TOKENS, RPC, SS58,
  blake2b, checkProof, clean, decodeFixedU128, getJson, hex, infoProof, plainName, sessionKey, shortPrompt, ss58PublicKey, unhex, units,
} from "./scout.mjs";
import { takeLock, writeResult } from "./lock.mjs";
import { autoPanel, screenChunks, startDisplay, takeAlldayFacts } from "./display.mjs";
import { cliResult, parseJson } from "./cli-json.mjs";

// ---------- what the chain charges (measured on Testnet runtime 1014049, 7 Dec 2026) ----------

// FLOP's CLI 0.12.2 also accepts runtime 1014057, which changes evidence
// weights, block production and cooperative credit. Nothing in FLOP's packages
// says what it charges for an open or a refund, so these two figures are to be
// measured again once 1014057 is live; until then they are those of 1014049.
export const OPEN_FEE = 0.01214; // FLOP to open with a signed offer, per 1x of fee level
export const REFUND_FEE = 0.01403; // FLOP for the refund after a failed session, per 1x
export const CLI_CEILING = 50; // FLOP's CLI refuses to open above this fee level, from runtime 1014049 on (CLI 0.12.2 included)
export const OPEN_AT = 30; // a fee level at or below which a run opens straight away; --open-at raises it, up to 50
const RISE = 1.033; // the fee level can grow by at most this factor each second
const SETTLE_LAG = 8; // seconds a dip usually lasts before the climb starts

// ---------- what the session asks ----------

// A session sends one prompt and gets one reply. The reply stays short: a
// slow miner can need 40 seconds for 256 tokens. Up to CLI 0.11.2 FLOP's CLI
// gave a reply 60 seconds; from 0.12 it gives a text turn 255 seconds when at
// least 525 seconds of the channel are left (a channel of 1200 blocks has far
// more at its one turn), and 60 seconds as before when less is left. Nothing
// here waits on the turn by a clock of its own: a session's CLI is never
// stopped (see launch), and the longest a session can take is set by the
// channel's lifetime and its refund, not by the turn: a miner that doesn't
// answer is now given up on after 255 seconds instead of 60, well within the
// lifetime, and the escrow of a failed session comes back after it as
// before. A slow reply that 0.11.2 cut off at 60 seconds can now still
// settle. By default the prompt is a short question (see shortPrompt in
// scout.mjs). Nothing from this project is ever sent: its text is public, so
// it would tell the miner which program a wallet runs. With --prompt-file the
// session has the model read part of a text file of your own and do one of
// these tasks with it. Reading is where a session's compute comes from: it
// is metered like writing, and a miner reads thousands of tokens in the time
// it writes a few dozen. Where the part starts and ends, the task, the number
// in it and a closing note are picked at random for each session, so two
// sessions seldom send the same text. `c(n)` picks a whole number from 0 to n - 1.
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
// The most of a file that is read. What is sent is far less: at most 9,000
// tokens by the cautious count below, about 27,000 characters of English.
const SOURCE_CHARS = 400_000;
// The prompt is one command-line argument. Windows allows 32,767 characters
// for a whole command line, and a quote or a backslash can take two of them.
const LINE_CHARS = 30_000;
export const lineLength = (text) => {
  let length = text.length;
  for (const char of text) if (char === '"' || char === "\\") length += 1;
  return length;
};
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
// only settle as much work as the miner's calibrated rate allows for the
// blocks since it opened: `cap` G_n for each block, and nothing past its 1200
// blocks. FLOP's CLI waits for that many blocks before it asks the miner to
// settle. So the whole turn is kept to what may settle `wait` blocks after
// the open (see settleWait; cfg.settleBlocks if none is given), and its
// tariff (price times work) to a tenth of the escrow. If any of the figures
// is unknown: none.
export function documentRoom({ cap, gnPerToken, price, escrow, wait }, cfg) {
  const known = [cap, gnPerToken, price, escrow].every((n) => typeof n === "number" && Number.isFinite(n));
  if (!known || cap <= 0 || gnPerToken <= 0 || price < 0 || escrow <= 0) return 0;
  const blocks = Number.isFinite(wait) && wait > 0 ? wait : cfg.settleBlocks;
  const byTime = (cap * blocks) / gnPerToken;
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
  let most = room - tokensIn(frame("")) - 1; // the 1 covers rounding when the counts are added
  // A text full of quotes or backslashes can be too long for a command line while its tokens fit: then less of it goes.
  for (let i = 0; i < 12; i += 1) {
    const excerpt = cutLines(text, most - choose(Math.floor(most / 10) + 1));
    if (!excerpt) break;
    const prompt = frame(excerpt);
    if (lineLength(prompt) <= LINE_CHARS) return { prompt, tokens: tokensIn(prompt), document: source.name, whole: excerpt.length === text.length };
    most = Math.floor(most * 0.85);
  }
  return short();
}

// ---------- pure decisions (no network, no clock) ----------

// The fee level at or below which to open right now. It is the lowest few
// percent of recent readings: deeper dips are rare and gain little, because
// the delay before the open lands matters more than the depth of the dip.
// Near the deadline it relaxes, up to cfg.maxLevel in the last minutes.
// cfg.good (--open-at, 30 unless set) or lower always counts as low enough.
export function targetLevel(levels, secondsLeft, cfg) {
  if (levels.length < 30) return Math.min(cfg.maxLevel, cfg.good); // too little history to judge
  const sorted = [...levels].sort((a, b) => a - b);
  const share = shareFor(secondsLeft, cfg);
  const pick = sorted[Math.min(sorted.length - 1, Math.floor(share * sorted.length))];
  return Math.min(cfg.maxLevel, Math.max(cfg.good, pick));
}
// The share of recent readings that counts as a dip with `secondsLeft` to go:
// cfg.share, or cfg.patienceMin minutes as a share of the time left where that
// is more, up to all of them.
export const shareFor = (secondsLeft, cfg) => Math.min(1, Math.max(cfg.share, (cfg.patienceMin * 60) / Math.max(1, secondsLeft)));
// The same in words, for the plan.
export const shareText = (share) => (Math.round(share * 100) >= 100 ? "any of the recent readings" : `the lowest ${Math.max(1, Math.round(share * 100))}% of recent readings`);

// The fee level the open could land at, at worst, `lag` seconds after starting.
export const worstLevel = (level, lag) => level * RISE ** Math.max(25, lag + 15);
// What it usually lands at.
export const likelyLevel = (level, lag) => level * 1.03 ** Math.max(0, lag - SETTLE_LAG);

// The most that could be locked: everything except the worst-case fee and a
// small reserve. If the fee came to more than what's kept back, the open would
// fail and still cost the fee, so the reserve is generous. What isn't spent
// stays in the wallet for the next session.
export function escrowFor(balance, level, lag, cfg) {
  const reserve = OPEN_FEE * worstLevel(level, lag) + cfg.keep;
  return Math.floor(Math.min(cfg.maxFlop, balance - reserve) * 100) / 100;
}

// The least a session locks: the miner's minimum, in whole hundredths, and
// never less than `floor`. With --spend least that is all a session locks.
// With --spend all it locks its share of the balance where that is more: see
// the watcher's lockOf.
export const lockFor = (minEscrow, floor = 0) => Math.max(floor, Math.ceil(minEscrow * 100 - 1e-6) / 100);
// The first session of a run locks at least this. FLOP's faucet refills a
// wallet that paid miners 0.5 FLOP or more since its last grant, and a miner
// is paid 85% of the escrow, so one session is then enough for the next refill.
export const FIRST_LEAST = 0.6;
// When the balance allows, the first lock is a little more, by an amount
// drawn for each run, so that these sessions don't all carry the same figure.
export const firstWish = (choose = randomInt) => (FIRST_LEAST * 100 + choose(13)) / 100;

// The highest fee level at which `escrow` FLOP can be locked with the worst-case fee still kept back.
export const levelFor = (balance, escrow, lag, cfg) => (balance - cfg.keep - escrow) / (OPEN_FEE * worstLevel(1, lag));
// The typical fee level of `levels`: the middle reading, as the run prints it.
export const typicalLevel = (levels) => [...levels].sort((a, b) => a - b)[Math.floor(levels.length / 2)];
// The fee level by which a balance is judged spent: the typical one of `levels`,
// the run's readings of the last 3 hours, or 1x with too little history to judge.
// Never above `most`, cfg.maxLevel: no open goes above that, so a typical level
// over it would judge the balance at a level no session can open at.
export const spentLevel = (levels = [], most = Infinity) => (levels.length < 30 ? 1 : Math.min(typicalLevel(levels), most));
// Whether `balance` is spent: it can't lock `least` at that level, with the
// worst-case fee there and cfg.keep kept back, whatever --max-flop says. The
// all-day command claims from the faucet only then. Judged at 1x, a run at
// high fee levels that left about 1 FLOP would say it was not spent, and the
// next one would wait out its hours with a balance too small to open. Judged
// at the lowest level, one short dip in the last 3 hours would do the same.
export const spentOut = (balance, least, lag, cfg, levels = []) => escrowFor(balance, spentLevel(levels, cfg.maxLevel), lag, { ...cfg, maxFlop: Infinity }) < least;

// `need` is the smallest escrow a ready miner accepts. Miners set it to cover
// their own settlement fee, so it rises with the fee level. The open goes at
// a dip (the lowest few percent of recent readings), or lower still if that
// is what it takes to afford both the miner's minimum and the worst-case fee.
// `amount` in the answer is the most that could be locked at this level; the
// session locks less, the miner's minimum (see lockFor).
export function decide({ level, previous, levels, secondsLeft, balance, lag, cfg, need = 0, floor = cfg.minFlop }) {
  const least = lockFor(need, floor);
  const dip = targetLevel(levels, secondsLeft, cfg);
  const target = Math.min(dip, levelFor(balance, least, lag, cfg));
  if (level > target) return { go: false, target, why: level > dip ? "above the target" : "the balance is too small at this fee level" };
  // A climbing level is taken only at OPEN_AT (30x) or lower. Above that, with
  // --open-at too, an open started on a climb can land far higher, and above
  // 50x FLOP's CLI refuses it.
  if (previous !== null && level > previous && level > Math.min(cfg.good, OPEN_AT)) return { go: false, target, why: "already climbing" };
  const amount = escrowFor(balance, level, lag, cfg);
  if (amount < least) return { go: false, target, why: "the balance is too small at this fee level" };
  return { go: true, target, amount };
}

// The lifetime asked for a session's channel (--max-duration). FLOP's CLI turns
// these seconds into blocks at the chain's nominal one block a second, so a
// channel lasts 1200 blocks, however long the blocks take. On 10 Dec a block
// took about 1.4 seconds, and a channel so lasted about 29 minutes.
export const LIFETIME = 1200;
export const WAIT_LEAST = 60; // blocks after the open by which any session's work may settle: the rule up to 0.4.6
export const WAIT_MOST = 300; // the most blocks a session's work is sized to wait for
const SETTLE_ROOM = 960; // blocks: the wait and the miner's slowest settling together stay within four fifths of the lifetime
// How many blocks a settled channel took from its open to its settlement. Null if FLOPScan didn't say.
export const blocksTaken = (s) => {
  const from = Number(s?.openedBlock);
  const to = Number(s?.statusBlockNumber);
  return Number.isInteger(from) && Number.isInteger(to) && from > 0 && to >= from ? to - from : null;
};
// How many blocks after its open a session's work with this miner may wait to
// settle. A channel settles at most the miner's rate times the blocks since it
// opened, so the more work a turn does, the later it can settle, and the
// settling itself (publishing the evidence, then the transaction) comes on
// top. That part differs from miner to miner: on 10 Dec some took 170 blocks
// from open to settlement and others 600. So the wait is what the miner's
// slower settlings of the last 80 minutes leave of SETTLE_ROOM: the slowest
// of them when there are fewer than twenty, else the one that 19 in 20 beat.
// Never less than WAIT_LEAST, never more than WAIT_MOST, and WAIT_LEAST when
// there are fewer than three to go by or FLOPScan gives no block numbers.
export function settleWait(sessions, now) {
  const taken = (sessions ?? [])
    .filter((s) => s?.status === "settled" && now - Number(s.openedAt) <= JUDGE_TO * 60_000)
    .map(blocksTaken)
    .filter((n) => n !== null && n <= LIFETIME)
    .sort((a, b) => a - b);
  if (taken.length < 3) return WAIT_LEAST;
  const slow = taken[Math.ceil(taken.length * 0.95) - 1];
  return Math.max(WAIT_LEAST, Math.min(WAIT_MOST, SETTLE_ROOM - slow));
}
const JUDGE_FROM = 20; // minutes: by then a session has had that whole lifetime
const JUDGE_TO = 80;
const FRESH_MINUTES = 15;

// A miner's recent record from FLOPScan's list of its channels, which covers
// every session whichever account signed the settlement. Only sessions of
// `low` to `high` FLOP count: a miner can settle large sessions and still
// let small ones lapse. A session counts as settled if it settled within 1200
// blocks of opening, the time a channel of ours would last (within 1200
// seconds where FLOPScan gives no block numbers).
//
// Two tests, and a miner needs to pass one:
//   soon  of its sessions opened 4 to 60 minutes ago, at least 9 in 10 have
//         settled. This is the rule up to 0.4.3. A miner that passes it
//         settles fast as well as reliably.
//   full  of its sessions opened 20 to 80 minutes ago, which have had their
//         whole 20 minutes, at least 9 in 10 settled in time; and one session
//         of any size settled in the last 15 minutes, since this test looks
//         at nothing younger. When the network is busy, settling takes
//         minutes (on the evening of 9 Dec typically 7, and 13 for one in
//         ten), and the first test then fails a miner for sessions that are
//         only still settling.
// The counts and the typical settling time are those of the test passed, the
// full one if both.
//
// `rate` is the better share of the two tests, 0 where neither has three
// sessions to go by. On a night when the whole network settles badly no miner
// reaches 9 in 10, and the watcher then takes one that reaches a lower bar:
// see BARS and goodRecord.
export const BARS = [0.9, 0.8, 0.7]; // the share of a miner's sessions that must have settled: the first, and what the watcher falls back to
export function recordFrom(sessions, low, high, now) {
  const rows = sessions ?? [];
  const took = (s) => (Number(s.updatedAt) - Number(s.openedAt)) / 1000;
  const inTime = (s) => s.status === "settled" && (blocksTaken(s) ?? took(s)) <= LIFETIME;
  const count = (from, to) => {
    const judged = rows.filter((s) => {
      const age = (now - Number(s.openedAt)) / 60_000;
      const flop = Number(s.escrow) / 1e18;
      return age >= from && age <= to && flop >= low && flop <= high;
    });
    const seconds = judged.filter(inTime).map(took).sort((a, b) => a - b);
    return { judged: judged.length, settled: seconds.length, median: seconds.length ? Math.round(seconds[Math.floor(seconds.length / 2)]) : null };
  };
  const enough = (c) => c.judged >= 3 && c.settled * 10 >= c.judged * 9;
  const soon = count(4, 60);
  const full = count(JUDGE_FROM, JUDGE_TO);
  const fresh = rows.filter((s) => s.status === "settled" && Number(s.updatedAt) <= now && now - Number(s.updatedAt) <= FRESH_MINUTES * 60_000).length;
  const passed = enough(full) && fresh >= 1 ? "full" : enough(soon) ? "soon" : null;
  const share = (c) => (c.judged >= 3 ? c.settled / c.judged : 0);
  const fullRate = fresh >= 1 ? share(full) : 0;
  const soonRate = share(soon);
  // Without a test passed, the counts shown are those of the better one, if either has three sessions.
  const shown = passed === "soon" ? soon : passed === "full" ? full : Math.max(fullRate, soonRate) > 0 ? (fullRate >= soonRate ? full : soon) : soon.judged > full.judged ? soon : full;
  return { ...shown, passed, soon, full, fresh, rate: Math.max(fullRate, soonRate) };
}
// Whether a record is good enough: it passes one of the two tests, or with a
// lower `bar` than 9 in 10, its better test reaches that share.
export const goodRecord = (r, bar = BARS[0]) => Boolean(r?.passed) || (bar < BARS[0] && (r?.rate ?? 0) >= bar - 1e-9);
// What a bar is called in the log: "9 in 10".
export const barText = (bar) => `${Math.round(bar * 10)} in 10`;

// A miner's latest channels on FLOPScan, newest first. A busy miner fills the
// first hundred within minutes. When they don't reach back far enough to
// judge, one more page is read, from about where its sessions turn 20
// minutes old.
export async function minerSessions(miner, now) {
  const page = async (offset, tries) => {
    const body = await getJson(`${FLOPSCAN}/api/compute-channels?miner=${miner}&limit=100&offset=${offset}`, { tries });
    return (Array.isArray(body?.data) ? body.data : []).filter((c) => c?.miner === miner && Number(c.openedAt) > 0);
  };
  const first = await page(0, 5);
  if (first.length < 100) return first;
  const covers = (now - Math.min(...first.map((c) => Number(c.openedAt)))) / 60_000; // the minutes the page reaches back
  if (covers >= 50) return first;
  const offset = covers >= JUDGE_FROM ? 100 : Math.min(5000, Math.ceil((100 * JUDGE_FROM) / Math.max(covers, 0.2)));
  const more = await page(offset, 2).catch(() => []);
  const seen = new Set(first.map((c) => c.channelId));
  return [...first, ...more.filter((c) => !seen.has(c.channelId))];
}

// The CLI prints one JSON object, with other lines before or after it: see cli-json.mjs.
export { parseJson };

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

// The live signed offers, by miner. The feed is paged, 100 offers at a time,
// the newest first, and holds every offer not yet expired: about 40,000 on
// 11 Dec 2026, 37 MB to read whole. A miner publishes offers again and again,
// several a minute, so the newest few minutes of the feed name every miner
// that is still publishing. Pages are read, four at a time, until they reach
// back FEED_WINDOW_MS before the newest offer or FEED_PAGES have been asked
// for. `head` is the chain's block: the feed is asked to leave out offers that
// expire within 120 blocks, which fitting() would drop anyway. Where a feed
// gives no publishing times, all of it is read, as up to 0.4.9.
const FEED_WINDOW_MS = 300_000;
const FEED_PAGES = 100;
export async function allOffers(head = 0) {
  const live = Number.isFinite(head) && head > 0 ? `&minExpiry=${Math.floor(head) + 120}` : "";
  const page = (offset) => getJson(`${OFFERS}?limit=100&offset=${offset}${live}`, { tries: 3 });
  const first = await page(0);
  const total = Math.min(30_000, Number(first?.pagination?.total) || 0);
  const times = (body) => (Array.isArray(body?.data) ? body.data : []).map((row) => Number(row?.publishedAt)).filter((t) => Number.isFinite(t) && t > 0);
  const newest = Math.max(0, ...times(first));
  const offsets = [];
  for (let offset = 100; offset < total; offset += 100) offsets.push(offset);
  let rest;
  if (newest > 0) {
    rest = [];
    for (let at = 0; at < offsets.length && at + 1 < FEED_PAGES; at += 4) {
      const some = offsets.slice(at, Math.min(at + 4, FEED_PAGES - 1));
      const got = await pooled(some, 4, page);
      // A page that fails is asked for once more: when the network is busy about one in ten doesn't load.
      const again = some.filter((_, i) => !got[i]);
      const more = again.length ? await pooled(again, 2, page) : [];
      let next = 0;
      for (let i = 0; i < got.length; i += 1) if (!got[i]) got[i] = more[next++] ?? null;
      rest.push(...got);
      const oldest = Math.min(Infinity, ...got.flatMap(times));
      if (newest - oldest > FEED_WINDOW_MS) break;
    }
  } else {
    rest = await pooled(offsets, 4, page);
    // When the network is busy about one page in ten doesn't load. Those are asked for once more, two at a time.
    const again = offsets.filter((_, i) => !rest[i]);
    if (again.length && again.length <= offsets.length / 2) {
      const more = await pooled(again, 2, page);
      let at = 0;
      for (let i = 0; i < rest.length; i += 1) if (!rest[i]) rest[i] = more[at++];
    }
  }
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
  return { byMiner, missed, pages: 1 + rest.length };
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
// A miner's lifetime share of settled sessions, in tenths, from the facts
// FLOP's offer feed attaches to its offers: sessions settled against sessions
// that timed out. 5 where the feed says nothing or has fewer than 20 to go
// by. It only decides which miners' records are read first: the record of
// the last hour is what a miner is judged by.
export function lifetimeTenths(rows) {
  let best = null;
  for (const row of rows ?? []) {
    const facts = row?.onChainFacts?.reliability;
    const settled = Number(facts?.settledCount);
    const timedOut = Number(facts?.timeoutCount);
    if (!Number.isFinite(settled) || !Number.isFinite(timedOut) || settled < 0 || timedOut < 0) continue;
    if (!best || settled + timedOut > best.settled + best.timedOut) best = { settled, timedOut };
  }
  if (!best || best.settled + best.timedOut < 20) return 5;
  return Math.round((best.settled / (best.settled + best.timedOut)) * 10);
}
const ratio = (pick) => pick.record.settled / (pick.record.judged + 1);
// 9 for a record that passes 9 in 10, else the share settled in tenths: only apart once the bar is lowered.
const tier = (pick) => (pick.record.passed ? 9 : Math.min(8, Math.floor((pick.record.rate ?? 0) * 10 + 1e-9)));
// Miners whose worth is within about 40% of each other count as equals: a step is half a doubling.
export const step = (worth) => (worth > 0 ? Math.round(Math.log2(worth) * 2) : -1000);

// Finds miners to open with. `amount` is the most that could be locked, at
// the deepest dip seen lately. A miner needs a signed offer asking that much
// or less, a good recent record at this size, and a live proof. The record
// counts sessions from just under what a session would lock with the miner
// up to four times that: a miner can settle large sessions and still let
// small ones lapse.
//
// Miners are compared by what a session with them is worth: the compute it
// would do, in G_n, for each FLOP it takes from the balance. `sizing` says
// what a session with a miner would lock and do, from the miner's minimum,
// its calibrated rate and its model's rates: see the watcher's. `share` is
// the balance divided by the sessions still to come; a lock below it counts
// as `share`, because FLOP that the remaining sessions can't use up anyway is
// no saving. So while the balance is plenty, the larger model on the faster
// miner comes first, and once it is tight, the lower minimum counts as well.
//
// Among miners worth about the same, which is taken is left to chance.
// Otherwise every copy of this script running at the same time would work out
// the same "best" miner and open with it. Miners in `avoid`, the ones this run
// already opened with, come after all others. Miners in `skip`, the ones an
// earlier search found without a good record, are left out, so that each
// search looks at others. `feed` is the offer feed an earlier search read, if
// it is recent enough to use again. `knownRates` are the model rates
// an earlier search read, used if FLOPScan's model list doesn't load this
// time. `choose(n)` picks a whole number from 0 to n - 1; tests pass their own.
export const plainSizing = ({ minEscrow, rate }) => {
  const lock = lockFor(minEscrow);
  return { lock, usual: lock, work: rate ? rate.gnPerToken * (REPLY_TOKENS + 64) : 0 };
};
export async function findMiners({ amount, share = 0, sizing = plainSizing, head, wantModel, prefer, keep, avoid = [], skip = [], feed: readBefore, now, log, knownRates, choose = randomInt, bar = BARS[0], wide = false }) {
  const body = await getJson(DIRECTORY, { tries: 3 });
  const listed = (Array.isArray(body) ? body : body.miners ?? body.data ?? []).filter(
    (m) => SS58.test(String(m?.miner)) && ENDPOINT.test(String(m.endpoint ?? "")) && m.ready !== false && m.gasPaused !== true,
  );
  const wanted = listed.filter((m) => !wantModel || String(m.model).toLowerCase() === wantModel);
  const first = new Set([...prefer, ...keep]);
  const skipped = new Set([...skip].filter((miner) => !prefer.includes(miner)));
  const feed = readBefore ?? (await allOffers(head));
  // Without the rates no document can be sized, and a session sends only a short prompt.
  const read = await modelRates().catch(() => new Map());
  const rates = read.size ? read : knownRates?.size ? knownRates : read;

  const candidates = [];
  const worthOf = (sized) => sized.work / Math.max(sized.lock, share, 0.01);
  let cheapestAsk = null; // the lowest minimum any listed miner asks, whatever we can afford
  let asking = 0; // miners whose minimum fits, those left out this time included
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
    const rate = rates.get(String(fits[0].offer?.modelHash).toLowerCase()) ?? null;
    // Before a miner's record is read its calibrated rate isn't known, so this is the least a session there would lock and do.
    const sized = sizing({ minEscrow: cheapest, cap: null, rate });
    if (sized.lock > amount) continue;
    asking += 1;
    if (skipped.has(m.miner)) continue;
    candidates.push({ m, offers: fits, cheapest, paid, rate, ...sized, worth: worthOf(sized), draw: choose(2 ** 30), lifetime: lifetimeTenths(feed.byMiner.get(m.miner)) });
  }
  // Asked for first, then miners this run hasn't opened with, then miners paid for a
  // session in the last 30 minutes, then those that have settled the larger share of
  // their sessions since they started, then the ones worth most, equals in an order left to chance.
  const used = new Set(avoid);
  const asked = (c) => (first.has(c.m.miner) ? 1 : 0);
  const unused = (c) => (used.has(c.m.miner) ? 0 : 1);
  const lately = (c) => (now() - c.paid <= 30 * 60_000 ? 1 : 0);
  candidates.sort((a, b) => asked(b) - asked(a) || unused(b) - unused(a) || lately(b) - lately(a) || b.lifetime - a.lifetime || step(b.worth) - step(a.worth) || a.draw - b.draw);
  // At most 4 from one operator, so one fleet's bad hour can't use up every check.
  const perOperator = new Map();
  const checked = candidates
    .filter((c) => {
      const operator = String(c.m.operator ?? c.m.miner);
      perOperator.set(operator, (perOperator.get(operator) ?? 0) + 1);
      return asked(c) || perOperator.get(operator) <= 4;
    })
    .slice(0, 20);
  const records = await pooled(checked, 4, async (c) => {
    const sessions = await minerSessions(c.m.miner, now());
    // With the record comes the miner's calibrated rate, and so how much of a document one turn can carry there.
    const cap = capFrom(sessions, now());
    const wait = settleWait(sessions, now());
    const sized = sizing({ minEscrow: c.cheapest, cap, rate: c.rate, wait });
    // `wide`: a session may lock anything from the miner's minimum to all that could be locked, so sessions up to four times that count.
    return { record: recordFrom(sessions, sized.usual * 0.8, Math.max(sized.lock, wide ? amount : 0) * 4, now()), cap, wait, ...sized, worth: worthOf(sized) };
  });

  const ranked = checked
    .map((c, i) => ({ ...c, record: null, cap: 0, wait: WAIT_LEAST, ...records[i] }))
    .filter((c) => c.record && goodRecord(c.record, bar) && c.lock <= amount)
    // With the bar lowered, the ones that pass 9 in 10 first, then by the share settled, in tenths.
    // Then the ones worth most; among equals the better record (in steps of a tenth), then chance.
    .sort((a, b) => asked(b) - asked(a) || unused(b) - unused(a) || tier(b) - tier(a) || step(b.worth) - step(a.worth) || Math.floor(ratio(b) * 10) - Math.floor(ratio(a) * 10) || a.draw - b.draw);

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
      wait: c.wait, // and how many blocks its work may wait to settle: see settleWait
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
  const leftOut = asking - candidates.length;
  log?.(`  ${listed.length} listed, ${asking} asking ${amount.toFixed(2)} FLOP or less${leftOut ? ` (${leftOut} left out: no good record a few minutes ago)` : ""}, ${ranked.length} of the ${checked.length} checked ${bar < BARS[0] ? `settled ${barText(bar)} or more` : "have a good record"}, ${picks.length} proved live`);
  if (asking === 0 && cheapestAsk) log?.(`  The lowest minimum any listed miner asks right now is ${cheapestAsk.flop.toFixed(2)} FLOP.`);
  if (asking === 0 && !cheapestAsk && wanted.length) log?.("  (no live offer of a listed miner was read: the offer feed may not have loaded, so this says little about the miners)");
  if (feed.missed > 0) log?.(`  (${feed.missed} page${feed.missed > 1 ? "s" : ""} of the offer feed did not load)`);
  if (read.size === 0) {
    log?.(rates.size ? "  (FLOPScan's model list did not load; the one from the last search is used)" : "  (FLOPScan's model list did not load, so a session sends only a short prompt until a later search reads it)");
  }
  picks.rates = rates;
  picks.feed = feed;
  // Checked and found without a good record. One whose record could not be read is not among them.
  picks.poor = checked.filter((c, i) => records[i] && !goodRecord(records[i].record, bar)).map((c) => c.m.miner);
  // What share of its sessions each of those settled, for when the bar is lowered; and how many were read and passed.
  picks.shares = new Map(checked.map((c, i) => [c.m.miner, records[i]?.record?.rate ?? null]).filter(([, rate]) => rate !== null));
  picks.checked = checked.filter((c, i) => records[i]).length;
  picks.good = ranked.length;
  picks.allLeftOut = asking > 0 && candidates.length === 0; // every miner asking little enough was found without a good record a few minutes ago
  return picks;
}

const projectFile = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const launcher = projectFile("scripts/flop.mjs");

// Whether FLOP's CLI and SDK are installed in the project folder `root` at the
// versions package.json pins, read from their package.json files: nothing is
// run. Null when they are, else what to tell the user, naming the package that
// is not right. An install left from before an update, with another CLI, stops
// a command before anything is spent; so does a package.json, the toolkit's or
// an installed package's, that can't be read, with a line that says so.
export function installProblem(root = projectFile("")) {
  const fix = `Run: ${process.platform === "win32" ? "npm.cmd" : "npm"} ci --ignore-scripts`;
  // A package.json file: { body } when read, { missing: true } when there is none, {} when it can't be read. A byte-order mark is allowed.
  const json = (...parts) => {
    try {
      return { body: JSON.parse(readFileSync(join(root, ...parts), "utf8").replace(/^\uFEFF/, "")) };
    } catch (error) {
      return error?.code === "ENOENT" ? { missing: true } : {};
    }
  };
  const what = { "@flop-labs/cli": "FLOP's CLI", "@flop-labs/sdk": "FLOP's SDK" };
  if (!existsSync(join(root, "scripts", "flop.mjs")) || !existsSync(join(root, "node_modules", "@flop-labs", "cli", "dist", "cli.js"))) return `FLOP's CLI is not installed in this project. ${fix}`;
  const own = json("package.json");
  const ownRead = own.body !== null && typeof own.body === "object" && !Array.isArray(own.body);
  const pins = (ownRead && own.body.dependencies !== null && typeof own.body.dependencies === "object" ? own.body.dependencies : null) ?? {};
  // Why the pin of `name` doesn't match the version `found` in node_modules.
  const mismatch = (name, found) => {
    const pin = pins[name];
    if (!ownRead) return `This toolkit's package.json could not be read, so the versions of FLOP's CLI and SDK it needs are not known, and nothing is started. Put package.json back as it came with the toolkit (git status shows whether it was changed), then ${fix}`;
    if (typeof pin !== "string") return `This toolkit's package.json names no version of ${name}, so the version of ${what[name]} it needs is not known, and nothing is started. Put package.json back as it came with the toolkit (git status shows whether it was changed), then ${fix}`;
    return `${what[name]} is not installed at the version this toolkit needs: node_modules holds ${name} ${clean(found, 30)}, and package.json pins ${clean(pin, 30)}. ${fix}`;
  };
  for (const name of ["@flop-labs/cli", "@flop-labs/sdk"]) {
    const installed = json("node_modules", ...name.split("/"), "package.json");
    if (installed.missing) return `${what[name]} is not installed in this project. ${fix}`;
    const found = installed.body?.version;
    if (typeof found !== "string" || !found) return `The version of ${what[name]} installed in node_modules could not be read from ${name}/package.json, so it is not known to be the one this toolkit needs, and nothing is started. ${fix}`;
    if (found !== pins[name]) return mismatch(name, found);
  }
  return null;
}

// ---------- a miner's free capacity (read-only, signs nothing) ----------

// Since Testnet runtime 1014049 every open reserves part of the miner's
// calibrated rate, and the chain refuses an open that doesn't fit:
// computeChannel.MinerCapacityFullyReserved. A refused open still pays its
// fee, so FLOP's SDK reads the miner's capacity before an open, and so does
// this. FLOP's CLI doesn't, for an open with a signed offer: 0.11.2 didn't,
// and 0.12.2, whose session command is the same, doesn't either.
//
// `room` is what the SDK reads, at the last finalized block: { fits, reason }.
// This turns it into a plain answer: fits (true or false) and why not, or null
// when it can't be told (a runtime without capacity reservations, or a read
// that failed), in which case the open goes ahead as before.
export function capacityAnswer(room) {
  if (!room || typeof room.fits !== "boolean") return null;
  const why = { fully_reserved: "every slot is reserved", too_many_reservations: "it has as many open channels as it may", no_cap: "it has no live calibration" }[room.reason] ?? "no room";
  return { fits: room.fits, why: room.fits ? null : why };
}

// A reader of miners' capacity. It asks scripts/capacity.mjs, a process of
// its own started on first use, which reads with FLOP's SDK over its own
// connection to FLOP's node. One question at a time, `timeoutMs` each. The
// answer is null whenever it can't be told: no answer in time, the reader
// not running, or a runtime without capacity reservations. After two
// questions in a row go unanswered, it doesn't ask for `restMs`, so that a
// node it can't reach doesn't hold up every search. After the reader has
// stopped three times it isn't started again.
export function capacityReader({ file = projectFile("scripts/capacity.mjs"), timeoutMs = 20_000, restMs = 300_000, now = Date.now } = {}) {
  let child = null;
  let starts = 0;
  let unanswered = 0;
  let restUntil = 0;
  let nextId = 0;
  let queue = Promise.resolve();
  const waiting = new Map();
  const start = () => {
    if (child) return child;
    if (starts >= 3) return null;
    starts += 1;
    const c = spawn(process.execPath, [file], { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    let rest = "";
    c.stdout.on("data", (chunk) => {
      rest += chunk;
      const lines = rest.split("\n");
      rest = lines.pop();
      for (const line of lines) {
        let body;
        try {
          body = JSON.parse(line);
        } catch {
          continue; // a notice from the node library, not an answer
        }
        const done = waiting.get(body?.id);
        if (!done) continue; // an answer that came too late
        waiting.delete(body.id);
        done(typeof body.fits === "boolean" ? capacityAnswer({ fits: body.fits, reason: body.reason }) : null);
      }
    });
    const gone = () => {
      if (child === c) child = null;
      for (const done of waiting.values()) done(null);
      waiting.clear();
    };
    c.on("exit", gone);
    c.on("error", gone);
    c.stdin.on("error", () => {});
    child = c;
    return c;
  };
  const ask = (miner) =>
    new Promise((resolve) => {
      if (now() < restUntil || !SS58.test(String(miner))) return resolve(null);
      const c = start();
      if (!c) return resolve(null);
      nextId += 1;
      const id = nextId;
      const timer = setTimeout(() => {
        waiting.delete(id);
        unanswered += 1;
        if (unanswered >= 2) {
          unanswered = 0;
          restUntil = now() + restMs;
        }
        resolve(null);
      }, timeoutMs);
      waiting.set(id, (answer) => {
        clearTimeout(timer);
        unanswered = 0;
        resolve(answer);
      });
      try {
        c.stdin.write(`${id} ${miner}\n`);
      } catch {
        waiting.get(id)?.(null);
      }
    });
  const read = (miner) => {
    const turn = queue.then(() => ask(miner));
    queue = turn.catch(() => null);
    return turn;
  };
  read.close = async () => {
    const c = child;
    if (!c) return;
    child = null;
    try {
      c.stdin.end();
    } catch {}
    await new Promise((done) => {
      const timer = setTimeout(() => {
        try {
          c.kill();
        } catch {}
        done();
      }, 1500);
      c.once("exit", () => {
        clearTimeout(timer);
        done();
      });
    });
  };
  return read;
}

// ---------- running FLOP's CLI through the launcher ----------


// Runs `node scripts/flop.mjs <args>` and waits for it. Resolves to what it
// printed, its exit code, and `exited`: whether it has ended.
//   killAfterMs: only for wallet-free checks, which are safe to stop.
//   A command with the wallet is never stopped. If it has printed what looks
//   like its final result but hasn't exited 30 seconds later, this answers
//   with `exited` false and what it printed so far, and goes on reading it:
//   `ended` then resolves to the whole of it, as for a command that ended,
//   once it has. Up to 0.4.13 this stopped reading it there, and a run went
//   on as if it had ended. Nothing about a session may be concluded from it
//   while it runs (see attempt).
// The command runs apart from the terminal, so that Ctrl+C here can't cut a
// session off half-way: on macOS and Linux in its own process group, on
// Windows without a console of its own to receive the key press.
export function launch(args, { echo, killAfterMs, file = launcher } = {}) {
  let ended;
  const end = new Promise((resolve) => {
    ended = resolve;
  });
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
      const run = { code, stdout, stderr, seconds: (Date.now() - started) / 1000, exited: true };
      ended(run);
      resolve(run);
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
      const result = cliResult({ stdout, stderr });
      if (result === undefined || (result.ok !== false && result.cooperative === undefined)) return;
      lingering = setTimeout(() => {
        if (!done) resolve({ code: null, stdout, stderr, seconds: (Date.now() - started) / 1000, exited: false, ended: end });
      }, 30_000);
    };
    // With the display on, what the CLI prints reaches the terminal with its control characters shown as ? (see display.mjs).
    const shownOut = screenChunks(echo ? process.stdout : null);
    const shownErr = screenChunks(echo ? process.stderr : null);
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      if (echo) process.stdout.write(shownOut(chunk));
      sawResult();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
      if (echo) process.stderr.write(shownErr(chunk));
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
  "--max-flop", amount.toFixed(2), "--max-tokens", String(REPLY_TOKENS), "--max-duration", String(LIFETIME),
  "--prompt", prompt, "--json",
];
const runSession = (pick, amount, prompt) => launch(sessionArgs(pick, amount, prompt), { echo: true });

// ---------- the watcher ----------

const clock = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour12: false });
// The date on this PC's clock, as 2026-12-12: the log's times are local, so its dates are too.
export const localDay = (ms) => {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};
const x = (level) => `${level < 10 ? level.toFixed(1) : Math.round(level)}x`;
const flop = (n) => `${n.toFixed(2)} FLOP`;
const IDLE_MS = 15 * 60_000; // after a settled session, how long to go on looking for a miner when little is left to lock
const IDLE_BELOW = 1; // FLOP: with this much or more still to lock, a run keeps looking until its time is up
const SPENT_EVERY = 5 * 60_000; // how often a run started by the all-day command looks, while it waits, whether the balance is spent
// How many blocks after an open that FLOP's CLI could not vouch for the open
// can still land. FLOP's SDK signs it the usual way of the polkadot library:
// valid for five minutes of blocks at the chain's nominal block time and five
// more, rounded up to a power of two, which is 512 blocks at one block a
// second. Once the head is that far on and the wallet's nonce has not moved,
// the open can never land. The 48 blocks on top allow for a node that lags.
export const OPEN_DEAD = 560;
// How long a channel that FLOP's CLI left open is watched: its lifetime, and
// 300 blocks more. A miner can still settle after the lifetime, for as long
// as nobody has timed the channel out: one has been seen to, a few hundred
// blocks after it.
export const WATCH_BLOCKS = LIFETIME + 300;
const WATCH_EVERY = 45_000; // how often FLOPScan is asked about a channel that is watched
const POOR_MS = 15 * 60_000; // how long a miner found without a good record is left out of searches
const FULL_MS = 5 * 60_000; // how long a miner whose capacity was found fully booked is left out
const MAX_REFUSALS = 3; // opens the chain may refuse for a miner's capacity in one run before it stops
const MAX_FAILURES = 3; // sessions that may fail in one run, with the escrow back in the wallet, before it stops
export const FAIL_COST = 0.25; // FLOP: such a failure may always cost this much in fees for the run to go on (see failLimit)
export const FAIL_SHARE = 0.1; // such failures may cost at most this share of the balance a run started with, in all, for it to go on
// The most a session that failed with its escrow back may have cost for the run
// to go on: its open and its refund at `level`, the highest fee level the run
// knows for it, and half as much again. Never less than FAIL_COST, the fixed
// limit up to 0.4.11, set when fees were near 1x: above about 10x no refunded
// failure could pass that one.
export const failLimit = (level) => Math.max(FAIL_COST, (OPEN_FEE + REFUND_FEE) * level * 1.5);
// FLOP's CLI saying it doesn't support the network's runtime: with the code
// RUNTIME_INCOMPATIBLE where a command reports its own code, and with these
// words where `session run` reports it as SESSION_FAILED.
export const TOO_OLD = /RUNTIME_INCOMPATIBLE|Unsupported runtime spec version/i;
// The chain's words for an open it refused because the miner's capacity was full.
export const REFUSED = /MinerCapacityFullyReserved|TooManyCapacityReservations|capacity reservations leave no room/i;
// The most an open the chain refused may have cost for the run to go on: the
// open at `level`, the highest fee level the run knows for it, and half as
// much again. Never less than REFUSE_COST, the fixed limit up to 0.4.13: above
// about 8x no refused open could pass that one, and one went on only as a
// failed session that cost less than half the escrow.
export const REFUSE_COST = 0.1;
export const refuseLimit = (level) => Math.max(REFUSE_COST, OPEN_FEE * level * 1.5);
// With half the escrow or more gone, FLOPScan is asked this many more times,
// this far apart, before a refused open counts as one (see refusalCheck).
export const CONFIRM_LOOKS = 6;
export const CONFIRM_EVERY = 30_000;
const CONFIRM_SPAN = `${(CONFIRM_LOOKS * CONFIRM_EVERY) / 60_000} minutes`;
// Whether the chain's side agrees with FLOP's CLI, which said the chain
// refused the open (see attempt), so that the run can take it for a refusal:
// nothing locked, and only the open's fee gone. Every one of these has to
// hold; when one doesn't, or can't be told, the outcome is unknown and the run
// goes the careful way, as for any result it doesn't recognise.
//   - The balance was read as the attempt began (`fresh`), not left from an
//     earlier reading, and read again after it (`read`).
//   - The wallet's nonce went up by exactly one: the chain took in one
//     transaction of this wallet, the open, and a refused open is one.
//   - What left the wallet (`spent`) is more than nothing, no more than
//     refuseLimit at `feeLevel`, and less than the escrow (`amount`). A session
//     whose escrow went into a channel costs the escrow and its fee, so a loss
//     as large as the escrow is never taken for a refusal, whatever the level.
//   - Where the open was seen landing (`landedAt`, the account read then), the
//     balance showed the same then as after: the same nonce and the same loss.
//     A grant, a refund or a transfer that reached the wallet between the two
//     readings makes them differ.
//   - FLOPScan shows no channel (`seen` null, or undefined where it didn't
//     answer). With half the escrow or more gone, as a fee at a high level can
//     come to with a small lock, the balance alone can't tell a refused open
//     from a channel that paid part of it out: then FLOPScan has to have shown
//     no channel each time it was asked over CONFIRM_SPAN (`confirmed`).
// Returns { clean, why, limit }: `why` names the first that doesn't hold.
export function refusalCheck({ fresh, read, before, after, landedAt, spent, amount, feeLevel, seen, confirmed }) {
  const limit = refuseLimit(feeLevel);
  const no = (why) => ({ clean: false, why, limit });
  if (!fresh) return no("start");
  if (!read) return no("unread");
  if (after?.nonce !== before?.nonce + 1) return no("nonce");
  if (!(spent > 1e-6)) return no("balance");
  if (spent > limit) return no("over");
  if (spent >= amount) return no("escrow");
  if (landedAt && (landedAt.nonce !== before.nonce + 1 || Math.abs(before.free - landedAt.free - spent) > 2e-6)) return no("moved");
  if (seen) return no("channel");
  if (spent >= amount / 2 && confirmed !== true) return no("unsure");
  return { clean: true, why: null, limit };
}
const START_WAITS = [5, 10, 20, 30, 45]; // seconds between tries of a start-up read that failed
const FEED_MS = 180_000; // how long FLOP's whole offer feed is used again before it is read afresh
// A duration for the plan: seconds when short, else minutes.
const lasting = (seconds) => (seconds < 90 ? `${Math.round(seconds)} s` : `${Math.round(seconds / 60)} min`);
// A count of G_n to two figures, as in 590,000.
const workNote = (gn) => Number(gn.toPrecision(2)).toLocaleString("en-US");

export async function watch(cfg, deps) {
  const { node, now, sleep, log } = deps;
  // What the terminal display shows (see display.mjs), when it is on: `facts`
  // is a function, called only then. It only reads what the run already
  // knows, and nothing the run does depends on it.
  const show = (facts) => {
    if (!deps.show) return;
    try {
      deps.show(facts());
    } catch {}
  };
  const state = {
    levels: [], // one reading every 15 seconds, for the last cfg.lookbackHours
    lastKept: 0,
    previous: null,
    lowest: Infinity,
    account: null,
    accountAt: 0,
    head: 0,
    headAt: 0,
    blockSeconds: 1, // how long a block takes: measured, see refreshHead
    patient: true, // whether sessions are sized to wait for a miner's own settling time: see settleWait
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
    spentAt: 0, // when a run started by the all-day command last looked whether the balance is spent
    lastTick: now(),
    misses: 0,
    noMinerSaidAt: 0,
    rates: null, // FLOPScan's model rates from the last search that read them
    done: [], // the sessions of this run that settled
    used: new Set(), // the miners they were with
    wish: firstWish(deps.choose), // what the first session locks when the balance allows: see firstWish
    waitingSince: null, // since when the fee level has been fine but no miner fit the balance
    poor: new Map(), // miner -> until when it is left out of searches, after one found it without a good record or full
    refusals: 0, // opens the chain refused in this run because the miner's capacity was full
    refuseCost: 0, // what they cost, in all
    failures: 0, // sessions that failed in this run with nothing left locked
    failCost: 0, // what they cost, in all
    startFree: 0, // the balance this run started with
    feed: null, // FLOP's offer feed as the last search read it
    feedAt: 0,
    bar: 0, // which of BARS a miner's record has to reach: lowered when searches find none
    empty: 0, // searches in a row that read records and found none good enough
    shares: new Map(), // miner -> the share of its sessions it had settled when a search last read its record
    began: now(), // when this run started, for how long a session takes in it
    again: false, // the next search should follow at once
  };
  const most = cfg.sessions ?? 1; // the most sessions in this run
  // Whether a session locks its share of the balance (--spend all) or only the miner's minimum (--spend least).
  const spread = cfg.spend === "all";
  // How many sessions this run can still do: the ones allowed, and the ones the
  // time left allows. A session takes its miner's usual settling time plus the
  // search and the open, or what sessions have taken in this run so far, the
  // waits for a miner included, where that is longer.
  const sessionsLeft = (pick) => {
    const seconds = Math.max(0, (cfg.deadline - now()) / 1000);
    const usual = (pick?.record?.median > 0 ? pick.record.median : 300) + 120;
    const sofar = (now() - state.began) / 1000 / (state.done.length + 1);
    return Math.max(1, Math.min(most - state.done.length, Math.floor(seconds / Math.max(usual, sofar))));
  };

  const refreshAccount = async () => {
    state.account = await readAccount(node, cfg.address);
    state.accountAt = now();
  };
  // The head, and how long a block takes, measured between two readings. The chain's
  // nominal block time is one second; on 10 Dec a block took about 1.4. Until 0.4.6 the
  // head was counted on at one block a second for up to ten minutes and longer through a
  // session, which put it hundreds of blocks ahead. Offers are signed to expire about 540
  // blocks on, so a search then took every offer to be about to expire and found no miner.
  const refreshHead = async () => {
    const head = await readHead(node);
    const at = now();
    if (state.headAt && head - state.head >= 10 && at - state.headAt >= 15_000) {
      const each = (at - state.headAt) / 1000 / (head - state.head);
      if (each >= 0.3 && each <= 12) state.blockSeconds = each;
    }
    state.head = head;
    state.headAt = at;
  };
  const headNow = () => state.head + Math.floor((now() - state.headAt) / 1000 / state.blockSeconds);

  // The least a session locks now: the first of a run enough for the faucet's refill rule, later ones any miner's minimum.
  const floorNow = () => Math.max(cfg.minFlop, state.done.length === 0 ? FIRST_LEAST : 0);
  // Whether the balance is spent: it can't cover the first session of another
  // run, with the lowest minimum any listed miner asks, at the typical fee level
  // of the last 3 hours, or at --max-level where that is lower (see spentOut).
  const spentNow = () => spentOut(state.account.free, lockFor(state.cheapestAsk ?? 0, Math.max(cfg.minFlop, FIRST_LEAST)), lagNow(), cfg, state.levels);
  // The fee level it is judged at, in words, for the log.
  const spentText = () => {
    const used = spentLevel(state.levels, cfg.maxLevel);
    const typical = spentLevel(state.levels);
    const hours = `the last ${cfg.lookbackHours} hours`;
    return used < typical ? `${x(used)}, the highest fee level it opens at (the typical one of ${hours} is ${x(typical)})` : `the typical fee level of ${hours} (${x(used)})`;
  };
  // What one session with a miner would lock and do. The lock is the miner's
  // minimum, or ten times what the turn's compute prices at where that is more,
  // so that the document isn't cut short for the escrow's sake (see documentRoom).
  // `usual` is the same without the first session's extra. With `cap` null the
  // miner's rate isn't known yet, and no document is counted. `wait` is how many
  // blocks the work may wait to settle with this miner (see settleWait). After a
  // session sized for a longer wait has failed, every later one in the run goes
  // back to cfg.settleBlocks.
  const waitNow = (wait) => (state.patient && Number.isFinite(wait) ? Math.max(cfg.settleBlocks, wait) : cfg.settleBlocks);
  const sizing = ({ minEscrow, cap, rate, wait }) => {
    const room = rate && cap > 0 && cfg.source?.text ? documentRoom({ cap, gnPerToken: rate.gnPerToken, price: rate.price, escrow: 1e9, wait: waitNow(wait) }, cfg) : 0;
    const tokens = room + REPLY_TOKENS + 64;
    const least = Math.max(minEscrow, rate ? rate.price * rate.gnPerToken * tokens * 10 : 0);
    return { lock: lockFor(least, floorNow()), usual: lockFor(least, cfg.minFlop), work: rate ? rate.gnPerToken * tokens : 0 };
  };
  const sizeOf = (pick) => sizing({ minEscrow: pick.minEscrow, cap: pick.cap, wait: pick.wait, rate: pick.gnPerToken > 0 && pick.price >= 0 ? { gnPerToken: pick.gnPerToken, price: pick.price } : null });
  // What a session with this miner locks when `affordable` FLOP could be locked.
  // The first session of a run locks a little more if the balance allows.
  //
  // With --spend all it locks its share of what could be locked: that amount
  // divided by the sessions the run can still do, and all of it in the last
  // one, or when the rest would be too little for another session. FLOP's faucet refills a wallet by what its sessions spent, so FLOP a
  // run leaves in the wallet is a smaller refill, and the escrow is paid out
  // whole whatever the session did. Never less than the miner's minimum.
  //
  // `pool` is what the balance could lock with no --max-flop, and the share is
  // taken of that; `affordable` is the same capped at --max-flop, and no
  // session locks more. Up to 0.4.10 the share was taken of the capped amount,
  // so a run with --max-flop 5 spread 5 FLOP over all its sessions, whatever the balance.
  const lockOf = (pick, affordable, pool = affordable) => {
    const least = sizeOf(pick).lock;
    const wish = state.done.length > 0 ? least : Math.max(least, state.wish);
    if (!spread) return affordable >= wish ? wish : Math.max(least, Math.floor(Math.min(affordable, wish) * 100) / 100);
    const left = sessionsLeft(pick);
    const share = left <= 1 ? pool : pool / left;
    const lock = Math.max(least, Math.floor(Math.min(affordable, Math.max(wish, share)) * 100) / 100);
    // What would be left has to cover another session, or it is locked now as well:
    // the lowest minimum on offer, and a little for that session's fee.
    const another = Math.max(cfg.minFlop, Math.min(least, state.cheapestAsk ?? least)) + 0.05;
    return pool - lock < another ? Math.max(lock, Math.floor(affordable * 100) / 100) : lock;
  };
  // What could be locked at this fee level if --max-flop were not set.
  const uncapped = { ...cfg, maxFlop: Infinity };
  const poolAt = (level, lag = lagNow()) => escrowFor(state.account.free, level, lag, uncapped);

  // The full search for miners, then FLOP's own offer check on the best ones.
  const lagNow = () => state.realLag ?? state.lag ?? 20;
  const timedLag = (seconds) => Math.max(4, seconds) + 4; // plus looking up the model, signing and getting into a block
  const refreshPicks = async (quiet) => {
    state.picksAt = now(); // stamped first, so a failure isn't retried every second
    await refreshHead().catch(() => {}); // offers are judged by how many blocks they still have
    // The most that could ever be locked: what the balance leaves at a dip a little
    // deeper than any seen lately, with a fast CLI. Asking for too much here costs
    // nothing: a miner whose minimum can't be afforded at the moment is simply not used.
    const deepest = Math.min(...state.levels) * 0.9;
    const amount = Math.max(floorNow(), escrowFor(state.account.free, deepest, 0, cfg));
    state.planned = amount;
    if (!quiet) log(`Looking for miners whose signed offers ask ${flop(amount)} or less (the most this balance could lock at a deep dip)...`);
    for (const [miner, until] of state.poor) if (until <= now()) state.poor.delete(miner);
    const picks = await findMiners({
      amount, share: amount / (spread ? sessionsLeft(null) : Math.max(1, most - state.done.length)), wide: spread, bar: BARS[state.bar], sizing, head: headNow(), wantModel: cfg.model, prefer: cfg.prefer,
      keep: state.picks.map((p) => p.miner).filter((miner) => !state.used.has(miner)), avoid: [...state.used],
      skip: [...state.poor.keys()], feed: state.feed && now() - state.feedAt <= FEED_MS ? state.feed : undefined,
      now, log: quiet ? null : log, knownRates: state.rates, choose: deps.choose,
    });
    if (picks.rates?.size) state.rates = picks.rates;
    if (picks.feed && picks.feed !== state.feed) {
      state.feed = picks.feed;
      state.feedAt = now();
    }
    for (const miner of picks.poor ?? []) state.poor.set(miner, now() + POOR_MS);
    for (const [miner, share] of picks.shares ?? []) state.shares.set(miner, share);
    // When searches keep reading records and none is good enough, the network
    // itself is settling badly, and waiting for 9 in 10 means waiting for hours.
    // After two such searches the bar goes down a step, to 8 in 10 and then 7 in
    // 10, never lower, and stays there for the run. Miners left out for a record
    // that reaches the new bar are looked at again straight away.
    if (picks.good === 0 && ((picks.checked ?? 0) >= 1 || picks.allLeftOut)) state.empty += 1;
    else if (picks.good > 0) state.empty = 0;
    if (state.empty >= 2 && state.bar < BARS.length - 1) {
      state.bar += 1;
      state.empty = 0;
      for (const [miner, until] of state.poor) {
        if (Number.isFinite(until) && (state.shares.get(miner) ?? 0) >= BARS[state.bar] - 1e-9) state.poor.delete(miner);
      }
      log(`Two searches in a row found no miner that settled ${barText(BARS[state.bar - 1])} of its recent sessions, so the network is settling badly right now. From here a miner that settled ${barText(BARS[state.bar])} will do. A session that fails this way costs its fees and the wait, not its escrow.`);
      state.again = true; // look again at once
    }
    let confirmed = 0;
    let slowest = 0;
    for (const pick of picks) {
      if (confirmed >= (most > 1 ? 3 : 2)) break; // enough confirmed miners: one to open with and a spare, or two when more sessions follow
      // A miner whose capacity is fully booked would make the chain refuse the open, and the fee would still be paid.
      const room = deps.capacity ? await deps.capacity(pick.miner).catch(() => null) : null;
      if (room && !room.fits) {
        state.poor.set(pick.miner, now() + FULL_MS);
        if (!quiet) log(`  ${pick.name}: its capacity is fully booked right now (${room.why}), so it is left out for ${FULL_MS / 60_000} minutes`);
        continue;
      }
      if (!quiet && deps.capacity) log(room ? `  ${pick.name}: FLOP's node shows room for another channel` : `  ${pick.name}: FLOP's node didn't say whether it has room, so that check is skipped`);
      // Asked about what a session would lock, so an offer at the miner's minimum has to be there.
      const check = await deps.cliOffers(pick, sizeOf(pick).lock);
      // FLOP's CLI reports a runtime it doesn't support on stderr. Its stdout carries the miners' offers, which are not read for this.
      if (TOO_OLD.test(String(check.stderr ?? ""))) throw Object.assign(new Error("FLOP upgraded the network and this CLI is too old. Update the toolkit, then start again. Nothing was spent."), { fatal: true });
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
    state.picksAt = state.again ? 0 : now(); // straight away again after the bar was lowered
    state.again = false;
    state.freshAt = now();
  };

  // The quick re-check of the miners already chosen: offers and live proof.
  const refreshFresh = async () => {
    state.freshAt = now();
    for (const pick of state.picks.slice(0, 3)) {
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
  const needOf = (ready) => (ready.length ? Math.min(...ready.map((p) => sizeOf(p).lock)) : 0);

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
    const wait = waitNow(pick.wait);
    const asking = promptFor(documentRoom({ cap: pick.cap, gnPerToken: pick.gnPerToken, price: pick.price, escrow: amount, wait }, cfg), cfg.source, deps.choose);
    // How many blocks after the open this turn's work can settle, at the miner's rate.
    asking.wait = asking.document && pick.cap > 0 ? Math.ceil(((asking.tokens + REPLY_TOKENS + 64) * pick.gnPerToken) / pick.cap) : 0;
    if (!asking.document && cfg.source?.text && cfg.documentTokens > 0) {
      if (pick.gnPerToken === null || pick.price === null) asking.why = state.rates?.size ? "FLOPScan lists no rate for this miner's model" : "FLOPScan's model list did not load";
      else if (!(pick.cap > 0)) asking.why = "FLOPScan shows no recent rate for this miner";
      else asking.why = "this miner's channel has too little room for a document";
    }
    return asking;
  };
  const promptNote = (p) => {
    if (!p.document) return `a short question${p.why ? ` (${p.why})` : ""}`;
    return `a task about ${p.whole ? "" : "part of "}${p.document}, about ${p.tokens} tokens to read${p.wait > cfg.settleBlocks ? ` (its work can settle about ${p.wait} blocks after the open; this miner's record leaves room for that)` : ""}`;
  };

  // What FLOPScan shows for the channel an attempt opened, in one look. It is
  // found by its ID when the CLI printed one, else as this wallet's newest
  // channel with this miner since the attempt began. Null if there is none.
  // It throws if FLOPScan doesn't answer, and with `strict` also when its
  // answer holds no list of channels.
  const channelOf = async (pick, startedAt, channel, tries = 2, strict = false) => {
    const id = HASH.test(String(channel ?? "")) ? String(channel).toLowerCase() : null;
    const body = await getJson(`${FLOPSCAN}/api/compute-channels?agent=${cfg.address}&limit=20`, { tries });
    if (strict && !Array.isArray(body?.data)) throw new Error("FLOPScan's answer holds no list of channels");
    const mine = (Array.isArray(body?.data) ? body.data : [])
      .filter((c) => HASH.test(String(c?.channelId)) && c.agent === cfg.address && c.miner === pick.miner)
      .filter((c) => (id ? String(c.channelId).toLowerCase() === id : Number(c.openedAt) >= startedAt - 600_000)) // this PC's clock may be minutes off
      .sort((a, b) => Number(b.openedAt) - Number(a.openedAt))[0];
    if (!mine) return null;
    const openedBlock = Number(mine.openedBlock);
    return { channelId: String(mine.channelId).toLowerCase(), status: clean(mine.status, 20) || "unknown", escrow: Number(units(mine.escrow)) / 1e18, gn: Number(units(mine.aggregateGn)), openedBlock: Number.isInteger(openedBlock) && openedBlock > 0 ? openedBlock : null };
  };
  // The same, asked up to three times: null if there is no such channel,
  // undefined if FLOPScan doesn't answer. With `settled`, it looks again
  // while FLOPScan still shows the channel as open.
  const lookUp = async (pick, startedAt, channel, settled = false) => {
    for (let i = 0; i < 3; i += 1) {
      try {
        const found = await channelOf(pick, startedAt, channel);
        if (found && (i === 2 || !settled || found.status === "settled")) return found;
        if (i === 2) return null;
      } catch {
        if (i === 2) return undefined;
      }
      await sleep(5000); // FLOPScan is a few seconds behind the chain
    }
    return undefined;
  };
  // Whether FLOPScan confirms that an attempt opened no channel: asked
  // CONFIRM_LOOKS more times, CONFIRM_EVERY apart, it has to answer each time
  // with a list of channels and show no such channel each time. A look that
  // fails or is unclear, or that shows a channel, ends it unconfirmed.
  // Resolves to { confirmed, seen }, `seen` as lookUp gives it.
  const confirmNoChannel = async (pick, startedAt) => {
    for (let i = 0; i < CONFIRM_LOOKS; i += 1) {
      await sleep(CONFIRM_EVERY);
      const seen = await channelOf(pick, startedAt, null, 2, true).catch(() => undefined);
      if (seen !== null) return { confirmed: false, seen };
    }
    return { confirmed: true, seen: null };
  };

  // ---- watching the chain after FLOP's CLI ended without a clear result ----
  // Up to 0.4.10 a run stopped there and then. On the night of 12 Dec that
  // ended three runs in a row: twice over an open that never landed, with
  // nothing spent, and once over a session its miner settled later the same hour.
  const stillOpen = (seen) => Boolean(seen) && /^(open|pending)/i.test(seen.status);
  const minutesOf = (blocks) => Math.max(1, Math.ceil((blocks * state.blockSeconds) / 60));

  // An open whose outcome the CLI could not tell, with nothing of it on the
  // chain so far. Every transaction a wallet sends raises its nonce, so the
  // nonce shows whether the open lands after all, and it can only land for
  // OPEN_DEAD blocks. Resolves to { landed, account }: landed is true, false,
  // or null when FLOP's node could not be read for so long that neither is known.
  const openWatch = async (before) => {
    await refreshHead().catch(() => {});
    const until = headNow() + OPEN_DEAD;
    const giveUp = now() + OPEN_DEAD * Math.max(1, state.blockSeconds) * 3000;
    let said = now();
    const showLeft = () => show(() => ({ doing: "open-watch", blocks: Math.max(0, until - state.head), minutes: minutesOf(Math.max(0, until - state.head)) }));
    showLeft();
    for (;;) {
      await sleep(15_000);
      const fresh = await refreshHead().then(() => true, () => false);
      showLeft();
      const account = await readAccount(node, cfg.address).catch(() => null);
      if (account && account.nonce !== before.nonce) return { landed: true, account };
      if (account && fresh && state.head >= until) return { landed: false, account };
      if (now() > giveUp) return { landed: null, account };
      if (now() - said >= cfg.beatMs) {
        said = now();
        log(fresh ? `Nothing from this wallet on the chain yet. The open can still land for about ${minutesOf(Math.max(0, until - state.head))} more minutes.` : "FLOP's node is not answering right now. Still watching.");
      }
    }
  };

  // A channel the CLI left open, or one FLOPScan can't show while its escrow
  // is out of the wallet. FLOPScan is asked every WATCH_EVERY until it shows
  // the channel settled or closed, or until WATCH_BLOCKS after the open.
  // Resolves to what FLOPScan showed last (null: no such channel, undefined:
  // no answer) and the balance as last read.
  const channelWatch = async (pick, startedAt, channel, first, fromHead) => {
    const giveUp = startedAt + WATCH_BLOCKS * Math.max(1, state.blockSeconds) * 3000;
    let seen = first;
    let account = null;
    let said = now();
    for (;;) {
      await sleep(WATCH_EVERY);
      const fresh = await refreshHead().then(() => true, () => false);
      seen = await channelOf(pick, startedAt, channel, 1).catch(() => undefined);
      account = (await readAccount(node, cfg.address).catch(() => null)) ?? account;
      if (seen && !stillOpen(seen)) break;
      const from = seen?.openedBlock ?? first?.openedBlock ?? fromHead;
      show(() => ({ doing: "channel-watch", channel: seen?.channelId ?? channel, blocks: Math.max(0, from + WATCH_BLOCKS - state.head), minutes: minutesOf(Math.max(0, from + WATCH_BLOCKS - state.head)) }));
      if ((fresh && state.head >= from + WATCH_BLOCKS) || now() > giveUp) break;
      if (now() - said >= cfg.beatMs) {
        said = now();
        const gone = Math.max(0, state.head - from);
        log(seen ? `The channel is still open, about ${gone} blocks after its open${gone < LIFETIME ? `: its ${LIFETIME} blocks last about ${minutesOf(LIFETIME - gone)} more minutes` : ""}. Still watching.` : "FLOPScan is not showing the channel right now. Still watching.");
      }
    }
    return { seen, account };
  };

  // ---- start-up ----
  // FLOP's node and the miner lists fail for a moment now and then, more so when the
  // network is busy. Nothing has been spent yet, so a read that fails is tried again.
  const patiently = async (what, work) => {
    for (let i = 0; ; i += 1) {
      try {
        return await work();
      } catch (error) {
        if (error?.fatal) throw error;
        const why = clean(error?.message, 160) || "no answer";
        if (i >= START_WAITS.length) throw new Error(`${what} failed ${i + 1} times in a row (${why}). Nothing was spent. Try again in a few minutes.`);
        log(`${what} failed (${why}). Trying again in ${START_WAITS[i]} s. Nothing was spent.`);
        await sleep(START_WAITS[i] * 1000);
      }
    }
  };
  show(() => ({ doing: "node", deadline: cfg.deadline }));
  const first = await patiently("Reading FLOP's node", async () => {
    await refreshHead();
    await refreshAccount();
    return readLevel(node);
  });
  state.startFree = state.account.free;
  show(() => ({ doing: "history", level: first, balance: state.account.free }));
  log(`Fee level now: ${x(first)}. Reading the last ${cfg.lookbackHours} hours of fee levels (about ${Math.round(((cfg.lookbackHours * 3600) / 30 / 18) * 1.2)} s)...`);
  state.levels = await patiently("Reading the fee history", async () => {
    const levels = await pastLevels(node, state.head, { hours: cfg.lookbackHours, every: 30, sleep });
    if (levels.length < 30) throw new Error("FLOP's node did not return enough fee history");
    return levels;
  });
  const sorted = [...state.levels].sort((a, b) => a - b);
  log(`  typical ${x(typicalLevel(state.levels))}, lowest ${x(sorted[0])}, highest ${x(sorted.at(-1))}`);
  show(() => ({ doing: "search" }));
  await patiently("The search for miners", () => refreshPicks(false));

  const lag = lagNow();
  const ready = state.picks;
  // With no miner ready yet, plan by the lowest minimum any listed miner asks.
  const asks = ready.length ? Math.min(...ready.map((p) => p.minEscrow)) : state.cheapestAsk ?? 0;
  const need = ready.length ? needOf(ready) : lockFor(asks, floorNow());
  const least = need;
  const whose = least > lockFor(asks) + 1e-9 ? "a session would lock here" : ready.length ? "a ready miner takes" : state.cheapestAsk ? "any listed miner asks" : "worth opening";
  const secondsLeft = (cfg.deadline - now()) / 1000;
  const dip = targetLevel(state.levels, secondsLeft, cfg);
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
    `Miner         ${ready.length ? ready.map((p) => `${p.name} (asks ${flop(p.minEscrow)} or more, ${p.record.settled} of ${p.record.judged} recent sessions settled${p.record.median ? `, typically in ${lasting(p.record.median)}` : ""}, ${p.slug})`).join("; ") : "none ready yet; it keeps looking"}`,
    `CLI delay     about ${Math.round(lag)} s from start to open${state.timed ? "" : " (a guess: FLOP's CLI could not be timed)"}`,
  ];
  // The miner the first session would go to, and what it would lock there.
  const could = lowNow ? plannedNow : planned;
  const planPool = Math.max(could, escrowFor(state.account.free, lowNow ? levelNow : Math.max(0, targetNow), lag, uncapped)); // the same with no --max-flop
  const firstPick = ready.find((p) => lockOf(p, could, planPool) <= could) ?? ready[0] ?? null;
  const planLeft = sessionsLeft(firstPick);
  // With no miner ready yet, the first lock is still the share, of whichever miner comes first.
  const lock = firstPick ? lockOf(firstPick, could, planPool) : spread ? Math.max(least, Math.floor(Math.min(could, planLeft <= 1 ? planPool : planPool / planLeft) * 100) / 100) : least;
  const firstPrompt = firstPick ? promptOf(firstPick, lock) : null;
  // About how many sessions the balance covers at the ready miners' minimums.
  const usual = ready.length ? Math.min(...ready.map((p) => sizeOf(p).usual)) : lockFor(asks, cfg.minFlop);
  const later = usual + OPEN_FEE * likelyLevel(levelNow, lag);
  const covered = could >= lock ? 1 + Math.max(0, Math.floor((could - lock) / later)) : 0;
  // A session lasts about as long as the miner takes to settle, plus the search and the open before it.
  const paces = ready.map((p) => p.record.median).filter((n) => n > 0).sort((a, b) => a - b);
  const pace = (paces.length ? paces[Math.floor(paces.length / 2)] : 300) + 90;
  const inTime = Math.max(0, Math.floor((cfg.deadline - now()) / 1000 / pace));
  const escrowLines = spread
    ? [
        `Escrow        ${firstPick ? "" : "about "}${flop(lock)} for the first session: ${planLeft > 1 ? `the ${flop(planPool)} that can be locked now, spread over the ${planLeft} sessions the time allows` : "all that can be locked now, as the time allows one session"} (paid out when the session settles)`,
        `              Later sessions lock their share of what is left then, never less than the miner's minimum${cfg.maxFlop < 1000 ? ` and never more than ${flop(cfg.maxFlop)} (--max-flop)` : ""}. The last one locks the rest.`,
        "              The faucet refills a wallet with twice what its sessions spent, so the run spends the balance. --spend least locks only each miner's minimum.",
        ...(most > 1 ? [`Sessions      up to ${most}, one after another, each with a different miner where it can; at about ${lasting(pace)} each the time given covers about ${inTime}`] : []),
      ]
    : [
        `Escrow        ${flop(lock)} for the first session${most > 1 ? `, then what each miner asks: ${ready.length ? `${flop(usual)} with the ones ready now` : `${flop(usual)} is the lowest listed now`}` : ""} (paid out when the session settles)`,
        "              --spend least: no more than each miner's minimum is locked.",
        ...(most > 1 ? [`Sessions      up to ${most}, one after another, each with a different miner where it can${covered > 0 && ready.length ? `; this balance covers about ${Math.min(most, covered)}, and at about ${lasting(pace)} each the time given covers about ${inTime}` : ""}`] : []),
      ];
  plan.push(`Fee level     ${x(levelNow)} now`);
  // The fee to open that the plan gives: at the level now when that is low enough, else at the target.
  const openFee = OPEN_FEE * likelyLevel(lowNow ? levelNow : targetNow, lag);
  // The fee level is never below 1x, so a level under that is one the balance can't reach.
  if (targetNow < 1) {
    plan.push(`Goes when     never with this balance: ${flop(least)} is the least ${whose}, and the fee has to fit on top of that`);
    plan.push(`              To go on, claim from the faucet first: ${process.platform === "win32" ? "npm.cmd" : "npm"} run faucet:claim`);
  } else {
    const reason =
      afford < dip
        ? `(the highest level at which ${flop(least)}, the least ${whose}, fits beside the worst-case fee)`
        : dip <= cfg.good
          ? `(${x(Math.min(cfg.maxLevel, cfg.good))} or lower always counts as low enough)`
          : `(${shareText(shareFor(secondsLeft, cfg))}; less picky as the time runs out, but never above ${x(Math.min(cfg.maxLevel, afford))})`;
    if (lowNow) {
      plan.push(
        `Goes when     the fee level is ${x(targetNow)} or lower and not climbing: it is now${ready.length ? "" : ", so it goes once a miner is ready"}`,
        `              ${reason}`,
        `Fee           about ${flop(openFee)} a session if it opens at this level`,
        `              ${flop(OPEN_FEE * worstLevel(levelNow, lag))} is kept back in case it lands late; what isn't used stays in the wallet`,
        ...escrowLines,
      );
    } else {
      plan.push(
        `Goes when     the fee level is ${x(targetNow)} or lower and not climbing`,
        `              ${reason}`,
        times > 0
          ? `              the level was that low at least ${times} time${times === 1 ? "" : "s"} in the last ${cfg.lookbackHours} hours`
          : `              the level has NOT been that low in the last ${cfg.lookbackHours} hours, so this may not find a moment`,
        `Fee           an open started at ${x(targetNow)} should land near ${x(likelyLevel(targetNow, lag))}: about ${flop(openFee)} a session`,
        `              ${flop(OPEN_FEE * worstLevel(targetNow, lag))} is kept back in case it lands late; what isn't used stays in the wallet`,
        ...escrowLines,
      );
    }
    if (firstPrompt) {
      plan.push(`Prompt        ${promptNote(firstPrompt)}, and a reply of up to ${REPLY_TOKENS} tokens`);
      // The token count is a cautious one and the reply may end early, so this is the most it comes to.
      if (firstPick.gnPerToken > 0) plan.push(`Work          up to about ${workNote(firstPick.gnPerToken * (firstPrompt.tokens + REPLY_TOKENS))} G_n of verified compute with ${firstPick.name} (${firstPick.gnPerToken} G_n a token)`);
    }
  }
  if (ready.length === 0 && state.empty > 0) plan.push(`Note          No miner checked has settled ${barText(BARS[0])} of its recent sessions. A run searches again, and after two such searches it takes one that settled ${barText(BARS[1])}, then ${barText(BARS[2])}.`);
  if (cfg.capped) plan.push(`Note          --max-level is treated as ${CLI_CEILING}: FLOP's CLI refuses to open above that.`);
  if (cfg.good > OPEN_AT) {
    const open = Math.min(cfg.maxLevel, cfg.good);
    plan.push(`Note          --open-at ${cfg.good}: it opens at ${x(open)} or lower from the start, above ${x(OPEN_AT)} only when the level is not climbing. A session opened at ${x(open)} should land near ${x(likelyLevel(open, lag))} and pay about ${flop(OPEN_FEE * likelyLevel(open, lag))} to open; ${flop(OPEN_FEE * worstLevel(open, lag))} is kept back in case it lands late.`);
  }
  // Every session pays its own fee to open, so where that is a large part of what one locks, fewer sessions lose less.
  if (targetNow >= 1 && openFee > lock / 10) plan.push(`Note          The fee to open, about ${flop(openFee)}, is more than a tenth of the ${flop(lock)} the first session would lock. Fewer sessions (--sessions) lose less to fees.`);
  if (cfg.documentUnused) plan.push("Note          --document only applies with --prompt-file. This session asks a short question.");
  else if (!cfg.source?.text) plan.push("Note          No --prompt-file, so each session asks one short question. A session does far more verified compute when the model reads a long text of yours.");
  show(() => ({ doing: "plan", level: levelNow, target: targetNow, balance: state.account.free }));
  plan.push(`Limits        ${most > 1 ? `Up to ${most} sessions, one at a time` : "ONE session"}. Signed offers only. When FLOP's CLI ends without a clear result, the chain is watched: the run goes on once the session has settled, the escrow is back or the open can no longer land, and stops if FLOP is still locked after that. A failure that costs only fees leaves that miner out and the run goes on: up to ${MAX_REFUSALS} opens the chain refuses for a full miner, and up to ${MAX_FAILURES} failed sessions whose escrow came back, each costing no more than its open and its refund at the highest fee level seen for it and half as much again (${flop(FAIL_COST)} at least), and all of them no more than ${flop(FAIL_SHARE * state.startFree)}, a tenth of this balance. With half the escrow or more gone, it goes on only when FLOP's CLI and FLOPScan both show the refund.`, "");
  for (const line of plan) log(line, { plain: true });

  // Run by the all-day command: a balance that can't cover a session at the
  // typical fee level of the last 3 hours, or at --max-level where that is lower,
  // ends the run here, so that the all-day command can claim. While it waits,
  // the run looks again (see SPENT_EVERY).
  if (cfg.report && spentNow()) {
    log(`The balance can't cover a session at ${spentText()}, so this run ends here. Nothing was spent.`);
    return { status: "spent", spent: true };
  }
  if (cfg.dryRun) {
    if (firstPick && targetNow > 0) log(`Dry run: at the right moment it would run\n  npm run flop -- ${sessionArgs(firstPick, lock, `<the prompt: ${promptNote(firstPrompt)}>`).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`, { plain: true });
    log("Dry run finished. Nothing was spent.");
    return { status: "dry-run", ready: ready.length, lag, timed: state.timed, target: targetNow, planned, times, level: levelNow, plannedNow, lock, covered };
  }
  if (!(await deps.confirm())) {
    log("Not started. Nothing was spent.");
    return { status: "declined" };
  }
  state.began = now();
  log("Watching. Leave this window open. Ctrl+C stops it; nothing is spent until it says a session is starting.");
  // The checks above may be minutes old by the time the question is answered.
  if (state.picks.length && now() - state.freshAt > 20_000) await refreshFresh().catch(() => {});
  // The search and the question took time on purpose; only a gap from here on is a pause.
  state.lastTick = now();
  state.spentAt = now(); // the plan has just looked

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
    const verdict = decide({ level, previous: state.previous, levels: state.levels, secondsLeft: (cfg.deadline - tick) / 1000, balance: state.account.free, lag: lagNow(), cfg, need: needOf(readyNow), floor: floorNow() });
    show(() => ({
      doing: "watch", level, trend: state.previous === null ? null : level > state.previous ? "rising" : level < state.previous ? "falling" : "steady",
      target: verdict.target, lowest: state.lowest, ready: readyNow.length, searching: state.searching,
      balance: state.account.free, kept: OPEN_FEE * worstLevel(level, lagNow()) + cfg.keep,
      settled: state.done.length, settledFlop: state.done.reduce((sum, s) => sum + (Number(s.amount) || 0), 0),
      failed: state.failures, failCost: state.failCost, refused: state.refusals, locked: 0,
    }));
    state.previous = level;
    state.target = verdict.target;

    if (verdict.go) {
      // Of the ready miners whose lock the balance covers: one asked for with --prefer, then
      // one this run hasn't opened with, in the order the search ranked them.
      const asked = (p) => (cfg.prefer.includes(p.miner) ? 1 : 0);
      const used = (p) => (state.used.has(p.miner) ? 1 : 0);
      const pool = Math.max(verdict.amount, poolAt(level)); // what could be locked with no --max-flop: a session's share is taken of this
      const fits = readyNow.filter((p) => lockOf(p, verdict.amount, pool) <= verdict.amount).sort((a, b) => asked(b) - asked(a) || used(a) - used(b));
      let pick = null;
      for (const candidate of fits.slice(0, 2)) {
        // One more look at the offer and at the miner's capacity, side by side: neither may be there any more.
        const [offered, room] = await Promise.all([
          stillOffered(candidate, lockOf(candidate, verdict.amount, pool)),
          deps.capacity ? Promise.race([deps.capacity(candidate.miner).catch(() => null), sleep(6000).then(() => null)]) : null,
        ]);
        if (offered === false) {
          candidate.fitting = 0; // not ready again until the next re-check finds an offer
          log(`${candidate.name}'s signed offer was taken a moment ago. Nothing was sent.`);
          continue;
        }
        if (room && !room.fits) {
          state.cooling.set(candidate.miner, now() + FULL_MS);
          log(`${candidate.name}'s capacity is fully booked right now (${room.why}). Nothing was sent; it is left out for ${FULL_MS / 60_000} minutes.`);
          continue;
        }
        pick = candidate;
        break;
      }
      if (pick) {
        state.waitingSince = null;
        const outcome = await attempt(pick, lockOf(pick, verdict.amount, pool), level);
        if (outcome.status === "settled") {
          state.done.push(outcome);
          state.used.add(pick.miner);
          state.attempts = 0; // attempts are counted for each session
          await refreshAccount().catch(() => {});
          const why = enough();
          if (why) return finished(why);
          log(`Session ${state.done.length} of up to ${most} is done. Nothing is locked until it says a session is starting.`);
          await lookAgain();
          state.previous = null;
          state.lastTick = now(); // the session and the search took time on purpose
          continue;
        }
        if (outcome.done) return closing(outcome);
        await refreshAccount().catch(() => {});
        // A session that failed took a channel's whole lifetime, and what was known about the other miners is as old.
        if (now() - tick > 90_000) await lookAgain();
        state.previous = null;
        state.lastTick = now(); // the attempt took time on purpose; that is not a pause
        continue;
      } else if (fits.length) {
        state.previous = null; // the level moved while the feed was read
        background("busy", refreshFresh);
      } else {
        if (tick - state.noMinerSaidAt > 300_000) {
          state.noMinerSaidAt = tick;
          log(`Fee level ${x(level)} is low enough, but no miner is confirmed ready right now. Still looking.`);
        }
        if (tick - state.picksAt > 75_000) background("searching", () => refreshPicks(true));
        // The wait is only counted when the balance is what stands in the way: miners are
        // ready but ask more than is left, or less than IDLE_BELOW could still be locked.
        // With more than that, no miner being ready is the network's doing and may pass.
        if (readyNow.length || verdict.amount < IDLE_BELOW) state.waitingSince ??= tick;
        else state.waitingSince = null;
      }
    } else if (/balance/.test(verdict.why)) {
      state.waitingSince ??= tick; // the ready miners ask more than the balance covers
    } else {
      state.waitingSince = null; // waiting for the fee level, which the deadline bounds
    }
    // Run by the all-day command: while it waits, it looks again every SPENT_EVERY
    // whether the balance is spent, and ends once it is, so that a claim can follow.
    // Only here, with no open decided on: a session and its watch are awaited above.
    if (cfg.report && !verdict.go && tick - state.spentAt >= SPENT_EVERY) {
      state.spentAt = tick;
      if (spentNow()) await refreshAccount().catch(() => {}); // not on a balance read minutes ago
      if (spentNow()) {
        const why = `the balance left can't cover a session at ${spentText()}`;
        if (state.done.length) return finished(why);
        log(`The balance can't cover a session at ${spentText()}, so this run ends here. No session of it settled.`);
        return { status: "spent", spent: true };
      }
    }
    // Once a session has settled, a small rest of the balance isn't worth hours of waiting for a miner that fits it.
    if (state.done.length && state.waitingSince !== null && tick - state.waitingSince > IDLE_MS) {
      return finished(`no miner that the balance left covers has been ready for ${IDLE_MS / 60_000} minutes`);
    }

    if (tick - state.picksAt > 600_000 || (state.picks.length === 0 && tick - state.picksAt > 120_000)) background("searching", () => refreshPicks(true));
    if (tick - state.freshAt > 40_000 && state.picks.length) background("busy", refreshFresh);
    else if (tick - state.accountAt > 300_000) background("busy", refreshAccount);
    else if (tick - state.headAt > 120_000) background("busy", refreshHead);

    if (tick - state.lastBeat >= cfg.beatMs) {
      state.lastBeat = tick;
      log(`fee level ${x(level)} | goes at ${x(Math.max(0, verdict.target))} or lower | lowest seen ${x(state.lowest)} | ${readyNow.length} miner${readyNow.length === 1 ? "" : "s"} ready | ${Math.round((cfg.deadline - tick) / 60_000)} min left`);
    }
    await sleep(1000);
  }
  if (state.done.length) return finished("time is up");
  log(`Time is up and no moment was good enough (lowest fee level seen ${x(state.lowest)}${state.target > 0 ? `, needed ${x(state.target)} with a miner ready` : ""}). Nothing was spent.`);
  return { status: "no-dip", spent: spentNow() };

  // ---- between sessions, and at the end ----
  // After a session, the other miners confirmed in the last search get a fresh look at their offers
  // and proof. Only when none of them is ready does the whole search run again: it reads FLOP's entire offer feed.
  async function lookAgain() {
    while (state.searching || state.busy) await sleep(500);
    state.searching = true;
    try {
      await refreshHead().catch(() => {}); // a session went by since the head was read
      state.picks = state.picks.filter((p) => !state.used.has(p.miner) && state.cooling.get(p.miner) !== Infinity);
      if (state.picks.length) await refreshFresh().catch(() => {});
      if (readyPicks().length === 0) await refreshPicks(false);
    } catch (error) {
      if (error?.fatal) throw error;
      log(`The search for the next miner failed (${clean(error?.message, 160)}). It will be tried again.`);
    } finally {
      state.searching = false;
    }
  }
  // Why the run ends after the session just settled, or null if another can follow.
  function enough() {
    if (state.done.length >= most) return most > 1 ? `that was the last of the ${most} sessions asked for` : "one session was asked for";
    // The least another session would lock, and whether the balance covers it at the lowest fee level there is.
    const least = lockFor(state.cheapestAsk ?? 0, floorNow());
    if (escrowFor(state.account.free, Math.min(1, ...state.levels), lagNow(), cfg) < least) {
      return `the balance left can't cover another: ${flop(least)} is the least ${state.cheapestAsk === null ? "worth opening" : "any listed miner asks"}, and the fee and the ${flop(cfg.keep)} kept in the wallet come on top`;
    }
    if (now() >= cfg.deadline) return "time is up";
    return null;
  }
  // The result of a run in which at least one session settled.
  function finished(why) {
    const total = (key) => state.done.reduce((sum, s) => sum + (Number(s[key]) || 0), 0);
    if (most > 1) {
      const gn = total("gn");
      log(`Finished: ${state.done.length} session${state.done.length === 1 ? "" : "s"} settled, ${flop(total("amount"))} locked and paid out, ${flop(Math.max(0, total("fee")))} in fees${gn > 0 ? `, ${gn.toLocaleString("en-US")} G_n of verified compute in all` : ""}. It ends here because ${why}.`);
    }
    return { ...state.done.at(-1), done: true, status: "settled", count: state.done.length, all: state.done, why, spent: spentNow() };
  }
  // The result of a run that a failed attempt ended.
  function closing(outcome) {
    if (state.done.length === 0) return outcome;
    // Attempts that sent nothing cost nothing, so the sessions before them stand as the run's result.
    if (outcome.reason === "attempts") return finished(`${cfg.maxAttempts} attempts in a row sent nothing`);
    if (outcome.reason === "refused") return finished(`the chain refused ${MAX_REFUSALS} opens because the miner's capacity was full`);
    if (outcome.reason === "failures") return finished(`${MAX_FAILURES} sessions failed, each with its escrow back in the wallet`);
    log(`Before this, ${state.done.length} session${state.done.length === 1 ? "" : "s"} of this run settled.`);
    return { ...outcome, count: state.done.length, all: state.done };
  }

  // ---- one attempt ----
  async function attempt(pick, amount, level) {
    state.attempts += 1;
    // Read alongside the start, not before it: every second before the open lands costs about 3%.
    // Where that read fails, the last reading stands in, and `freshStart` says so.
    let freshStart = false;
    const fresh = readAccount(node, cfg.address).then((account) => {
      freshStart = true;
      return account;
    }).catch(() => state.account);
    const startedAt = now();
    const fromHead = headNow(); // about where the chain is as the attempt starts
    const asking = promptOf(pick, amount);
    const session = deps.runSession(pick, amount, asking.prompt);
    log(`SESSION STARTING at fee level ${x(level)}: ${flop(amount)} to ${pick.name} (${pick.slug}), with ${promptNote(asking)}.${most > 1 ? ` Session ${state.done.length + 1} of up to ${most}.` : ""}`);
    // A channel lasts 1200 blocks, and FLOP's CLI has it refunded only after that.
    const longest = Math.max(25, Math.ceil((LIFETIME * state.blockSeconds) / 60) + 4);
    log(`Do not press Ctrl+C or close this window until it prints the result. That can take ${longest} minutes if the miner fails.`);
    show(() => ({ doing: "session", session: { n: state.done.length + 1, most, miner: pick.name, slug: pick.slug, amount, since: startedAt, longest } }));
    let landed = null; // when our open got into a block, seen as the account's nonce going up
    let landedAt = null; // the account as read then
    let lastLevel = level;
    let highest = level; // the highest fee level read from the start until the open landed
    let running = true;
    let before = state.account;
    const spy = (async () => {
      before = await fresh;
      while (running && now() - startedAt < 180_000) {
        try {
          const [account, current] = await Promise.all([readAccount(node, cfg.address), readLevel(node)]);
          highest = Math.max(highest, current);
          if (account.nonce !== before.nonce) {
            landed = { seconds: (now() - startedAt) / 1000, level: lastLevel };
            landedAt = account;
            return;
          }
          lastLevel = current;
        } catch {}
        await sleep(1000);
      }
    })();
    let run = await session;
    // FLOP's CLI has printed what looks like its result and is still running 30 s later (see
    // launch). Nothing is taken from what it printed until it has ended: what looks like its
    // result can be words of FLOP's node that the node library logged on lines of their own,
    // while the CLI is still at work on its open (see cli-json.mjs). Up to 0.4.13 the run took it
    // there and then, so that such words could pass for "nothing was submitted" and the run open
    // another session while this one's open was still to land. The CLI is waited for as long as a
    // session can take; when it is still running then, the outcome is unknown (`hung`).
    let hung = false;
    if (run.exited === false) {
      const until = startedAt + longest * 60_000;
      log(`FLOP's CLI has printed what looks like its result and is still running. Nothing is taken from what it printed until it has ended: waiting for it, for up to about ${Math.max(1, Math.ceil((until - now()) / 60_000))} more minutes. Nothing else is opened meanwhile.`);
      const whole = await Promise.race([run.ended, sleep(Math.max(0, until - now())).then(() => null)]);
      if (whole) {
        run = whole;
        log("FLOP's CLI has ended.");
      } else hung = true;
    }
    running = false;
    show(() => ({ doing: "result" }));
    // The fee level as the CLI ends: a refund it got for a failed session landed just before.
    const ending = Promise.race([readLevel(node).catch(() => null), sleep(10_000).then(() => null)]);
    await spy;
    if (landed) {
      state.realLag = Math.max(4, landed.seconds); // the real delay, for any later attempt
      log(`The open landed ${landed.seconds.toFixed(0)} s after starting, at a fee level near ${x(landed.level)}.`);
    }

    // The CLI's own result: the one object it printed, a settlement only from stdout (see cli-json.mjs).
    // When that can't be told, or the CLI hasn't ended, `result` is undefined and the outcome unknown.
    // The balance and nonce below are read after it has ended, or after the wait for it.
    const result = hung ? undefined : cliResult(run);
    let after = before;
    let read = false; // whether the balance was read again after the attempt
    for (let i = 0; i < 5; i += 1) {
      try {
        await sleep(i === 0 ? 3000 : 6000);
        after = await readAccount(node, cfg.address);
        read = true;
        if (after.nonce !== before.nonce || i >= 2) break;
      } catch {}
    }
    let spent = before.free - after.free;

    if (result?.cooperative === true && Number(result.verified_turns) >= 1) {
      const fee = spent - amount;
      log(`SETTLED. The ${flop(amount)} session was verified and paid out on-chain. Fee paid: ${flop(Math.max(0, fee))}. Balance now ${flop(after.free)}.`);
      log(`Settle transaction: ${clean(result.settle_tx ?? "?", 80)}`);
      const done = await lookUp(pick, startedAt, result.channel, true);
      if (done?.gn > 0) log(`FLOPScan shows ${done.gn.toLocaleString("en-US")} G_n of verified compute for this session.`);
      log(`Check it: ${FLOPSCAN}/account/${cfg.address}`);
      return { done: true, status: "settled", amount, fee, level, landed, miner: pick.miner, gn: done?.gn ?? null };
    }

    // What the log shows of the CLI's words: its message, or what it printed on stderr when there is no result.
    const message = clean(result?.message ?? run.stderr, 300);
    const code = clean(result?.code, 40);
    // What the decisions below read: the message of the CLI's own result and nothing else, so
    // that no other line it printed (a log line of the node library, a warning) can stand in for it.
    const words = clean(typeof result?.message === "string" ? result.message : "", 300);
    // FLOP's CLI doesn't support the network's runtime. `session run` reports that as
    // SESSION_FAILED, in its own words, before anything is signed: nothing was spent when no
    // channel is reported and the wallet's nonce and balance, read again, are as they were.
    const tooOld = TOO_OLD.test(`${code} ${words}`);
    if (tooOld && result?.ok === false && !result.channel && read && after.nonce === before.nonce && Math.abs(spent) < 1e-6) {
      log("FLOP upgraded the network and this CLI is too old. Update the toolkit. Nothing was spent.");
      return { done: true, status: "stopped", reason: "cli-too-old" };
    }
    // Free to retry only when the CLI itself says it sent nothing, and the chain agrees.
    // That includes the CLI refusing to open because the fee level passed its own ceiling.
    // It also includes a failure the CLI reports before any channel exists, such as a miner's
    // endpoint that answers with an error: FLOP's SDK reports an open it isn't sure about as
    // "outcome unknown" with the channel it expected, so a failure with no channel and no such
    // doubt was never sent. The wallet's nonce and balance, read again after the attempt, have to
    // agree: up to 0.4.13 the CLI's word was enough where it said so, even with the balance unread.
    const overCeiling = /refused: chain fee multiplier/i.test(words);
    const unclear = /unknown|reconcile|unconfirmed|recovery failed|in flight/i.test(words);
    const ownFunds = /FundsUnavailable|Insufficient|Inability to pay|balance too low/i.test(words); // the wallet's fault, not a miner's
    const saidSo = overCeiling || /no channel was submitted|nothing was submitted/i.test(words);
    if (result?.ok === false && !result.channel && read && (saidSo || (!unclear && !ownFunds)) && Math.abs(spent) < 1e-6 && after.nonce === before.nonce) {
      log(`That attempt sent nothing and cost nothing (${message}).`);
      if (!overCeiling) state.cooling.set(pick.miner, now() + 600_000);
      if (state.attempts >= cfg.maxAttempts) {
        log(`Stopping after ${state.attempts} attempts${state.done.length ? " in a row that sent nothing. Nothing more was spent." : ". Nothing was spent."}`);
        return { done: true, status: "stopped", reason: "attempts" };
      }
      log("Watching for the next dip.");
      return { done: false };
    }
    // No clear result from the CLI. FLOPScan shows what became of the channel, if one was opened.
    let seen = await lookUp(pick, startedAt, result?.channel);
    let cleared = false; // whether the chain has since shown what the CLI could not tell
    const recovered = result?.diagnostics?.recovery?.outcome === "confirmed";

    // The CLI could not tell whether its open landed, and nothing of it is on the chain so
    // far: no channel, and the wallet's nonce and balance as they were. The wallet is
    // watched until the open lands or no longer can. One that never lands was never sent
    // as far as the chain goes, so the run leaves that miner out and goes on.
    if (result?.ok === false && unclear && !ownFunds && read && !seen && after.nonce === before.nonce && Math.abs(spent) < 1e-6) {
      log(`FLOP's CLI could not tell whether its open landed (${code || "no code"}: ${message || "no message"}).`);
      log(`Nothing of it is on the chain so far: no channel, and the balance is unchanged at ${flop(after.free)}. Watching this wallet for up to about ${minutesOf(OPEN_DEAD)} minutes: ${OPEN_DEAD} blocks from now the open can no longer land. Nothing else is opened meanwhile.`);
      const watched = await openWatch(before);
      if (watched.landed === false) {
        state.cooling.set(pick.miner, Infinity);
        state.poor.set(pick.miner, Infinity);
        log(`The open never landed: ${OPEN_DEAD} blocks have passed and this wallet has sent nothing since. Nothing was spent and nothing is locked. Balance now ${flop(watched.account.free)}.`);
        if (state.attempts >= cfg.maxAttempts) {
          log(`Stopping after ${state.attempts} attempts in a row that sent nothing.${state.done.length ? " Nothing more was spent." : " Nothing was spent."}`);
          return { done: true, status: "stopped", reason: "attempts" };
        }
        log(`${pick.name} is left out for the rest of this run. Looking at the next miner.`);
        return { done: false };
      }
      if (watched.landed) {
        after = watched.account;
        spent = before.free - after.free;
        log(`The open landed after all. Balance now ${flop(after.free)}.`);
        await sleep(6000); // FLOPScan is a few seconds behind the chain
        seen = await lookUp(pick, startedAt, result?.channel);
        cleared = seen !== undefined; // FLOPScan has answered about a transaction that is on the chain
      } else {
        log("FLOP's node could not be read for too long, so it is not known whether the open landed.");
      }
    }

    // The fee level for what this attempt may have cost: the highest the run knows for it: at the
    // start, each reading until the open landed, and the one as the CLI ended, just after any
    // refund. Where it has no reading for a fee that was paid (the open was not seen landing, or
    // the level could not be read as the CLI ended), it takes what the level could have reached,
    // as for the fee kept back at an open (worstLevel), not a lower guess.
    const endLevel = await ending;
    const feeLevel = Math.max(highest, endLevel ?? 0, landed && endLevel !== null ? 0 : worstLevel(highest, lagNow()));

    // The chain refused the open because the miner's capacity filled up before it landed, and
    // FLOP's CLI says so, with no channel. Then nothing is locked and only the open's fee was
    // paid: a cost, but a known one, so the run goes on with other miners, as long as these
    // refusals and the failed sessions below stay within FAIL_SHARE of the balance the run
    // started with, together. It is taken for a refusal only when the chain's side agrees (see
    // refusalCheck). When the two don't agree, or one of them can't be told, the run goes on as
    // for any outcome it doesn't know: it watches the channel where the escrow may be out of the
    // wallet, and stops.
    // Where 0.4.13 went on after a refusal, this goes on the same way and says the same, now
    // only once refusalCheck has passed: one that cost less than REFUSE_COST (and less than
    // half the escrow) is reported here as a refusal, up to MAX_REFUSALS of them; one that cost
    // more, up to half the escrow, goes on as a failed session that cost only fees (see feesOnly
    // below), up to MAX_FAILURES. New is half the escrow or more, up to the escrow, as a fee at a
    // high level comes to with a small lock: there 0.4.13 stopped, after watching the channel for
    // its whole lifetime when the loss came to nine tenths of the escrow. Now, once FLOPScan has
    // shown no channel each time it was asked over CONFIRM_SPAN, it is a refusal.
    const says = result?.ok === false && !result.channel && REFUSED.test(words) && !unclear && !ownFunds;
    let notRefusal = false; // FLOP's CLI said the chain refused the open, and the chain's side did not bear that out
    let check = null; // what refusalCheck found, where FLOP's CLI said the chain refused the open
    if (says) {
      const facts = { fresh: freshStart, read, before, after, landedAt, spent, amount, feeLevel, seen, confirmed: false };
      check = refusalCheck(facts);
      if (check.why === "unsure") {
        log(`FLOP's CLI says the chain refused the open, and FLOPScan shows no channel so far. With ${flop(spent)} of the ${flop(amount)} escrow gone, the balance alone can't show that no channel was opened, so FLOPScan is asked again every ${CONFIRM_EVERY / 1000} s for ${CONFIRM_SPAN}.`);
        const looked = await confirmNoChannel(pick, startedAt);
        seen = looked.seen;
        check = refusalCheck({ ...facts, seen, confirmed: looked.confirmed });
        log(looked.confirmed ? "FLOPScan showed no channel each time it was asked." : seen ? `FLOPScan now shows channel ${seen.channelId} as ${seen.status}.` : "FLOPScan did not answer clearly one of those times, so it is not confirmed that no channel was opened.");
      }
      // Between REFUSE_COST and half the escrow: the failed-session path below, as in 0.4.13.
      const asFailure = check.clean && spent >= REFUSE_COST && spent < amount / 2;
      if (check.clean && !asFailure) {
        state.refusals += 1;
        state.refuseCost += spent;
        state.attempts -= 1; // counted on its own, not among the attempts that sent nothing
        state.cooling.set(pick.miner, Infinity);
        state.poor.set(pick.miner, Infinity);
        log(`The chain refused the open: ${pick.name}'s capacity was fully booked by the time it landed. No channel was opened and nothing is locked. The open fee was ${flop(spent)}. Balance now ${flop(after.free)}.`);
        const total = state.refuseCost + state.failCost;
        const most = FAIL_SHARE * state.startFree;
        if (total > most) {
          log(`The opens the chain refused and the sessions that failed with their escrow back in this run, this one included, cost ${flop(total)} in fees in all: more than ${flop(most)}, a tenth of the balance it started with.`);
          log("Stopping here so you can look before anything else is spent.");
          return { done: true, status: "stopped", reason: FEES_STOP, spent, locked: false, channel: null, seen: null };
        }
        if (state.refusals >= MAX_REFUSALS) {
          log(`Stopping: the chain has refused ${state.refusals} opens this way in this run.`);
          return { done: true, status: "stopped", reason: "refused", spent };
        }
        log(`${pick.name} is left out for the rest of this run. Looking at the next miner.`);
        return { done: false };
      }
    }
    if (check && !check.clean) {
      notRefusal = true;
      const why = {
        start: "the balance could not be read as the attempt began, so what the attempt cost is not known",
        unread: "FLOP's node could not be read after the attempt, so what it cost, and whether the escrow left the wallet, are not known",
        nonce: `the wallet's nonce went from ${before.nonce} to ${after.nonce}, and a refused open moves it by one`,
        balance: "the balance did not go down, so something else reached the wallet meanwhile, and the balance can't show what the open cost",
        over: `it cost ${flop(spent)}, more than an open at the highest fee level seen for it, ${x(feeLevel)}, explains: at most ${flop(check.limit)}`,
        escrow: `it cost ${flop(spent)}, as much as the escrow of ${flop(amount)} or more, so it can't be told from a session whose escrow is locked in a channel`,
        moved: "the balance changed again after the open landed, so what the open cost can't be told",
        channel: `FLOPScan shows ${seen ? `channel ${seen.channelId} as ${seen.status}` : "a channel"}`,
        unsure: `with half the escrow or more gone, FLOPScan has to show that no channel was opened each time it is asked over ${CONFIRM_SPAN}, and it did not`,
      }[check.why];
      // Where FLOPScan shows a channel, the lines below say so, as in 0.4.13.
      if (check.why !== "channel") log(`FLOP's CLI says the chain refused the open (${code || "no code"}: ${message || "no message"}), but it is not taken for a refusal: ${why}.`);
    }

    // A channel is open and FLOP's CLI is no longer there to see it settled, or the escrow
    // is out of the wallet and FLOPScan can't show the channel. The miner may still settle:
    // the channel is watched until it has, or until its time is up.
    if ((stillOpen(seen) || (!seen && spent > amount * 0.9)) && !(recovered && spent < amount / 2)) {
      log(hung ? "FLOP's CLI has not ended, so this session's outcome is not known from it." : `FLOP's CLI ended before this session's outcome was known (${code || "no code"}: ${message || `exit ${run.code}`}).`);
      log(`${seen ? `FLOPScan shows channel ${seen.channelId} as ${seen.status}` : "FLOPScan can't show the channel right now"}. ${spent > amount * 0.9 ? `The escrow of ${flop(amount)} is locked in it, not lost: the miner can still settle the session, and the escrow comes back if the channel is timed out.` : "The escrow is back in the wallet."}`);
      log(`Watching the channel for up to about ${minutesOf(WATCH_BLOCKS)} minutes from its open (its ${LIFETIME} blocks, and ${WATCH_BLOCKS - LIFETIME} more). Nothing else is opened meanwhile.`);
      show(() => {
        const left = Math.max(0, (seen?.openedBlock ?? fromHead) + WATCH_BLOCKS - state.head);
        return { doing: "channel-watch", channel: seen?.channelId ?? result?.channel ?? null, blocks: left, minutes: minutesOf(left), locked: spent > amount * 0.9 ? amount : 0 };
      });
      const watched = await channelWatch(pick, startedAt, result?.channel, seen, fromHead);
      // Locked after the watch: nothing once FLOPScan shows the channel closed or settled, else as the balance says.
      show(() => ({ doing: "result", locked: (watched.seen && !stillOpen(watched.seen)) || before.free - (watched.account ?? after).free <= amount * 0.9 ? 0 : amount }));
      seen = watched.seen;
      if (watched.account) {
        after = watched.account;
        spent = before.free - after.free;
        read = true;
      }
      if (seen && !stillOpen(seen)) cleared = true;
    }

    const channelText = seen ? `channel ${seen.channelId}` : result?.channel ? `channel ${clean(result.channel, 70)}` : "a channel on-chain";
    // A session that failed with nothing left locked: the chain rejected the open, or the channel
    // opened, the miner failed, and FLOP's CLI got the escrow refunded before it ended (it waits for
    // the channel's 20 minutes to pass). Then what it cost is fees, the fault lies with that miner
    // or its endpoint, and the run goes on without it, up to MAX_FAILURES times. It stops as before
    // when the escrow is not back, when the outcome is in any doubt, when the fees came to more than
    // the session's fee levels explain, when such failures would have cost more than FAIL_SHARE of
    // the balance the run started with in all, or when the wallet's own funds were the reason.
    // FLOPScan can be a few blocks behind, so the CLI's own confirmed refund counts as much as its "open".
    const live = Boolean(seen) && /^(open|settl|pending)/i.test(seen.status); // still open, or paid out
    // A channel that existed has to be shown closed. After a watch, FLOPScan saying there is no such channel counts too: the open landed and the chain rejected it.
    const closed = seen ? recovered || !live : cleared && seen === null ? true : result?.channel ? recovered : true;
    // What it may have cost, for the run to go on: see failLimit, at feeLevel (see above).
    // Less than half the escrow lost, a lost escrow can't explain the loss, and the CLI's confirmed
    // refund or FLOPScan's word is enough (closed). With half of it or more, as fees at a high level
    // can come to with a small lock, the balance can't tell a refund from a lost escrow: then both
    // have to say so, the CLI's confirmed refund and FLOPScan showing the channel closed unsettled.
    const back = spent < amount / 2 || (recovered && Boolean(seen) && !live);
    // A refusal FLOP's CLI reported that the chain's side did not bear out is not one of these either,
    // nor is a failure where the CLI says it doesn't support the network's runtime: the next attempt
    // would fail the same way.
    const feesOnly = result?.ok === false && read && after.nonce !== before.nonce && (!unclear || cleared) && !ownFunds && !notRefusal && !tooOld && closed && spent > -1e-6 && spent < failLimit(feeLevel) && back;
    // Each such failure may cost more at high fee levels, so what they cost in all is limited too,
    // with the opens the chain refused. One that would take that over FAIL_SHARE of the balance the
    // run started with stops it below.
    const failTotal = state.failCost + state.refuseCost + Math.max(0, spent);
    const failMost = FAIL_SHARE * state.startFree;
    if (feesOnly && failTotal <= failMost) {
      state.failures += 1;
      state.failCost += Math.max(0, spent);
      state.attempts -= 1; // counted on its own, not among the attempts that sent nothing
      state.cooling.set(pick.miner, Infinity);
      state.poor.set(pick.miner, Infinity);
      log(`The session with ${pick.name} failed (${code || "no code"}: ${message || "no message"}).`);
      if (seen) log(`FLOPScan shows ${channelText} as ${seen.status}.`);
      log(`Nothing is locked: ${seen || (result.channel && !cleared) ? `the escrow of ${flop(amount)} is back in the wallet` : "no channel was opened"}. It cost ${flop(Math.max(0, spent))} in fees. Balance now ${flop(after.free)}.`);
      // The text of this session was sized to settle later than the least. Whatever made it
      // fail, the rest of the run takes no chance on that: its sessions carry the shorter text.
      if ((result.channel || seen) && state.patient && asking.wait > cfg.settleBlocks) {
        state.patient = false;
        log(`For the rest of this run each session carries only as much text as may settle ${cfg.settleBlocks} blocks after its open.`);
      }
      if (state.failures >= MAX_FAILURES) {
        log(`Stopping: ${state.failures} sessions have failed this way in this run.`);
        return { done: true, status: "stopped", reason: "failures", spent, locked: false, channel: seen?.channelId ?? result.channel ?? null, seen: seen?.status ?? null };
      }
      log(`${pick.name} is left out for the rest of this run. Looking at the next miner.`);
      return { done: false };
    }
    if (!hung && seen?.status === "settled" && Math.abs(seen.escrow - amount) < 0.011 && spent > amount * 0.9) {
      const fee = spent - amount;
      // Reached where FLOP's CLI printed no result that could be read (none, more than one, or a
      // crash), a failure, or a result that is not a cooperative settlement with a verified turn
      // (which SETTLED above takes): the line says which, whatever else it printed.
      const said = result === undefined ? "no result could be read from FLOP's CLI" : result.ok === false ? "FLOP's CLI reported a failure" : "FLOP's CLI's result shows no cooperative settlement with a verified turn";
      log(`SETTLED on-chain, though ${said} (${code || "no code"}: ${message || `exit ${run.code}`}).`);
      log(`FLOPScan shows ${channelText} settled: ${flop(seen.escrow)} paid out. Fee paid: ${flop(Math.max(0, fee))}. Balance now ${flop(after.free)}.`);
      log(`Check it: ${FLOPSCAN}/account/${cfg.address}`);
      return { done: true, status: "settled", amount, fee, level, landed, miner: pick.miner, gn: seen.gn, seenOn: "flopscan" };
    }
    // FLOP's CLI is still running after the longest a session can take. Whatever the chain shows,
    // the run goes no further: the CLI can still sign while it runs. main() waits for it to end
    // before the run exits, and holds the lock meanwhile.
    if (hung) {
      log(`FLOP's CLI is still running, ${Math.round((now() - startedAt) / 60_000)} minutes after this session started, longer than a session can take. What it printed is not taken for its result.`);
      if (seen) log(`FLOPScan shows ${channelText} as ${seen.status}.`);
      else if (seen === null) log("FLOPScan shows no channel opened by this wallet with this miner since the attempt began.");
      else log("FLOPScan did not answer, so the channel could not be looked up.");
      log(read ? `${spent > 1e-6 ? `It has cost ${flop(spent)}${spent > amount * 0.9 ? `, the escrow of ${flop(amount)} included` : ""}.` : "The balance has not changed."} Balance now ${flop(after.free)}.` : `FLOP's node could not be read after the attempt, so what it cost, and whether the escrow of ${flop(amount)} left the wallet, are not known.`);
      log("Stopping here so you can look before anything else is spent.");
      return { done: true, status: "stopped", reason: "cli-running", spent, locked: true, channel: seen?.channelId ?? null, seen: seen?.status ?? null };
    }
    log(`The session did NOT settle (${code || "no code"}: ${message || `the CLI ended without a result, exit ${run.code}`}).`);
    const locked = !feesOnly && spent > amount * 0.9; // the escrow hasn't come back
    if (seen) log(`FLOPScan shows ${channelText} as ${seen.status}${stillOpen(seen) ? `: the escrow stays locked until the miner settles it or the channel, which lasts ${LIFETIME} blocks, is timed out` : ""}.`);
    else if (seen === null) log("FLOPScan shows no channel opened by this wallet with this miner since the attempt began.");
    else log("FLOPScan did not answer, so the channel could not be looked up.");
    if (locked) {
      log(`The escrow of ${flop(amount)} has not come back yet. It is locked in ${channelText}, not lost: it returns when the channel is refunded.`);
      if (notRefusal && !seen) log("Or the chain refused the open, as FLOP's CLI said, and its fee came to that much: FLOPScan has shown no channel, and the balance alone can't tell the two apart.");
      log(`Fees so far: about ${flop(Math.max(0, spent - amount))}. Balance now ${flop(after.free)}.`);
    } else if (!read) {
      // Up to 0.4.13 this said the balance had not changed.
      log(`FLOP's node could not be read after the attempt, so what it cost, and whether the escrow of ${flop(amount)} left the wallet, are not known.${result?.channel ? ` Channel ${clean(result.channel, 70)}.` : ""}`);
    } else {
      log(`${spent > 1e-6 ? `It cost ${flop(spent)} in fees.` : "The balance has not changed."} Balance now ${flop(after.free)}.${result?.channel ? ` Channel ${clean(result.channel, 70)}.` : ""}`);
    }
    if (result?.diagnostics?.recovery?.outcome) log(`The CLI's recovery: ${clean(result.diagnostics.recovery.code, 40)} (${clean(result.diagnostics.recovery.outcome, 20)}).`);
    if (feesOnly) log(`${state.refuseCost > 0 ? "The opens the chain refused and the sessions that failed with their escrow back in this run" : "The sessions of this run that failed with their escrow back"}, this one included, cost ${flop(failTotal)} in fees in all: more than ${flop(failMost)}, a tenth of the balance it started with.`);
    if (tooOld) log("FLOP's CLI says it doesn't support the network's runtime: FLOP has upgraded the network and this CLI is too old. Update the toolkit before the next run.");
    log("Stopping here so you can look before anything else is spent.");
    // Its own reason where it is one of these two (see resultOf): the balance could not be read after
    // the attempt, so FLOP may be locked; or the failures cost too much in all, with nothing locked.
    const reason = !read ? "unread" : feesOnly ? FEES_STOP : "failed";
    return { done: true, status: "stopped", reason, spent, locked: read ? Boolean(locked) : true, channel: seen?.channelId ?? result?.channel ?? null, seen: seen?.status ?? null };
  }
}

// ---------- the command-line tool ----------

// The reasons a run stops for, with exit 3, that leave nothing locked:
// attempts that sent nothing, opens the chain refused for a full miner, and
// sessions that failed with their escrow back in the wallet. The all-day
// command goes on after these, after a pause.
export const NOTHING_LOCKED = ["attempts", "refused", "failures"];
// A stop that leaves nothing locked as well, but that the all-day command does
// not go on after: what the opens the chain refused and the sessions that
// failed with their escrow back cost in fees came, together, to more than
// FAIL_SHARE of the balance the run started with. Up to 0.4.13 its reason was
// "failed", and its result said FLOP might be locked.
export const FEES_STOP = "fees";

// A run's exit code, and the result a run started by the all-day command
// leaves in auto-result.json. Exit 0: it settled a session (or was a dry run);
// 2: it spent nothing; 3: it stopped, for `reason`. `locked` is false only
// when the run knows nothing is locked: it ended without stopping, or stopped
// for one of NOTHING_LOCKED or for FEES_STOP. Any other stop, or one it can't
// tell, counts as FLOP locked or the outcome unclear: among them "failed",
// "unread" (the balance could not be read after an attempt), "cli-running"
// (a session's CLI had not ended after the longest a session can take) and
// "cli-too-old".
export function resultOf(outcome) {
  const status = typeof outcome?.status === "string" ? outcome.status : "unknown";
  const code = status === "settled" || status === "dry-run" ? 0 : ["no-dip", "declined", "spent"].includes(status) ? 2 : 3;
  const reason = code === 3 ? (typeof outcome?.reason === "string" && outcome.reason ? outcome.reason : "unknown") : null;
  const nothing = (NOTHING_LOCKED.includes(reason) && outcome.locked !== true) || (reason === FEES_STOP && outcome.locked === false);
  const locked = code === 3 && !(status === "stopped" && nothing);
  const settled = Number.isInteger(outcome?.count) && outcome.count > 0 ? outcome.count : 0;
  return { code, status, spent: outcome?.spent === true, settled, reason, locked };
}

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
  // Colours and the panel, only in a terminal (see display.mjs). Null when off: then nothing changes.
  const display = startDisplay();
  // What npm run allday tells this run for its panel, read once and taken out of
  // the environment before any process is started: it never reaches FLOP's CLI.
  const fromAllday = takeAlldayFacts();
  // A redraw of the panel. The display catches its own errors; this is one more
  // guard, so that no session can be stopped or its result lost on it.
  const redraw = () => {
    try {
      display?.update();
    } catch {}
  };
  const problem = installProblem();
  if (problem) stop(problem);
  if (typeof WebSocket !== "function") stop("This needs Node.js 22 or newer.");
  // One command at a time (see lock.mjs). A dry run spends nothing and doesn't take the lock.
  const dryRun = process.argv.includes("--dry-run");
  const lock = dryRun ? null : takeLock("auto", { log: (line) => console.log(line) });
  if (lock?.held) stop(lock.message);
  if (lock) process.on("exit", lock.release);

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
  const sessions = numberOption("--sessions", 20, 1, 40);
  if (!Number.isInteger(sessions)) stop("--sessions must be a whole number from 1 to 40.");
  const spend = (textOption("--spend") ?? "all").toLowerCase();
  if (spend !== "all" && spend !== "least") stop("--spend must be all (spread the balance over the run's sessions) or least (lock only each miner's minimum).");

  const cfg = {
    address,
    deadline,
    maxLevel: Math.min(CLI_CEILING, maxLevel),
    capped: maxLevel > CLI_CEILING,
    good: numberOption("--open-at", OPEN_AT, OPEN_AT, CLI_CEILING), // open straight away at or below this
    share: 0.03, // a level in the lowest 3% of recent readings counts as a dip
    patienceMin: 3, // the last minutes, when anything up to maxLevel is taken
    keep: 0.3, // FLOP always left in the wallet
    minFlop: numberOption("--min-flop", 0.05, 0.05, 1000), // never lock less than this in a session
    maxFlop: numberOption("--max-flop", 1000, 0.05, 1000), // the most a session locks; miners whose minimum is above this are left out
    spend, // all: a session locks its share of the balance; least: only the miner's minimum
    sessions,
    lookbackHours: 3,
    source,
    documentTokens: numberOption("--document", 9000, 0, 9000), // the most tokens of the prompt file a session sends
    documentUnused: process.argv.includes("--document") && source === null,
    settleBlocks: WAIT_LEAST, // the least blocks after the open by which a session's work may settle: see documentRoom and settleWait
    maxAttempts: 4,
    beatMs: 300_000,
    model,
    prefer,
    dryRun,
    report: Boolean(lock?.child), // started by the all-day command: end when the balance is spent, after the plan or while waiting, and leave the result
  };
  if (cfg.minFlop > cfg.maxFlop) stop("--min-flop can't be more than --max-flop.");

  const logFile = projectFile("auto.log");
  const log = (line, { plain } = {}) => {
    const text = plain ? line : `[${clock(Date.now())}] ${line}`;
    console.log(text);
    try {
      appendFileSync(logFile, `${plain ? "" : `${localDay(Date.now())} `}${text}\n`);
    } catch {}
  };

  const node = chain();
  const capacity = capacityReader();
  let sessionRunning = false;
  let cliRunning = null; // the end of a session's CLI that has printed what looks like its result and runs on (see launch)
  let cliSince = null; // when the last session started
  // A session's CLI that is still running when the run is over (see attempt): the run waits for it
  // to end before it exits, and holds the lock meanwhile, so that no other command of this toolkit
  // starts in this folder while that CLI can still sign. It is not stopped: stopping it could cut
  // off the refund it gets for a failed session, and on Windows it would reach only the launcher.
  // The lines say what the user can do meanwhile. On Windows, closing the window ends this run, the
  // launcher and the CLI together, and the next start replaces the lock this run leaves (lock.mjs).
  // On macOS and Linux the CLI runs in a process group of its own (see launch) and may outlive the window.
  const cliEnded = async () => {
    if (!cliRunning) return;
    const npm = process.platform === "win32" ? "npm.cmd" : "npm";
    const minutes = cliSince === null ? null : Math.max(1, Math.round((Date.now() - cliSince) / 60_000));
    log(`FLOP's CLI of the last session is still running, and can still sign for that session. This run waits for it to end before it exits, and keeps the lock meanwhile, so that no other command of this toolkit starts.${minutes ? ` That session started ${minutes} minutes ago.` : ""} Nothing new is opened or started: this run is over, and only waits for the CLI. Ctrl+C doesn't end it.`);
    log(
      process.platform === "win32"
        ? "You can leave this window open: the run exits by itself once the CLI has ended. Or you can close the window: that ends this run and FLOP's CLI with it, at once. Where the CLI was only closing its connection to FLOP's node, that costs nothing. Where it was still settling or refunding the session, that is cut off, and the escrow can stay locked in the session's channel."
        : "Leave this window open until the CLI has ended: on macOS and Linux FLOP's CLI runs apart from this window, and may go on running after the window is closed, without the lock.",
    );
    log(`Before the next start, look this wallet up on FLOPScan, ${FLOPSCAN}/account/${address}, for a channel of the last session that is still open, and check the balance with ${npm} run balance. A window closed meanwhile leaves run.lock behind; the next start replaces it, since this run is no longer running.`);
    await cliRunning;
    log("FLOP's CLI has ended.");
  };
  // What the panel shows: what the run has shown so far, and whether a session is in progress.
  const facts = { doing: "start", deadline, allday: fromAllday };
  display?.setPanel((at) => autoPanel({ ...facts, sessionRunning }, at));
  process.on("SIGINT", () => {
    if (sessionRunning) {
      console.log("\nA session is in progress, so this is not stopping. The CLI has to keep running to settle or refund it.");
      return;
    }
    console.log("\nStopped. No session is in progress, so nothing more is spent.");
    process.exit(130);
  });
  // Under npm run allday, Ctrl+C reaches it as well: it starts nothing new after this run. The panel says so.
  if (display && facts.allday)
    process.on("SIGINT", () => {
      facts.allday.stopping = true;
      redraw();
    });

  const deps = {
    node,
    now: () => Date.now(),
    sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
    log,
    cliOffers,
    capacity,
    runSession: async (pick, amount, prompt) => {
      sessionRunning = true;
      cliSince = Date.now();
      redraw();
      const over = () => {
        sessionRunning = false;
        cliRunning = null;
        redraw();
      };
      try {
        const run = await runSession(pick, amount, prompt);
        // A CLI that runs on after what looks like its result (see launch) is a session in progress until it ends.
        if (run.exited === false) cliRunning = run.ended.then(over);
        else over();
        return run;
      } catch (error) {
        over();
        throw error;
      }
    },
    confirm: async () => {
      if (process.argv.includes("--yes")) return true;
      if (!process.stdin.isTTY) {
        console.log("Start it from a terminal, or add --yes.");
        return false;
      }
      display?.hold(); // no panel at the question
      const ask = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise((resolve) => {
        ask.on("SIGINT", () => resolve("")); // Ctrl+C at the question means no
        ask.on("close", () => resolve(""));
        ask.question("Type yes to start: ").then(resolve, () => resolve(""));
      });
      ask.close();
      display?.release();
      return /^y(es)?$/i.test(String(answer).trim());
    },
    show: display
      ? (update) => {
          Object.assign(facts, update);
          display.update();
        }
      : undefined,
  };

  log(`flop-testnet-toolkit auto-session${cfg.dryRun ? " (dry run)" : ""}`);
  try {
    const outcome = await watch(cfg, deps);
    node.close();
    await Promise.race([capacity.close(), new Promise((done) => setTimeout(done, 3000))]);
    const result = resultOf(outcome);
    // For the all-day command: whether the balance is spent, and when it stopped, why and whether FLOP is locked.
    if (cfg.report) writeResult({ id: lock.id, at: Date.now(), ...result });
    await cliEnded();
    process.exit(result.code);
  } catch (error) {
    node.close();
    log(`Stopped: ${error.message}`);
    await cliEnded();
    process.exit(1);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
