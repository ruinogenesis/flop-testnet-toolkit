# Changelog

## 0.4.14 (16 Dec 2026)

On 16 Dec a run of 0.4.13 on the live network had an open refused by the chain for a full miner. FLOP's CLI printed its result, and after it the node library the CLI uses logged a line as the connection closed. The run took the CLI's result only where it was the last thing printed, so it found none: it watched for a channel for that channel's whole lifetime, said the escrow was locked, and stopped with exit 3. Nothing was locked. Had the result been read, the run would still have stopped: a refused open counted as one only when it cost under 0.1 FLOP, which fits fee levels up to about 8x. Above that, one went on only as a failed session that cost less than half the escrow, and with nine tenths of the escrow or more gone, the run watched for the channel's whole lifetime first.

**Changed**

- FLOP's CLI 0.12.2 and SDK 0.17.2, from 0.11.2 and 0.16.1. CLI 0.12.2 supports runtime 1014057, which FLOP has announced as a candidate with no date, as well as 1014049; 0.11.2 refuses 1014057 with `RUNTIME_INCOMPATIBLE`. The commands this toolkit runs are used as before. A reply now gets 255 seconds when at least 525 seconds of the channel are left, and 60 otherwise; 0.11.2 gave it 60 in every case. Nothing in the toolkit waits on the reply by a clock of its own: a miner that doesn't answer is given up on after 255 seconds instead of 60, and the escrow comes back as before. The rate limit of the faucet's gateway (HTTP 429 with a Ray ID, no wait named) now comes with a nonce to retry with, where 0.11.2 said to fix the request; the claim helper asks again after it only at the pace below. In `package-lock.json` the two FLOP packages change, and `ws`, which the polkadot libraries use, from 8.23.1 to 8.23.2 within the same range; nothing is added or removed, and no package has an install script. The fees for an open and a refund were measured on runtime 1014049 and are to be measured again on 1014057.
- Auto-session: FLOP's CLI's result is read with other lines before and after it (`scripts/cli-json.mjs`). It is the one JSON object that stands on lines of its own in all the CLI printed, starting in the first column as the CLI prints it: a settlement only from standard output, a failure from either. No such object, more than one, or a crash report from Node, and the result counts as unknown. An object inside a line of other text, such as a miner's reply, is not taken for it. One that FLOP's node puts on lines of its own in a message the node library logs can't be told from the CLI's by reading alone: beside the CLI's own result it makes two, and so an unknown outcome, and the two changes below keep it from counting for anything on its own. The decisions read the message of that result alone, never the rest of what the CLI printed. `npm run balance` and `npm run faucet:claim` read FLOP's CLI the same way, and never take an object out of a crash report.
- Auto-session: nothing is taken from what a session's CLI printed until the CLI has ended. Up to 0.4.13, once it had printed what looked like its result and not ended 30 seconds later, the run stopped reading it and went on: words of FLOP's node that the node library logged early in a session, in the shape of "nothing was submitted", could then pass for the CLI's result, and the run could open another session while this one's open was still to land. Now it waits for the CLI, up to the longest a session can take. If the CLI is still running then, the outcome counts as unknown and the run stops, whatever FLOPScan shows; it waits for the CLI to end before it exits, holding the lock, so that nothing else of the toolkit starts while that CLI can still sign. The CLI is not stopped: that could cut off the refund it gets for a failed session. Meanwhile the run says that nothing new is opened, how long ago the session started, that the window may be left open (the run then exits by itself once the CLI has ended) or closed, what closing it does (on Windows it ends the CLI too, at once, which can cut off a settlement or refund still under way and leave the escrow in the channel), and what to check before the next start: the wallet on FLOPScan for a channel still open, and the balance.
- Auto-session: a refused open counts as one only when the wallet bears FLOP's CLI out. The balance was read as the attempt began and again after it, after the CLI ended; the nonce went up by exactly one; the balance went down, by no more than an open's fee at the highest fee level seen for the attempt and half as much again (0.1 FLOP at the least), and by less than the escrow; it was the same when the open was seen landing; and FLOPScan shows no channel, or doesn't answer. With half the escrow or more gone, as an open's fee at a high level comes to with a small lock, FLOPScan has to answer, and show no channel, each time it is asked over 3 minutes. Where any of that fails or can't be read, the outcome counts as unknown: the run watches where the escrow may be out of the wallet, then stops. A refusal that cost less than 0.1 FLOP, or half the escrow or more, counts among the 3 refusals a run allows; one in between counts as a failed session, as in 0.4.13. What the refusals cost now counts with the failed sessions towards the tenth of the starting balance that they may cost in all.
- Auto-session: an attempt counts as having sent nothing only when the balance and nonce were read again after it and show nothing sent. Up to 0.4.13 the CLI's word was enough where it said so, even with the balance unread.
- Auto-session: the offer check takes FLOP's CLI to be too old only from what it prints on standard error, not from the miners' offers it prints on standard output. For a session, only the CLI's own result counts for this, and "Nothing was spent" only where the balance and nonce, read again, show that. A session that failed that way and cost something stops the run as well, rather than counting as a failed session to go on after, and the run says to update before the next one.
- Auto-session: a run that stops because its refused opens and failed sessions cost more than a tenth of its starting balance in all leaves the reason `fees` for `npm run allday`, with nothing locked; up to 0.4.13 that stop's reason was `failed`, with FLOP possibly locked. A balance that can't be read after an attempt is the reason `unread`, and a session's CLI still running the reason `cli-running`, both with FLOP possibly locked. `npm run allday` ends the day after each of these, as it did.
- `npm run auto`, `npm run allday` and `npm run faucet:claim` check, before anything else, that FLOP's CLI and SDK in `node_modules` are the versions `package.json` pins, from their own `package.json` files, and stop with `Run: npm ci --ignore-scripts` (`npm.cmd` on Windows) when they are not, as after an update without the new install. The line names the package that is not right, the CLI or the SDK. A `package.json` with a byte-order mark is read; one that names no version, or an installed package whose version can't be read, stops the command too, with a line that says so.
- Faucet helper: a rate limit that names no wait is tried again after 10 minutes, then 20, then every 30, at most a fifth longer each time and never sooner, until the time is up: at most 13 requests in the 6 hours a claim runs by default, and 25 in 12. That holds where FLOP's CLI 0.12 now gives a nonce to retry with, and where the claim may be in the faucet's queue (then only that same claim is asked about). Where the faucet says when its shared daily cap frees (`next_free_at`), the next try comes 1 to 2 minutes after that time, if that is later. When the next try would come after the run's end, the claim stops and says when to try again, no sooner. Once the rate limit has turned a request away, any later refusal that names no wait is paced the same way. Any other refusal that names no wait is tried again after 1 minute, then 2, 5, 10, 20 and 30, at most a fifth longer each time; up to 0.4.13 such a refusal was tried again every 21 to 25 seconds. A wait the faucet names is followed as given, however short, as before: the next try comes 1 to 5 seconds after it. So is a wait the faucet's gateway names when FLOP's CLI can't read the faucet's limits, which is now kept as well. A claim in the faucet's queue is asked about every 12 seconds or so and an uncertain one every 30, as before.
- `npm run allday`: after a claim that the faucet's rate limit ended, with nothing paid and nothing in the faucet's queue, it claims again once that claim would have asked again, no sooner, and the new claim goes on at the pace the last one had reached, so that the two together never ask more often than one claim would. Such claims count among the 3 in any 24 hours. The claim leaves what it needs for this in `claim-result.json` in the project folder. After any other claim that ends without a payment it stops, as before.

**Fixed**

- With the display on, a carriage return before a line feed in what FLOP's CLI prints showed as `?` at the end of the line. It now goes through; any other carriage return is still shown as `?`. With the display off nothing changes.
- Auto-session: where the balance could not be read after a failed attempt, the stop said "The balance has not changed". It now says that what the attempt cost, and whether the escrow left the wallet, are not known.
- Auto-session: a session that FLOPScan shows settled, with no cooperative settlement read from FLOP's CLI, was reported "SETTLED on-chain, though the CLI ended without saying so", also where the CLI had printed a settlement beside an error object, or one that was not cooperative. It now says what was read: no result, a failure, or a result that shows no cooperative settlement with a verified turn.

**Tested**

- Against stand-ins, as in 0.4.13, which all still pass, and with new ones: FLOP's CLI's result followed by the node library's log line, as on 16 Dec, printed in two pieces; a log line before it, and on both sides; `\r\n` line ends; an object of the CLI's shape on a line of its own beside the real one; one inside a miner's reply; a crash report with an object in it; several objects; a result cut off; and text that opens 100,000 objects without closing one. Refusals at every fee level from 1x to 50x; a 0.60 FLOP escrow at 45x, where the fee comes to nine tenths of it, and at 50x, where it comes to more than all of it; a grant that lands between the two readings; a balance that can't be read after the attempt or as it began; a nonce that moves by two; an open the chain took with its escrow that FLOP's CLI reported as refused; three refusals in a run; and refusals that take the run past a tenth of its starting balance. Words of FLOP's node logged early in a session in the shape of the CLI's "nothing was submitted", with the open landing a minute later, with the CLI then running on for 50 minutes, and with the channel settling while it runs; Ctrl+C during that wait; a result cut off whose last inner object is complete; a settlement followed by an error object; FLOPScan failing partway through the 3-minute check; a balance unread as an attempt began; a refusal naming a channel; and `--prefer` naming a refused miner. The faucet helper against every refusal and rate limit FLOP's CLI 0.12.2 can report, with and without a named wait, alone and mixed, counting its requests in 30 minutes, 6 and 12 hours; a time the shared cap frees inside the claim's time and after it; and `npm run allday` with its claims against a rate limit for over 6 hours and then a payment, counting the requests of both claims in any 6 hours. A session settled on-chain where FLOP's CLI printed a failure, or nothing. An object in the shape of a settlement early in a session whose open the chain refused. The installed versions against the pins, with a byte-order mark, a pin missing, and package files that can't be read. The pins, the lock and what `npm ci --ignore-scripts` installs, against the integrity the public registry gives for the two FLOP packages. Carriage returns in FLOP's CLI's output, cut between two pieces of output, and with the display off.

**Not yet run live**

- All of it. FLOP's CLI 0.12.2 and SDK 0.17.2 have not run a session or a claim with this toolkit; their commands and output were read in the published packages. When runtime 1014057 goes live, what it charges for an open and a refund, and whether a refused open still pays the whole open fee, are not known: a refused open that cost nothing would stop a run, since the balance could not bear it out. The tests ran on Node 24, not 22.

## 0.4.13 (15 Dec 2026)

Up to 0.4.12 a command printed one line after another, and what a run was doing at that moment, how much time was left and whether Ctrl+C was safe had to be read out of the last few lines. Under `npm run allday` a run's lines and the all-day command's ran together.

**Added**

- A terminal display for `npm run auto`, `npm run allday` and `npm run faucet:claim`. The lines scroll as before, in colour, and a panel of 3 to 6 lines stays at the bottom of the window, updated in place. A run's panel shows what it is doing (looking for miners, watching the fee level, session N of up to M with which miner, how long it has run and the longest it can take, or a channel or an open being watched, with the blocks and minutes left), the fee level, rising or falling, the level it goes at and the lowest seen, the balance and what is kept back, the run's sessions that settled, failed or left FLOP locked, with their FLOP, the time left, and whether Ctrl+C is safe now. A claim's panel shows the tries so far, the faucet's last answer in plain words, a countdown to the next try, never sooner than the faucet's own wait, and the minutes left. `npm run allday` shows the runs so far, the time left, the claims of the last 24 hours and when a slot is free, and what it does next; a run or a claim it starts shows those facts in a line of its own panel.
- Colours: settled and paid in green, stops, failures and FLOP locked in red, waiting and warnings in yellow, details dim. Colour is put around a line; the words are those of 0.4.12. `npm run balance`, `npm run scout` and `npm run wallet:check` get the colours, and no panel.
- `npm run ui:demo`: a short made-up run played through the display, with a search, a wait for the fee level, a session that settles, one that fails, a channel that stays locked, a claim that waits at the faucet, and Ctrl+C. Every name and figure in it is invented. It reads no `.env`, contacts nothing and spends nothing. `--fast` leaves out the pauses.
- `--plain` for every command but `npm run flop`: no colours and no panel. `npm run allday -- --plain` passes it on to the runs and claims it starts, without showing it in their command lines.

**How it behaves**

- On only when the output goes to a terminal. With the output piped or sent to a file, with `--plain`, with `FLOP_TOOLKIT_PLAIN=1`, with `TERM=dumb` or with `NODE_ENV=test`, it is off and the output is byte for byte that of 0.4.12. Colour goes only to a stream that is a terminal: with standard error sent to a file, nothing in it is coloured. `NO_COLOR`, set to anything, turns the colours off and keeps the panel. A window narrower than 40 columns, or too short for the panel and 4 lines above it, gets no panel and keeps the colours. Panel lines are cut to the window's width, never wrapped, and drawn again when the window is resized. Plain ASCII only, so that the console of Windows PowerShell 5.1 shows it.
- It only shows what a command already knows. It reads nothing and sends nothing: no request to FLOP's node, the faucet, FLOPScan, the offer feed or a miner, and nothing is reported anywhere. Nothing a run or a claim decides, spends, waits for or sends depends on it, and it never stops one: an error in it turns it off for the rest of the command, which goes on as with the display off. `auto.log` and `claim.log` get the same lines as in 0.4.12, without colour.
- While it is on, what FLOP's CLI prints under `npm run auto` and the faucet's answers reach the terminal with their control characters shown as `?`, so that they can neither move the panel nor pass for it. The log files get them as they came.
- One panel at a time. Under `npm run auto`, FLOP's CLI prints through the run's own writer, which takes the panel away for each piece of output and puts it back once a line has ended. `npm run allday` takes its panel away and leaves the window to a run or a claim while it goes; a line of its own from that time, such as the one after Ctrl+C, is printed once that has ended (in `auto.log` it has its usual place). The panel goes away before the question `Type yes to start:`, and on every way out, the end, an error, Ctrl+C or an uncaught error, it is cleared and the cursor shown again. `npm run allday` does the same when a run or a claim it started ends without doing so, killed outright for instance. Ctrl+C means what it meant: between sessions it stops a run, during a session it doesn't, and under `npm run allday` nothing new starts.

**Tested**

- Outside the repository, with tests that run the real commands on a virtual clock against stand-ins for FLOP's node, the public pages, the miners, FLOP's CLI and the faucet: a run that settles a session, one with a failed session and then a settled one, one whose channel stays locked, a claim that waits and is paid, and a day of runs and claims with `npm run allday`. With the display off, their output and their log files are byte for byte those of 0.4.12, to a file, to a pipe, and in a terminal with `--plain`, `FLOP_TOOLKIT_PLAIN=1`, `TERM=dumb` or `NODE_ENV=test`. With it on, the log files are still those of 0.4.12, and the requests to each stand-in are the same in number and kind. A terminal simulator, fed what the commands print while the window changes size every 41 seconds, finds at most one panel between any two writes, at the bottom and unwrapped, and at the end exactly the lines of a plain run, in a window that wraps lines anew on a resize and in one that doesn't. The normal end, a stop on an error, Ctrl+C with and without a session in progress, Ctrl+C under `npm run allday` and an uncaught error each leave no panel and the cursor shown. So does a run of `npm run allday` killed outright during a session. A terminal that refuses a write in the middle of a run turns the display off and changes nothing in the run's result, log files or exit code. Escape sequences in a miner's name, in what FLOP's CLI prints and in the faucet's answers don't reach the terminal with the display on. The panel says not to press Ctrl+C at every moment a session is in progress, and only then.

**Not yet run live**

- All of it. The display has not been seen in a real Windows console, Windows PowerShell 5.1 or Windows Terminal, nor in a macOS or Linux terminal: the tests feed what it prints to a simulator. The tests ran on Node 24, not 22. FLOP's faucet does not say where a claim is in its queue, so the claim panel says only that the claim is in the queue.

## 0.4.12 (13 Dec 2026)

Up to 0.4.11 a day of sessions meant starting runs and claims by hand, or with a loop of your own that couldn't tell whether a run had spent the balance. And a run waited for the lowest 3% of recent fee levels even when a higher level would do. On the live network a run of 0.4.11 stopped after a session whose turn failed, though FLOP's CLI had the escrow refunded and FLOPScan showed the channel timed out: the open and the refund, at that fee level, cost more than the fixed 0.25 FLOP such a failure could cost.

**Added**

- `npm run allday`: starts `npm run auto` one run after another, for 24 hours unless `--hours` says otherwise (1 to 72), and claims from the faucet with `npm run faucet:claim` only when a run says the balance is spent. Never more than 3 claims in any 24 hours: a claim counts from the moment it starts, in `allday-state.json` in the project folder, and at the start it also counts the faucet's grants of the last 24 hours in this wallet's newest 40 transactions on FLOPScan, read once, and goes by the larger count. With 3 counted it waits until the oldest is 24 hours old, plus 1 to 10 minutes drawn at random. It stops when a run stops with something to look at (exit 1, or exit 3 with FLOP locked, the outcome unclear or a reason it doesn't know), after three runs in a row that stop with nothing locked, after a claim without a payment, when a run says the balance is spent again after a paid claim with no session settled since, after three quick runs in a row with nothing settled, and when its time is up. A run that stops with nothing locked, on attempts that sent nothing, opens the chain refused or sessions that failed with their escrow back, is no reason to claim: the next run starts after 5 to 15 minutes, drawn at random, and decides. It asks one question at the start, passes only checked options on to the runs, never reads the password, and never stops a run or a claim: Ctrl+C starts nothing new and waits for the step that is going to end by itself.
- Auto-session: started by `npm run allday`, a run leaves `auto-result.json` as it ends, saying whether the balance can cover the first session of another run at the typical fee level of the last 3 hours (the middle of the run's readings, as its plan prints it), or at `--max-level` where that is lower, since no session opens above it, with the worst-case fee there and 0.3 FLOP kept back, and, when it stopped, why and whether FLOP is locked. At 1x a run at high fee levels that left about 1 FLOP would count as not spent, and the next one would wait out its hours; at the lowest level of the 3 hours, one short dip would do the same. A run started that way with a balance that can't ends straight after its plan, so that a claim can follow, instead of waiting out its hours. While it waits it looks again every 5 minutes and ends once the balance is spent, as a settled run that says so when sessions of its own have settled; never during a session, or while a channel or an open is watched. A run by hand behaves as before.
- `--share-folder <path>` for `npm run allday`: `auto.log` and `claim.log` are copied into that folder after each run and claim. `settings.json` there is read before each run and claim, as data: a plain file of at most 4 KB with one JSON object. `sessions`, `maxFlop` and `openAt` only count where they are lower than the command line's, and `"pause": true` holds off new runs and claims. A value of the wrong kind or out of its limits is left out with a line in the log.
- One command at a time: `npm run allday`, `npm run auto` (not a dry run) and `npm run faucet:claim` take a lock, `run.lock` in the project folder, and don't start while another command holds it. The all-day command's own runs and claims are let through. A lock left by a process that has ended is replaced.
- Auto-session: `--open-at N`, from 30 to 50, 30 unless set: a run opens at that fee level or lower from the start, and above 30x only on a level that is not climbing, since an open started on a climb can land above 50x, where FLOP's CLI refuses it. `--max-level` still caps it. With 30 a run behaves as before. The plan gives the fee a session pays at that level.
- Auto-session: when the fee to open is more than a tenth of what the first session would lock, the plan says so, with both figures, and that fewer sessions (`--sessions`) lose less to fees. It changes nothing a run does.

**Changed**

- Auto-session: a session that failed with its escrow back leaves that miner out and the run goes on when it cost no more than its open and its refund at the highest fee level the run saw for it, and half as much again, or 0.25 FLOP where that is more. Where the run has no reading of the level for a fee that was paid, it takes the highest the level could have reached. Up to 0.4.11 the limit was 0.25 FLOP at any level, so above about 10x no such failure could pass it. With half the escrow or more gone, as fees at a high level can come to with a small lock, the run goes on only when FLOP's CLI confirmed the refund and FLOPScan shows the channel closed without settling. Such failures may cost a tenth of the balance the run started with, in all: one that would take them over that stops the run as any other failure does, with a line giving both figures, and `npm run allday` stops after it. Still at most 3 in a run. An escrow that is not back stops the run as before, whatever the fee level.

**Fixed**

- Auto-session: the plan always said "the lowest 3% of recent readings", though a run takes a larger share as its time runs out, and a short run does from the start. It now gives the share in use.

**Tested**

- Against stand-ins: claims only when a run says the balance is spent; the limit of 3 in 24 hours across a restart and with FLOPScan counting more, less, not answering or answering in a shape not recognised; the wait for a claim slot; each way a run can end, and the result it leaves: exit 3 with nothing locked after attempts, refusals and failed sessions, three such runs in a row, and exit 3 with FLOP locked, the outcome unclear, a reason not listed or no result; a balance judged spent at the typical fee level of the last 3 hours, and at `--max-level` where the typical level is above it, either side of what a session needs there, with a brief dip or spike in them, with too little history, with a run at about 45x that spends its balance and the run after it, with a short dip an hour before a run near 45x, with the typical level rising while a run waits, after sessions have settled, and with a session or a channel watch going on, by hand and under `npm run allday`; the plan's note on the fee to open, either side of a tenth of the lock; a claim without a payment; the lock held, left behind, let through and released, in the real scripts; Ctrl+C during a run and during a pause; settings.json at and beyond its limits, as a link, too large, as a list, with strings and negative numbers; `--open-at` at 30, 40 and 50, with a level climbing on either side of 30x; failed sessions with the escrow back: a large session whose open and refund cost more than 0.25 FLOP at its fee level, which goes on to another miner; an escrow not back at 1x and at 45x, with a small lock and a large one, with FLOPScan showing the channel open or not answering; a small lock at 45x, refunded, with both FLOP's CLI and FLOPScan saying so, with either alone and with FLOPScan not answering; a loss above the limit with both saying refunded; at 1x either side of 0.25 FLOP; three such failures; and one that takes them over a tenth of the balance, under `npm run allday` too; and FLOPScan rows of the shape seen on 12 Dec, as a list and under each key read.

**Not yet run live**

- All of it. The rows of FLOPScan's list of a wallet's transactions were seen on 12 Dec, but not what holds them, so the count of the faucet's grants there is untested against a whole answer; if its shape isn't recognised, only the count on this PC is used. No run has yet ended spent at a high fee level, or on attempts, refusals or failed sessions under `npm run allday`, on the live network. Ctrl+C has not been tried on Windows, where it reaches every command in the window. No failed session has yet gone on under the new limit, and none has been judged spent at `--max-level` on the live network. The tests ran on Node 24, not 22. Of 0.4.11, on the live network since: runs have settled sessions, its claim helper has had a claim paid, and its open watch has run, after an open FLOP's CLI could not tell had landed: nothing of it was on the chain, the run left that miner out and went on. Its channel watch has not been needed yet, so it has still not run live.

## 0.4.11 (12 Dec 2026)

On the night of 12 Dec runs of 0.4.10, started one after another by a loop, each ended after one or two sessions with most of the balance unspent. The log showed three different stops. Two were over an open that FLOP's CLI reported as `offer open outcome unknown`: FLOPScan showed no channel, the wallet's nonce and balance had not moved, and the open never landed. One was over a session whose channel was still open when the CLI gave up with `cooperative settlement outcome unknown`; its miner settled it later the same hour. In each case the run stopped at once, as it was built to. And with `--max-flop 5` the sessions shared out those 5 FLOP between them, so most locked well under 1 FLOP.

**Changed**

- Auto-session: an open whose outcome FLOP's CLI can't tell, with no channel on FLOPScan and the wallet's nonce and balance unchanged, no longer stops the run. The wallet's nonce is read every 15 seconds for 560 blocks, counted on FLOP's node. Every transaction of a wallet raises its nonce, and FLOP's SDK signs an open so that it is valid for at most 512 blocks, so after that the open can never land. Then that miner is left out for the run and the run goes on. It counts among the attempts that sent nothing, and four of those in a row still end the run. If the nonce moves, the open landed after all, and the run goes by what the chain then shows: a channel is watched as below, and an open the chain rejected counts as a failed session that cost its fee.
- Auto-session: a channel that is still open when FLOP's CLI ends no longer stops the run at once. FLOPScan is asked about it every 45 seconds, for the channel's 1200 blocks and 300 more, since a miner can settle after the lifetime for as long as nobody has timed the channel out. When it shows as settled, the session counts and the run goes on. When it was timed out and the escrow is back, with fees of no more than 0.25 FLOP and less than half the escrow, that miner is left out and the run goes on, as after any failed session whose escrow came back. If it is still open at the end of the watch, the run stops as before. The same watch runs when the escrow is out of the wallet and FLOPScan can't show the channel. Nothing else is opened during a watch.
- Auto-session: `--max-flop` is the most one session locks, as its description always said. The share a session locks is taken of the whole balance and then capped. Up to 0.4.10 the share was taken of the capped amount.
- Auto-session: after a settled session, 15 minutes without a ready miner end the run only when little is left: less than 1 FLOP to lock, or ready miners that ask more than the balance covers. With more than that it keeps looking until its time is up. Up to 0.4.10 it ended after those 15 minutes whatever was left.
- Faucet helper: everything it prints also goes to `claim.log` beside `auto.log`, each line with the date. A PowerShell transcript of a night's loop held none of its lines.
- The plan's `Limits` line and the README describe the watches.

**Fixed**

- Auto-session: the message about a channel that is still open printed `${LIFETIME}` where the number of blocks belongs.
- Auto-session: with no miner ready, the plan gave the least a first session could lock as its escrow. It now gives the share a run would lock, marked `about`.
- Auto-session: `auto.log` took its dates from UTC and its times from this PC's clock, so a night east of Greenwich was logged under the day before. Both are local now.

**Tested**

- Against the stand-ins: an open that never lands, once and four times in a row; one that lands two minutes after the CLI gave up, with its channel then timed out and refunded; one that lands late and is rejected by the chain; FLOP's node unreadable for a whole watch; a channel its miner settles 20 minutes after the CLI gave up; one timed out instead; one that stays open, with blocks of one and of two seconds. And `--max-flop` with a balance of several times that, the plan with no miner ready, and a run that keeps looking with FLOP left.

**Not yet run live**

- All of it. In particular, the 512 blocks are read from FLOP's SDK 0.16.1 and the polkadot library it signs with, for a chain whose nominal block time is one second; they have not been measured on the network.

## 0.4.10 (11 Dec 2026)

On the evening of 11 Dec runs found no miner for hours, one of them on a 10 Mbit line for six. The network was settling badly: a block took 2 to 3 seconds, about half of the sessions old enough to have run out had settled and a third had timed out, and of the 33 busiest miners none had settled 9 in 10 of its recent sessions. FLOP's offer feed held 37,000 offers and answered `503` for minutes at a time. And the wallet's credit for a session was still the session's escrow, while the faucet now refills a wallet with twice what its sessions spent.

**Changed**

- Auto-session: a session locks its share of the balance, not just the miner's minimum. The share is what can be locked divided by the sessions the run can still do: the ones allowed, and the ones the time left allows at the pace of this run so far. The last session locks the rest, and so does one after which too little would be left for another. Never less than the miner's minimum, never more than `--max-flop`. A session's escrow is paid out whole when it settles, and FLOP left in the wallet earns no refill. `--spend least` locks only each miner's minimum, as 0.4.3 to 0.4.9 did.
- Auto-session: when two searches in a row find no miner that settled 9 in 10 of its recent sessions, the run takes one that settled 8 in 10, and after two more, 7 in 10. It never goes lower, stays there for the run, and says so. A miner that passes 9 in 10 still comes first. On a normal night nothing changes.
- Auto-session: of the miners asking little enough, the 20 whose records are read are first those the offer feed says have settled the larger share of their sessions since they started (`onChainFacts.reliability`), before the ones worth most. With `--spend all` a miner's record counts its sessions up to four times the most a session could lock.
- Auto-session: the offer feed is read from its newest page back until the offers are five minutes older than the newest, or 100 pages. Every miner still publishing has offers in that part. The feed is also asked to leave out offers that expire within 120 blocks (`minExpiry`). Up to 0.4.9 every page was read, up to 300.
- `--max-flop` is now also the most a session locks.

**Not yet run live**

- All of it. The tests are against stand-ins for the node, FLOPScan, the feed and the CLI.

## 0.4.9 (11 Dec 2026)

On the evening of 11 Dec the faucet turned agents' claims away before its queue for hours (`The claim queue is full. This attempt did not reach the faucet.`). The claim helper followed FLOP's rules, but it was slower than they require and it hid what the faucet said. Nothing here makes it ask sooner than the faucet's own wait.

**Changed**

- Faucet helper: after a claim the faucet turns away, the next try comes 1 to 5 seconds after the wait the faucet named, and at least 21 seconds after the last one. Up to 0.4.8 a wait above 30 seconds got 5 to 60 seconds added, and a shorter one became 24 to 36 seconds.
- Faucet helper: a try that sent no claim, because FLOP's CLI could not read the faucet's `/limits` or `/chain` first, is repeated after about 12 seconds instead of 30. If that goes on, the pauses grow: 12, 12, 30, 60, 120 and then 300 seconds.
- Faucet helper: it no longer stops when the faucet can't be reached five times in a row. It goes on until its time is up, less often, and after five such tries it says to check the connection. It still stops after five tries that end before the faucet is asked for a reason it doesn't know, since that can be the wallet settings.
- Faucet helper: while the faucet says it is not paying (its limit for the day is full, say), tries are a minute or more apart.
- Faucet helper: it tries for 6 hours by default, up from 2. `--minutes` still sets it, up to 720.
- Faucet helper: each line says what kind of answer it was (turned away at the faucet's door, refused with its queue full, no claim sent) and the wait the faucet asked for. The faucet's own words are printed the first time each is seen: on one line, cut to 200 characters, with anything shaped like an IP address masked, and never an error page. Every 25 attempts, and at the end of a run that wasn't paid, one line counts the answers by kind.
- README: the faucet's limits for one connection (3 grants for an IP address and 20 for a range of addresses in 24 hours), and what the helper does on a night like this.

**Tested**

- Through FLOP's real CLI 0.11.2 and SDK 0.16.1 against a stand-in faucet: a claim turned away at the door with the real faucet's words and then taken in, a `/limits` and a `/chain` that fail at first, and the scenes of 0.4.8 again.

**Not yet run live**

- A claim the real faucet takes into its queue.

## 0.4.8 (11 Dec 2026)

FLOP's faucet now has a queue for agents' claims, and new rules for refills. This release moves to the CLI that uses the queue.

**Changed**

- Pinned versions: FLOP's CLI 0.11.2 and SDK 0.16.1, from 0.11.1 and 0.16.0. Nothing else in the lock file changes. From 0.16.1 the SDK sends a claim with `async: true` when the faucet's `/chain` offers it. The faucet answers with a receipt, and the SDK asks `/status` about that receipt for up to 30 seconds instead of sending the claim again; it follows no address the faucet gives it. The CLI also tries once more by itself when the faucet's edge is busy. Between the two CLI versions `session run` is the same as this toolkit uses it: its one changed line is in the `--new-wallet` branch, which the launcher refuses. The SDK's one change on a session's path is in the request to close: the miner may now answer that it has accepted the close, and the SDK then reads the settlement from the chain's finalized blocks, as it already did when that request failed.
- Faucet helper: a claim that is still in the queue when the CLI stops asking is reported as `claim in the faucet's queue`, and asked about again after about 12 seconds with the same nonce. Up to 0.4.7 it would have been shown as an uncertain outcome every 30 seconds. A longer wait the faucet names is kept, and no attempt is made sooner than the faucet asked.
- Faucet helper: when the faucet refuses a refill because no session has settled since the last grant, the helper says so and names the command to run first.
- Auto-session: with a balance too low for any miner at a fee level of 1x, the plan says `never with this balance` and names the claim command. It used to give a level below 1x, which the network never reaches.
- README: the faucet's rules as its page gave them on 11 Dec. A refill is twice the spend on sessions since the last grant and at least 10 FLOP, needs a settled session since that grant, and has no fixed wait. The quick start no longer says to claim once every 24 hours.

**Fixed**

- Auto-session: a message about a channel that is still open spoke of "the channel's 20 minutes". A channel lasts 1200 blocks, which is longer than 20 minutes when blocks are slow.

**Tested**

- The helper was run through FLOP's real CLI 0.11.2 and SDK 0.16.1 against a stand-in faucet on the same machine, with a wallet made for the test: a claim paid within one call; a claim that waits in the queue through several calls, each asking with the same nonce; a busy edge; a faucet that offers no queue; and a refusal for missing spend.

**Not yet run live**

- A claim through the real faucet's queue, and a session with CLI 0.11.2.

## 0.4.7 (10 Dec 2026)

From the first live run of 0.4.6, and from FLOPScan and FLOP's SDK read after it.

**Fixed**

- Auto-session: the text was sized as if every miner had to settle 60 seconds after the open. A channel can settle at most the miner's calibrated rate times the blocks since it opened, and FLOP's SDK waits for that many blocks before it asks the miner to settle (`waitForSettlement`; its `estimateSession` calls the figure `minBlocks`). Up to 0.4.6 the script kept every turn to what may settle after 60 blocks, so a miner with a low rate got a short text: in the live run the miners most often ready got about a fifth of what the faster ones did. Their sessions then took 240 to 600 blocks to settle anyway. The text is now sized so that its work may settle as many blocks after the open as the miner's slower settlings of the last 80 minutes leave of 960 blocks (four fifths of a channel's 1200), never fewer than 60 and never more than 300. With fewer than three settlings to go by, or no block numbers from FLOPScan, it stays at 60. Of 327 channels that settled on the evening of 10 Dec, 33 carried work that needed more than 100 blocks, up to 248, and they settled about as long after their open as the rest.
- Auto-session: searches after a long session found no offers ("0 asking"). The script counted the head on at one block a second between readings, which were ten minutes apart and further across a session. On 10 Dec a block took about 1.4 seconds, so after 19 minutes the head it used was about 350 blocks ahead. Offers are signed to expire about 540 blocks on and the script leaves out any with fewer than 120 left, so it left out all of them. The head is now read before every search and after every session, at most two minutes apart while waiting, and counted on in between by the block time measured from two readings.
- Auto-session: a miner's record counted a session as settled in time if it settled within 1200 seconds. A channel lasts 1200 blocks. Where FLOPScan gives the block numbers, the record now counts in blocks, so a session that settled in block 1000 counts though it took 1400 seconds, and one that settled after 1300 blocks on somebody's longer channel does not.
- Auto-session: about one page in ten of FLOP's offer feed didn't load on a busy network, and stayed missing for that search. Pages that fail are asked for once more, two at a time.

**Changed**

- If a session sized for more than 60 blocks fails after its channel opened, every later session of the run goes back to 60, and the run says so.
- The start of a session and the plan's `Prompt` line say when a turn's work can settle only more than 60 blocks after the open, and after how many.
- The warning at the start of a session gives the time 1200 blocks take at the measured block time, where that is more than 25 minutes.
- A search that read no live offer of any listed miner says that this tells little about the miners.

**Not yet run live**

- The longer texts. They rest on FLOP's SDK source, on the rule as the chain applies it (`SettlementExceedsCalibrationCap`), and on other accounts' channels seen on FLOPScan. The first live run will show whether the miners most often ready serve a turn of 9,000 tokens within the CLI's 60 seconds; if one doesn't, that session is refunded and the run goes back to the shorter texts.

## 0.4.6 (10 Dec 2026)

Runs of 0.4.5 were reported to end on an API error where a failure with a miner would not have ended them. Three places in the auto-session could do that, and each is changed.

**Fixed**

- Auto-session: a failed session ended the run even when nothing was left locked. When a miner's endpoint answers a turn with an error, FLOP's CLI waits for the channel's 20 minutes to pass, has the escrow refunded and then reports the failure. The script stopped there, as after any failure with a cost. It now leaves that miner out and goes on when all of this holds: the CLI reported the failure, and no doubt about the outcome; the balance, read again from FLOP's node, shows the escrow back, with no more than 0.25 FLOP and less than half the escrow gone in fees; and the CLI confirmed its refund or FLOPScan shows the channel closed. After 3 such failures in a run it stops. An open the chain rejects for a reason other than a full miner counts among them: no channel exists and only the fee is lost.
- Auto-session: an error from a miner's endpoint before any channel was opened ended the run, although nothing had been sent. FLOP's SDK reports an open whose outcome it isn't sure of as "outcome unknown", with the channel it expected. So a failure the CLI reports with no channel and no such doubt was never sent. When the wallet's nonce and balance, read again after the attempt, agree, it is now a free attempt like the CLI's own "nothing was submitted": the miner rests for 10 minutes, another is tried, and 4 such attempts in a row end the run.
- Auto-session: the start gave up at the first read that failed. FLOPScan, the miner directory, the offer feed and FLOP's node all fail for a moment now and then when the network is busy. A read that fails at the start is now tried again 5 times, after 5, 10, 20, 30 and 45 seconds. Nothing has been spent at that point. Searches later in a run were already tried again.
- Auto-session: after an attempt that took minutes, the next status line gave the time left and the miners ready from before it, and a long failed session could be reported as "This PC or its connection paused".

**Changed**

- After a failed session the other confirmed miners get a fresh look straight away, as after a settled one.
- It still stops at once when the escrow has not come back, when the CLI ends without a result or says the outcome is unknown, when the failure is about the wallet's own funds, when its fees came to more than 0.25 FLOP, and when the balance can't be read after the attempt.
- The plan's `Limits` line and the README describe the failures a run goes on after.

**Not yet run live**

- The output of the reported runs was not available. The CLI's messages for these failures are taken from the source of FLOP's SDK 0.16.0, and the new paths were tested against stand-ins for the CLI, the node and FLOPScan.

## 0.4.5 (9 Dec 2026)

**Fixed**

- Auto-session: the chain refused opens with `computeChannel.MinerCapacityFullyReserved`, and each refusal stopped the run. Since runtime 1014049 every open reserves part of the miner's calibrated rate, and an open that no longer fits is refused but still pays its fee. FLOP's SDK reads a miner's free capacity before an open, but FLOP's CLI 0.11.1 doesn't for an open with a signed offer. In the first live run of 0.4.4, on 9 Dec, two sessions settled and the third open was refused, and the next run's first open was refused as well, both by miners serving the 32B model. The script now reads the miner's capacity with FLOP's SDK when a search picks the miner and again just before the open, and leaves out a miner that is full for 5 minutes.
- Auto-session: a refusal for capacity no longer stops the run. When the chain refuses an open that way, the CLI reports no channel, FLOPScan shows none and only the open fee left the wallet, the miner is left out for the rest of the run and the next one is tried. After 3 such refusals in a run it stops. Every other failure with a cost still stops the run at once.

**Added**

- `scripts/capacity.mjs`: reads miners' free capacity from FLOP's node with FLOP's SDK (`computeChannel.readMinerCapacity`). It runs as a process of its own, started and stopped by the watcher, and has no wallet: it signs and sends nothing. If it can't answer, the open goes ahead as before, and after two questions in a row go unanswered it isn't asked for 5 minutes.

**Changed**

- The first search says, for each miner it confirms, whether FLOP's node shows room for another channel.
- README: the capacity check, the one failure the run goes on after, and the first live run of 0.4.4.

**Not yet run live**

- The capacity read has been tested against a stand-in for the reader and FLOP's node; it hasn't been run against the live node. The dry run shows whether it works there: each confirmed miner gets a line saying whether FLOP's node shows room.

## 0.4.4 (9 Dec 2026)

**Fixed**

- Auto-session: on a busy network almost no miner had a "good record", so no session could start. Since 0.4.0 every session still open 4 minutes after it opened counted against its miner. On the evening of 9 Dec settling took about 7 minutes, and 13 for one session in ten, and a dry run with a full balance found 249 miners asking little enough and none with a good record. A miner now passes on either of two tests. The old one stays: of its sessions opened 4 to 60 minutes ago, at least 9 in 10 have settled. The new one looks at sessions opened 20 to 80 minutes ago, which have had their whole 20 minutes: at least 9 in 10 settled within 20 minutes of opening, and one session settled in the last 15 minutes. In both, a session that settled later than 20 minutes after opening no longer counts as settled, because a channel of ours would have run out by then.
- Auto-session: every search looked at the same top-ranked miners. Since 0.4.3 the 14 miners worth most were checked, in an order left to chance only among equals, so when none of them had a good record the next search checked much the same ones and never reached the rest. A miner found without a good record is now left out of the searches of the next 15 minutes, and a search checks up to 20 miners.
- Auto-session: the plan said "with the ones ready now" about a minimum when no miner was ready. It now says that figure is the lowest listed.

**Changed**

- Auto-session: a miner's record is read from FLOPScan's list of its channels, a hundred at a time, instead of the 50 on its miner page. For a busy miner whose latest hundred don't reach back far enough, one more page is read from about where its sessions turn 20 minutes old.
- Auto-session: while no miner is ready a search runs about every 75 seconds, and FLOP's whole offer feed is read afresh only every 3 minutes; searches in between use the last reading. Before, the feed was read in full about every minute.
- The plan shows how long sessions with each ready miner typically take to settle, and how many sessions the time given covers at that pace.
- README: how the record is judged, and what the network looked like on the evening of 9 Dec.

**Not yet run live**

- Like 0.4.3, the several-session run has been tested against stand-ins only. The record rules were also checked against FLOPScan's live data for 96 miners, where they passed 7.

## 0.4.3 (9 Dec 2026)

On 9 Dec FLOP Labs said that a session counts for the lower of its escrow and the compute the miner verifiably did (G_n) at the network's fixed price, for sessions already settled as well. At that price, 0.00000002 FLOP for a G_n, one turn's compute comes to far less than any miner's minimum escrow, so the auto-session no longer locks as much as the balance allows. See "What a session counts for" in the README.

**Changed**

- Auto-session: a session locks the miner's minimum, rounded up to a hundredth of a FLOP, instead of everything the balance could spare. Where a miner asks very little, it locks ten times what the turn's compute prices at, so the document isn't cut short. The first session of a run locks 0.60 to 0.72 FLOP when the minimum is lower, the figure drawn for each run, so that one session meets the faucet's rule of 0.5 FLOP paid to miners between grants.
- Auto-session: a run opens sessions one after another, up to 20 (`--sessions N`, 1 to 40), each with a different miner where it can. After each it re-checks the other miners its last search confirmed, and searches again only when none of them is ready. It ends when the sessions asked for are done, when the balance can't cover another, when no miner that fits what is left has been ready for 15 minutes, or when the time is up, and prints the totals. A failure that costs FLOP still stops everything at once.
- Auto-session: miners are compared by the compute a session would do there for each FLOP it takes from the balance: the model's G_n per token, times the tokens one turn can carry on that miner, over what the session locks. A lock below the balance's share for one of the sessions still to come counts as that share, so the lower minimum only decides once the balance is tight. Before, miners with room to spare were all treated alike, whatever model they served. Which of the miners worth about the same is taken is still left to chance, and a better record still comes first among them.
- Auto-session: with `--prompt-file`, a session sends up to 9,000 tokens of the file by the script's cautious count, about 27,000 characters of English, instead of 1,500. That is the default now; `--document N` lowers it. Up to 400,000 characters of the file are used, so excerpts differ more between sessions. A prompt is kept to 30,000 characters as Windows counts a command line, with quotes and backslashes counted twice.
- Auto-session: a miner's record now counts sessions from just under what this would lock with it up to four times that, whatever the balance. Before, the upper end followed the balance, so the same miner could pass early in a run and fail later.
- Auto-session: the search no longer leaves out miners that would only be affordable below a fee level of 30x. Whether a miner's minimum and the fee fit is decided at the moment of opening, as before.
- `--min-flop` now means "never lock less than this" and defaults to 0.05; `--max-flop` leaves out miners whose minimum is higher. Both go down to 0.05.
- The plan shows what the first session locks, how many sessions the balance covers, and about how much compute the first session comes to. Without `--prompt-file` it says that a text would do more.
- README: a section on what a session counts for; the auto-session's steps; how much of a prompt file fits and why; the quick start.

**Not yet run live**

- The sizing and the several-session run have been tested against stand-ins for the node, the public pages and the CLI. The command a session runs is unchanged.

## 0.4.2 (9 Dec 2026)

**Privacy**

- Auto-session: a session no longer sends any of this project's text. Since 0.4.0 the default prompt was part of this README. That text is public, so the miner serving a session could look it up and tell which program the wallet runs. The default is now one short question, and a document is only sent when you give a text file of your own with `--prompt-file`.
- Auto-session: which of the suitable miners it opens with is now left to chance. Before, it took the lowest minimum first, so every copy of this script running at the same moment worked out the same miner and would have opened with it. Miners whose minimum is at most half of what could be locked are now looked at in a random order, the better record first among them. When minimums are tight for the balance, the cheapest still come first.

**Fixed**

- Faucet helper: it went on asking after the payment had arrived. On 9 Dec the faucet answered attempt 100 with an uncertain outcome and paid 13 seconds later; the helper re-checked, was told the faucet was busy, and kept going until it was stopped by hand. The faucet now pays from a queue, so a payment can land after an unclear answer. Before every attempt the helper reads the balance from FLOP's public node, and it stops as soon as the balance has grown by a grant.
- Auto-session: with the fee level calm, the plan gave the fee and the escrow for 30x, the highest level it would accept, as if it were waiting for that level ("an open started at 30x should land near 32x: about 0.39 FLOP") while the level was 1.0x. The plan now shows the level as it is and, when that is low enough already, the fee and escrow at that level. It no longer says that a level was "that low at least 1 time" when it had been low all along, nor calls 30x "the lowest 3% of recent readings".

**Changed**

- `--prompt-file`: the file now gets the treatment the README had. A session sends an excerpt of it, from a paragraph picked at random, between two marker lines, followed by a task picked at random. Before, the file was sent as it was, the same text every session.
- `--document N` applies only with `--prompt-file`. Given without one, the plan says so.
- The short question is put together from 1,280 versions instead of 320, on everyday subjects as well as technical ones.
- README: `npm ci --ignore-scripts` in the quick start, which installs exactly the versions in `package-lock.json`; what a session asks; the live run of 9 Dec.

## 0.4.1 (8 Dec 2026)

**Fixed**

- Auto-session: whenever FLOPScan's model list didn't load during the search, a session sent a short question in place of the README and said nothing about why. That is the most likely reason the first live run of 0.4.0 planned one. The list is now asked for up to five times, the one an earlier search read is kept for when it doesn't load, the search says when it couldn't be read, and the plan and the start of the session give the reason for any short question.
- Auto-session: the README excerpt came after the task and was cut in the middle of a sentence, so in that run the model carried on writing the README instead of doing the task. The excerpt now comes first, between two marker lines, and ends at the end of a line, never on a heading or in an open code block. The task follows it.
- Auto-session: the time spent finding miners and waiting for the answer to the question at the start was reported as "This PC or its connection paused".

**Changed**

- Auto-session: what a session sends is now picked at random for each session: the paragraph of the README the excerpt starts at, where in the last tenth of the room it ends, one of ten tasks, the number in it and a closing note. Before, it was one of seven tasks a day and always the start of the README, so every session run with this toolkit on the same day sent the same text, and FLOP's session evidence records a hash of each prompt. In tests, 20,000 prompts drawn this way gave more than 15,000 different ones. The README is read in full for this, instead of its first 12,000 characters.
- The short question, sent when there is no room for a document and printed by the scout, is put together at random from 320 versions instead of always being the same.
- README: what a session asks, and the first live run of 0.4.0.

## 0.4.0 (8 Dec 2026)

**Security**

- Scout: the command it prints is meant to be pasted into a shell, and the miner's address, endpoint and model name went into it as the community directory and the miner's endpoint gave them. A listing or an endpoint could have put shell commands there. Only values with the shape of an address, an https endpoint and a model name are used now, and miners' names are reduced to plain characters before they are shown.
- Auto-session and scout: a miner's live proof was compared with the miner's address, but its signature was never checked, so any endpoint could have claimed to be any miner. The proof is now verified with FLOP's SDK: it has to answer a challenge made up for that request, for this chain and the miner's account, and be signed by the session key that the miner's own signed offers name. The auto-session also requires that the offers FLOP's CLI has checked at a finalized block name that same key, and it leaves out a miner whose offers name more than one key, because the CLI takes whichever offer it finds first. Proof requests no longer follow redirects, and reading stops at 16 KB.
- Launcher: with `--wallet` it now runs `session run` and `faucet request` only. FLOP's CLI has many other commands that sign, and the wallet reached all of them before. It also refuses `--keystore`, `--password-env`, `--signer` and `--new-wallet` beside `--wallet`, and catches key export and import in any word order, such as `keys --json export`.
- `.gitignore`: every JSON file is ignored except `package.json` and `package-lock.json`. A wallet export is a JSON file under any name, and only some names were covered.

**Fixed**

- Auto-session: a miner's signed offers are used up by other sessions within seconds, and the last check could be 90 seconds old, more after a slow answer to the question at the start. A session on 7 Dec started that way and found no offer left. The offers are now read again just before the open, and after the question if it took a while. A miner whose offers are gone is skipped without anything being sent.
- Auto-session: when the CLI ended without a clear result, the script could only report the balance. It now looks the channel up on FLOPScan and says whether it is settled, still open or refunded. A channel that FLOPScan shows as settled for the full escrow is reported as a settled session.
- Auto-session: FLOP's CLI 0.11.1 refuses to open above a fee level of 50x. That refusal sends nothing, but it was treated as a failure and stopped the run. It is now retried on a later dip, and `--max-level` is 50 by default and at most.
- Fees measured again on runtime 1014049: 0.0121 FLOP per 1x to open with a signed offer (was 0.0111), 0.0140 for a refund (was 0.0150). The escrow sizing uses the new figure.

**Changed**

- Auto-session: a session now has the model read a document and write a short reply about it, in place of a one-line greeting. The whole escrow goes to the miner whatever the session does, and compute is metered per token read or written, so this gives the miner real work for it. The prompt is one of seven tasks, changing daily, and the start of the README, at most 1,500 tokens. It is sized so that the miner's channel could settle the work within 60 seconds at its calibrated rate, and it falls back to one short question when that rate, or the model's compute per token and price, can't be read from FLOPScan. `--document N` sets the limit and `--prompt-file <path>` sends your own text.
- The reply stays at 256 tokens. FLOP's CLI gives a reply 60 seconds, and replies of that length already took up to 39 seconds in sessions sampled on 7 Dec.
- After a settled session, the script prints the compute FLOPScan credits to it.
- FLOP's SDK 0.16.0, the version CLI 0.11.1 uses, is now a dependency of its own, because the proof check calls it. The scout needs the installed packages for its live check.
- README: CLI 0.11.1, the fees and the 100x cap of runtime 1014049, the wallet commands, what a session asks, and the first live run of the auto-session.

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
