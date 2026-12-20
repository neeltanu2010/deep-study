# Deep Study

A one-stock research app for studying BSE Ltd (NSE: BSE), the company that runs the Bombay Stock Exchange, in great depth: learning from every event and paper-trading its own decisions.

The whole app is one file: `index.html`. It runs as a Claude artifact, where it uses Claude for AI research (with web search) and a cloud database for storage. Opened anywhere else, it still works, but saves on that device only and has no AI.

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

1. **Cues**: each event is split into cues: type, surprise, crowd mood, macro regime, run-up before it, and what the AI predicted.
2. **Brain**: Rescorla–Wagner associative learning. The predicted move is the sum of the cues' strengths; after each real outcome, the prediction error adjusts every cue present.
3. **AI calibration**: tracks whether AI impact estimates run too big or too small and corrects them. Lessons from past mistakes go into every new news search.
4. **Ensemble**: AI, brain and history are weighted by their track record.
5. **Decisions**: for each news item the app goes long, short or stands aside, and picks an option strategy. Decisions use only information from before the news date. News first found more than 3 days late is marked "late" and not counted in the win rate.
6. **Strategy learning**: every scored decision is replayed with all 10 option strategies, so the app learns which ones work for this stock.
7. **Backtest**: a walk-forward replay of past events to build the base of learning from past years.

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
