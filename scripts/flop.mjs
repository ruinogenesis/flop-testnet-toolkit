// Runs FLOP's official CLI, pinned in package.json, with as little of .env
// as possible.
//
//   npm run flop -- <arguments>            no wallet access
//   npm run flop -- --wallet <arguments>   adds your wallet file and password
//
// With --wallet, the CLI gets --keystore <FLOP_KEYSTORE> and
// --password-env FLOP_KEY_PASSWORD. It never receives any other secret from
// .env, and the password is never printed. Only two commands may use the
// wallet here: "session run" and "faucet request".

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const projectFile = (relative) => fileURLToPath(new URL(`../${relative}`, import.meta.url));
const cli = projectFile("node_modules/@flop-labs/cli/dist/cli.js");

// .env settings the CLI may use. Nothing else from .env is passed on.
const PASS_THROUGH = ["FLOP_INDEXER_URL", "FLOP_RPC_TIMEOUT_MS"];

function stop(message) {
  console.error(message);
  process.exit(1);
}

if (!existsSync(cli)) stop("FLOP's CLI is not installed in this project. Run: npm install --ignore-scripts");

let settings = {};
try {
  settings = parseEnv(readFileSync(projectFile(".env"), "utf8"));
} catch {
  // No .env file: only commands without --wallet can run.
}

let args = process.argv.slice(2);
const useWallet = args.includes("--wallet");
args = args.filter((arg) => arg !== "--wallet");

// The CLI's own options that can stand before or between the command's words.
// Those in VALUED take a value.
const VALUED = ["--network", "--rpc", "--rpc-timeout", "--output"];
const PLAIN = ["--offline", "--json"];
// The command's first two words, such as ["session", "run"]. Null if any
// other option comes before them: then this launcher can't tell.
function commandOf(list) {
  const words = [];
  for (let at = 0; at < list.length && words.length < 2; at += 1) {
    if (!list[at].startsWith("-")) words.push(list[at]);
    else if (VALUED.includes(list[at])) at += 1;
    else if (!PLAIN.includes(list[at]) && !VALUED.includes(list[at].split("=")[0])) return null;
  }
  return words;
}
const has = (...names) => args.some((arg) => names.includes(arg.split("=")[0]));
const after = (word) => (args.includes(word) ? args.slice(args.indexOf(word) + 1) : []);

// This launcher is the only way the CLI can get your password, so commands
// that would copy or print a key are refused here, with or without --wallet.
if (after("keys").some((arg) => arg === "export" || arg === "import") || has("--print-key", "--show-secret")) {
  stop("Refused: this launcher does not export, import or print keys.");
}

// With the wallet attached it runs the two commands these scripts need and
// nothing else. FLOP's CLI has many more that can sign: making session keys,
// funding other accounts, building transactions. None of them gets the
// password from here.
const WITH_WALLET = [
  ["session", "run"],
  ["faucet", "request"],
];
if (useWallet) {
  const command = commandOf(args);
  if (!command || !WITH_WALLET.some(([first, second]) => command[0] === first && command[1] === second)) {
    stop(`Refused: with --wallet this launcher only runs ${WITH_WALLET.map((words) => `"${words.join(" ")}"`).join(" and ")}. Other commands run without --wallet.`);
  }
  // The launcher names the wallet itself, and it works with that one wallet only.
  if (has("--keystore", "--password-env", "--signer", "--new-wallet")) {
    stop("Refused: with --wallet the wallet comes from .env. Leave out --keystore, --password-env, --signer and --new-wallet.");
  }
}

// Start from the current environment, minus every name in .env and anything
// that looks like a credential, including variables a launching tool set.
const credential = /TOKEN|SECRET|PASSWORD|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE|CREDENTIAL|MNEMONIC|SEED/i;
const env = {};
for (const [name, value] of Object.entries(process.env)) {
  if (value === undefined || name in settings || credential.test(name)) continue;
  env[name] = value;
}
for (const name of PASS_THROUGH) {
  if (settings[name]) env[name] = settings[name];
}

if (useWallet) {
  const keystore = settings.FLOP_KEYSTORE?.trim();
  const password = settings.FLOP_KEY_PASSWORD;
  if (!keystore || !password) stop("--wallet needs FLOP_KEYSTORE and FLOP_KEY_PASSWORD in .env.");
  if (!existsSync(keystore)) stop(`--wallet: there is no file at FLOP_KEYSTORE (${keystore}).`);
  env.FLOP_KEY_PASSWORD = password;
  args = ["--keystore", keystore, "--password-env", "FLOP_KEY_PASSWORD", ...args];
}

const result = spawnSync(process.execPath, [cli, ...args], { stdio: "inherit", env });
if (result.error) stop(`Could not start FLOP's CLI: ${result.error.message}`);
process.exitCode = result.status ?? 1;
