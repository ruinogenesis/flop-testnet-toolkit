# FLOP Testnet Toolkit

Security-first command-line scripts for using a wallet on the **FLOP Labs Testnet**, a decentralized network where independent miners sell verified LLM inference. They claim Testnet FLOP from the faucet, find miners that are serving right now, and run paid inference sessions that settle on-chain, by hand or by themselves at a moment when the network's fees are low. Everything goes through FLOP's official CLI and your own wallet file: no AI agent, no API keys, no other services.

Node.js 22 · FLOP CLI 0.12.2 · no other accounts needed

> **Formerly `flop-claude-agent` (retired).** Until 3 Dec 2026 this repo was called `flop-claude-agent` and held a Claude-powered agent that paid for FLOP inference through a gateway key. FLOP's wallet route needs no AI agent and no API keys, so the agent, its Anthropic and gateway dependencies and their keys were removed, and the repo was renamed `flop-testnet-toolkit`. The agent code stays in the git history (commit `1e5f912` and earlier). See [CHANGELOG.md](CHANGELOG.md).

## Highlights

- **Secrets stay out of child processes.** The CLI launcher builds a clean environment. It passes on only an allowlist from `.env` and drops every variable that looks like a credential, including any set by a parent tool. It refuses commands that export, import or print keys. With the wallet attached it runs two commands only, `session run` and `faucet request`, and none of the CLI's other signing commands.
- **An offline wallet check.** It confirms that the wallet file and password match, then prints only the public address and key type. It sends nothing over the network.
- **A balance check without the password.** It reads only the public address from the wallet file.
- **A faucet helper that never double-claims.** It retries a congested faucet and says what the faucet answered. A wait the faucet names is followed as given, however short: the next try comes 1 to 5 seconds after it, never sooner, so the faucet sets the pace then. A claim in the faucet's queue is asked about every 12 seconds or so, and one whose outcome is uncertain every 30, for as long as the claim runs. A rate limit that names no wait is tried again after 10 minutes, then 20, then every 30, never sooner: at most 13 requests in the 6 hours a claim runs by default. Where the faucet says when its shared daily cap frees, the next try comes a minute or two after that time, if that is later. Any other refusal that names none is tried again after a minute, and after a longer pause each time, up to half an hour; after a rate limit, at the rate limit's pace. When an outcome is uncertain, it re-checks the same signed claim (same nonce) rather than making a new one. Since 0.4.8 a claim goes into the faucet's queue for agents, where it keeps its place while the helper asks about it. A payment can land after an answer that was unclear or never came: before each attempt the helper reads the balance from FLOP's public node and stops as soon as a payment has arrived. When the faucet names a wait, it reports the exact time the wallet can claim again.
- **A live miner scout.** It reads the last 30 minutes of channel activity on FLOPScan and derives each channel's ID (BLAKE2b-256) to match opens with settlements and refunds. It prefers miners settling signed offers of your size and holding a live offer you can use. For force-opens, it judges miners only on force-opens: whether they accepted, settled or refused. It also reads the network's fee level and checks the best endpoints live: each has to answer a fresh challenge with a proof signed by the session key its own signed offers name. Then it prints a ready command and a backup, built only from values that have the shape of an address, an https endpoint and a model name. It is read-only and never touches the wallet.

- **Sessions that open themselves, and spend the balance.** `npm run auto` runs sessions one after another, each with a different miner where it can, and gives each its share of the balance, since the faucet refills a wallet by what its sessions spent. It prefers miners that settle reliably and do the most compute, has the model read a long part of a text file of yours, opens when the network's fee level is low, keeps back enough that a late landing can't make an open fail, confirms each miner with FLOP's own offer check first, and stops after any failure that costs FLOP. It never reads the password: it starts the same launcher command you would type.
- **A command for the whole day.** `npm run allday` starts `npm run auto` again and again, and claims from the faucet only when a run says the balance is spent, at most 3 times in any 24 hours. It runs one command at a time and never stops one, and it can copy the logs into a folder of your choice.

## How a paid session works

```mermaid
flowchart LR
    U([You]) --> S["scripts/scout.mjs<br/>read-only miner check"]
    S -->|public data| P[("FLOPScan, offer feed, FLOP's node,<br/>miner directory, miner endpoints")]
    S -->|ready command| U
    U --> L["scripts/flop.mjs<br/>locked-down launcher"]
    L -->|wallet file + password only| CLI["FLOP CLI 0.12.2"]
    CLI -->|escrow, settle, faucet claim| N[("FLOP Testnet chain")]
    CLI -->|prompt, verified reply| M[("Miner endpoint")]
```

The CLI locks the escrow in an on-chain channel with one miner, sends one prompt, verifies the proof that comes back with the reply, and the miner settles the channel. There are two ways to open the channel:

| Path | How it opens | Use it for |
|---|---|---|
| `--via offer` | Uses a miner's signed offer and opens straight away. The miner set the price itself, so it won't turn the session down over the amount | Any size, whenever a fitting offer exists. Small sessions need it, because most miners ignore small force-opens |
| `--via force` | The miner has to accept first. If it doesn't, the CLI reclaims the escrow after about 11 minutes | Larger sessions when no fitting offer exists |

When the network is busy, fees rise, and some miners refuse a session after accepting a force-open if the escrow doesn't cover their own fees. The escrow then stays locked until the channel times out, about 20 minutes. Signed offers avoid this, so the scout tries them first and warns when a force-open looks risky at the current fee level.

If anything fails after the channel opens, the CLI reclaims the escrow itself once the channel's lifetime (`--max-duration`, 1,200 seconds by default) has passed, as long as it keeps running.

## What a session counts for

On 9 Dec 2026 FLOP Labs said that a session counts for the lower of two amounts: its escrow, and the compute the miner verifiably did, in G_n, at the network's fixed price. It said the same rule is applied to sessions that settled before that day. FLOPScan lists the price as 0.00000002 FLOP for one G_n, the same for every model, and each model's G_n per token: 4 for the smallest model on Testnet that day, 66 for the largest.

Some sums show what that means:

| Session | Compute | At the fixed price |
|---|---|---|
| A short question and a 256-token reply, smallest model | about 1,000 G_n | 0.00002 FLOP |
| The same on the largest model | about 17,000 G_n | 0.0003 FLOP |
| About 7,000 tokens read and 256 written, largest model | about 480,000 G_n | 0.01 FLOP |

Every one of these is far below the minimum escrow most miners ask, which was 0.5 FLOP or more that day. So the escrow is not what limits a session, and FLOP locked above the miner's minimum adds nothing. What adds is compute: more tokens, on a larger model, in more sessions. The busiest sessions on the network that day did 10 to 20 million G_n each over about 15 minutes, which takes many turns in one channel; FLOP's CLI `session run`, which this toolkit uses, does one turn a session.

By 11 Dec nothing on the chain had been counted again that way: what an agent's wallet was credited for a session was still that session's escrow. On 10 Dec FLOP said that for agents the test FLOP claimed from the faucet and spent on inference is what counts, and since 11 Dec its faucet refills a wallet with twice what its sessions spent since the last grant. A session's escrow is paid out whole when it settles, whatever compute the turn did. So FLOP that a run leaves in the wallet does nothing there, and a larger escrow costs nothing that the next refill doesn't bring back twice.

`npm run auto` has been built around the compute since 0.4.3, and around both since 0.4.10:

- **It spends the balance over the run's sessions.** Each session locks its share: what can be locked, divided by the sessions the run can still do, and never less than the miner's minimum. The last one locks the rest. `--spend least` locks only each miner's minimum, as 0.4.3 to 0.4.9 did.
- **It runs several sessions in one go,** up to 20 (`--sessions N`, at most 40), each with a different miner where it can, until the balance can't cover another.
- **It prefers the miners where a session does the most compute:** a larger model on a fast miner, and, once the balance is tight for the sessions still to come, a lower minimum.
- **With `--prompt-file`, the model reads up to about 27,000 characters of a text of yours** in each session. Reading is metered like writing, and a miner reads thousands of tokens in the time it writes a few dozen. Without a file a session asks one short question, which is a few hundred tokens of compute.

## Fees, and why the second you start matters

Every transaction's fee is its weight times the network's **fee level** (`TransactionPayment.NextFeeMultiplier`; 1x is normal). Measured on Testnet runtime 1014049 on 7 Dec 2026, from three real transactions of each kind and the level of the block before each:

| Transaction | Fee |
|---|---|
| Open with a signed offer | 0.0121 FLOP × fee level |
| Force-open | 0.0090 FLOP × fee level |
| Refund after a failed session (`timeout`) | 0.0140 FLOP × fee level |
| Taking back a force-open the miner never accepted | 0.0074 FLOP × fee level |

These figures hold for runtime 1014049. FLOP's CLI 0.12.2 also supports runtime 1014057, which FLOP has announced as a candidate with no date. Its fees have not been measured: they are to be measured again once it is live, and until then `npm run auto` goes on with the figures above.

The level climbs up to about 3% a block while blocks are full and falls up to about 9% a block when they aren't. With one block a second, that makes a sawtooth: on 6 Dec it ran between roughly 100x and 600x, with a dip every minute or two. How deep the dips go changes through the day: in one two-hour stretch that afternoon the level never fell below 177x.

Runtime 1014049, live since 7 Dec, caps the level at 100x, and FLOP's CLI refuses to open a session above 50x (0.11.2 did, and 0.12.2 does, on 1014057 too). In the first hours after the upgrade the level sat at 1x. The rest of this section describes the busy days before it, which can come back.

Three things follow:

- **The fee is set by the block your open lands in, not by the level you saw.** From the bottom of a dip the level typically doubles within 30 seconds. An open started by hand a minute after a low reading pays several times what the reading suggested.
- **If the escrow plus the fee comes to more than the balance, the open fails and the fee is still charged.** So the escrow has to leave room for the fee at the level the open could land at.
- **Miners ask for a minimum escrow, and it rises with the fees.** A miner pays about 0.018 FLOP × fee level to settle a session, so its signed offers ask for at least that much. On 6 Dec most listed miners asked 4.5 to 8 FLOP. With one faucet claim in the wallet, that minimum and the fee only fit together when the level is low.

`npm run auto` handles all three:

```bash
npm run auto -- --dry-run   # checks everything now, shows the plan, spends nothing
npm run auto                # shows the plan, asks for "yes", then watches for up to 3 hours
```

What it does:

1. **Reads the fee level once a second** from FLOP's public node, plus the last 3 hours of history, to learn what a dip looks like right now.
2. **Keeps a miner ready.** It reads the newest five minutes of FLOP's offer feed, in which every miner still publishing appears, and keeps the listed miners whose minimum the balance could meet. Of those it reads the records of 20: first the ones the feed says have settled the larger share of their sessions since they started. It compares them by what a session is worth there: the compute it would do, for each FLOP it takes from the balance. The compute is the model's G_n per token times the tokens one turn can carry on that miner. The FLOP is what the session would lock, but never less than the balance divided by the sessions still to come: FLOP the remaining sessions couldn't use up anyway is no saving. So while the balance is plenty, the larger model on the faster miner comes first, and once it is tight, a lower minimum counts as well. Miners worth about the same (within about 40%) count as equals, and which of them it takes is left to chance, so that two copies of this script running at the same moment don't work out the same miner; among equals, a better record still comes first. Miners this run already opened with come last. A miner also needs a good recent record at about that size (see below) and a live proof: its endpoint has to answer a fresh challenge, signed by the session key that its own signed offers name. Then it asks FLOP's own CLI (`session offers`, which needs no wallet) whether the miner has unused offers, all naming that key; the CLI checks each offer's signature at a finalized block. That call is also timed, to estimate how long the CLI takes to get an open into a block.
   **The record.** For each of up to 20 miners a search reads the miner's latest channels on FLOPScan and counts the sessions of about the size it would lock, from just under it to four times as much. A session counts as settled if it settled within 1200 blocks of opening, the time a channel of ours lasts. That is 20 minutes at the chain's nominal block a second, and about 29 minutes on 10 Dec, when a block took about 1.4 seconds. A miner passes on either of two tests. One: of its sessions opened 4 to 60 minutes ago, at least 9 in 10 have settled; that is a miner settling fast as well as reliably. Two: of its sessions opened 20 to 80 minutes ago, which have had their whole 20 minutes, at least 9 in 10 settled in time, and something settled in the last 15 minutes. The second test is for a busy network, where settling takes minutes and the first one fails a miner for sessions that are only still settling. A miner found without a good record is left out of the searches of the next 15 minutes, so each search looks at others; while no miner is ready a search runs about every 75 seconds, and it reads FLOP's offer feed afresh only every 3 minutes.
   **A bad night.** When the whole network settles badly, no miner reaches 9 in 10, and a run that insists on it waits for hours. After two searches in a row that found none, the run takes a miner that settled 8 in 10, and after two more, 7 in 10. It never goes lower, it says when it does this, and a miner that passes 9 in 10 still comes first. A session that fails this way costs its fees and the wait for the channel to run out, not its escrow.
3. **Goes on a dip.** When the level is in the lowest 3% of recent readings and not climbing, it starts a session straight away. A level of 30x or lower always counts as low enough; `--open-at` raises that, up to 50x, so that a run opens at that level or lower from the start, and the plan then gives the fee a session pays there. Above 30x it still opens only on a level that is not climbing: an open started on a climb can land well above where it started, and above 50x FLOP's CLI refuses it. If a ready miner's minimum only fits beside the worst-case fee at a lower level than that, it waits for that level instead. It gets less picky as the window runs out, but never goes above `--max-level` or beyond what the balance covers. `--max-level` is 50x by default and at most, because FLOP's CLI refuses to open above that. The plan it prints first says at what level it will go and how often the last 3 hours were that low.
4. **Looks at the offer and the miner's capacity once more.** Other sessions use up a miner's signed offers within seconds, and its capacity as well. Since runtime 1014049 every open reserves part of the miner's calibrated rate, and the chain refuses an open that no longer fits (`MinerCapacityFullyReserved`) and still charges its fee. FLOP's CLI doesn't check for that before an open with a signed offer, so this script does, with the reader in FLOP's SDK (`scripts/capacity.mjs`, read-only): when a search picks a miner, and again just before it opens. A miner that is full is left out for 5 minutes. If the capacity can't be read, the open goes ahead as before.
5. **Locks its share of the balance.** What can be locked is the balance less the fee kept back and 0.3 FLOP. A session locks that amount divided by the sessions the run can still do: the ones allowed, and the ones the time left allows at the pace of this run so far. The last session locks all of it, and so does one after which too little would be left for another. It is never less than the minimum in the miner's signed offer, and never more than `--max-flop`: that limits one session, and the share is still taken of the whole balance. With `--spend least` the escrow is that minimum alone, rounded up to a hundredth of a FLOP; where a miner asks very little, it is ten times what the turn's compute prices at instead, so that the document is never cut short for the escrow's sake. Either way the first session of a run locks at least 0.60 FLOP, and up to 0.72 when the balance allows, the exact figure drawn for each run. FLOP's faucet refills a wallet that paid miners 0.5 FLOP or more since its last grant, and a miner is paid 85% of the escrow, so one session is then enough for the next refill. Beside the escrow it keeps back the fee at the level the open could reach if it landed 15 seconds later than expected, plus 0.3 FLOP.
6. **Gives the model something to read.** See "What a session asks".
7. **Reports, and goes on to the next session.** It prints when the open landed, at what level, the fee paid, and the compute FLOPScan credits to the session. Then it takes a fresh look at the other miners its last search confirmed, or searches again when none of them is ready, and opens the next session. A failure where the CLI itself says nothing was submitted is retried on a later dip with another miner, and so is the CLI refusing because the level passed 50x, and an error from the miner's endpoint that the CLI reports before any channel exists: each only once the wallet's nonce and balance, read again after the CLI has ended, show that nothing was sent. Four such attempts in a row end the run. If the CLI ends without a clear result, it looks the channel up on FLOPScan and goes by what the chain shows: see the next point.
8. **Goes on after a failure that locks nothing, watches the chain when the CLI can't say, and stops when FLOP stays locked.** Two kinds of failure cost fees and leave nothing locked, and after either the run leaves that miner out and goes on:
   - *The chain refuses the open.* The miner's capacity filled up between the last look and the landing, or the chain rejects the open for another reason. No channel exists, and only the open fee is lost, about 0.01 FLOP at 1x. Since 0.4.14 FLOP's CLI saying so is not enough: the wallet has to agree. Its nonce went up by exactly one; the balance, read as the attempt began and again after it, went down by something, by no more than an open's fee at the highest level seen for that attempt and half as much again (0.1 FLOP at the least), and by less than the escrow; it was the same when the open was seen landing, so nothing else reached the wallet in between; and FLOPScan shows no channel, or doesn't answer. Where half the escrow or more is gone, as an open's fee at a high level comes to with a small lock, FLOPScan has to answer, and show no channel, each time it is asked over 3 minutes. Where any of that fails, or can't be read, the outcome counts as unknown, as below. A refusal that cost less than 0.1 FLOP, or half the escrow or more, counts among up to 3 refusals for a full miner in a run; one in between counts as a failed session, as the next kind does.
   - *The channel opens and the miner fails.* Its endpoint answers the turn with an error, say. FLOP's CLI then waits for the channel's 20 minutes to pass, has the escrow refunded and reports the failure. The script reads the balance again from FLOP's node. It goes on when the escrow is back and the fees came to no more than its open and its refund at the highest fee level the run saw for that session, and half as much again, or 0.25 FLOP where that is more. Where it has no reading of the level for a fee that was paid, it takes the highest the level could have reached. With less than half the escrow gone, the CLI's confirmed refund or FLOPScan showing the channel closed is enough. With half of it or more gone, as fees at a high level can come to with a small lock, the balance can't tell a refund from a lost escrow, so both have to say so: the CLI confirmed its refund, and FLOPScan shows the channel closed without settling. It goes on after up to 3 such failures in a run, rejected opens included, as long as all of them together, with the opens the chain refused, cost no more than a tenth of the balance the run started with. One that would take them over that stops the run, as any other failure does, and the log gives both figures.

   Twice FLOP's CLI ends without being able to say what happened, and the chain is watched until it shows:
   - *The CLI can't tell whether its open landed.* FLOP's SDK reports any open it could not confirm as "outcome unknown": a transaction the node dropped, say, or a connection that broke. When the chain shows no channel and the wallet's nonce and balance are as they were, the script watches the nonce, which every transaction of the wallet raises. An open can only land while its signed transaction is valid, and 560 blocks on it no longer can. If nothing has landed by then, nothing was sent as far as the chain goes: that miner is left out and the run goes on. If the open lands after all, the script goes by what the chain then shows. Four such attempts in a row end the run.
   - *The CLI ends while the channel is open.* After the turn FLOP's CLI looks for the settlement in finalized blocks, and when its connection to the node breaks it ends with "cooperative settlement outcome unknown". The miner can still settle. The script asks FLOPScan about the channel every 45 seconds, for the channel's 1200 blocks and 300 more. When the channel shows as settled, the session counts and the run goes on. When it was timed out and the escrow is back, that miner is left out and the run goes on. Nothing else is opened during a watch.

   It stops, whatever is left, when the escrow is still locked after such a watch, when FLOP's node can't be read for a whole watch, when the CLI ends without any result, when the failure is about the wallet's own funds, when the balance can't be read after the attempt, when the refused opens and failed sessions of the run cost more than a tenth of its starting balance, when FLOP's CLI is still running after the longest a session can take, and after any result it doesn't recognise.

   FLOP's CLI prints its result as one JSON object, and the libraries it uses can log lines around it, such as a line about the connection to the node closing after it. Since 0.4.14 the script takes the result only where exactly one object stands on lines of its own in all the CLI printed, starting in the first column as the CLI prints it: a settlement only from its standard output, a failure from either, and nothing at all after a crash. Lines around it don't matter, and an object inside a line of other text, such as a miner's reply, is not taken for it. Where there is no such object, or more than one, the result counts as unknown. Up to 0.4.13 a line after the result hid it. What this reading can't do is tell the CLI's object from one that FLOP's node put on lines of their own in a message the node library logged. So the run doesn't rely on it alone. It takes nothing from what a session's CLI printed until the CLI has ended, when the CLI's own result is there too and two objects make the outcome unknown. And it counts an attempt as one that sent nothing, or as an open the chain refused, only when the wallet's nonce and balance, read after the CLI has ended, agree. If the CLI prints what looks like its result and keeps running, the run waits for it, up to the longest a session can take; if it is still running then, the run stops, and exits only once the CLI has ended, holding the lock until then. Nothing new is opened meanwhile. It says what you can do: leave the window open, or close it. On Windows closing it ends the CLI too, at once, which costs nothing if the CLI was only closing its connection, but cuts off a settlement or refund still under way, and the escrow can then stay locked in the channel. Before the next start, look the wallet up on FLOPScan for a channel still open and check the balance; the next start replaces the lock that was left. A CLI ended from outside, from Task Manager say, prints no result of its own, and then such an object would stand alone: there too only the wallet's agreement lets the run go on. Otherwise it ends when the sessions asked for are done, when the balance can't cover another, or when the time is up. It also ends when no miner has been ready for 15 minutes and little is left: less than 1 FLOP to lock, or ready miners that ask more than the balance covers. With more than that left it keeps looking until the time is up. At the end it prints the totals: sessions, FLOP locked and paid out, fees, and compute.

Leave its window open and the computer awake: once it says a session is starting, FLOP's CLI has to keep running to settle or refund it. Between sessions, Ctrl+C stops it without cost. Everything it prints also goes to `auto.log`, and the faucet helper's lines go to `claim.log`, each with the date.

Options: `--hours N` or `--until HH:MM` for the window, `--sessions N`, `--prompt-file <path>`, `--document N`, `--max-level`, `--open-at N` (open at this level or lower from the start, above 30x only when the level is not climbing; 30 to 50), `--spend least` (lock only each miner's minimum), `--max-flop` (never lock more than this in a session, and leave out miners whose minimum is above it), `--min-flop` (never lock less than this), `--model`, `--prefer <miner>[,<miner>]`, `--yes`, `--plain` (no colours and no panel: see "The terminal display").

## All day

`npm run allday` starts `npm run auto` one run after another, and claims from the faucet only when the balance is spent:

```bash
npm run allday -- --prompt-file path/to/a-long-text.txt   # shows the plan, asks for "yes", then goes on for 24 hours
npm run allday -- --hours 48 --share-folder path/to/a-folder
```

- **One run after another.** Each run gets the time left, at most 24 hours, and the options given here: `--sessions`, `--max-flop`, `--min-flop`, `--max-level`, `--open-at`, `--spend`, `--prompt-file`, `--document`, `--model` and `--prefer`. They are checked against the same limits as in `npm run auto` before anything starts. `--hours` is 24 unless set, from 1 to 72. The next run starts after a pause of 1 to 5 minutes, drawn at random.
- **A claim only when the balance is spent.** A run it starts says, as it ends, whether the balance can still cover the first session of a run: 0.60 FLOP, or `--min-flop` or the lowest minimum any listed miner asks where that is more, with the worst-case fee at the typical fee level of the last 3 hours (the middle of the run's readings, as its plan prints it), or at `--max-level` where that is lower, since no session opens above it, and the 0.3 FLOP kept back. A run started with less ends straight after its plan. While a run waits it looks again every 5 minutes, and ends once the balance is spent, also after sessions of its own have settled. It never looks during a session, or while a channel or an open is watched. Only then does it start `npm run faucet:claim`, once. After a claim that ends without a payment it stops, and starts no other, with one exception: a claim that the faucet's rate limit ended, with nothing paid and nothing in the faucet's queue. Then it claims again once that claim would have asked again, no sooner, and the new claim goes on at the pace the last one had reached, every 30 minutes after the first hour, so that the two together never ask more often than one claim would. Such claims count among the 3 in any 24 hours. A run that stops on attempts that sent nothing, opens the chain refused or sessions that failed with their escrow back, with nothing locked, is no reason to claim: the next run decides.
- **At most 3 claims in any 24 hours.** A claim counts from the moment it starts, whatever comes of it, in a small file in the project folder. At the start it also reads this wallet's newest 40 transactions on FLOPScan, once, counts the faucet's grants of the last 24 hours, and goes by whichever count is larger. With 3 counted it waits until the oldest of them is 24 hours old, and 1 to 10 minutes more, drawn at random; if that is after its end, it ends. Each claim keeps the faucet's own wait, as always.
- **When it stops.** When a run stops with something to look at: an error (exit 1), or exit 3 with FLOP locked, the outcome unclear or a reason it doesn't know. After a run that stops with nothing locked, on attempts that sent nothing, opens the chain refused or failed sessions, it starts the next one after 5 to 15 minutes, drawn at random, and it stops after three such runs in a row. It also stops after a claim that ends without a payment (but for the rate limit above), when a run says the balance is spent again after a paid claim with no session settled since (no other claim is made), after three runs in a row that end within 2 minutes with nothing settled, and when its time is up. Ctrl+C starts nothing new: a run or a claim that is going is left to end by itself (a run doesn't stop during a session), and then it stops. Its own lines also go to `auto.log`.
- **One command at a time.** `npm run allday`, `npm run auto` and `npm run faucet:claim` each take a lock, the file `run.lock` in the project folder, and don't start while another command holds it. The runs and claims `npm run allday` starts are let through, and a dry run doesn't need the lock. A lock left by a process that is no longer running is replaced. If a command refuses to start and you are sure nothing else is running, delete `run.lock`.
- **A share folder.** With `--share-folder <path>`, a folder outside the project, it copies `auto.log` and `claim.log` there after each run and each claim, and writes nothing else there. Before each run and each claim it reads `settings.json` there, as data and nothing else: a plain file of at most 4 KB holding one JSON object. The file can only make the runs more cautious. `sessions` (1 to 40), `maxFlop` (0.05 to 1000) and `openAt` (30 to 50) count only where they are lower than what is given here, and `"pause": true` holds off any new run or claim until it is gone. A value of the wrong kind or outside its limits is left out, with a line in the log, and anything else in the file is ignored.

```json
{ "sessions": 10, "maxFlop": 2, "openAt": 30, "pause": false }
```

## The terminal display

In a terminal, `npm run auto`, `npm run allday` and `npm run faucet:claim` print their lines as before, in colour, and keep a small panel of 3 to 6 lines at the bottom of the window, updated in place. During a session of a run that `npm run allday` started, with the made-up figures of the demo, it reads:

```
NOW     SESSION 1 of up to 3 with demo-miner-1 (demo/model-8b), 1.11 FLOP | running 1 min 30 s, can take up to 25 min
FEE     29x last read, falling | goes at 30x or lower | lowest seen 29x
WALLET  42.00 FLOP | 0.95 FLOP kept back at this fee level
RUN     settled 0 | failed 0 | nothing locked | 2 h 54 min left
ALL DAY run 1 | 22 h 54 min left in all | claims 0 of 3 in 24 h, a slot is free | then: a claim if the balance is spent, else the next run
CTRL+C  do not press Ctrl+C: a session is in progress
```

- **A run** shows what it is doing (looking for miners, watching the fee level, a session with its miner, how long it has run and the longest it can take, or a channel or an open being watched, with the blocks and minutes left), the fee level, whether it is rising or falling, the level it goes at and the lowest seen, the balance and what is kept back for fees, the run's sessions that settled, failed or left FLOP locked, with their FLOP, the time left, and whether Ctrl+C is safe right now.
- **A claim** shows the tries so far, the faucet's last answer in plain words, a countdown to the next try, never sooner than the faucet's own wait, and the minutes left. The faucet doesn't say where a claim is in its queue, so neither does the panel.
- **`npm run allday`** shows the runs so far, the time left, the claims of the last 24 hours and when a slot is free, and what it does next. While a run or a claim it started has the window, the panel is that one's, with an `ALL DAY` line that gives the same facts.

Settled and paid are green; stops, failures and anything locked are red; waiting and warnings are yellow; details are dim. The words are the same as without colour. `npm run balance`, `npm run scout` and `npm run wallet:check` get the colours, and no panel.

The display only shows what the command already knows. It sends nothing and reads nothing, and nothing a run decides, spends or waits for depends on it. `auto.log` and `claim.log` stay plain text, with the same lines as before.

It is off when the output goes to a pipe or a file, and with any of these:

| Setting | Effect |
|---|---|
| `--plain` | No colours and no panel. `npm run allday -- --plain` passes it on to the runs and claims it starts |
| `FLOP_TOOLKIT_PLAIN=1` | The same, for every command started with it set. In PowerShell: `$env:FLOP_TOOLKIT_PLAIN = "1"` |
| `TERM=dumb` or `NODE_ENV=test` | The same |
| `NO_COLOR`, set to anything | No colours; the panel stays |

When it is off the output is exactly what 0.4.12 printed. A window narrower than 40 columns, or too short to leave 4 lines above the panel, gets no panel, only colours. The panel's lines are cut to the window's width and never wrap, it is drawn again when the window is resized, and it uses plain ASCII, so that the console of Windows PowerShell 5.1 shows it too. Before the question `Type yes to start:` the panel goes away, and whichever way a command ends it is cleared and the cursor shown again. Ctrl+C means what it meant before.

`TOOLKIT_ALLDAY_PANEL` is internal: `npm run allday` gives it to the runs and claims it starts, for their `ALL DAY` line, and each takes it out of its environment at once, so FLOP's CLI never gets it. There is no need to set it.

`npm run ui:demo` plays a short made-up run through the display, in about a minute: a search, a wait for the fee level, a session that settles, one that fails, a channel that stays locked, a claim that waits at the faucet, and Ctrl+C. Every name and figure in it is invented. It reads no `.env`, contacts nothing and spends nothing. `npm run ui:demo -- --fast` leaves out the pauses.

## What a session asks

A session sends one prompt and gets one reply. A cooperative settlement pays the miner the whole escrow whatever the session did.

- **The reply stays at 256 tokens.** FLOP's CLI 0.12.2 gives a reply 255 seconds when at least 525 seconds of the channel are left, and 60 seconds otherwise; a channel of 1200 blocks normally has that much left when its turn starts. 0.11.2 gave a reply 60 seconds in every case. Going over fails the session after the escrow is locked. In 46 settled sessions sampled on 7 Dec, a reply of that length took 7 seconds typically and up to 39.
- **By default the prompt is one short question.** It is put together at random from 40 everyday subjects, five ways of asking and four endings: 1,280 questions in all, so sessions seldom send the same text.
- **Nothing from this project is ever sent.** Up to 0.4.1 the default prompt was part of this README. That text is public, so the miner serving a session could look it up and tell which program the wallet runs. A session now sends the short question, or text of your own, and nothing else.
- **With `--prompt-file <path>` the model reads part of a text file of yours.** Compute is metered per token, read or written, and reading a few thousand tokens takes a miner a second or two, so this is where nearly all of a session's compute comes from. Any long text in plain prose will do: the longer the file, the more the excerpts differ from one session to the next, and up to 400,000 characters of it are used. For each session the script picks at random the paragraph the excerpt starts at, where in the last tenth of the room it ends, one of ten tasks (summarize it, outline it, write an FAQ and so on), the number in it ("in 4 bullet points") and a closing note. The excerpt goes between two marker lines, ends at the end of a line and never in an open code block, so the model answers the task instead of carrying on the text. The miner can read whatever is sent, so the file should hold nothing private and nothing published under your name.
- **The document is sized for the miner.** A channel can settle only as much work as the miner's calibrated rate allows for the blocks since it opened, and nothing once its 1200 blocks are up. FLOP's CLI waits for that many blocks to pass before it asks the miner to settle. So more text means a later settlement, and the settling itself comes on top: publishing the evidence, then the transaction. That part differs from miner to miner. On 10 Dec some miners took 170 blocks from open to settlement and others 600. The script reads the miner's rate and its settlings of the last 80 minutes from FLOPScan, and the model's compute per token and price from FLOPScan's model list. It then sizes the text so that its work may settle some blocks after the open: as many as the miner's slower settlings leave of 960 blocks, four fifths of the lifetime, but never fewer than 60 and never more than 300. A miner with fewer than three recent settlings to go by gets 60, which was the figure for every miner up to 0.4.6. At most 9,000 tokens are sent (`--document N` lowers that). If a session sized for more than 60 blocks fails after its channel opened, every later session of that run goes back to 60. If any of those figures is missing, or the channel has too little room, it asks the short question instead, and the plan and the start of the session say why. FLOPScan's model list is asked for up to five times, and if it still doesn't load, the one from the last search is used.

- **How much fits.** The script counts tokens cautiously, one for every 3 plain characters and two for every other character, so 9,000 tokens are about 27,000 characters of English and usually about 7,000 real tokens. Two limits stand behind that figure. The prompt is one command-line argument, and Windows allows 32,767 characters for a whole command line, so a prompt is kept to 30,000, with quotes and backslashes counted twice. And FLOP's published serving limits (`releases.json`) allow at least 16,384 tokens of prompt and reply for every model they list. Text made mostly of digits or symbols can come to more real tokens than the count allows for, so ordinary prose is the safe choice.

## Tested live on FLOP Testnet

In December 2026:

| Step | Result |
|---|---|
| Faucet claim | The faucet stayed congested for about 2 hours. The claim was paid on attempt 220, with no duplicate claim. |
| Paid session, signed offer | 0.9 FLOP was escrowed with a Testnet miner. One turn of 256 tokens was verified and the channel settled cooperatively on-chain. |
| Paid session, force-open | 9.6 FLOP was escrowed with a miner checked live minutes earlier. It settled cooperatively about 2 minutes after opening, at a time when roughly two in three large channels across the network were not settling. |
| Busy network, fee level near 5x | A 9.7 FLOP force-open was accepted and then refused, because the miner wanted about 16 FLOP to cover its fees at that level. The escrow came back after the channel timed out, at a cost of about 0.16 FLOP in fees. Minutes later, 9.6 FLOP through another miner's signed offer settled cooperatively. |

The scout was tested end to end against mocked copies of the public APIs, its channel-ID derivation matches real settled channels on-chain, and its fee-level reader was checked against FLOP's public node.

The auto-session's decision code was replayed against 13 hours of real fee levels, sampled every 5 seconds on 6 Dec 2026: 43 three-hour windows, one starting every 10 minutes, with a balance of one faucet claim plus change. Every window got a session, and what was kept back always covered the fee, including when the CLI took twice as long as estimated.

| Seconds from start to open | Wait for a dip (typical / 9 in 10 / longest) | Open fee (average / highest) | Fee when starting at a random moment |
|---|---|---|---|
| 12 | 4 / 29 / 69 min | 1.34 / 1.99 FLOP | 3.66 FLOP |
| 20 | 4 / 29 / 69 min | 1.70 / 2.41 FLOP | 3.75 FLOP |
| 30 | 4 / 29 / 69 min | 2.16 / 3.17 FLOP | 3.82 FLOP |
| 45 | 21 / 72 / 112 min | 3.01 / 3.57 FLOP | 4.13 FLOP |

That was a calm stretch. In the six hours after it the typical level was about 390x and miners asked 4.5 FLOP or more. The same replay over 24 two-hour windows that started in and around the afternoon stretch with almost no dips, with a 4.5 FLOP minimum, waited far longer: typically about an hour and up to two, for an average fee of 1.4 to 2.1 FLOP against about 4.9 FLOP at a random moment. With a 20-second CLI delay, 4 of 24 two-hour windows found no moment at all; every three-hour window found one.

The rest of the auto-session was tested against stand-ins for the node, the public pages and the CLI: settling on a dip, no dip, free failures retried on another miner, refunds, an escrow that stays locked, an outdated CLI, a slow CLI, a node that drops out, and a key press of Ctrl+C during a session. Since 0.4.0 the stand-in miners sign their proofs with real keys, and the tests add: forged, stale and oversized proofs, a proof for another account or model, an offer taken just before the open, a result the CLI loses but FLOPScan has, the CLI's 50x refusal, and the sizing of the document. The proof check was also run on two real proofs from a Testnet miner, one of each version, and on ten wrong variants of each. Its balance reader was checked against FLOP's public node and its commands against CLI 0.11.1. Since 0.4.2 the tests add: the plan when fees are calm, the default short question, the choice among suitable miners being left to chance, and the faucet helper's loop against a stand-in faucet and balance, including a payment that lands after an uncertain answer. Since 0.4.3 they add: several sessions in one run, each at its miner's minimum and with another miner; a balance that runs out; the first session's lock; a failure in a later session; free failures after a settled one; no fitting miner for what is left; time running out between sessions; the order of miners by compute and by what a session takes from the balance; the lock where a miner asks next to nothing; and prompts of 9,000 tokens, including a text full of quotes that has to be cut to fit a command line.

On 7 Dec 2026 (UTC) version 0.3.2 ran on the live network from Windows. The first attempt found no live offer left for its miner and cost nothing; the next, with another miner, settled about a minute after it opened.

On 8 Dec 2026 (UTC) version 0.4.0 ran on the live network from Windows. Its first search planned a short question without saying why, most likely because FLOPScan's model list didn't load in time; it was stopped at the question and run again. The second run sent a task and the README to a miner with an 8B model, and the session settled cooperatively, with the proof and offer checks passing. The model carried on the README text, which had been cut mid-sentence, instead of doing the task. 0.4.1 deals with both problems.

On 9 Dec 2026 version 0.4.1 ran live with `--document 0`: one short question to a miner serving a 1.7B model, settled cooperatively. Two things went wrong around it. The faucet answered attempt 100 with an uncertain outcome and paid 13 seconds later, and the helper went on asking because nothing told it. And with the fee level at 1.0x, the plan gave the fee and escrow for 30x, the highest level it would have accepted. 0.4.2 deals with both.

0.4.3 changes how sessions are sized and how many a run opens. Those parts have been run against the stand-ins only, not yet on the live network; the commands a session runs are the same as before.

On the evening of 9 Dec 2026 a dry run of 0.4.3 with a full balance found 249 miners asking little enough and not one with a good record. FLOPScan showed why. About 400 channels a minute were opening, and of 1,300 sessions opened 35 to 76 minutes earlier, 62% had settled within 20 minutes, 2% later, 16% had timed out and 20% were still open. The ones that settled took about 7 minutes, typically, and 13 for one in ten, where a minute or two had been usual. The record rule in use since 0.4.0 counted every session still open after 4 minutes against its miner, so it failed nearly all of them. And 0.4.3 looked at the same top-ranked miners in every search. An hour later settling was back to 3 to 5 minutes, and of 96 active miners about 7 had 9 in 10 of their sessions settle, by the old rule or the new one: good miners were few that evening whichever way they were counted. 0.4.4 judges the record over a session's whole lifetime as well, and moves on from miners it has just found wanting.

Later that evening 0.4.4 ran live from Windows with a 10 FLOP wallet and a text file of its own. Two sessions settled, with miners serving a 14B model; FLOPScan credited each with about a hundred thousand G_n, for a few thousand tokens of text read. The script's cautious count of those tokens came out about 40% above the real one, so the plan's `Work` figure is an upper bound. The third open, with a miner serving the 32B model, was refused by the chain with `MinerCapacityFullyReserved`, which cost the open fee and nothing else; the run stopped there, as it then did after any failure with a cost. Started again, it chose another 32B miner, and the chain refused that open too. 0.4.5 checks a miner's capacity before opening, and goes on after such a refusal. Runs of 0.4.5 were then reported to end on an API error, and 0.4.6 goes on after a failed session that leaves nothing locked and tries a failed read at the start again. On 10 Dec 0.4.6 ran live: its sessions settled, and an open the chain rejected because another session had used the offer first cost its fee and did not end the run. That run showed two more things. The miners most often ready had low calibrated rates, and their sessions carried about a fifth of the text the faster miners got, because every session was sized to settle 60 blocks after its open whatever the miner; they settled hundreds of blocks later anyway. And three searches that followed long sessions found no offers at all: the script counted the head on at a block a second while blocks took about 1.4, so by then it took every offer to be about to expire. 0.4.7 sizes the text by each miner's own settling times and measures how long a block takes. Their tests add: a miner that settles everything slowly, one that settles too late, one that stopped settling, a busy miner whose channels fill several pages, a search that reaches a good miner behind twenty poor ones, the plan's pace, a miner whose capacity fills up, a refused open, a session refunded after its miner's endpoint failed, the same with FLOPScan down or behind, an escrow that didn't come back, a balance that can't be read, three failures in a run, an endpoint error before any channel, miner lists and a node that fail at the start, miners that settle fast and slowly with the text each gets, a failed session after which the texts get shorter, slow blocks with a long session before a search, and a page of the offer feed that loads at the second try.

On 11 Dec FLOP's faucet page gave new rules for refills. A refill is twice what the wallet spent on sessions since its last grant, and 10 FLOP at the least. It needs a session that settled since that grant, with 0.425 FLOP or more paid to miners. It has no fixed wait, and one wallet can receive up to 1,000 FLOP in 24 hours. The same page limits grants to 3 for one IP address and 20 for one range of addresses in 24 hours, so people who share a connection share those. So a wallet can claim before a run and again after it, a few times a day. The faucet also takes agents' claims into a queue: it answers with a receipt, and the CLI asks about that receipt instead of sending the claim again. FLOP's CLI does this from 0.11.2, and 0.4.8 moves to it. The claim helper was then run through FLOP's real CLI and SDK against a stand-in faucet on the same machine: a claim paid within one call, one that waits in the queue through several calls and is asked about with the same nonce each time, a busy faucet, a faucet without the queue, and a refusal because no session had settled. A claim through the real faucet's queue has not been run yet.

That evening the faucet turned claims away before its queue for hours: `The claim queue is full. This attempt did not reach the faucet.` Which claim gets through then is not something a client can see or steer; FLOP's guide for agents says to wait the time the faucet names and send the same claim again. Up to 0.4.8 the helper waited up to a minute longer than that, paused half a minute after a try that had sent no claim at all because the faucet's status didn't load, and gave up when that happened five times in a row. 0.4.9 keeps to the faucet's wait, tries again soon when nothing was sent, goes on until its time is up (6 hours by default), and prints what the faucet answered and a count of the answers.

The same evening runs of 0.4.9 found no miner for hours. FLOPScan and FLOP's node showed why. A block took 2 to 3 seconds, so a channel's 1200 blocks lasted about an hour. Of sessions old enough to have run out, about half had settled and a third had timed out, and of the 33 busiest miners none had settled 9 in 10 of its recent sessions, four had settled 8 in 10. FLOP's offer feed, 37,000 offers and about 37 MB to read whole, answered `503` for minutes at a time, and on a 10 Mbit line it mostly didn't load. 0.4.10 lowers the bar on such a night, reads the more reliable miners' records first, and reads only the newest part of the feed. Its tests add: miners that settle 8 in 10 and 6 in 10, a good miner among them, the order in which records are read, two to four sessions sharing a balance, a run with time for one session, a small balance, `--max-flop` and `--spend least`, and a feed with publishing times, 21 and 121 pages long, with a page that fails. None of this has run live yet.

On the night of 12 Dec runs of 0.4.10, started one after another by a loop, each ended early. Two stopped over an open that FLOP's CLI reported as "outcome unknown" and that never landed: nothing had been sent, and nothing was spent. One stopped over a session whose channel was still open when the CLI gave up; its miner settled it later the same hour. And with `--max-flop` set, the sessions of a run shared out that one amount between them, not the balance. 0.4.11 watches the chain in both cases and takes `--max-flop` as the limit for one session. When it was published these parts had been run against the stand-ins only; what has run live since is below.

On the live network, runs of 0.4.11 have since settled sessions, and its claim helper has had a claim paid. Its open watch has run: FLOP's CLI could not tell whether an open had landed, nothing of it was on the chain, and the run left that miner out and went on. Its channel watch has not been needed yet, so it has still not run live. A run stopped after a session whose turn failed, though FLOP's CLI had the escrow refunded and FLOPScan showed the channel timed out: at that fee level the open and the refund cost more than the fixed 0.25 FLOP such a failure could cost.

0.4.12 adds `npm run allday`, `--open-at` and the lock that lets one command run at a time. A failed session with its escrow back is judged by the fee levels of that session, and a balance is judged spent at `--max-level` at most. None of it has run live yet. Its tests drive the all-day loop with stand-ins for the runs, the claims, FLOPScan and the clock. The rows of FLOPScan's list of a wallet's transactions have been seen, but not what holds them, so its count of the faucet's grants has not been checked against a real answer, and Ctrl+C has not been tried on Windows.

0.4.13 adds the terminal display. Its tests ran the real commands against stand-ins for FLOP's node, the public pages, the miners, FLOP's CLI and the faucet: with the display off the output and the log files were those of 0.4.12 byte for byte, with it on the log files were, and a terminal simulator showed one panel at most, at the bottom, through resizes and the output of the runs `npm run allday` starts. It has not yet been seen in a real Windows console, nor on the live network.

On 16 Dec a run of 0.4.13 on the live network had an open refused by the chain for a full miner. FLOP's CLI printed the refusal, and after it the node library it uses logged a line as the connection closed. The script then took the CLI's result only where it was the last thing printed, so it found none: it watched for a channel for that channel's whole lifetime, said the escrow was locked, and stopped. Nothing was locked. 0.4.14 reads the result whatever lines come around it, takes nothing from it before the CLI has ended, and takes a refusal only when the wallet bears it out (see point 8 above). It also moves to FLOP's CLI 0.12.2 and SDK 0.17.2, and checks that the installed CLI and SDK are those versions before anything is spent, naming the one that is not; keeps the faucet helper from asking again soon after a rate limit or a refusal that names no wait (after a rate limit, 10, 20, then every 30 minutes, and `npm run allday` claims again after one no sooner); and shows FLOP's CLI's line ends cleanly with the display on. Its tests ran against the stand-ins: the CLI's result with log lines before and after it, objects from outside that must not be taken for it, refusals at fee levels from 1x to 50x with escrows close to the fee, a payment that lands between two readings, a balance that can't be read, and an open the chain took that the CLI reported as refused. None of it has run live yet.

## Quick start

You need Node.js 22 or later.

```bash
npm ci --ignore-scripts        # exactly the versions in package-lock.json: FLOP's CLI, plus two wallet libraries; again after each update
cp .env.example .env           # then set your wallet file path and password
npm run wallet:check           # offline: do the file and password match?
npm run balance                # your balance and FLOPScan link
npm run faucet:claim           # before a run, and again once a session has settled
npm run auto -- --dry-run      # the hands-off way: check everything, spend nothing
npm run auto -- --prompt-file path/to/a-long-text.txt   # sessions one after another while the balance lasts
npm run allday -- --prompt-file path/to/a-long-text.txt # runs all day, and claims only when the balance is spent
```

Without `--prompt-file` each session asks one short question, which is far less compute. To do it by hand instead, run `npm run scout -- --amount 1` and then the command it prints. On Windows PowerShell, use `copy` instead of `cp`, and `npm.cmd` instead of `npm`.

## Commands

| Command | What it does | Needs |
|---|---|---|
| `npm run wallet:check` | Offline wallet file and password check | Wallet settings |
| `npm run balance` | Balance and FLOPScan link, without the password | `FLOP_KEYSTORE` |
| `npm run faucet:claim` | Claims Testnet FLOP and keeps trying until the payment arrives, for 6 hours unless told otherwise; a refill needs a settled session since the last grant; options `--minutes N` (max 720) and `--nonce N` | Wallet settings |
| `npm run scout` | Ranks miners by recent settled sessions of your size, offers first, checks the best live and prints a command plus a backup; options `--amount`, `--minutes`, `--model`, `--top` | Nothing |
| `npm run auto` | Waits for a low fee level, then runs sessions through signed offers, one after another, each with its share of the balance, and reports each result and the totals; `--dry-run` checks everything and spends nothing | Wallet settings (the password only reaches FLOP's CLI) |
| `npm run allday` | Runs `npm run auto` one run after another, for 24 hours unless told otherwise, and claims from the faucet only when a run says the balance is spent, at most 3 times in any 24 hours; options `--hours N` (1 to 72), `--share-folder <path>` and those of `npm run auto` | Wallet settings (the password only reaches FLOP's CLI) |
| `npm run flop -- …` | FLOP's official CLI, with a clean environment | Nothing |
| `npm run flop -- --wallet …` | The same, with the wallet attached; `session run` and `faucet request` only | Wallet settings |
| `npm run ui:demo` | Plays a made-up run through the terminal display; contacts nothing; `--fast` leaves out the pauses | Nothing |

All of them but `npm run flop` take `--plain`: no colours and no panel (see "The terminal display").

A paid session, with the values the scout prints:

```bash
npm run flop -- --wallet --network testnet session run --via offer \
  --miner <miner-address> --endpoint <miner-endpoint> --model <exact-model-name> \
  --max-flop <amount> --max-tokens 256 --max-duration 1200 \
  --prompt "<the short question the scout prints>" --json
```

Success prints `"cooperative": true` and `"verified_turns": 1`. The reply text itself doesn't matter; it may ramble until the token limit, and nothing in it should be taken as a fact about FLOP or this toolkit. The scout picks the question at random each time it runs.

Run the scout's backup command only if the first one failed without printing a channel ID. If a result prints a channel ID, that channel holds your escrow, so check it on FLOPScan before running anything else.

## Configuration

Everything lives in `.env`. Copy `.env.example` to start.

| Setting | Purpose |
|---|---|
| `FLOP_KEYSTORE` | Full path to the wallet's JSON export, kept outside the project |
| `FLOP_KEY_PASSWORD` | Its password, in single quotes. Without them, everything after a `#` is dropped |
| `FLOP_INDEXER_URL` | Where `--via offer` looks up miners' signed offers (FLOP's official feed by default) |
| `FLOP_RPC_TIMEOUT_MS` | How long the CLI waits to connect to FLOP's node |

## Session tips

- **Check the miner within about 10 minutes of running.** Miners go from healthy to overloaded quickly, and a directory can show a miner as ready while it isn't serving.
- **Don't trust a directory's minimum escrow.** It can lag far behind what a miner accepts right now. A signed offer's minimum is the miner's current price.
- **Copy the model name exactly** as the miner's endpoint reports it. The CLI compares it character for character, and only after the escrow is locked.
- **Leave room for the fee.** An offer open costs about 0.012 FLOP times the fee level of the block it lands in, which can be several times the level you just read. `npm run auto` keeps the fee back for this; by hand, check the level with the scout and keep back at least three times the fee it implies.
- **Don't press Ctrl+C once a session starts.** The CLI reclaims a failed session's escrow itself, but only while it keeps running.

## Project structure

| File | Job |
|---|---|
| `scripts/flop.mjs` | Locked-down launcher for FLOP's CLI |
| `scripts/check-wallet.mjs` | Offline wallet check |
| `scripts/balance.mjs` | Balance check from the public address |
| `scripts/claim-faucet.mjs` | Faucet helper |
| `scripts/scout.mjs` | Read-only live miner scout |
| `scripts/auto.mjs` | Fee-level watcher that runs sessions and spends the balance over them |
| `scripts/cli-json.mjs` | Reads FLOP's CLI's JSON result out of all it printed, for the watcher, the balance check and the faucet helper |
| `scripts/capacity.mjs` | Read-only check of a miner's free capacity, with FLOP's SDK, for the watcher |
| `scripts/allday.mjs` | All-day command: runs one after another, and a claim when the balance is spent |
| `scripts/lock.mjs` | One command at a time, and a run's result for the all-day command |
| `scripts/display.mjs` | Terminal display: colours, and the panel at the bottom of the window |
| `scripts/ui-demo.mjs` | The display's demo, with made-up data |

## Security notes

- Git ignores `.env`, local tool settings and every JSON file except the two package files, since a wallet export is a JSON file under any name. Keep the wallet export in a folder outside the project.
- Nothing here needs a seed phrase or an API key. The launcher won't print or export keys, and it hands the wallet to `session run` and `faucet request` only. FLOP's CLI has many other commands that sign, such as making session keys, funding other accounts and building transactions; to use one with your wallet you would have to run the CLI yourself.
- Installs use `--ignore-scripts`, so downloaded packages can't run setup code, and FLOP's CLI is pinned to a tested version.
- The auto-session reads only the public address from the wallet file. The password goes to FLOP's CLI alone, through the launcher, exactly as in a session you start yourself. Its own requests are read-only, and values taken from public pages are checked for shape before they are passed to the CLI as arguments, never through a shell.
- A miner's endpoint is believed only after its proof checks out: an answer to a challenge made up on the spot, for this chain and the miner's account, signed by the session key named in the miner's signed offers. FLOP's SDK does the signature check. Proof requests don't follow redirects and stop reading at 16 KB.
- The scout and the balance check never read the password. Everything they download is treated as data. The command the scout prints is built only from values that passed a shape check, because it is meant to be pasted into a shell. The scout's only request to FLOP's node is a read of the fee level; it signs nothing.
- A session's prompt goes to the miner that serves it; the chain records how much compute the session used, not its text. By default the prompt is a short question put together at random. Nothing from this project is sent, because its text is public and would tell the miner which program the wallet runs. Part of a file given with `--prompt-file` is read by the miner too, so it should hold nothing private and nothing published under your name.
- Every copy of the toolkit acts for itself. It has no shared keys, accounts or servers, reports nothing to anyone, and leaves the choice among suitable miners to chance, so that people running it don't all open with the same miner. What a session locks is the miner's own minimum, and the first session's figure is drawn for each run, so the sessions carry no amount of this project's own.

## Status

- **Testnet only.** FLOP's Testnet tokens are for testing.
- **Pinned to FLOP CLI 0.12.2 and the SDK it uses, 0.17.2.** Sessions have run live with 0.11.2 and 0.16.1. The newer pair was read change by change before the move, and the integrity of both packages in `package-lock.json` was checked against the public registry; neither has run live with this toolkit yet. Update it when FLOP announces a required change. If a command stops with `RUNTIME_INCOMPATIBLE`, FLOP has upgraded the network and the CLI needs a newer release; nothing was signed or sent.
- The earlier AI agent was removed in 0.2.0; see the note at the top and [CHANGELOG.md](CHANGELOG.md).
