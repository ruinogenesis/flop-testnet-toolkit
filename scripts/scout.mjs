// Finds FLOP Testnet miners that are settling paid sessions right now,
// checks the best ones live, and prints a command for you to run.
//
// It prefers miners' signed offers: the miner prices the offer itself, so it
// can't turn the session down after your escrow is locked. Force-opens are the
// fallback, and miners are judged on force-opens alone for that.
//
// Needs no packages. Reads only public pages and never touches a key, a
// password or a wallet file. Everything it downloads is treated as data.
//
//   npm run scout                                   defaults: --amount 9.6 --minutes 30
//   npm run scout -- --amount 0.65                  a small session (signed offers only)
//   npm run scout -- --model qwen/qwen3-14b --top 8

import { pathToFileURL } from "node:url";

export const FLOPSCAN = "https://testnet.flopscan.io";
// Community list of miner endpoints. Since 7 Dec it shows only its own miners unless asked
// for all of them; the full list includes miners that aren't ready, so readers filter those.
export const DIRECTORY = "https://flopmesh.com/api/miners?all=1";
export const OFFERS = "https://mailbox.testnet.flop.network/api/session-offers"; // FLOP's signed offers
export const GENESIS = "918abd58fb16306b30ef3886514cfaebffecb4de43e82b6f8ec4795c43cfd800";

// ---------- BLAKE2b-256, SS58 and channel IDs ----------

const MASK = (1n << 64n) - 1n;
const IV = [
  0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n,
];
const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];
const rotr = (x, n) => ((x >> BigInt(n)) | (x << BigInt(64 - n))) & MASK;

// BLAKE2b with a digest of `size` bytes and no key: 32 for channel IDs, 16 for storage keys.
export function blake2b(bytes, size = 32) {
  const h = IV.slice();
  h[0] ^= 0x01010000n ^ BigInt(size);
  const blocks = Math.max(1, Math.ceil(bytes.length / 128));
  for (let b = 0; b < blocks; b += 1) {
    const block = new Uint8Array(128);
    block.set(bytes.subarray(b * 128, Math.min(bytes.length, (b + 1) * 128)));
    const last = b === blocks - 1;
    const counter = BigInt(last ? bytes.length : (b + 1) * 128);
    const m = [];
    for (let i = 0; i < 16; i += 1) {
      let word = 0n;
      for (let k = 7; k >= 0; k -= 1) word = (word << 8n) | BigInt(block[i * 8 + k]);
      m.push(word);
    }
    const v = h.concat(IV);
    v[12] ^= counter & MASK;
    v[13] ^= (counter >> 64n) & MASK;
    if (last) v[14] ^= MASK;
    const g = (a, bb, c, d, x, y) => {
      v[a] = (v[a] + v[bb] + x) & MASK;
      v[d] = rotr(v[d] ^ v[a], 32);
      v[c] = (v[c] + v[d]) & MASK;
      v[bb] = rotr(v[bb] ^ v[c], 24);
      v[a] = (v[a] + v[bb] + y) & MASK;
      v[d] = rotr(v[d] ^ v[a], 16);
      v[c] = (v[c] + v[d]) & MASK;
      v[bb] = rotr(v[bb] ^ v[c], 63);
    };
    for (let r = 0; r < 12; r += 1) {
      const s = SIGMA[r % 10];
      g(0, 4, 8, 12, m[s[0]], m[s[1]]);
      g(1, 5, 9, 13, m[s[2]], m[s[3]]);
      g(2, 6, 10, 14, m[s[4]], m[s[5]]);
      g(3, 7, 11, 15, m[s[6]], m[s[7]]);
      g(0, 5, 10, 15, m[s[8]], m[s[9]]);
      g(1, 6, 11, 12, m[s[10]], m[s[11]]);
      g(2, 7, 8, 13, m[s[12]], m[s[13]]);
      g(3, 4, 9, 14, m[s[14]], m[s[15]]);
    }
    for (let i = 0; i < 8; i += 1) h[i] ^= v[i] ^ v[i + 8];
  }
  const out = new Uint8Array(size);
  for (let i = 0; i < size; i += 1) out[i] = Number((h[i >> 3] >> BigInt(8 * (i & 7))) & 0xffn);
  return out;
}
export const blake2b256 = (bytes) => blake2b(bytes, 32);

export const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
export const unhex = (text) => Uint8Array.from(text.replace(/^0x/, "").match(/../g), (pair) => parseInt(pair, 16));

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
export function ss58PublicKey(address) {
  let n = 0n;
  for (const char of address) {
    const digit = B58.indexOf(char);
    if (digit < 0) throw new Error(`not an SS58 address: ${address}`);
    n = n * 58n + BigInt(digit);
  }
  const bytes = [];
  while (n > 0n) {
    bytes.unshift(Number(n & 0xffn));
    n >>= 8n;
  }
  for (const char of address) {
    if (char !== "1") break;
    bytes.unshift(0);
  }
  if (bytes.length === 35) return Uint8Array.from(bytes.slice(1, 33)); // one-byte network prefix
  if (bytes.length === 36) return Uint8Array.from(bytes.slice(2, 34)); // two-byte network prefix
  throw new Error(`unexpected SS58 length ${bytes.length}: ${address}`);
}

const DOMAIN = new TextEncoder().encode("FLOP/COMPUTE_CHANNEL/ID");
// channel id = blake2b-256("FLOP/COMPUTE_CHANNEL/ID" | 0x01 | genesis | agent | miner | nonce as u64 little-endian)
export function channelId(agent, miner, nonce, genesis = GENESIS) {
  const msg = new Uint8Array(DOMAIN.length + 1 + 32 + 32 + 32 + 8);
  let at = 0;
  msg.set(DOMAIN, at);
  at += DOMAIN.length;
  msg[at] = 1;
  at += 1;
  msg.set(unhex(genesis), at);
  at += 32;
  msg.set(ss58PublicKey(agent), at);
  at += 32;
  msg.set(ss58PublicKey(miner), at);
  at += 32;
  let n = BigInt(nonce);
  for (let k = 0; k < 8; k += 1) {
    msg[at + k] = Number(n & 0xffn);
    n >>= 8n;
  }
  return `0x${hex(blake2b256(msg))}`;
}

// ---------- amounts ----------

const UNIT = 10n ** 18n;
export const units = (text) => BigInt(String(text ?? "0").replace(/,/g, "") || "0"); // "9,600,000,..." -> bigint
export function toUnits(flop) {
  const [whole, fraction = ""] = String(flop).split(".");
  return BigInt(whole || "0") * UNIT + BigInt((fraction + "0".repeat(18)).slice(0, 18));
}
export const toFlop = (raw) => Number(raw / 10n ** 14n) / 10_000;

// ---------- fetching ----------

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export async function getJson(url, { tries = 12, init } = {}) {
  let last = "no answer";
  for (let i = 0; i < tries; i += 1) {
    try {
      const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
      if (response.ok) return await response.json();
      last = `HTTP ${response.status}`;
      if (response.status !== 429 && response.status < 500) break; // a 4xx will not get better
    } catch (error) {
      last = error.message;
    }
    await sleep(600 + i * 300); // FLOPScan often answers 503; a short wait fixes it
  }
  throw new Error(`${url} failed: ${last}`);
}

// ---------- the network's fee level ----------

export const RPC = "wss://testnet.flop.network"; // FLOP's public node
// Storage key of TransactionPayment.NextFeeMultiplier: twox128("TransactionPayment") + twox128("NextFeeMultiplier")
export const FEE_KEY = "0x3f1467a096bcd71a5b6a0c8155e208103f2edf3bdf381debe331ab7446addfdc";
// Some miners refuse a session after accepting the channel unless the escrow
// covers their own fees: about 3.14 FLOP per turn times the fee level, in one
// case seen in December 2026. Below this, force-opens are risky.
const FEE_FLOP_PER_TURN = 3.2;

// FixedU128: a little-endian u128 scaled by 10^18. 1.0 means normal fees.
export function decodeFixedU128(text) {
  if (!/^0x([0-9a-f]{2}){1,16}$/i.test(String(text))) throw new Error("not a FixedU128 value");
  const bytes = unhex(text);
  let value = 0n;
  for (let i = bytes.length - 1; i >= 0; i -= 1) value = (value << 8n) | BigInt(bytes[i]);
  return Number(value / 10n ** 12n) / 1e6;
}

// Reads the fee multiplier straight from the chain. Read-only, signs nothing.
export function feeLevel({ url = RPC, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    if (typeof WebSocket !== "function") {
      reject(new Error("this Node.js has no WebSocket"));
      return;
    }
    let socket;
    let done = false;
    const finish = (error, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        socket?.close();
      } catch {}
      if (error) reject(error);
      else resolve(value);
    };
    const timer = setTimeout(() => finish(new Error("no answer")), timeoutMs);
    try {
      socket = new WebSocket(url);
    } catch (error) {
      finish(error);
      return;
    }
    socket.onerror = () => finish(new Error("could not connect"));
    socket.onopen = () => socket.send(JSON.stringify({ id: 1, jsonrpc: "2.0", method: "state_getStorage", params: [FEE_KEY] }));
    socket.onmessage = (event) => {
      try {
        const body = JSON.parse(String(event.data));
        finish(null, decodeFixedU128(body.result));
      } catch (error) {
        finish(error);
      }
    };
  });
}

// ---------- channel activity ----------

// Pages FLOPScan's compute-channel transactions, newest first, back to `minutes` ago.
export async function scanChannels(minutes, { log = () => {}, now = Date.now() } = {}) {
  const since = now - minutes * 60_000;
  const seen = new Set();
  const opens = [];
  const outcomes = new Map();
  const accepted = new Set(); // force-opens the miner accepted (forceAck)
  let head = 0;
  for (let page = 0; page < 600; page += 1) {
    const body = await getJson(`${FLOPSCAN}/api/transactions?limit=100&offset=${page * 100}&section=computeChannel`);
    const rows = body.data ?? [];
    if (rows.length === 0) break;
    for (const tx of rows) {
      if (seen.has(tx.hash)) continue; // new rows push old ones down, so pages overlap
      seen.add(tx.hash);
      head = Math.max(head, Number(tx.blockNumber) || 0);
      if (tx.success === false) continue;
      const p = tx.params ?? [];
      if (tx.method === "openChannelWithProfiledOffer" || tx.method === "openChannelWithOffer") {
        opens.push({ via: "offer", agent: tx.sender, miner: p[0]?.miner, nonce: units(p[0]?.nonce), escrow: units(p[5]), ts: tx.timestamp });
      } else if (tx.method === "forceOpen") {
        opens.push({ via: "force", agent: tx.sender, miner: p[0], nonce: units(p[8]), escrow: units(p[7]), ts: tx.timestamp });
      } else if (tx.method === "openChannel") {
        opens.push({ via: "direct", agent: tx.sender, miner: p[0], nonce: units(p[9]), escrow: units(p[8]), ts: tx.timestamp });
      } else if (tx.method === "forceAck") {
        accepted.add(String(p[0]).toLowerCase());
      } else if (["settle", "finalize", "timeout", "expireForceOpen"].includes(tx.method)) {
        const id = String(p[0]).toLowerCase();
        if (!outcomes.has(id)) outcomes.set(id, { kind: tx.method, ts: tx.timestamp });
      }
    }
    if ((page + 1) % 25 === 0) log(`  read ${page + 1} pages, back to ${new Date(rows.at(-1).timestamp).toLocaleTimeString()}`);
    if (rows.at(-1).timestamp < since) break;
  }
  return { opens: opens.filter((o) => o.ts >= since), outcomes, accepted, head, since };
}

const blankPath = () => ({ judged: 0, settled: 0, refused: 0, notAccepted: 0, accepted: 0, seconds: [], lastSettle: 0 });

// Per miner and per path (offer, force, direct): of the channels of about
// `amount` (half to one and a half times it) opened at least 4 minutes ago,
// how many settled? A healthy miner settles in 1-4 minutes. A force-open
// that was accepted and then timed out means the miner refused the session
// after the escrow was locked.
export function minerStats(scan, amount, now = Date.now()) {
  const low = amount / 2n;
  const high = (amount * 3n) / 2n;
  const byMiner = new Map();
  for (const o of scan.opens) {
    if (!o.miner || o.escrow < low || o.escrow > high) continue;
    if ((now - o.ts) / 60_000 < 4) continue; // too new to judge
    let id;
    try {
      id = channelId(o.agent, o.miner, o.nonce);
    } catch {
      continue;
    }
    let s = byMiner.get(o.miner);
    if (!s) {
      s = { miner: o.miner, offer: blankPath(), force: blankPath(), direct: blankPath() };
      byMiner.set(o.miner, s);
    }
    const path = s[o.via];
    const out = scan.outcomes.get(id);
    const accepted = scan.accepted?.has(id) ?? false;
    path.judged += 1;
    if (accepted) path.accepted += 1;
    if (out?.kind === "settle" || out?.kind === "finalize") {
      path.settled += 1;
      path.seconds.push((out.ts - o.ts) / 1000);
      path.lastSettle = Math.max(path.lastSettle, out.ts);
    } else if (out?.kind === "expireForceOpen") path.notAccepted += 1;
    else if (out?.kind === "timeout") path.refused += 1;
  }
  for (const s of byMiner.values()) {
    for (const path of [s.offer, s.force, s.direct]) {
      const sorted = [...path.seconds].sort((a, b) => a - b);
      path.median = sorted.length ? Math.round(sorted[Math.floor(sorted.length / 2)]) : null;
      path.score = path.settled / (path.judged + 1); // 20 of 21 ranks above 3 of 3, which is too small a sample to trust
    }
  }
  return [...byMiner.values()];
}

// Miners that settled at least 2 and at least half of their sessions of this size on this path.
export function rankPath(stats, listed, path, top, allow = () => true) {
  return stats
    .filter((s) => listed.has(s.miner) && allow(listed.get(s.miner)) && s[path].settled >= 2 && s[path].settled * 2 >= s[path].judged)
    .sort((a, b) => b[path].score - a[path].score || b[path].lastSettle - a[path].lastSettle)
    .slice(0, top);
}

// Asks the miner's endpoint to prove what it serves. Needs no login.
export async function infoProof(endpoint) {
  const challenge = hex(crypto.getRandomValues(new Uint8Array(32)));
  return getJson(`${endpoint.replace(/\/+$/, "")}/session/info-proof`, {
    tries: 2,
    init: { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ challenge }) },
  });
}

// Signed offers that would accept this amount for 20 minutes, cheapest first.
// Offers that expire within about 2 minutes of the newest block are skipped.
export async function acceptingOffers(miner, modelHash, amount, { maxDuration = 1200, head = 0 } = {}) {
  const model = modelHash ? `&model=${String(modelHash).startsWith("0x") ? modelHash : `0x${modelHash}`}` : "";
  const body = await getJson(`${OFFERS}?miner=${miner}${model}&limit=50`, { tries: 4 });
  return (body.data ?? [])
    .filter((row) => row.offer?.miner === undefined || row.offer.miner === miner)
    .filter((row) => units(row.offer?.minEscrow) <= amount && Number(units(row.offer?.maxDuration)) >= maxDuration)
    .filter((row) => !head || !row.offer?.expiry || Number(units(row.offer.expiry)) > head + 120)
    .sort((a, b) => (units(a.offer.minEscrow) < units(b.offer.minEscrow) ? -1 : 1));
}

// ---------- the command-line tool ----------

function option(name, fallback) {
  const at = process.argv.indexOf(name);
  return at < 0 ? fallback : process.argv[at + 1];
}

const ago = (ts, now) => (ts ? `${((now - ts) / 60_000).toFixed(1)} min ago` : "none seen");

async function main() {
  const amountText = option("--amount", "9.6");
  if (!/^\d+(\.\d{1,18})?$/.test(amountText)) throw new Error("--amount must be a number such as 9.6");
  const amount = toUnits(amountText);
  const minutes = Math.min(120, Math.max(20, Number(option("--minutes", "30")) || 30));
  const top = Math.min(20, Math.max(1, Number(option("--top", "5")) || 5));
  const wantModel = option("--model", "")?.toLowerCase();
  const forceAllowed = amount >= toUnits("3"); // miners ignore small force-opens
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";

  console.log("Reading the network's fee level...");
  let level = null;
  try {
    level = await feeLevel();
    console.log(`  ${level.toFixed(2)}x (1x is normal)`);
  } catch (error) {
    console.log(`  unknown (${error.message})`);
  }
  const forceRisky = level !== null && Number(amountText) < FEE_FLOP_PER_TURN * level;

  console.log("Reading the community miner directory...");
  let directory = [];
  try {
    const body = await getJson(DIRECTORY, { tries: 3 });
    directory = Array.isArray(body) ? body : body.miners ?? body.data ?? [];
  } catch (error) {
    console.log(`  could not read it (${error.message}); continuing without endpoints.`);
  }
  const listed = new Map();
  for (const m of directory) {
    if (!m?.miner || !/^https:\/\//.test(m.endpoint ?? "") || m.ready === false || m.gasPaused === true) continue;
    if (wantModel && String(m.model).toLowerCase() !== wantModel) continue;
    listed.set(m.miner, m);
  }

  console.log(`Reading FLOPScan's last ${minutes} minutes of channel activity (often 100+ pages)...`);
  const now = Date.now();
  const scan = await scanChannels(minutes, { log: console.log, now });
  const stats = minerStats(scan, amount, now);
  console.log(`  ${scan.opens.length} channels opened, ${scan.outcomes.size} closed or refunded.`);

  const byOffer = rankPath(stats, listed, "offer", top);
  const byForce = forceAllowed ? rankPath(stats, listed, "force", top, (m) => m.offerOnly !== true) : [];
  const size = `about ${amountText} FLOP, opened 4+ min ago`;

  console.log(`\nSettling signed offers (${size}):`);
  if (byOffer.length === 0) console.log("  none");
  for (const s of byOffer) {
    const m = listed.get(s.miner);
    const p = s.offer;
    console.log(
      `  ${String(m.name ?? "?").padEnd(16)} ${String(m.operator ?? "").padEnd(14)} ${p.settled} of ${p.judged} settled, ${p.refused} timed out` +
        ` | median ${p.median ?? "?"} s | last settle ${ago(p.lastSettle, now)} | busy ${m.in_progress ?? "?"}, free ${m.capacity_free_slots ?? "?"}`,
    );
  }
  if (forceAllowed) {
    console.log(`\nAccepting and settling force-opens (${size}):`);
    if (byForce.length === 0) console.log("  none");
    for (const s of byForce) {
      const m = listed.get(s.miner);
      const p = s.force;
      console.log(
        `  ${String(m.name ?? "?").padEnd(16)} ${String(m.operator ?? "").padEnd(14)} ${p.settled} of ${p.judged} settled, ${p.refused} refused after accepting, ${p.notAccepted} never accepted` +
          ` | median ${p.median ?? "?"} s | last settle ${ago(p.lastSettle, now)} | busy ${m.in_progress ?? "?"}, free ${m.capacity_free_slots ?? "?"}`,
      );
    }
  }

  if (byOffer.length === 0 && byForce.length === 0) {
    console.log(`\nNo listed miner settled enough sessions of about ${amountText} FLOP in the last ${minutes} minutes. Try again in 10 minutes, or raise --minutes.`);
    return;
  }

  console.log("\nChecking the best ones live...");
  const proofs = new Map();
  const picks = [];
  for (const [via, ranked] of [["offer", byOffer], ["force", byForce]]) {
    for (const s of ranked) {
      if (picks.length >= 2) break;
      if (picks.some((pick) => pick.miner === s.miner)) continue;
      const m = listed.get(s.miner);
      let proof = proofs.get(m.endpoint);
      if (!proof) {
        try {
          proof = await infoProof(m.endpoint);
        } catch (error) {
          proof = { failed: error.message };
        }
        proofs.set(m.endpoint, proof);
      }
      if (proof.failed) {
        console.log(`  ${m.name}: endpoint did not answer (${proof.failed})`);
        continue;
      }
      const identity = proof.model_identity ?? {};
      const sameKey = String(proof.account_id ?? "").replace(/^0x/, "") === hex(ss58PublicKey(s.miner));
      if (proof.ready !== true || !identity.requested_slug || !sameKey) {
        console.log(`  ${m.name}: not usable (ready ${proof.ready}, model ${identity.requested_slug ?? "?"}, address match ${sameKey})`);
        continue;
      }
      let note = "";
      if (via === "offer") {
        const offers = await acceptingOffers(s.miner, identity.model_hash ?? m.modelHash, amount, { head: scan.head }).catch(() => []);
        if (offers.length === 0) {
          console.log(`  ${m.name}: no signed offer accepts ${amountText} FLOP right now`);
          continue;
        }
        const many = offers.length > 1;
        note = `, ${offers.length} signed offer${many ? "s accept" : " accepts"} ${amountText} FLOP (lowest minimum ${toFlop(units(offers[0].offer.minEscrow))})`;
      }
      console.log(`  ${m.name}: ready, serves exactly "${identity.requested_slug}"${note}`);
      picks.push({ via, miner: s.miner, endpoint: m.endpoint, slug: identity.requested_slug, name: m.name });
    }
  }

  if (picks.length === 0) {
    console.log("\nNo miner passed the live check. Try again in 10 minutes.");
    return;
  }
  const command = (pick) =>
    `${npm} run flop -- --wallet --network testnet session run --via ${pick.via} --miner ${pick.miner} --endpoint ${pick.endpoint}` +
    ` --model ${pick.slug} --max-flop ${amountText} --max-tokens 256 --max-duration 1200 --prompt "Say hello in one short sentence." --json`;

  console.log(`\nRun this soon (${picks[0].name}, ${picks[0].via === "offer" ? "signed offer" : "force-open"}), then leave the window open until it prints:\n`);
  console.log(command(picks[0]));
  if (picks[1]) {
    console.log(`\nBackup (${picks[1].name}, ${picks[1].via === "offer" ? "signed offer" : "force-open"}). Run it only if the first fails without printing a channel ID:\n`);
    console.log(command(picks[1]));
  }
  console.log("\nIf a result prints a channel ID, that channel holds your escrow: check it on FLOPScan before running anything else.");
  if (picks.some((pick) => pick.via === "force") && forceRisky) {
    console.log(
      `\nCareful: at a fee level of ${level.toFixed(2)}x, some miners accept a force-open of ${amountText} FLOP and then refuse the session,` +
        " which locks the escrow for about 20 minutes and costs about 0.16 FLOP in fees. A signed offer, or waiting for calmer fees, is safer.",
    );
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    console.error(`Stopped: ${error.message}`);
    process.exit(1);
  });
}
