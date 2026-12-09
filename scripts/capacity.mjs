// Reads miners' free capacity from FLOP's node, with FLOP's own SDK, for
// scripts/auto.mjs. It runs as a process of its own, which auto.mjs starts
// and stops: the node library keeps a connection open that is simplest to
// end with the process.
//
// Each line on stdin is a number and a miner address. For each, one line of
// JSON goes to stdout: { id, fits, reason } or { id, unknown: true } or
// { id, error }. It ends when stdin closes.
//
// Read-only: it has no wallet, and signs and sends nothing.

import { createInterface } from "node:readline";
import { RPC, SS58 } from "./scout.mjs";

let ready = null;
const connect = () => {
  ready ??= (async () => {
    const [{ ApiPromise, WsProvider }, sdk] = await Promise.all([import("@polkadot/api"), import("@flop-labs/sdk")]);
    const read = sdk.computeChannel?.readMinerCapacity;
    if (typeof read !== "function") throw new Error("this SDK can't read capacity");
    const api = await ApiPromise.create({ provider: new WsProvider(RPC), noInitWarn: true });
    return { api, read };
  })();
  ready.catch(() => {
    ready = null;
  });
  return ready;
};

// The node library may print notices of its own; answers are lines of JSON that carry an id.
const answer = (body) => process.stdout.write(`${JSON.stringify(body)}\n`);

process.stdin.on("end", () => process.exit(0));
for await (const line of createInterface({ input: process.stdin })) {
  const [id, miner] = line.trim().split(/\s+/);
  if (!/^\d{1,9}$/.test(id ?? "")) continue;
  if (!SS58.test(miner ?? "")) {
    answer({ id: Number(id), error: "not an address" });
    continue;
  }
  try {
    const { api, read } = await connect();
    const room = await read(api, miner);
    answer(room ? { id: Number(id), fits: Boolean(room.fits), reason: room.reason ?? null } : { id: Number(id), unknown: true });
  } catch (error) {
    answer({ id: Number(id), error: String(error?.message ?? error).slice(0, 200) });
  }
}
process.exit(0);
