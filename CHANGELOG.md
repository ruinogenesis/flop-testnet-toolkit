# Changelog

## 0.3.2 (7 Dec 2026)

**Fixed**

- Auto-session and scout: the community miner directory now lists only its own operator's miners unless asked for all of them, so the search saw 18 miners from one operator, checked 4 under the per-operator limit, and found none with a good record. Both now ask for the full list and skip miners marked not ready or paused for gas.
- Auto-session: many miners now ask a minimum escrow of 0, and FLOP's CLI refuses a maximum of 0, so timing the CLI on such a miner failed and the plan fell back to a guessed delay with a larger reserve. The check now asks about the planned amount.

## 0.3.1 (6 Dec 2026)

**Fixed**

- Auto-session: miners' signed offers ask for a minimum escrow, and it rises with the fees (4.5 FLOP or more for most listed miners on 6 Dec). The search only looked at 30 shortlisted miners, for offers at the escrow a typical dip would leave, found none, and had no miner to open with. It now reads the whole offer feed, considers every listed miner whose minimum the balance could meet at a deep dip, cheapest first, and goes at the level where that minimum fits beside the worst-case fee.
- Auto-session: FLOP's CLI is timed at start-up even when no miner qualifies, so the plan no longer rests on a guessed delay.

**Changed**

- The plan lists each ready miner's minimum and says at what fee level it will go, why, and how often the last 3 hours were that low.
- Miners paid for a session in the last 30 minutes are checked first, with at most 4 from one operator.
- README: miners' minimums, and a replay on a harder six hours.

## 0.3.0 (6 Dec 2026)

**Added**

- `npm run auto`: waits for the network's fee level to dip, then runs one paid session through a miner's signed offer, and reports when the open landed, at what level, and the fee paid.
  - The fee is set by the block the open lands in, and the level climbs about 3% a second after each dip, so the start has to come within a second of the dip. The script reads the level once a second and goes when it is in the lowest 3% of the last 3 hours and not climbing.
  - Before trusting a miner it requires a fitting signed offer, at least 9 in 10 recent sessions of that size settled, a live proof of the miner's key and model, and FLOP's own `session offers` check for an unused offer. That check is timed to estimate the CLI's delay.
  - The escrow leaves room for the fee at the level a late landing could reach, so a fee spike can't make the open fail.
  - It runs one session. After any failure that costs FLOP, or any result it doesn't recognise, it stops. `--dry-run` checks everything and spends nothing.
  - It never reads the password. It starts the same launcher command as a manual session.
  - Ctrl+C stops it while it is only watching. Once a session has started, the session runs apart from the terminal, so the key press can't cut it off before it settles or refunds.
- README: measured fees per transaction type and how the fee level moves.

**Changed**

- The scout's BLAKE2b helper takes a digest size, so the auto-session can build the storage key it needs to read a balance.

## 0.2.3 (5 Dec 2026)

**Changed**

- FLOP CLI 0.11.0, which uses SDK 0.15.0. FLOP upgraded Testnet to runtime 1014047, and CLI 0.10.5 refused every command with `RUNTIME_INCOMPATIBLE`. Nothing was signed or sent. The `session run` options these steps use are unchanged.

## 0.2.2 (4 Dec 2026)

**Changed**

- The scout tries signed offers first, for any amount. A miner qualifies when it settled signed offers of about your size and holds a live offer that accepts your amount and doesn't expire within about 2 minutes. The miner prices its own offer, so it can't turn the session down over the amount after the escrow is locked.
- Force-open miners are judged on force-opens alone. A force-open counts against a miner when the miner never accepted it, or accepted it and then let it time out. Previously a miner that settled only signed offers could be recommended for a force-open it would never accept. Offer-only miners are no longer suggested for force-opens.
- Miners are judged only on sessions between half and one and a half times your amount. Settling large escrows doesn't show that a miner will accept a smaller one.
- The scout prints a backup command for a second miner, with a reminder to run it only if the first fails before a channel opens.
- On Windows, the printed commands start with `npm.cmd`.

**Added**

- The scout reads the network's fee level from FLOP's public node. It warns when a force-open of your amount risks being refused after the miner accepts it, which happens when fees are high.

## 0.2.1 (3 Dec 2026)

**Changed**

- The CLI launcher's credential filter now matches only generic secret names. It no longer names any vendor, and it also catches names containing `ACCESS_KEY` or `CREDENTIAL`, such as `AWS_ACCESS_KEY_ID` and `GOOGLE_APPLICATION_CREDENTIALS`.

## 0.2.0 (3 Dec 2026): wallet toolkit, agent removed

The AI agent is gone. FLOP's wallet route through its official CLI needs no AI agent and no API keys, so the repo now holds only the wallet tools.

**Removed**

- The Claude-powered agent: `src/` (agent loop, the three FLOP gateway tools and their spending limits, settings, the model catalog check) and `tsconfig.json`.
- The dependencies `@anthropic-ai/sdk`, `@flop-labs/client`, `tsx`, `typescript` and `@types/node`.
- The npm scripts `start`, `models` and `typecheck`.
- The settings `ANTHROPIC_API_KEY`, `FLOP_API_KEY`, `FLOP_BASE_URL`, `AGENT_MODEL`, `AGENT_EFFORT`, `FLOP_MAX_CALLS` and `FLOP_MAX_COST_PER_CALL`.

**Added**

- `npm run balance`: the wallet's balance and FLOPScan link, read from the public address without the password.
- `npm run scout`: a read-only live miner check that ranks miners by recently settled sessions, proves their endpoints and prints a ready command.

**Changed**

- The repo was renamed from `flop-claude-agent` to `flop-testnet-toolkit`. GitHub redirects the old links.
- `.env.example` holds only the wallet settings, with the rule for quoting the password.
- The README describes the toolkit.

## 0.1.0 (2 Dec 2026): first version

- A Claude-powered agent that used the FLOP gateway as a paid inference tool, with a per-run spending cap.
- The locked-down CLI launcher, the offline wallet check and the faucet helper, which carry over to 0.2.0.
