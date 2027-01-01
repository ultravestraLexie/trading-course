# Ultra Vestra — Trading Simulator

A practice room for students of **The Professional Markets Mastery Program**.
Students rehearse entries, exits, risk and market conditions on simulated
candles — **no real money, no real market data, nothing to install**. It is a
static web page (HTML + CSS + vanilla JavaScript + Canvas): open `index.html`
in any browser, or serve the folder from GitHub Pages. It works offline and
from `file://`.

> Simulator — practice only. No real capital. Education only — results in
> simulation do not predict real trading.

## How a student uses it

1. **Set up the session.** Pick the market condition (Trend Day, Range Day or
   Panic Day), the volatility (Calm, Normal or Wild), and whether an
   announcement event is on. Set the simulated account size (default $10,000),
   choose the risk per trade — **0.25% or 0.50% of equity**, the course
   training rule — and the daily loss limit (default 2% of starting equity).
   Press **Start Session**.
2. **Run the replay.** Press **Play** (1x / 2x / 4x) or **Step** to reveal the
   session's 120 candles one at a time. If the announcement is on, it lands at
   a random point mid-session: a banner warns that spreads are wide and stops
   can slip, and several large, fast candles hit the chart.
3. **Complete the pre-trade checklist.** Before any order: the **setup**, the
   **confirmation**, a **stop loss price** and an **exit target price** — all
   four are required. The panel shows your **computed position size** and
   **planned loss in dollars** before you commit. Size is never typed; it is
   computed from the risk rule.
4. **Trade.** Press **Buy / Long** or **Sell / Short**. The position exits on
   its own when price touches the stop or the target, or you can close it by
   hand (the journal marks manual exits honestly). During the announcement
   window a stop can fill beyond its price — the journal shows it as
   *Stop (slipped)*.
5. **Watch the risk gauges.** Equity, realized and open P&L, drawdown from
   peak equity and trades taken update live. If total losses reach the daily
   loss limit, the open trade is closed and trading locks: *"Daily loss limit
   reached — session over. This is the rule working."*
6. **Read the journal, then get graded.** Every closed trade is written to the
   journal with entry, stop, target, exit, size, result in dollars and in R,
   and a rule check. Press **End Session & Grade** for the report card: trades
   taken, wins/losses, net R, max drawdown, and a **process grade** based on
   rule-following — checklist discipline, sizing by the rule, letting the plan
   finish, and respecting the daily limit — with plain-words feedback.

## Rules the simulator enforces

- **No checklist, no trade.** An order missing the setup, confirmation, stop
  or target is refused. A stop or target on the wrong side of entry is
  refused.
- **Size is computed, never typed.** Size = (equity × risk %) ÷ |entry − stop|,
  rounded down. The planned loss is shown before the order is placed. A stop
  so wide that size falls below 1 unit is refused.
- **One position at a time.**
- **Stops are a plan, not a guarantee.** On announcement candles, stop fills
  can slip past the stop price. If a candle touches both stop and target, the
  stop is assumed to fill first.
- **The daily loss limit ends the session.** When realized + open losses reach
  the limit, trading locks. Nobody can override it.
- **The grade is about process, not profit.** The report card grades how the
  student followed the rules. A profitable session that broke the rules does
  not grade well; a losing session that followed them can.

## The Performance Dashboard

Every closed trade and every graded session is saved in the browser
(localStorage, key `uv-sim-records-v1`) and read by the **Performance
Dashboard** (`dashboard.html`). The dashboard measures the process, not
just the profit: win rate, average win/loss and realized risk/reward,
expectancy, the equity curve and max drawdown, **rule violations**
(manual exits, refused order attempts, daily-limit sessions, trades
whose checklist or sizing broke the rule — slipped stops are market
events, never violations), and **consistency** across sessions.

It is also the **pre-graduation gate**. Three lights, one program
standard: **NOT LOSING** (net R ≥ 0 across the whole record), **REAL
EDGE** (expectancy above 0 on at least 30 closed trades — below that
the light reads NOT PROVEN YET), and **CONSISTENT** (at least 60% of
sessions at net R ≥ 0, and no more than 1 violation per 10 trades).
The verdict reads READY TO GRADUATE only when all three pass. A
**Weekly Evaluation** panel turns the most recent 7 days of the record
(or all sessions so far) into a written evaluation — keep doing, work
on, one assignment, and a progress verdict — with a one-click copy of
the evaluation as a plain-text message. The full record exports as
JSON or CSV for graduation review; there is no server.

## Files

- `index.html` — the simulator page
- `dashboard.html` — the Performance Dashboard page
- `style.css` — course branding (white, navy, gold)
- `app.js` — scenario engine, replay, checklist, sizing, risk enforcement,
  journal and report card, plus the saved-records store the dashboard
  reads (no dependencies, no network calls)
- `dashboard.js` — dashboard statistics, equity curve, graduation gate
  and weekly evaluation (no dependencies, no network calls)
