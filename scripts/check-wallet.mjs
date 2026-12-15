// Offline check that the wallet file and password in .env work together.
// Prints only the public address and key type, and sends nothing anywhere.
//
//   npm run wallet:check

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
const password = settings.FLOP_KEY_PASSWORD;
if (!keystore || !password) stop("Set FLOP_KEYSTORE and FLOP_KEY_PASSWORD in .env first.");

let pair;
try {
  await cryptoWaitReady();
  pair = new Keyring({ ss58Format: 42 }).addFromJson(JSON.parse(readFileSync(keystore, "utf8")));
} catch (error) {
  stop(`The file at FLOP_KEYSTORE is missing or is not a single-account Polkadot JSON export (${error.message}).`);
}

try {
  pair.unlock(password);
} catch {
  stop(`The password in .env does not open the wallet file for ${pair.address}. Check FLOP_KEY_PASSWORD.`);
}
pair.lock();

console.log("Wallet file and password match.");
console.log(`  address:  ${pair.address}`);
console.log(`  key type: ${pair.type}`);
