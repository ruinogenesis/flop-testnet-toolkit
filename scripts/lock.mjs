// What the all-day command shares with the scripts it starts: the lock that
// lets only one of them run at a time, and the result an auto-session leaves
// for it.
//
// The lock. npm run allday, npm run auto (but not a dry run) and npm run
// faucet:claim each take it before they start, so that none of them runs
// beside another: two at once could spend the same balance, or claim twice.
// It is the file run.lock in the project folder, made only if it isn't there
// yet. It holds the process ID, the command, when it started and a random
// value. The all-day command gives that value to the runs it starts, in
// TOOLKIT_LOCK_ID, and they are let through. A lock whose process is no longer
// running is replaced. The lock is removed when the command that took it ends.
//
// The result. A run started by the all-day command writes auto-result.json in
// the project folder as it ends: whether the balance can still cover a
// session at the typical fee level of the last 3 hours, or at --max-level
// where that is lower (see spentOut in auto.mjs), as a plain true or false,
// and when it stopped (exit 3), why and whether FLOP may be locked (see
// resultOf in auto.mjs). The all-day command claims from the faucet only when
// it says the balance is spent, and goes on after an exit 3 only when it says
// nothing is locked.
//
// A claim started by the all-day command leaves its result as well, in
// claim-result.json: where the faucet's rate limit ended it, the time before
// which it would not have asked again, whether the claim may still be in the
// faucet's queue, and the counts its pauses had reached (see claim in
// claim-faucet.mjs). The all-day command claims again after a claim that ended
// without a payment only when such a stop left nothing in the queue, and no
// sooner than that time; the claim it then starts reads the same file and goes
// on at that pace.

import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { clean } from "./scout.mjs";

const projectFile = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
export const LOCK_FILE = projectFile("run.lock");
export const RESULT_FILE = projectFile("auto-result.json");
export const CLAIM_FILE = projectFile("claim-result.json");
export const LOCK_ENV = "TOOLKIT_LOCK_ID";

// Whether a process with this ID is running. EPERM: it is, under another user.
export function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === "EPERM";
  }
}

// What a lock file holds: null if there is none, {} if it can't be read.
function readLock(file) {
  try {
    const held = JSON.parse(readFileSync(file, "utf8"));
    return held && typeof held === "object" && !Array.isArray(held) ? held : {};
  } catch (error) {
    return error?.code === "ENOENT" ? null : {};
  }
}
const pidOf = (held) => (Number.isInteger(held?.pid) && held.pid > 0 ? held.pid : null);
const whoHolds = (held) => {
  const started = Number(held?.started);
  const when = Number.isFinite(started) && started > 0 ? `, started ${new Date(started).toLocaleString("en-GB", { hour12: false })}` : "";
  return `npm run ${clean(held?.command, 20) || "?"}${when}, process ${pidOf(held) ?? "?"}`;
};
export const heldMessage = (held, file = LOCK_FILE) =>
  `Another command of this toolkit is running (${whoHolds(held)}). Only one may run at a time, so this one does not start. Nothing was spent.\n` +
  `If you are sure nothing else is running, delete this file and start again: ${file}`;

// Takes the lock for `command`. Resolves to { id, child, release } when this
// may run: `child` when the all-day command started it and holds the lock
// already. Or to { held, message } when another command holds it.
export function takeLock(command, { file = LOCK_FILE, env = process.env, alive = isAlive, log = () => {}, now = Date.now, pid = process.pid } = {}) {
  const pass = String(env[LOCK_ENV] ?? "");
  const before = readLock(file);
  if (pass && before?.id === pass && pidOf(before) && alive(pidOf(before))) return { id: pass, child: true, release: () => {} };
  const id = randomBytes(16).toString("hex");
  for (let tries = 0; tries < 3; tries += 1) {
    try {
      const fd = openSync(file, "wx");
      try {
        writeSync(fd, JSON.stringify({ pid, command, started: now(), id }));
      } finally {
        closeSync(fd);
      }
      // Removed only while it is still this one's.
      const release = () => {
        try {
          if (readLock(file)?.id === id) unlinkSync(file);
        } catch {}
      };
      return { id, child: false, release };
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }
    const held = readLock(file);
    if (held === null) continue; // gone in the meantime
    const other = pidOf(held);
    if (!other || alive(other)) return { held, message: heldMessage(held, file) };
    // Left by a process that has ended. Removed only if it is still that one.
    if (readLock(file)?.id !== held.id) continue;
    try {
      unlinkSync(file);
    } catch {}
    log(`Replaced a lock left by ${whoHolds(held)}, which is no longer running.`);
  }
  const held = readLock(file) ?? {};
  return { held, message: heldMessage(held, file) };
}

// A run started by the all-day command leaves its result. Written whole or not at all.
export function writeResult(result, file = RESULT_FILE) {
  const part = `${file}.${randomBytes(4).toString("hex")}.part`;
  try {
    writeFileSync(part, JSON.stringify(result));
    renameSync(part, file);
  } catch {
    try {
      unlinkSync(part);
    } catch {}
  }
}

// The result of the run the all-day command started with lock value `id` at
// time `since`, or null if that run left none. `spent` is true only when the
// run said so, and `locked` false only when it said so.
export function readResult(id, since, file = RESULT_FILE) {
  let body;
  try {
    body = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || body.id !== id || !(Number(body.at) >= since)) return null;
  return {
    spent: body.spent === true,
    settled: Number.isInteger(body.settled) && body.settled > 0 ? body.settled : 0,
    status: clean(body.status, 20),
    reason: clean(body.reason, 20) || null,
    locked: body.locked !== false,
  };
}

// The result of a claim the all-day command started with lock value `id`, at
// time `since` or later, or null if there is none. `retryAt` is a time only
// where the faucet's rate limit ended the claim, and `mayBePaid` false only
// when the claim said so.
export function readClaimResult(id, since, file = CLAIM_FILE) {
  let body;
  try {
    body = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
  if (!body || typeof body !== "object" || body.id !== id || !(Number(body.at) >= since)) return null;
  const count = (n) => (Number.isInteger(n) && n > 0 ? Math.min(n, 1000) : 0);
  const retryAt = typeof body.retryAt === "number" && Number.isFinite(body.retryAt) && body.retryAt > 0 ? body.retryAt : null;
  return { retryAt, mayBePaid: body.mayBePaid !== false, bare: count(body.bare), limits: count(body.limits) };
}

export function clearResult(file = RESULT_FILE) {
  try {
    unlinkSync(file);
  } catch {}
}
