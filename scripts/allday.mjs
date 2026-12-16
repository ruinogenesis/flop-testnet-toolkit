// Runs sessions all day, and claims from the faucet only when the balance is
// spent. It starts an auto-session run (npm run auto) and waits for it to end.
// The run judges the balance at the typical fee level of the last 3 hours,
// or at --max-level where that is lower, after its plan and every 5 minutes
// while it waits, and ends once it is spent. When the run says the balance
// can't cover another session, it claims from the faucet once (npm run
// faucet:claim), never more than 3 times in any 24 hours, and starts the next
// run. Otherwise the next run starts after a pause of 1 to 5 minutes, drawn
// at random. So it goes on until its time is up.
// After a claim is paid, no other claim starts until a run has settled a
// session: a run that says the balance is still spent before that stops it.
// A claim that ends without a payment stops it too, but for one that the
// faucet's rate limit ended with nothing paid and no claim in the faucet's
// queue: then it claims again, still within the 3 claims in any 24 hours, no
// sooner than that claim would have asked again, and the new claim goes on at
// the pace the last one had reached (see claim-faucet.mjs and lock.mjs).
//
// A run that stops with exit 3 stops it too, unless the run says it stopped
// on attempts that sent nothing, opens the chain refused for a full miner, or
// sessions that failed with their escrow back, and that nothing is locked.
// Then no claim follows, since that says nothing of the balance, and the next
// run starts after a pause of 5 to 15 minutes, drawn at random. Three such
// runs in a row stop it.
//
// It is plain code. It never reads your password and never signs anything:
// the two commands it starts do that through the launcher, as when you type
// them. It runs one of them at a time, waits for each to end by itself, and
// never stops one. Besides them it reads your balance from FLOP's public node
// for the plan, and FLOPScan once, at the start, to count this wallet's grants
// from the faucet.
//
//   npm run allday                       run for 24 hours
//   npm run allday -- --hours 48         for longer (1 to 72); each run gets the time left, at most 24 hours
//   npm run allday -- --share-folder path/to/a-folder
//                                        copy auto.log and claim.log into that folder after each step,
//                                        and read settings.json there (see below)
//
//   options each run gets, with the same limits as in npm run auto:
//     --sessions --max-flop --min-flop --max-level --open-at --spend
//     --prompt-file --document --model --prefer
//   --yes     skip the question at the start
//   --plain   no colours and no panel at the bottom of the window, for this
//             command and the runs and claims it starts (see display.mjs)
//
// settings.json in the share folder is read before each run and each claim,
// as data and nothing else: a plain file of at most 4 KB, holding one JSON
// object. It can only make the runs more cautious. What it may hold:
//   sessions  a whole number from 1 to 40   the lower of this and --sessions is used
//   maxFlop   a number from 0.05 to 1000    the lower of this and --max-flop
//   openAt    a number from 30 to 50        the lower of this and --open-at
//   pause     true or false                 true: no run or claim starts; it looks again every few minutes
// A value of the wrong kind or outside its limits is left out, with a line in
// the log. Anything else in the file is ignored.
//
// Ctrl+C: nothing new starts. A run or a claim that is going is left to end by
// itself (an auto-session doesn't stop during a session), and then it stops.

import { spawn } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import { appendFileSync, closeSync, constants, copyFileSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { CLI_CEILING, NOTHING_LOCKED, OPEN_AT, installProblem, localDay, plainText } from "./auto.mjs";
import { balanceOf } from "./claim-faucet.mjs";
import { ALLDAY_ENV, alldayPanel, startDisplay } from "./display.mjs";
import { LOCK_ENV, clearResult, readClaimResult, readResult, takeLock } from "./lock.mjs";
import { FLOPSCAN, SS58, clean, getJson } from "./scout.mjs";

const MINUTE = 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const CLAIMS_A_DAY = 3; // the most claims in any 24 hours
export const FAUCET_FROM = "5CcDr5"; // how the address the faucet's grants come from begins
const QUICK_MS = 2 * MINUTE; // a run that ends sooner, with nothing settled, is a quick one
const QUICK_RUNS = 3; // quick runs in a row that stop it
const PAUSE_MS = [MINUTE, 5 * MINUTE]; // between runs, drawn at random
const AFTER_STOP_MS = [5 * MINUTE, 15 * MINUTE]; // after a run that stopped with nothing locked, drawn at random
const STOPPED_RUNS = 3; // such runs in a row that stop it
// What each of those stops was, in words.
const STOPPED_ON = { attempts: "attempts that sent nothing", refused: "opens the chain refused for a full miner", failures: "sessions that failed with their escrow back" };
const SLOT_MS = [MINUTE, 10 * MINUTE]; // after a claim slot opens, before the claim, drawn at random
const LOOK_MS = [3 * MINUTE, 6 * MINUTE]; // between looks at settings.json while it says pause, drawn at random
const CLAIM_LEAST_MS = 10 * MINUTE; // with less time left, no claim starts
const SETTINGS_MOST = 4096; // bytes
// What a run uses when these are not set, as in auto.mjs.
const DEFAULTS = { sessions: 20, maxFlop: 1000, openAt: OPEN_AT };

// ---------- the options ----------

const VALUED = ["--hours", "--share-folder", "--sessions", "--max-flop", "--min-flop", "--max-level", "--open-at", "--spend", "--prompt-file", "--document", "--model", "--prefer"];

// The command line, checked against the same limits as in auto.mjs, so that a
// bad value stops it now and not in a run hours later. Throws with what is wrong.
export function optionsFrom(argv) {
  const given = new Map();
  let yes = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = String(argv[i]);
    if (arg === "--yes") {
      yes = true;
      continue;
    }
    if (arg === "--plain") continue; // read by the display (see display.mjs) and passed on to the runs and claims
    if (!VALUED.includes(arg)) throw new Error(`${clean(arg, 40) || "An empty word"} is not an option of npm run allday. Its options are ${VALUED.join(" ")}, --yes and --plain.`);
    if (given.has(arg)) throw new Error(`${arg} is given twice.`);
    const value = argv[i + 1];
    if (value === undefined || String(value).startsWith("--")) throw new Error(`${arg} needs a value.`);
    given.set(arg, String(value));
    i += 1;
  }
  const number = (name, fallback, min, max, whole = false) => {
    if (!given.has(name)) return fallback;
    const text = given.get(name).trim();
    const value = text ? Number(text) : NaN;
    if (!Number.isFinite(value) || value < min || value > max || (whole && !Number.isInteger(value))) throw new Error(`${name} must be ${whole ? "a whole number" : "a number"} from ${min} to ${max}.`);
    return value;
  };
  const run = {
    sessions: number("--sessions", DEFAULTS.sessions, 1, 40, true),
    maxFlop: number("--max-flop", DEFAULTS.maxFlop, 0.05, 1000),
    minFlop: number("--min-flop", undefined, 0.05, 1000),
    maxLevel: number("--max-level", undefined, 1, 5000),
    openAt: number("--open-at", DEFAULTS.openAt, OPEN_AT, CLI_CEILING),
    document: number("--document", undefined, 0, 9000),
  };
  if (run.minFlop !== undefined && run.minFlop > run.maxFlop) throw new Error("--min-flop can't be more than --max-flop.");
  if (given.has("--spend")) {
    run.spend = given.get("--spend").toLowerCase();
    if (run.spend !== "all" && run.spend !== "least") throw new Error("--spend must be all (spread the balance over the run's sessions) or least (lock only each miner's minimum).");
  }
  if (given.has("--model")) {
    run.model = given.get("--model").toLowerCase();
    if (!/^[\w.\-/:]{1,80}$/.test(run.model)) throw new Error("--model must be a model name such as qwen/qwen3-8b.");
  }
  if (given.has("--prefer")) {
    run.prefer = given.get("--prefer").split(",").map((s) => s.trim()).filter(Boolean);
    if (run.prefer.length === 0 || run.prefer.some((p) => !SS58.test(p))) throw new Error("--prefer takes miner addresses separated by commas.");
  }
  if (given.has("--prompt-file")) run.promptFile = given.get("--prompt-file");
  return { hours: number("--hours", 24, 1, 72), yes, shareFolder: given.get("--share-folder"), run };
}

// The values in effect: the lower of the command line's and settings.json's.
export function inEffect(run, file = {}) {
  const lower = (mine, theirs) => (theirs === undefined ? mine : Math.min(mine, theirs));
  return { sessions: lower(run.sessions, file.sessions), maxFlop: lower(run.maxFlop, file.maxFlop), openAt: lower(run.openAt, file.openAt), pause: file.pause === true };
}

// What a run is started with. Only checked values go in.
export function autoArgs(run, use, hours) {
  const args = ["--yes", "--hours", String(hours), "--sessions", String(use.sessions), "--max-flop", String(use.maxFlop), "--open-at", String(use.openAt)];
  if (run.minFlop !== undefined) args.push("--min-flop", String(run.minFlop));
  if (run.maxLevel !== undefined) args.push("--max-level", String(run.maxLevel));
  if (run.spend !== undefined) args.push("--spend", run.spend);
  if (run.promptFile !== undefined) args.push("--prompt-file", run.promptFile);
  if (run.document !== undefined) args.push("--document", String(run.document));
  if (run.model !== undefined) args.push("--model", run.model);
  if (run.prefer !== undefined) args.push("--prefer", run.prefer.join(","));
  return args;
}
// The same for the log, without the path of your prompt file.
const shown = (args) => args.map((arg, i) => (args[i - 1] === "--prompt-file" ? "(your file)" : arg)).join(" ");

// ---------- counting claims ----------

const SENDER_KEYS = ["sender", "from", "signer", "fromAddress", "from_address"];
const TIME_KEYS = ["timestamp", "time", "blockTimestamp", "block_timestamp", "blockTime", "createdAt", "created_at"];
const addressIn = (value) => {
  const text = typeof value === "string" ? value : typeof value?.address === "string" ? value.address : typeof value?.id === "string" ? value.id : null;
  return text !== null && SS58.test(text) ? text : null;
};
// A time in milliseconds. A number too small for that is taken as seconds.
const msIn = (value) => {
  const n = typeof value === "number" ? value : typeof value !== "string" ? NaN : /^\d+$/.test(value.trim()) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e11 ? n * 1000 : n;
};
const firstOf = (row, keys, read) => {
  if (!row || typeof row !== "object") return null;
  for (const key of keys) {
    if (!Object.hasOwn(row, key)) continue;
    const value = read(row[key]);
    if (value !== null) return value;
  }
  return null;
};

// The faucet's grants in FLOPScan's list of this wallet's transactions: rows
// whose sender begins with FAUCET_FROM. FLOPScan's times are milliseconds, in
// UTC. Its rows have been seen, on 12 Dec: each with section, method, sender,
// params, success and timestamp, the time in milliseconds. What holds the rows
// was not noted, so the answer is read cautiously: a list, as it is or under
// data, transactions or items, each row with a sender and a time under one of
// the usual names. If a row lacks either, the answer is not recognised (null)
// and only this PC's record is counted. Any row from the faucet counts as a
// grant: counting one too many only delays a claim.
export function grantsFrom(body) {
  const rows = Array.isArray(body) ? body : [body?.data, body?.transactions, body?.items].find(Array.isArray);
  if (!rows) return null;
  const read = rows.map((row) => ({ sender: firstOf(row, SENDER_KEYS, addressIn), at: firstOf(row, TIME_KEYS, msIn) }));
  if (read.some((r) => r.sender === null || r.at === null)) return null;
  return { times: read.filter((r) => r.sender.startsWith(FAUCET_FROM)).map((r) => r.at), rows: rows.length, oldest: read.length ? Math.min(...read.map((r) => r.at)) : null };
}

export const recentCount = (times, now) => times.filter((t) => t > now - DAY).length;
// When the next claim may start: now with fewer than CLAIMS_A_DAY in the last
// 24 hours, else when the one that many claims back is 24 hours old.
export function nextSlot(times, now) {
  const recent = times.filter((t) => t > now - DAY).sort((a, b) => a - b);
  return recent.length < CLAIMS_A_DAY ? now : recent[recent.length - CLAIMS_A_DAY] + DAY;
}
// Of this PC's record and FLOPScan's grants, the one that counts more in the
// last 24 hours; with the same count, the one whose next slot is later.
export function claimsFrom(local, scan, now) {
  if (!scan) return { times: local, source: "this PC's record" };
  const mine = recentCount(local, now);
  const theirs = recentCount(scan.times, now);
  if (theirs > mine || (theirs === mine && nextSlot(scan.times, now) > nextSlot(local, now))) return { times: scan.times, source: "FLOPScan" };
  return { times: local, source: "this PC's record" };
}

// This PC's record of claims: the times claims were started, in a small file.
// A claim is recorded before it starts, whatever comes of it: counting one
// that didn't go through only delays the next.
export function claimStore(file) {
  return {
    load() {
      try {
        const body = JSON.parse(readFileSync(file, "utf8"));
        if (!Array.isArray(body?.claims)) return { times: [], broken: true };
        return { times: body.claims.filter((t) => typeof t === "number" && Number.isFinite(t) && t > 0), broken: false };
      } catch (error) {
        return { times: [], broken: error?.code !== "ENOENT" };
      }
    },
    // Written whole or not at all. Throws if it can't be written.
    save(times, now) {
      const part = `${file}.${randomBytes(4).toString("hex")}.part`;
      try {
        writeFileSync(part, JSON.stringify({ claims: times.filter((t) => t > now - 2 * DAY) }));
        renameSync(part, file);
      } catch (error) {
        try {
          unlinkSync(part);
        } catch {}
        throw error;
      }
    },
  };
}

// ---------- the share folder ----------

// Why a folder can't be the share folder, or null if it can.
export function shareFolderProblem(folder, project) {
  let real;
  try {
    real = realpathSync.native(folder);
    if (!statSync(real).isDirectory()) return "--share-folder must be a folder, not a file.";
  } catch {
    return "--share-folder must be a folder that exists.";
  }
  const home = realpathSync.native(project);
  const within = (outer, inner) => {
    const path = relative(outer, inner);
    return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
  };
  if (within(home, real)) return "--share-folder must be outside the project folder.";
  if (within(real, home)) return "--share-folder can't be a folder that the project folder is in.";
  return null;
}

const SETTINGS = [
  ["sessions", (v) => Number.isInteger(v) && v >= 1 && v <= 40, "a whole number from 1 to 40"],
  ["maxFlop", (v) => typeof v === "number" && Number.isFinite(v) && v >= 0.05 && v <= 1000, "a number from 0.05 to 1000"],
  ["openAt", (v) => typeof v === "number" && Number.isFinite(v) && v >= OPEN_AT && v <= CLI_CEILING, `a number from ${OPEN_AT} to ${CLI_CEILING}`],
  ["pause", (v) => typeof v === "boolean", "true or false"],
];
// The settings in a text, as data: JSON.parse and the checks above, nothing
// else. `minFlop` is --min-flop, if given: a maxFlop below it is left out.
export function settingsFrom(text, { minFlop } = {}) {
  let body;
  try {
    body = JSON.parse(String(text).replace(/^﻿/, ""));
  } catch {
    return { values: {}, problems: ["settings.json is not valid JSON, so no settings apply."] };
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return { values: {}, problems: ["settings.json does not hold one JSON object, so no settings apply."] };
  const values = {};
  const problems = [];
  for (const [key, fits, what] of SETTINGS) {
    if (!Object.hasOwn(body, key)) continue;
    if (!fits(body[key])) problems.push(`settings.json: ${key} is not ${what}, so it is left out.`);
    else if (key === "maxFlop" && minFlop !== undefined && body[key] < minFlop) problems.push("settings.json: maxFlop is below --min-flop, so it is left out.");
    else values[key] = body[key];
  }
  return { values, problems };
}

// settings.json in `folder`: a plain file, not a link, of at most 4 KB. None if there is no such file.
export function readSettings(folder, options) {
  const none = (problem) => ({ values: {}, problems: problem ? [problem] : [] });
  const file = join(folder, "settings.json");
  let fd;
  try {
    const info = lstatSync(file);
    if (info.isSymbolicLink() || !info.isFile()) return none("settings.json is not a plain file, so no settings apply.");
    if (info.size > SETTINGS_MOST) return none("settings.json is larger than 4 KB, so no settings apply.");
    fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    if (!fstatSync(fd).isFile()) return none("settings.json is not a plain file, so no settings apply.");
    const buffer = Buffer.alloc(SETTINGS_MOST + 1);
    let size = 0;
    for (let got = 1; got > 0 && size < buffer.length; size += got) got = readSync(fd, buffer, size, buffer.length - size, size);
    if (size > SETTINGS_MOST) return none("settings.json is larger than 4 KB, so no settings apply.");
    return settingsFrom(buffer.subarray(0, size).toString("utf8"), options);
  } catch (error) {
    return none(error?.code === "ENOENT" ? null : "settings.json could not be read, so no settings apply.");
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// Copies auto.log and claim.log into the share folder: each to a new file
// there first, then renamed over the old copy. A copy that fails is logged.
export function copyLogs(folder, log, from) {
  for (const name of ["auto.log", "claim.log"]) {
    const source = from(name);
    if (!existsSync(source)) continue;
    const part = join(folder, `.${name}.${randomBytes(4).toString("hex")}.part`);
    try {
      copyFileSync(source, part, constants.COPYFILE_EXCL);
      renameSync(part, join(folder, name));
    } catch (error) {
      try {
        unlinkSync(part);
      } catch {}
      log(`Could not copy ${name} into the share folder (${clean(error?.message, 160)}). It goes on.`);
    }
  }
}

// ---------- the day ----------

const clock = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour12: false });
const when = (ms) => `${localDay(ms)} ${clock(ms).slice(0, 5)}`;
const how = (ended) => (ended.signal ? `ended by ${ended.signal}` : ended.error ? `could not start: ${clean(ended.error, 120)}` : `exit ${ended.code}`);

// The all-day loop. `cfg`: { hours, run (the checked options), shareFolder }.
// `deps` are the real ones in main() and fakes in the tests: runAuto(args)
// and runClaim(args) start a command and resolve to { code, signal } when it
// has ended; readResult(since), clearResult(); readClaimResult(since), what a
// claim left (see lock.mjs), may be left out; readGrants() is the one read
// of FLOPScan; claims is a claimStore; readSettings(); copyLogs(); readBalance();
// confirm(); sleep(ms), which ends early once stop.requested is set by Ctrl+C;
// now(), log(line), choose(min, max) for a whole number from min to max - 1.
// show(facts), if given, tells the terminal display what is going on (facts()
// is called only then): it only reads, and nothing here depends on it.
// Resolves to the exit code.
export async function allday(cfg, deps) {
  const { now, sleep, log, choose, stop } = deps;
  const show = (facts) => {
    if (!deps.show) return;
    try {
      deps.show(facts());
    } catch {}
  };
  const end = now() + cfg.hours * HOUR;
  const copy = () => deps.copyLogs?.();
  const interrupted = () => {
    log("Stopped by Ctrl+C. No run or claim was started after it.");
    return 130;
  };
  const halt = (why) => {
    log(`Stopping: ${why}.`);
    return 1;
  };
  const over = (why) => {
    log(`Finished: ${why}.`);
    return 0;
  };

  // The claims of the last 24 hours, by this PC's record and by FLOPScan.
  const stored = deps.claims.load();
  if (stored.broken) log("This PC's record of claims could not be read, so it counts none.");
  let scan = null;
  try {
    scan = grantsFrom(await deps.readGrants());
    if (!scan) log("FLOPScan's list of this wallet's transactions came in a shape this script doesn't know, so only this PC's record of claims is counted.");
  } catch (error) {
    log(`FLOPScan could not be read (${clean(String(error?.message ?? "").split(" failed: ").at(-1), 80) || "no answer"}), so only this PC's record of claims is counted.`);
  }
  if (scan && scan.rows >= 40 && scan.oldest > now() - DAY) log(`FLOPScan's ${scan.rows} newest transactions of this wallet go back only to ${when(scan.oldest)}, so grants before that are not seen there.`);
  let { times: claims, source } = claimsFrom(stored.times, scan, now());

  const balance = deps.readBalance ? await deps.readBalance().catch(() => null) : null;
  const slot = nextSlot(claims, now());
  const plan = [
    "",
    `Runs          until ${when(end)} (${cfg.hours} h), one npm run auto after another`,
    `Each run      npm run auto -- ${shown(autoArgs(cfg.run, inEffect(cfg.run), "<the time left, at most 24>"))}`,
    ...(deps.readBalance ? [`Balance       ${balance === null ? "could not be read" : `${balance.toFixed(2)} FLOP`}`] : []),
    `Claims        ${recentCount(claims, now())} in the last 24 hours, counted by ${source} (FLOPScan: ${scan ? recentCount(scan.times, now()) : "not read"}; this PC's record: ${recentCount(stored.times, now())})`,
    `              It claims (npm run faucet:claim) only when a run says the balance can't cover another session, at most ${CLAIMS_A_DAY} times in any 24 hours`,
    `Next claim    ${slot <= now() ? "a slot is free now" : `the next slot opens at ${when(slot)}`}`,
    `Share folder  ${cfg.shareFolder ? `${clean(cfg.shareFolder, 200)}: auto.log and claim.log are copied there after each step. settings.json there can lower sessions, maxFlop and openAt, or pause` : "none"}`,
    `Stops         when the time is up; when a run stops with something to look at (exit 1, or exit 3 with FLOP locked or the outcome unclear) or a claim ends without a payment; after ${STOPPED_RUNS} runs in a row that stop with nothing locked (after one or two it waits 5 to 15 minutes); when a run says the balance is spent again after a paid claim with no session settled since; after ${QUICK_RUNS} runs in a row that end within 2 minutes with nothing settled; and on Ctrl+C, once the step that is going has ended by itself`,
    "",
  ];
  for (const line of plan) log(line, { plain: true });
  if (stop.requested) return interrupted();
  if (!(await deps.confirm())) {
    log("Not started. Nothing was spent.");
    return 2;
  }
  log("Going. Leave this window open. Ctrl+C stops it once the step that is going has ended; nothing new starts after it.");
  // The claims of the last 24 hours and when a slot is free, for the display.
  const counted = () => ({ claims: recentCount(claims, now()), slot: nextSlot(claims, now()) });
  show(() => ({ doing: "starting", end, runs: 0, most: CLAIMS_A_DAY, ...counted() }));

  let needClaim = false; // the last run said the balance is spent
  let claimAfter = 0; // the faucet's rate limit ended the last claim: no claim starts before this time
  let unsettled = false; // a claim was paid and no run has settled a session since
  let quick = 0; // quick runs in a row with nothing settled
  let stopped = 0; // runs in a row that stopped with nothing locked
  let runs = 0;
  let paused = false;
  let lastProblems = "";
  let lastUse = "";
  for (;;) {
    if (stop.requested) return interrupted();
    if (now() >= end) return over("its time is up");

    // settings.json, before each run and each claim.
    const settings = cfg.shareFolder ? deps.readSettings() : { values: {}, problems: [] };
    const problems = settings.problems.join("\n");
    if (problems !== lastProblems) for (const line of settings.problems) log(line);
    lastProblems = problems;
    const use = inEffect(cfg.run, settings.values);
    const useText = `--sessions ${use.sessions} --max-flop ${use.maxFlop} --open-at ${use.openAt}${use.pause ? ", paused" : ""}`;
    if (useText !== lastUse) log(`In effect: ${useText}${Object.keys(settings.values).length ? " (settings.json counted)" : ""}.`);
    lastUse = useText;
    if (use.pause) {
      if (!paused) log("settings.json says pause, so no run or claim starts. It looks again every few minutes.");
      paused = true;
      const look = Math.min(choose(LOOK_MS[0], LOOK_MS[1] + 1), Math.max(0, end - now()));
      show(() => ({ doing: "paused", until: now() + look, ...counted() }));
      await sleep(look);
      continue;
    }
    if (paused) log("settings.json no longer says pause.");
    paused = false;

    if (needClaim) {
      // The faucet's rate limit ended the last claim, with nothing paid and no claim in its queue:
      // the next one starts no sooner than that one would have asked again.
      if (claimAfter > now()) {
        if (claimAfter > end - CLAIM_LEAST_MS) return over(`the balance is spent, and the faucet's rate limit leaves the next claim until about ${when(claimAfter)}, too close to this command's end`);
        show(() => ({ doing: "rate", until: claimAfter, ...counted() }));
        await sleep(claimAfter - now());
        continue;
      }
      const opens = nextSlot(claims, now());
      if (opens > now()) {
        const wake = opens + choose(SLOT_MS[0], SLOT_MS[1] + 1);
        if (wake > end) return over(`the balance is spent and ${recentCount(claims, now())} claims are counted in the last 24 hours. The next slot opens at about ${when(opens)}, after this command's end`);
        log(`The balance is spent and ${recentCount(claims, now())} claims are counted in the last 24 hours. Waiting until about ${when(wake)}, a few minutes after the next slot opens.`);
        show(() => ({ doing: "slot", until: wake, ...counted() }));
        await sleep(wake - now());
        continue;
      }
      if (end - now() < CLAIM_LEAST_MS) return over("the balance is spent and too little time is left for a claim");
      claims = [...claims, now()];
      try {
        deps.claims.save(claims, now());
      } catch (error) {
        return halt(`the claim could not be recorded (${clean(error?.message, 120)}), so it is not made`);
      }
      log(`The balance is spent. Claiming from the faucet: npm run faucet:claim. Claim ${recentCount(claims, now())} of at most ${CLAIMS_A_DAY} in 24 hours.`);
      show(() => ({ doing: "claim", ...counted() }));
      const minutes = Math.min(360, Math.floor((end - now()) / MINUTE));
      const claimed = now();
      const ended = await deps.runClaim(["--minutes", String(minutes)]);
      copy();
      if (stop.requested || ended.code === 130) return interrupted();
      if (ended.code !== 0) {
        // Only a claim that the faucet's rate limit ended, with nothing paid and nothing in the
        // faucet's queue, is made again, once that claim's pace allows. Anything else stops it.
        const told = ended.signal ? null : (deps.readClaimResult?.(claimed) ?? null);
        if (!(told?.retryAt > 0 && told.mayBePaid === false)) return halt(`the claim ended without a payment (${how(ended)}). See claim.log. No other claim is made`);
        claimAfter = told.retryAt;
        log(`The faucet's rate limit ended the claim, with nothing paid and no claim in its queue. The next claim starts at about ${when(claimAfter)}, no sooner, and asks at the pace the last one had reached.`);
        continue;
      }
      log("The claim was paid. The next run starts after a pause.");
      needClaim = false;
      unsettled = true;
      const pause = choose(PAUSE_MS[0], PAUSE_MS[1] + 1);
      show(() => ({ doing: "pause", until: now() + pause, ...counted() }));
      await sleep(pause);
      continue;
    }

    const hours = Math.min(24, Math.floor((end - now()) / (HOUR / 100)) / 100);
    if (hours < 0.1) return over("its time is up");
    const args = autoArgs(cfg.run, use, hours);
    deps.clearResult();
    runs += 1;
    log(`Run ${runs}: npm run auto -- ${shown(args)}`);
    show(() => ({ doing: "run", runs, ...counted() }));
    const started = now();
    const ended = await deps.runAuto(args);
    copy();
    if (stop.requested || ended.code === 130) return interrupted();
    const said = deps.readResult(started);
    // A stop that left nothing locked costs at most fees, and says nothing of the
    // balance: no claim, and the next run decides, after a longer pause.
    if (ended.code === 3 && !ended.signal && said?.locked === false && NOTHING_LOCKED.includes(said.reason)) {
      stopped += 1;
      if (stopped >= STOPPED_RUNS) return halt(`${STOPPED_RUNS} runs in a row stopped with nothing locked, the last on ${STOPPED_ON[said.reason]}. See auto.log. No claim is made`);
      log(`Run ${runs} stopped on ${STOPPED_ON[said.reason]}, with nothing locked (exit 3). No claim is made for it. The next run starts after a pause of 5 to 15 minutes.`);
      const pause = choose(AFTER_STOP_MS[0], AFTER_STOP_MS[1] + 1);
      show(() => ({ doing: "after-stop", until: now() + pause, ...counted() }));
      await sleep(pause);
      continue;
    }
    if (ended.code !== 0 && ended.code !== 2) {
      const what = ended.code === 3 ? "stopped with something to look at (exit 3)" : ended.code === 1 ? "stopped on an error (exit 1)" : `ended (${how(ended)})`;
      return halt(`run ${runs} ${what}. See auto.log. No claim is made`);
    }
    stopped = 0;
    if (said?.settled > 0) unsettled = false;
    quick = ended.code === 2 && now() - started < QUICK_MS ? quick + 1 : 0;
    if (quick >= QUICK_RUNS) return halt(`${QUICK_RUNS} runs in a row ended within 2 minutes with nothing settled. See auto.log`);
    if (said?.spent) {
      if (unsettled) return halt(`run ${runs} says the balance still can't cover a session after the claim. See auto.log. No other claim is made`);
      log(`Run ${runs} says the balance can't cover another session.`);
      needClaim = true;
      continue;
    }
    log(`Run ${runs} ${said ? "ended with enough left for another session" : "left no result, so the balance is not taken as spent"}. The next run starts after a pause.`);
    const pause = choose(PAUSE_MS[0], PAUSE_MS[1] + 1);
    show(() => ({ doing: "pause", until: now() + pause, ...counted() }));
    await sleep(pause);
  }
}

// ---------- the command-line tool ----------

const projectFile = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));

function quit(message) {
  console.error(message);
  process.exit(1);
}

// The wallet's public address. Of .env only the FLOP_KEYSTORE line is taken:
// this command has no use for the password.
async function walletAddress() {
  let text;
  try {
    text = readFileSync(projectFile(".env"), "utf8");
  } catch {
    throw new Error("No .env file found in the project folder.");
  }
  const keystore = parseEnv(text.split(/\r?\n/).filter((line) => /^\s*FLOP_KEYSTORE\s*=/.test(line)).join("\n")).FLOP_KEYSTORE?.trim();
  if (!keystore) throw new Error("Set FLOP_KEYSTORE in .env first.");
  try {
    await cryptoWaitReady();
    return new Keyring({ ss58Format: 42 }).addFromJson(JSON.parse(readFileSync(keystore, "utf8"))).address;
  } catch (error) {
    throw new Error(`Could not read the wallet file at FLOP_KEYSTORE (${error.message}).`);
  }
}

async function main() {
  // Colours and the panel, only in a terminal (see display.mjs). Null when off: then nothing changes.
  const display = startDisplay();
  let options;
  try {
    options = optionsFrom(process.argv.slice(2));
  } catch (error) {
    quit(error.message);
  }
  if (options.run.promptFile !== undefined) {
    options.run.promptFile = resolve(options.run.promptFile);
    let text = "";
    try {
      text = plainText(readFileSync(options.run.promptFile, "utf8"));
    } catch (error) {
      quit(`Could not read the file given to --prompt-file (${error.message}).`);
    }
    if (!text) quit("The file given to --prompt-file is empty.");
  }
  let shareFolder = null;
  if (options.shareFolder !== undefined) {
    const problem = shareFolderProblem(options.shareFolder, projectFile(""));
    if (problem) quit(problem);
    shareFolder = realpathSync.native(options.shareFolder);
  }
  const problem = installProblem(); // FLOP's CLI and SDK installed at the pinned versions (see auto.mjs)
  if (problem) quit(problem);

  // One command at a time (see lock.mjs). The runs and claims it starts are let through.
  const lock = takeLock("allday", { log: (line) => console.log(line) });
  if (lock.held) quit(lock.message);
  process.on("exit", lock.release);

  let address;
  try {
    address = await walletAddress();
  } catch (error) {
    quit(error.message);
  }

  const logFile = projectFile("auto.log");
  const log = (line, { plain } = {}) => {
    const text = plain ? line : `[${clock(Date.now())}] ${line}`;
    console.log(text);
    try {
      appendFileSync(logFile, `${plain ? "" : `${localDay(Date.now())} `}${text}\n`);
    } catch {}
  };

  // Ctrl+C: nothing new starts, a pause ends at once, and a step that is going ends by itself.
  const stop = { requested: false };
  const wakers = new Set();
  process.on("SIGINT", () => {
    if (stop.requested) return;
    stop.requested = true;
    log("Ctrl+C: nothing new starts. If a run or a claim is going, it is left to end by itself, and then this stops.");
    for (const wake of wakers) wake();
    try {
      display?.update();
    } catch {}
  });
  // What the panel shows between runs and claims. A run or a claim this starts
  // has the window, and its own panel, while it goes: it gets these facts for a
  // line of its own (see alldayFacts in display.mjs).
  const facts = {};
  display?.setPanel((at) => alldayPanel({ ...facts, stopping: stop.requested }, at));
  const handed = (script) => ({
    run: script === "auto.mjs" ? facts.runs ?? null : null,
    end: facts.end ?? null,
    claims: facts.claims ?? null,
    most: CLAIMS_A_DAY,
    slot: facts.slot ?? null,
    next: script === "auto.mjs" ? "a claim if the balance is spent, else the next run" : "the next run",
  });
  // With --plain, the runs and claims it starts are plain too.
  const plain = process.argv.includes("--plain") ? ["--plain"] : [];
  const sleep = (ms) =>
    new Promise((done) => {
      if (stop.requested) return done();
      const wake = () => {
        clearTimeout(timer);
        wakers.delete(wake);
        done();
      };
      const timer = setTimeout(wake, Math.max(0, ms));
      wakers.add(wake);
    });
  // A command it starts, in this window, with the lock's value so that it is let through.
  // While it goes, the window and its panel are that command's (see display.mjs).
  // The display catches its own errors; its calls here are guarded once more, so
  // that none can stop a start or keep the end of one from being seen.
  const start = (script, args) =>
    new Promise((resolve) => {
      const done = (ended) => {
        try {
          display?.takeBack();
        } catch {}
        resolve(ended);
      };
      let panel = {}; // what the command's panel gets, with the display on (see alldayFacts in display.mjs)
      try {
        display?.handOver();
        if (display) panel = { [ALLDAY_ENV]: JSON.stringify(handed(script)) };
      } catch {}
      let child;
      try {
        child = spawn(process.execPath, [projectFile(`scripts/${script}`), ...args, ...plain], { stdio: "inherit", cwd: projectFile(""), env: { ...process.env, [LOCK_ENV]: lock.id, ...panel } });
      } catch (error) {
        done({ code: null, signal: null, error: error.message });
        return;
      }
      child.once("error", (error) => done({ code: null, signal: null, error: error.message }));
      child.once("exit", (code, signal) => done({ code, signal }));
    });

  const deps = {
    now: () => Date.now(),
    sleep,
    log,
    choose: randomInt,
    stop,
    runAuto: (args) => start("auto.mjs", args),
    runClaim: (args) => start("claim-faucet.mjs", args),
    readResult: (since) => readResult(lock.id, since),
    readClaimResult: (since) => readClaimResult(lock.id, since),
    clearResult: () => clearResult(),
    readGrants: () => getJson(`${FLOPSCAN}/api/accounts/${address}/transactions?limit=40`, { tries: 3 }),
    readBalance: () => balanceOf(address),
    claims: claimStore(projectFile("allday-state.json")),
    readSettings: () => readSettings(shareFolder, { minFlop: options.run.minFlop }),
    copyLogs: shareFolder ? () => copyLogs(shareFolder, log, projectFile) : null,
    confirm: async () => {
      if (options.yes) return true;
      if (!process.stdin.isTTY) {
        console.log("Start it from a terminal, or add --yes.");
        return false;
      }
      display?.hold(); // no panel at the question
      const ask = createInterface({ input: process.stdin, output: process.stdout });
      const answer = await new Promise((reply) => {
        ask.on("SIGINT", () => reply("")); // Ctrl+C at the question means no
        ask.on("close", () => reply(""));
        ask.question("Type yes to start: ").then(reply, () => reply(""));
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

  log("flop-testnet-toolkit all-day");
  let code = 1;
  try {
    code = await allday({ hours: options.hours, run: options.run, shareFolder }, deps);
  } catch (error) {
    log(`Stopped: ${clean(error?.message, 200)}`);
  }
  deps.copyLogs?.();
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
