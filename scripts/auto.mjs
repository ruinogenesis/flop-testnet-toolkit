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
//   other options: --max-level 250   never open above this fee level
//                  --max-flop 9.6    cap the escrow
//                  --min-flop 3      smallest escrow worth opening
//                  --model qwen/qwen3-8b   only miners serving this model
//                  --prefer <miner>[,<miner>]   try these miners first
//                  --yes             skip the question at the start

import { spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { DIRECTORY, FEE_KEY, FLOPSCAN, OFFERS, RPC, blake2b, decodeFixedU128, getJson, hex, infoProof, ss58PublicKey, unhex, units } from "./scout.mjs";

// ---------- what the chain charges (measured on Testnet runtime 1014047, 6 Dec 2026) ----------

export const OPEN_FEE = 0.01107; // FLOP to open with a signed offer, per 1x of fee level
export const REFUND_FEE = 0.01502; // FLOP for the refund after a failed session, per 1x
const RISE = 1.033; // the fee level can grow by at most this factor each second
const SETTLE_LAG = 8; // seconds a dip usually lasts before the climb starts
const PROMPT = "Say hello in one short sentence.";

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

const SS58 = /^[1-9A-HJ-NP-Za-km-z]{47,48}$/;
const HASH = /^0x[0-9a-f]{64}$/i;
// Text from other machines is shown as one line of plain characters.
const clean = (text, max = 200) => String(text ?? "").replace(/[^\x20-\x7e]+/g, " ").trim().slice(0, max);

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

// Asks the miner's endpoint to prove it is ready, that it holds the miner's
// key, and which exact model name it serves.
export async function proves(pick) {
  const proof = await infoProof(pick.endpoint);
  const identity = proof?.model_identity ?? {};
  const slug = identity.requested_slug;
  const sameKey = String(proof?.account_id ?? "").replace(/^0x/, "").toLowerCase() === hex(ss58PublicKey(pick.miner));
  if (proof?.ready !== true || !sameKey || typeof slug !== "string" || !/^[\w.\-/:]{1,80}$/.test(slug)) return null;
  const modelHash = typeof identity.model_hash === "string" ? `0x${identity.model_hash.replace(/^0x/, "").toLowerCase()}` : null;
  const precision = Number.isInteger(identity.precision) ? identity.precision : null;
  return { slug, modelHash: modelHash && HASH.test(modelHash) ? modelHash : null, precision };
}

const flopOf = (row) => Number(units(row.offer.minEscrow)) / 1e18;
const half = (flop) => Math.round(flop * 2) / 2; // miners price in steps; 4.5 and 4.6 are the same tier
const ratio = (pick) => pick.record.settled / (pick.record.judged + 1);

// Finds miners to open with. `amount` is the most that could be locked, at
// the deepest dip seen lately. A miner needs a signed offer asking that much
// or less, a good recent record at this size, and a live proof. The cheapest
// asks come first, because a lower minimum can be afforded at more moments.
// The record counts sessions from just under the miner's minimum up to just
// over `amount`: the sizes this could lock.
export async function findMiners({ amount, head, wantModel, prefer, keep, now, log }) {
  const body = await getJson(DIRECTORY, { tries: 3 });
  const listed = (Array.isArray(body) ? body : body.miners ?? body.data ?? []).filter(
    (m) => SS58.test(String(m?.miner)) && /^https:\/\/[\w.\-:]+(\/[\w.\-/]*)?$/.test(String(m.endpoint ?? "")) && m.ready !== false && m.gasPaused !== true,
  );
  const wanted = listed.filter((m) => !wantModel || String(m.model).toLowerCase() === wantModel);
  const first = new Set([...prefer, ...keep]);
  const feed = await allOffers();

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
    candidates.push({ m, offers: fits, cheapest: flopOf(fits[0]), paid });
  }
  // Asked for first, then miners paid for a session in the last 30 minutes, then the lowest minimum.
  const asked = (c) => (first.has(c.m.miner) ? 1 : 0);
  const lately = (c) => (now() - c.paid <= 30 * 60_000 ? 1 : 0);
  candidates.sort((a, b) => asked(b) - asked(a) || lately(b) - lately(a) || half(a.cheapest) - half(b.cheapest) || b.paid - a.paid);
  // At most 4 from one operator, so one fleet's bad hour can't use up every check.
  const perOperator = new Map();
  const checked = candidates
    .filter((c) => {
      const operator = String(c.m.operator ?? c.m.miner);
      perOperator.set(operator, (perOperator.get(operator) ?? 0) + 1);
      return asked(c) || perOperator.get(operator) <= 4;
    })
    .slice(0, 14);
  const records = await pooled(checked, 4, async (c) => recordFrom((await getJson(`${FLOPSCAN}/api/miners/${c.m.miner}`, { tries: 5 }))?.work?.recentSessions, c.cheapest * 0.8, amount * 1.1, now()));

  const ranked = checked
    .map((c, i) => ({ ...c, record: records[i] }))
    .filter((c) => c.record && goodRecord(c.record))
    .sort((a, b) => asked(b) - asked(a) || half(a.cheapest) - half(b.cheapest) || ratio(b) - ratio(a));

  const wellFormed = (offer) => HASH.test(String(offer.modelHash)) && [0, 1, 2, 3, 4, 5].includes(Number(offer.precision));
  const named = (m) => ({ miner: m.miner, endpoint: String(m.endpoint).replace(/\/+$/, ""), name: String(m.name ?? "?").replace(/[^\w.\- ]/g, "").slice(0, 24) });
  const picks = [];
  for (const c of ranked) {
    if (picks.length >= 3) break;
    const pick = named(c.m);
    const proof = await proves(pick).catch(() => null);
    if (!proof) continue;
    // Only offers for the model the endpoint proves it serves, and only well-formed ones.
    const mine = c.offers.filter(
      (row) =>
        wellFormed(row.offer) &&
        (!proof.modelHash || String(row.offer.modelHash).toLowerCase() === proof.modelHash) &&
        (proof.precision === null || Number(row.offer.precision) === proof.precision),
    );
    if (mine.length === 0) continue;
    const offer = mine[0].offer;
    picks.push({
      ...pick,
      slug: proof.slug,
      modelHash: String(offer.modelHash).toLowerCase(),
      precision: Number(offer.precision),
      minEscrow: flopOf(mine[0]),
      fitting: mine.length,
      record: c.record,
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

export const sessionArgs = (pick, amount) => [
  "--wallet", "--network", "testnet", "session", "run", "--via", "offer",
  "--miner", pick.miner, "--endpoint", pick.endpoint, "--model", pick.slug,
  "--max-flop", amount.toFixed(2), "--max-tokens", "256", "--max-duration", "1200",
  "--prompt", PROMPT, "--json",
];
const runSession = (pick, amount) => launch(sessionArgs(pick, amount), { echo: true });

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
    const picks = await findMiners({ amount, head: headNow(), wantModel: cfg.model, prefer: cfg.prefer, keep: state.picks.map((p) => p.miner), now, log: quiet ? null : log });
    let confirmed = 0;
    let slowest = 0;
    for (const pick of picks) {
      if (confirmed >= 2) break; // two confirmed miners are enough
      const check = await deps.cliOffers(pick, Math.max(pick.minEscrow, amount));
      const text = `${check.stdout}\n${check.stderr}`;
      if (/RUNTIME_INCOMPATIBLE/.test(text)) throw Object.assign(new Error("FLOP upgraded the network and this CLI is too old. Update the toolkit, then start again. Nothing was spent."), { fatal: true });
      const answer = parseJson(check.stdout);
      if (check.code === 0 && Array.isArray(answer?.offers)) {
        pick.cli = answer.offers.length > 0;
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
      const [offers, proof] = await Promise.all([fittingOffers(pick.miner, state.planned, headNow()).catch(() => null), proves(pick).catch(() => null)]);
      if (offers === null) continue; // the offer feed didn't answer; keep the last result
      const mine = offers.filter((row) => String(row.offer.modelHash).toLowerCase() === pick.modelHash && Number(row.offer.precision) === pick.precision);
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
  if (targetNow <= 0) {
    plan.push(`Goes when     never with this balance: ${flop(least)} is the least ${whose}, and the fee has to fit on top of that`);
  } else {
    plan.push(
      `Goes when     the fee level is ${x(targetNow)} or lower and not climbing`,
      afford < dip
        ? `              (the highest level at which ${flop(least)}, the least ${whose}, fits beside the worst-case fee)`
        : `              (the lowest ${Math.round(cfg.share * 100)}% of recent readings; less picky as the time runs out, but never above ${x(Math.min(cfg.maxLevel, afford))})`,
      times > 0
        ? `              the level was that low at least ${times} time${times === 1 ? "" : "s"} in the last ${cfg.lookbackHours} hours`
        : `              the level has NOT been that low in the last ${cfg.lookbackHours} hours, so this may not find a moment`,
      `Fee           an open started at ${x(targetNow)} should land near ${x(likelyLevel(targetNow, lag))}: about ${flop(OPEN_FEE * likelyLevel(targetNow, lag))}`,
      `              ${flop(OPEN_FEE * worstLevel(targetNow, lag))} is kept back in case it lands late; what isn't used stays in the wallet`,
      `Escrow        ${flop(planned)} at ${x(targetNow)}, more if the dip is deeper (paid to the miner when the session settles)`,
    );
  }
  plan.push("Limits        ONE session. Signed offers only. It stops after any failed attempt that costs FLOP.", "");
  for (const line of plan) log(line, { plain: true });

  if (cfg.dryRun) {
    if (ready[0] && targetNow > 0) log(`Dry run: at the right moment it would run\n  npm run flop -- ${sessionArgs(ready[0], planned).map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(" ")}`, { plain: true });
    log("Dry run finished. Nothing was spent.");
    return { status: "dry-run", ready: ready.length, lag, timed: state.timed, target: targetNow, planned, times };
  }
  if (!(await deps.confirm())) {
    log("Not started. Nothing was spent.");
    return { status: "declined" };
  }
  log("Watching. Leave this window open. Ctrl+C stops it; nothing is spent until it says a session is starting.");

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
      const pick = readyNow.filter((p) => p.minEscrow <= verdict.amount).sort((a, b) => asked(b) - asked(a) || ratio(b) - ratio(a))[0];
      if (pick) {
        const outcome = await attempt(pick, verdict.amount, level);
        if (outcome.done) return outcome;
        await refreshAccount().catch(() => {});
        state.previous = null;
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
    const session = deps.runSession(pick, amount);
    log(`SESSION STARTING at fee level ${x(level)}: ${flop(amount)} to ${pick.name} (${pick.slug}).`);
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
      log(`Check it: ${FLOPSCAN}/account/${cfg.address}`);
      return { done: true, status: "settled", amount, fee, level, landed, miner: pick.miner };
    }

    const message = clean(result?.message ?? run.stderr, 300);
    const code = clean(result?.code, 40);
    if (/RUNTIME_INCOMPATIBLE/.test(`${code} ${message}`)) {
      log("FLOP upgraded the network and this CLI is too old. Update the toolkit. Nothing was spent.");
      return { done: true, status: "stopped", reason: "cli-too-old" };
    }
    // Free to retry only when the CLI itself says it sent nothing, and the chain agrees.
    if (result?.ok === false && !result.channel && /no channel was submitted|nothing was submitted/i.test(message) && Math.abs(spent) < 1e-6 && after.nonce === before.nonce) {
      log(`That attempt sent nothing and cost nothing (${message}).`);
      state.cooling.set(pick.miner, now() + 600_000);
      if (state.attempts >= cfg.maxAttempts) {
        log(`Stopping after ${state.attempts} attempts. Nothing was spent.`);
        return { done: true, status: "stopped", reason: "attempts" };
      }
      log("Watching for the next dip.");
      return { done: false };
    }
    log(`The session did NOT settle (${code || "no code"}: ${message || `the CLI ended without a result, exit ${run.code}`}).`);
    const locked = spent > amount * 0.9; // the escrow hasn't come back
    if (locked) {
      log(`The escrow of ${flop(amount)} has not come back yet. It is locked in ${result?.channel ? `channel ${clean(result.channel, 70)}` : "a channel on-chain"}, not lost: it returns when the channel is refunded.`);
      log(`Fees so far: about ${flop(Math.max(0, spent - amount))}. Balance now ${flop(after.free)}.`);
    } else {
      log(`${spent > 1e-6 ? `It cost ${flop(spent)} in fees.` : "The balance has not changed."} Balance now ${flop(after.free)}.${result?.channel ? ` Channel ${clean(result.channel, 70)}.` : ""}`);
    }
    if (result?.diagnostics?.recovery?.outcome) log(`The CLI's recovery: ${clean(result.diagnostics.recovery.code, 40)} (${clean(result.diagnostics.recovery.outcome, 20)}).`);
    log("Stopping here so you can look before anything else is spent.");
    return { done: true, status: "stopped", reason: "failed", spent, locked: Boolean(locked), channel: result?.channel ?? null };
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
  if (!existsSync(launcher) || !existsSync(projectFile("node_modules/@flop-labs/cli/dist/cli.js"))) stop("FLOP's CLI is not installed in this project. Run: npm install --ignore-scripts");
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

  const cfg = {
    address,
    deadline,
    maxLevel: numberOption("--max-level", 250, 1, 5000),
    good: 30, // open straight away at or below this
    share: 0.03, // a level in the lowest 3% of recent readings counts as a dip
    patienceMin: 3, // the last minutes, when anything up to maxLevel is taken
    keep: 0.3, // FLOP always left in the wallet
    minFlop: numberOption("--min-flop", 3, 0.65, 1000),
    maxFlop: numberOption("--max-flop", 1000, 0.65, 1000),
    lookbackHours: 3,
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
    runSession: async (pick, amount) => {
      sessionRunning = true;
      try {
        return await runSession(pick, amount);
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
