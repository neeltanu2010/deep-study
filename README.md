# Deep Study

A one-stock research app for studying BSE Ltd (NSE: BSE), the company that runs the Bombay Stock Exchange, in great depth: learning from every event and paper-trading its own decisions.

The whole app is one file: `public/index.html`. It runs in two ways:

- **As a Claude artifact**: uses Claude for AI research (with web search) and a cloud database. This is the main app, and the daily and weekly email tasks work with it.
- **On Cloudflare** (`src/worker.js` + `wrangler.jsonc`): a small Worker serves the page and passes AI requests to the Claude API with your own key. Data is saved on the device only, and the email tasks do not see it.

### Cloudflare setup

1. Deploy this repo as a Worker with assets (`npx wrangler deploy`, or connect the repo in Cloudflare).
2. In Cloudflare: your Worker, Settings, Variables and Secrets. Add two **secrets**: `ANTHROPIC_API_KEY` (your Claude API key) and `APP_PASSWORD` (any password you choose; it stops other people using your key).
3. Open the site. The first AI action asks for the password once and remembers it on that device. Each device keeps its own data, so use Setup, Backup to move data.

Never put the API key in the code or in chat.

## What it does

- **Today**: latest news with the AI's expected price impact, a blended expectation (AI + learned brain + history), the actual outcome, a "déjà vu" reminder of what happened the last times a similar event occurred, and lessons from past mistakes.
- **Brain**: the learning dashboard. Win rate over time, prediction error curve, what each cue has learned, a decision log with full reasoning, and a list of mistakes.
- **Memory**: every event with its 1-day, 1-week and 1-month move, plus patterns and insights (drift after good news, sell-the-news, bad-news asymmetry).
- **Options lab**: suggests call, put, spread, straddle or iron-condor strategies for the setup, prices them with Black–Scholes, draws the payoff (including the day after an event, with IV crush), and keeps a paper-trading record.
- **Expectations**: consensus, targets, ratings, crowd mood, snapshot history, reverse DCF, and how the stock reacts to results surprises.
- **Macro & micro**: macro radar with tailwind score, business dossier, 15-point quality checklist, KPI tracker.
- **Study**: mastery tracker, quizzes from your own research, research journal, lessons learned.
- **Trade plan**: readiness gates, thesis, variant view, kill criteria, pre-mortem, position size.
- **Ask**: an analyst chat that knows everything stored about the stock.

## How it learns

1. **Cues**: each event is split into cues: type, surprise, crowd mood, macro regime, good or bad news after a big run, size of the surprise, and what the AI predicted.
2. **Brain**: Rescorla–Wagner associative learning. The predicted move is the sum of the cues' strengths; after each real outcome, the prediction error adjusts every cue present.
3. **AI calibration**: tracks whether AI impact estimates run too big or too small and corrects them. Lessons from past mistakes go into every new news search.
4. **Ensemble**: AI, brain and history are weighted by their track record. The brain and history get a bigger say only as they see more news of the same kind.
5. **Decisions**: for each news item the app goes long, short or stands aside, and picks an option strategy. Every trade starts at the next market open after the decision (see "One price move counts once").
6. **Strategy learning**: every scored decision is replayed with all 10 option strategies, so the app learns which ones work for this stock.
7. **Backtest**: a walk-forward replay of past events to build the base of learning from past years.

## Trading on its own (daily engine)

`tools/engine.js` runs the app's own code headless (with jsdom) on a copy of the database, so the app opens new paper decisions and scores old ones every weekday evening, even if nobody opens it. The after-close scheduled task:

1. saves the day's close and news,
2. reads every collection to files and runs `node tools/engine.js --out <dir> stocks=<file> stocks/BSE/news=<file> ...`,
3. writes the changed documents listed in `manifest.json` back to the database,
4. uploads `backup-after.json` to Google Drive and emails a report.

A second run on the same day changes nothing. Test: `cd tests && npm install && npm test`.

## Fair test against simple rules

The Brain tab plays every scored decision against simple rules on the same days: always buy, always sell, coin flip, and buy and hold since the first decision. The app only counts as "beating simple rules" after at least 20 scored trades, and only if it beats all of them on both win rate and average move per trade.

## Backups

- Cloud database (the main copy).
- A daily backup file in Google Drive, folder "Deep Study backups", made by the after-close task (and a copy of the app file on Fridays).
- The last 3 days on each device (Setup, Backup).
- Setup has Copy backup and Download backup file. To restore, paste a backup file's text into Setup, Backup. Both one-stock backups and whole-app backup files work.
- The app's code is in this repo and in the artifact's version history.

## Daily prices

Prices come from three sources, merged into one daily series:

- A price file (CSV from nseindia.com, Investing.com or Yahoo Finance), imported in Setup.
- The **Update prices** button (AI web search for the last 10 closes).
- The scheduled after-close task, which saves each day's official close.

Event and news outcomes are measured from these prices, including moves against the chosen index.

## Scheduled task

A Claude scheduled task named "Deep Study after-close update" runs on weekdays at 4:04 pm IST. It saves BSE Ltd's NSE close and the Nifty 50 close, plus new news, and emails a short update. It writes only two kinds of documents into the app's database:

- `stocks/<id>/quotes/<YYYY-MM-DD>`: `{date, close, idx, src: "task", at}`
- `stocks/<id>/news/<id>`: a news item with its expected impact

When the app is next opened, it makes its paper decisions on the new items, scores outcomes from the daily prices, and retrains.

## Data model (cloud database)

- `stocks/<id>`: profile, plan, checklist, dossier, macro, settings, backtest summary
- `stocks/<id>/events/*`: event memory
- `stocks/<id>/news/*`: news items
- `stocks/<id>/snaps/*`: expectation snapshots
- `stocks/<id>/notes/*`: journal
- `stocks/<id>/trades/*`: the app's own decisions (`auto: true`) and your manual paper trades
- `stocks/<id>/quotes/*`: daily closes
- `stocks/<id>/series/stock|index`: imported price files

## Tests

Headless end-to-end tests run the real page in jsdom with a fake database and a fake Claude. They click through every tab and feature, check for script errors and unsafe HTML, run the backtest, and simulate the scheduled task writing data.

```
cd tests
npm install
npm test
```

Both test files should end with `ERRORS: 0`.

## Disclaimer

A research and paper-trading tool, not investment advice. AI answers and AI-found price moves can be wrong; check the source links. Option trades in the app are simulated only.

_Deploy note: Cloudflare builds this repo with `npx wrangler deploy` (see wrangler.jsonc)._


## Permanent cloud storage (Cloudflare copy)
The Cloudflare site saves everything in a D1 database (`deep-study-data`, binding `DB`), not only on the phone.
- `POST /api/db` — the app's documents (same paths as the Claude app's database). Needs the `APP_PASSWORD`.
- Deleted documents are moved to a `trash` table, never thrown away.
- Every night at 23:47 India time (cron) a full backup of the day is saved in the `snaps` table. Old backups are never deleted. Setup → Backup lists them, with Restore, Download and Back up now.
- `/api/status` shows `key`, `password` and `store` separately, to find setup problems quickly.
- `keep_vars: true` stops GitHub builds from removing dashboard variables. Put the API key in as a **Secret**.

## Accuracy rules
- A paper trade is entered at the first market open after the decision and measured from that opening price. Only one trade counts per entry day.
- The reaction day is the day the news came out if before 3:30 pm on a trading day, else the next trading day.
- The AI must judge surprise and expected impact without looking at the price reaction; items found after the reaction started are flagged (`hs`) and their AI view is not used to learn or calibrate.
- Learning and scoring use the same measure: the move against the index when the index close is known (over exactly the same days), else the plain move. A 0.1% cost is taken off every trade, and 2% spreads off simulated option legs.
- One horizon end to end (default 1 week). Estimated (unconfirmed) price reactions are kept as notes, never used. Single-day price spikes of 25%+ are left out, AI prices 20%+ away from the last close are refused, gaps don't count as a day, and imported price files are adjusted for bonus/split.
- The brain makes a single learning pass while it has fewer than 30 events, and never uses 1-week or 1-month results that were not known yet.
- A pre-market scheduled run (8:41 am weekdays) finds overnight news so decisions are made before the open.

## Fully automatic on Cloudflare (no Claude plan needed)
The Worker runs the app's own code by itself (`src/app.gen.js` is generated from `public/index.html` by `node tools/gen-core.js`; a test fails if it is out of date):
- **8:41 am India, weekdays** — overnight news, so paper decisions are made before the 9:15 open. Email only if a decision was made.
- **4:04 pm India, weekdays** — closing prices, news, outcomes, lessons from mistakes (post-mortems), scoring, learning diary; Mondays also expectations (with option IV), calendar and macro. Then the daily email: price, news, trades made and scored, scorecard vs simple rules, **what it learned today** and **how it will do better tomorrow**.
- **11:47 pm India, daily** — full backup (kept forever), and an email if a run did not finish.
- Uses the `ANTHROPIC_API_KEY` secret. Email goes through Resend: the key is the `RESEND_API_KEY` secret or the `resend_key` row of the D1 `config` table, with `mail_to` and `mail_from` rows.
- Run history: Setup → Automatic runs (with "Run now"). A run that stops early changes nothing.
- Runs execute inside a Durable Object (`Runner`, started by an alarm), which gets 30 s of CPU per run even on the Workers free plan; a plain cron Worker would get only 10 ms.

## App icon
`public/icon.svg` and PNG sizes; `manifest.webmanifest` and an Apple touch icon, so "Add to Home Screen" on iPhone shows the Deep Study icon.

## Study by itself, and the readiness score
- Every weekday run also does 2-3 study jobs by itself (web research): the 11 dossier sections, the thesis / variant view / kill criteria / pre-mortem (never overwriting your own text), the growth view with bull, base and bear cases, KPI history, a note for every manual study task, past events for memory (walking back up to 4 years), and a weekly self-test quiz answered only from its own notes. Old notes are refreshed after 90 days.
- On after-close runs the Worker imports about 5 years of daily prices for the stock and its index (weekly), so every event gets real 1-day, 1-week and 1-month moves.
- **Readiness score (0-100), cumulative**: each day it moves a quarter of the way from yesterday's score toward that day's measured score (so it builds up over time and can fall); saved every day in the learning diary and drawn as a line in the Brain tab: proven trading edge 40, recent form 10, forecast skill 15, AI judgment 10, knowledge 10, memory 10, learning from mistakes 5. Most points need proven fair paper-trading results (50+ trades that clearly beat simple rules), so reading alone cannot reach 90. "Ready by its own test" = 90+ held for 10 trading days.

## Built to run for years without you
- **Self-healing:** if the 4:04 pm run did not finish, the 11:47 pm job runs it; you get an email only if something is still missing.
- **Model retirement:** if the known Claude model names stop working, it asks the API for the newest Sonnet and saves it. Newer web-search tool versions are tried too.
- **Time limits:** each Claude call has a 4-minute limit and each run a time budget, so one slow answer cannot block a run.
- **Budget guard:** Claude calls are counted per month (`calls:YYYY-MM` in `config`); above `max_calls_month` (default 1200) it skips extra research but keeps trading and learning.
- **Exact prices:** 5 years of daily prices are refreshed every weekday; the AI price search is only a backup.
- **Self-tuning:** a weekly walk-forward backtest; at most once a month the conviction bar may change, only if past data shows a clear gain (0.3%+ per trade over 15+ trades). Every change is emailed and logged.
- **One email a day (weekdays, after 4:04 pm): the master report.** Claude credit status at the top, readiness score and why it moved, price, what the cloud did today (last night's backup, the 8:41 run, the 4:04 run, API use), news, trades made and scored, scorecard vs simple rules, what it learned, how it will do better, and everything so far. If the after-close run cannot finish, the 11:47 pm job sends a short version instead. No other emails.

## Storage for years (nothing is deleted)
- **Live database** (`deep-study-data`, binding `DB`): the current data, a `trash` table for anything removed, and `history`: every night the end-of-day version of every item that changed, compressed. History is never deleted, so the data as it was on **any past day** can be rebuilt (Setup → Backup → pick a day).
- **Archive database** (`deep-study-archive`, binding `ARCHIVE`): a full compressed copy every week, never deleted.
- **Email**: every Friday the daily master email has a full copy attached (`.json.gz`). Setup → Backup can restore from that file.
- Expected growth is about 100–150 MB a year in total, split over two databases of 500 MB each on the free plan, so 3+ years fit with room to spare. The weekly email shows storage used and warns above 400 MB.
- Cloudflare's own D1 Time Travel adds point-in-time recovery for the last 7 days (30 on Workers Paid).

## Fund desk (rules professional funds use, on paper money)
Added on top of the paper trades; it never changes a trade's direction, its scoring or what the app learns.
- **Size by risk**: 0.25% of a Rs 10 lakh paper book at risk until 30 fair trades are scored, then a quarter of the Kelly size (shrunk for a small sample), never above 1%. Saved on the trade when it is made.
- **Drawdown rules**: half size at 5% below the peak, smallest size at 10%.
- **Probabilities**: every call carries one, scored with the Brier score.
- **Skill**: information coefficient and breadth (Grinold and Kahn); chance the edge is real from the deflated Sharpe ratio (Bailey and Lopez de Prado).
- **Option prices**: implied volatility against recent real volatility.
- **Red team**: a second AI opinion argues against each new fair trade; recorded and scored, not obeyed.
- **Six fund tests** must all pass, besides a readiness score of 90+ for 10 weekdays, before the app calls itself ready.

## Seven additions (22 Dec 2026)
1. **Real option prices**: every night the Worker reads NSE's end-of-day F&O file (free, no login), keeps BSE, MCX, CDSL and ANGELONE in table `chain` (copy in the archive), and fills in about a year of past days a few at a time. Fair paper trades buy their strategy at the real opening prices of the reaction day (2% slippage) and are valued at real closes; the strategy ranking learns from that.
2. **Practice stocks** (MCX, CDSL, Angel One): same method and rules; count half toward the 50-trade fund test, with at least 25 on BSE.
3. **Official filings**: NSE announcements and SEBI feed read every 2 hours (table `filings`) and given to the news step as facts; monthly volumes searched on official sites only.
4. **Results-day playbook**: written up to 10 days before a result, never changed after it, checked against what happened.
5. **Exit rules**: 12 rules replayed on daily closes; adopted (for rehearsals only) with 30+ cases, +0.3% per trade and a gain in both halves of the data.
6. **Market mood**: rising/flat/falling and calm/wild noted on each trade; sizes halved where 15+ live trades lost money.
7. **Big trade rehearsals**: strong calls played as whole-lot spreads at real prices with a fixed maximum loss (Trade plan, default Rs 25,000).
Data jobs can be started by the owner by writing `options` or `feeds` to config `job_request`; the next /api/status call starts it (never a trading run).

## Learning links
Every result feeds the next forecast or bet: study notes and the best-chosen lessons (5 newest, the biggest miss of each other kind of news, 3 from practice stocks) go into the news step; practice mistakes get lessons (one per day); past playbooks go into the next one; the "how sure" number is corrected after 20 scored trades; the red team may halve a bet only after 20 trades on which it was the better judge. The fund tests, scoring and simple-rules comparison are never changed by the app.

## One day's move is shared
Repeated news counts once, and a day's price move is split among that day's items by how important each looked beforehand. For moves of 3%+ the after-close run looks up what the press said caused it (`main.causes`) and uses those shares; an unexplained part teaches nobody. Items that did not drive the day are not marked as mistakes. Nothing is deleted: repeats stay visible in Memory with a note. The backtest makes one trade per day.

## Keeping the Claude bill low
- Simple look-ups (news, practice news, calendar, macro, prices, KPI numbers, quiz) use a low-cost model (Haiku); judging work (red team, lessons, causes, playbook, study notes) uses the main model. If the low-cost model fails, the main one answers.
- At most 2 web searches in one call. Study runs once a week (up to 4 jobs); practice-stock news once a day, practice lessons once a week.
- Daily spend limit: $0.50 by default (config `max_usd_day` in D1). When it is reached, new AI calls wait for the next day; prices, option data, filings and scoring go on. Calls from the open app count too.
- The daily email shows the estimated money spent today and this month (`spend:YYYY-MM-DD` in config).

## Your Claude plan first, the API second
- Every 2 hours the Worker lists what the next runs will ask (table `asks`; no Claude call, no data change).
- A scheduled Claude task on the owner's plan reads `asks` and writes its replies to `answers` before the 8:41 am and 4:04 pm runs.
- A run uses a reply that is fresh (news: 4 hours, the rest: 30 hours) and asks the API only for what is missing. When the plan ends, the API does everything again; nothing to change.
- The news reply also carries the case against each forecast (the red team check), so every trade has it before the market opens.
- Prepared replies are used first and in every run, whatever its kind; study replies stay good for 30 days, lessons for 7. While the plan answers, an empty API account is only a note.
- Calls made from the open app always use the API.

## One price move counts once

News comes almost every day, so the 1-week windows of different items overlap. Before December 25, 2026 one jump was taught to every item around it.

- **Learning:** each trading day's move against the index, less the stock's normal daily drift, is given out only once. It is split between the items that are still fresh, by how important each looked, and half as much for every day of age. Repeats of a story get nothing. The same share is used to calibrate the AI and to mark mistakes.
- **Entry:** what the price did before the entry is never counted for or against a trade. A run-up before the news is no cue by itself.
- **Late news:** up to 3 trading days old, it can still be traded. Left = expected move, less what this item has already moved the price, less the time that has passed. It needs to reach the trade bar like any other. Older news is only used for learning. Market holidays do not make news late.
- **Learning trades:** when no signal of a day reaches the trade bar, the app takes one trade on a weaker signal (0.5% or more) for one week. They feed the option choice, the exit rules and the "how sure" correction, have their own win rate, and never count for readiness, the fund tests or the paper book.
- **Proof:** trades that overlap in time are counted as fewer separate trades (`sepCount`) in the readiness score, the fund tests and the comparison with simple rules. Past events count by different news days.

## Five years of past events

- `histBlocks` asks for the past 5 years, half a year at a time (up to 12 items each), chosen by how important they looked and never by how the price moved. Each half is asked once (`main.histP`). The price history gives the real moves.
- Claude is told the newest saved news (it used to get the oldest 40, so known stories could come back).

## Official filings

- A filing is matched by the company name or by NSE's file name (`BSE1_17122026...`). Fund price (NAV) notices are left out.
- `feed_log` keeps the last BSE filing and any hole in the feed; a hole of 3 hours or more is shown in the daily email.

## What the app knows before each trade

- **Run-up:** the move over the 20 trading days that ended before the news, also against the index. It is background: it belongs to earlier news. The same rule is used for past events and for new trades. No price from the reaction day or later is used. If the long price history is missing, NSE's closing prices from the option file fill in.
- **Size of the surprise:** actual number against the expected number, worked out by the app. When no analyst number exists (for example a SEBI rule), Claude's own 0 to 3 mark is used. Past results are filled in by the weekly study.
- **Analyst numbers:** the last saved numbers that are not empty go into the news question.
- **Option prices:** each trade compares the app's expected move with the move option prices allow. If a strategy costs too much, the best-priced one is used, or none.
