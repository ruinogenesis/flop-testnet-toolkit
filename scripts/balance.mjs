// Shows your wallet's FLOP balance on Testnet. Reads only the public address
// from your wallet file (no password needed) and asks FLOP's public node.
//
//   npm run balance

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { colourOutput } from "./display.mjs";

colourOutput(); // in a terminal only, and not with --plain (see display.mjs)

function stop(message) {
  console.error(message);
  process.exit(1);
}

let settings;
try {
  settings = parseEnv(readFileSync(fileURLToPath(new URL("../.env", import.meta.url)), "utf8"));
} catch {
  stop("No .env file found in the project folder.");
}

const keystore = settings.FLOP_KEYSTORE?.trim();
if (!keystore) stop("Set FLOP_KEYSTORE in .env first.");

let address;
try {
  await cryptoWaitReady();
  address = new Keyring({ ss58Format: 42 }).addFromJson(JSON.parse(readFileSync(keystore, "utf8"))).address;
} catch (error) {
  stop(`Could not read the wallet file at FLOP_KEYSTORE (${error.message}).`);
}

// Ask the CLI through the launcher, without --wallet: no password is passed.
const launcher = fileURLToPath(new URL("./flop.mjs", import.meta.url));
const run = spawnSync(process.execPath, [launcher, "--network", "testnet", "balance", address, "--json"], {
  encoding: "utf8",
});

// The CLI prints one JSON object (with --json), possibly after notice lines.
function parseJson(output) {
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

const text = run.stdout ?? "";
const data = parseJson(text);
if (run.status !== 0 || typeof data?.free !== "string") {
  stop(`Could not read the balance. The CLI said:\n${`${run.stderr ?? ""}\n${text}`.trim()}`);
}

// Balances are whole numbers of the smallest unit: 1 FLOP = 10^18 units.
const flop = (raw) => {
  const units = BigInt(raw);
  const whole = units / 10n ** 18n;
  const fraction = (units % 10n ** 18n).toString().padStart(18, "0").slice(0, 4);
  return `${whole}.${fraction}`;
};

console.log(`Address:  ${address}`);
console.log(`Balance:  ${flop(data.free)} FLOP`);
console.log(`FLOPScan: https://testnet.flopscan.io/account/${address}`);
