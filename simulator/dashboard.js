'use strict';
/*
 * ULTRA VESTRA — PERFORMANCE DASHBOARD
 * Reads the Trading Simulator's saved record (localStorage key
 * 'uv-sim-records-v1' = {trades: [], sessions: []}) and measures the
 * process behind the results: win rate, average risk/reward, rule
 * violations, drawdown and consistency. It is the pre-graduation gate:
 * before a student graduates, the combined record must show they are
 * not losing, whether they have an edge demonstrated in simulation,
 * whether they are consistent, that the record spans at least four
 * weeks of observed practice, and that drawdown stayed controlled.
 * This dashboard measures how you trade, not just what you made.
 *
 * Simulator — practice only. No real capital. Education only — results
 * in simulation do not predict real trading.
 */

/* =====================================================================
 * GRADUATION GATE — THE PROGRAM STANDARD (Ultra's ruling, 2027-01-01)
 * These thresholds are the whole gate — five lights. They are printed
 * on the dashboard page exactly as they stand here.
 *
 * BOTH OPEN VALUES WERE SETTLED BY ULTRA VESTRA ON 2027-01-01:
 *   (1) GATE_MAX_DD_PCT below — the drawdown cap was settled at 10%,
 *       then changed to 5% by Ultra Vestra on 2027-01-01.
 *   (2) GATE.CONSISTENCY_BASIS — "80% clean sessions" means 'clean':
 *       sessions with zero rule violations.
 *   (3) GATE_MAX_MONTHLY_DD_PCT below — a separate 3% monthly
 *       drawdown line alongside the 5% overall cap, approved by
 *       Ultra Vestra on 2027-01-01.
 * ===================================================================== */

// (e) DRAWDOWN CONTROL cap: the worst peak-to-trough fall on the equity
// curve, as a % down from its peak, must stay at or below this.
// Settled by Ultra Vestra on 2027-01-01 at 10%, then changed to 5%
// by Ultra Vestra on 2027-01-01.
const GATE_MAX_DD_PCT = 5;

// (e2) DRAWDOWN monthly line: separate from the overall cap above —
// no calendar month may draw down more than this (3% is $1,500 on
// the $50,000 frame), measured on that month's own stretch of the
// equity curve. Approved by Ultra Vestra on 2027-01-01.
const GATE_MAX_MONTHLY_DD_PCT = 3;

const GATE = {
  // (a) NOT LOSING: net R across the whole record must be >= 0.
  // (b) REAL EDGE: expectancy per trade must be > 0 AND the sample must
  //     reach this many closed trades before an edge may be claimed.
  MIN_TRADES_FOR_EDGE: 100,
  // (c) CONSISTENT — what counts toward the session percentage:
  //       'netR'  = sessions finishing net R >= 0
  //       'clean' = sessions with zero rule violations
  //     Settled by Ultra Vestra on 2027-01-01: 'clean'.
  CONSISTENCY_BASIS: 'clean',
  //     ... at least this % of sessions must meet that basis ...
  MIN_CONSISTENCY_SESSION_PCT: 80,
  //     ... and rule violations stay at or below this rate.
  MAX_VIOLATIONS_PER_20_TRADES: 1,
  // (d) TIME: the record must span at least this many days from the
  //     first recorded session/trade to the last — 4 weeks of observed
  //     practice, even if 100 trades come sooner.
  MIN_RECORD_SPAN_DAYS: 28,
  // (e) DRAWDOWN CONTROL cap — mirrors GATE_MAX_DD_PCT above so the
  //     whole gate reads from this one block.
  MAX_DD_PCT: GATE_MAX_DD_PCT,
  // (e2) DRAWDOWN monthly line — mirrors GATE_MAX_MONTHLY_DD_PCT.
  MAX_MONTHLY_DD_PCT: GATE_MAX_MONTHLY_DD_PCT
};

// A weekly evaluation will not judge an edge on fewer trades than the
// gate's own sample standard; below it, the assignment is to build the
// sample first.
const EVAL_MIN_SAMPLE = GATE.MIN_TRADES_FOR_EDGE;

const RECORDS_KEY = 'uv-sim-records-v1';

/* ================= Rule violations — the definition =================
 * A rule violation is any of:
 *   - a trade closed by hand (reason "Manual") — the plan was not
 *     allowed to finish;
 *   - a refused order attempt — the checklist was incomplete, or the
 *     stop/target sat on the wrong side (session blocks);
 *   - a session ended by the daily loss limit (session locked);
 *   - a closed trade whose checklist was incomplete
 *     (checklistComplete === false) or whose size did not come from
 *     the rule (sizeByRule === false).
 * A slipped stop (reason "Stop (slipped)") is a MARKET EVENT, not a
 * violation: it is counted separately and never held against the
 * student.
 */

function tradeViolationCount(t) {
  let v = 0;
  if (t.reason === 'Manual') v++;
  if (t.checklistComplete === false) v++;
  if (t.sizeByRule === false) v++;
  return v;
}

function sessionBlockCount(s) {
  if (!s || !s.blocks) return 0;
  return (s.blocks.incomplete || 0) + (s.blocks.wrongSide || 0);
}

/* ================= Pure statistics ================= */

// Largest peak-to-trough fall in a cumulative curve that starts at 0.
// Returns {amount, pct, peakIdx, troughIdx}; pct is null when the peak
// was never above 0 (a percentage of nothing is not a number).
function maxDrawdown(curve) {
  let peak = curve[0], peakIdx = 0;
  let best = { amount: 0, pct: 0, peakIdx: 0, troughIdx: 0 };
  for (let i = 1; i < curve.length; i++) {
    if (curve[i] > peak) { peak = curve[i]; peakIdx = i; }
    const dd = peak - curve[i];
    if (dd > best.amount) {
      best = {
        amount: dd,
        pct: peak > 0 ? (dd / peak) * 100 : null,
        peakIdx: peakIdx,
        troughIdx: i
      };
    }
  }
  return best;
}

// Worst calendar-month drawdown on the $ equity curve. The curve is
// grouped by calendar month (each trade's timestamp; a trade with no
// readable timestamp stays in the month of the trade before it), and
// each month's stretch is measured with the same maxDrawdown as the
// whole curve, rebased to start at 0 — so a month whose curve never
// rose above its start reads the same way the overall light reads a
// curve that never rose: pct is null and any fall on it counts.
// Returns {amount, pct, month} for the worst month (largest $ fall);
// month is a label like 'November 2026', or null on an empty record.
function worstMonthlyDrawdown(trades, cumDollars) {
  let worst = { amount: 0, pct: 0, month: null };
  let seg = null, segKey = null, segLabel = null;
  function closeSegment() {
    if (!seg) return;
    const base = seg[0];
    const rebased = seg.map(function (v) { return v - base; });
    const dd = maxDrawdown(rebased);
    if (dd.amount > worst.amount) {
      worst = { amount: dd.amount, pct: dd.pct, month: segLabel };
    }
  }
  trades.forEach(function (t, i) {
    const ms = Date.parse(t.ts || '');
    let key = null, label = null;
    if (isFinite(ms)) {
      const d = new Date(ms);
      key = d.getFullYear() + '-' + d.getMonth();
      label = d.toLocaleDateString('en-US', { month: 'long', year: 'numeric' });
    }
    if (seg === null) {
      seg = [cumDollars[i]]; segKey = key; segLabel = label;
    } else if (key !== null && segKey === null) {
      segKey = key; segLabel = label;
    } else if (key !== null && segKey !== null && key !== segKey) {
      closeSegment();
      seg = [cumDollars[i]]; segKey = key; segLabel = label;
    }
    seg.push(cumDollars[i + 1]);
  });
  closeSegment();
  return worst;
}

function computeStats(records) {
  const trades = (records && records.trades) || [];
  const sessions = (records && records.sessions) || [];
  const n = trades.length;

  let wins = 0, losses = 0, flats = 0;
  let netR = 0, netDollars = 0;
  let winRSum = 0, lossRSum = 0;
  let manual = 0, badChecklist = 0, badSize = 0, slippedStops = 0;
  let curWin = 0, curLoss = 0, longestWinStreak = 0, longestLossStreak = 0;
  const cumR = [0], cumDollars = [0];

  trades.forEach(function (t) {
    const r = +t.r || 0, p = +t.pnl || 0;
    netR += r; netDollars += p;
    cumR.push(netR); cumDollars.push(netDollars);
    if (p > 0) {
      wins++; winRSum += r;
      curWin++; curLoss = 0;
    } else if (p < 0) {
      losses++; lossRSum += r;
      curLoss++; curWin = 0;
    } else {
      flats++; curWin = 0; curLoss = 0;
    }
    if (curWin > longestWinStreak) longestWinStreak = curWin;
    if (curLoss > longestLossStreak) longestLossStreak = curLoss;
    if (t.reason === 'Manual') manual++;
    if (t.reason === 'Stop (slipped)') slippedStops++;
    if (t.checklistComplete === false) badChecklist++;
    if (t.sizeByRule === false) badSize++;
  });

  const avgWinR = wins > 0 ? winRSum / wins : null;
  const avgLossR = losses > 0 ? lossRSum / losses : null;
  const realizedRR = (avgWinR !== null && avgLossR !== null && avgLossR !== 0)
    ? avgWinR / Math.abs(avgLossR) : null;
  const expectancyR = n > 0 ? netR / n : null;
  const winRatePct = n > 0 ? (wins / n) * 100 : null;

  const ddDollars = maxDrawdown(cumDollars);
  const ddR = maxDrawdown(cumR);
  const monthlyDD = worstMonthlyDrawdown(trades, cumDollars);

  // ---- sessions ----
  let accountBase = null;
  sessions.forEach(function (s) {
    const a = s.settings && +s.settings.account;
    if (isFinite(a) && a > 0) accountBase = accountBase === null ? a : Math.max(accountBase, a);
  });
  let refusedIncomplete = 0, refusedWrongSide = 0, lockedSessions = 0;
  const sessionRows = sessions.map(function (s) {
    refusedIncomplete += (s.blocks && s.blocks.incomplete) || 0;
    refusedWrongSide += (s.blocks && s.blocks.wrongSide) || 0;
    if (s.locked) lockedSessions++;
    let v = sessionBlockCount(s) + (s.locked ? 1 : 0);
    trades.forEach(function (t) { if (t.sessionId === s.id) v += tradeViolationCount(t); });
    return {
      id: s.id, date: s.date || null,
      trades: (s.trades != null ? s.trades : 0),
      netR: +s.netR || 0, netDollars: +s.netDollars || 0,
      score: (s.score != null ? s.score : null), letter: s.letter || '',
      locked: !!s.locked, violations: v,
      maxDD: +s.maxDD || 0, maxDDPct: +s.maxDDPct || 0
    };
  });
  const totalSessions = sessionRows.length;
  const nonLosingSessions = sessionRows.filter(function (s) { return s.netR >= 0; }).length;
  const zeroViolationSessions = sessionRows.filter(function (s) { return s.violations === 0; }).length;
  const pctSessionsNonLosing = totalSessions > 0 ? (nonLosingSessions / totalSessions) * 100 : null;
  const pctSessionsZeroViolations = totalSessions > 0 ? (zeroViolationSessions / totalSessions) * 100 : null;
  let bestSession = null, worstSession = null;
  sessionRows.forEach(function (s) {
    if (!bestSession || s.netR > bestSession.netR) bestSession = s;
    if (!worstSession || s.netR < worstSession.netR) worstSession = s;
  });
  let sessionNetRStdDev = null;
  if (totalSessions > 0) {
    const mean = sessionRows.reduce(function (a, s) { return a + s.netR; }, 0) / totalSessions;
    const variance = sessionRows.reduce(function (a, s) { return a + (s.netR - mean) * (s.netR - mean); }, 0) / totalSessions;
    sessionNetRStdDev = Math.sqrt(variance);
  }

  const violations = {
    manual: manual,
    refusedIncomplete: refusedIncomplete,
    refusedWrongSide: refusedWrongSide,
    refused: refusedIncomplete + refusedWrongSide,
    dailyLimitSessions: lockedSessions,
    badChecklist: badChecklist,
    badSize: badSize,
    total: manual + refusedIncomplete + refusedWrongSide + lockedSessions + badChecklist + badSize,
    per10: 0
  };
  violations.per10 = n > 0 ? (violations.total / n) * 10 : 0;
  violations.per20 = n > 0 ? (violations.total / n) * 20 : 0;

  // ---- record span (TIME light): first to last recorded timestamp ----
  let firstTs = null, lastTs = null;
  function noteTime(iso) {
    const ms = Date.parse(iso || '');
    if (!isFinite(ms)) return;
    if (firstTs === null || ms < firstTs) firstTs = ms;
    if (lastTs === null || ms > lastTs) lastTs = ms;
  }
  trades.forEach(function (t) { noteTime(t.ts); });
  sessions.forEach(function (s) { noteTime(s.date); });
  const spanDays = (firstTs !== null && lastTs !== null)
    ? (lastTs - firstTs) / (24 * 60 * 60 * 1000) : 0;

  // ---- graduation gate ----
  const gate = {
    notLosing: {
      pass: n > 0 && netR >= 0,
      netR: netR
    },
    edge: {
      status: n < GATE.MIN_TRADES_FOR_EDGE ? 'unproven' : (expectancyR > 0 ? 'pass' : 'fail'),
      expectancyR: expectancyR,
      trades: n,
      minTrades: GATE.MIN_TRADES_FOR_EDGE
    },
    consistent: {
      // The session percentage follows GATE.CONSISTENCY_BASIS:
      // 'netR' counts sessions at net R >= 0; 'clean' counts sessions
      // with zero violations. One-line flip in the constants block.
      basis: GATE.CONSISTENCY_BASIS,
      basisPct: GATE.CONSISTENCY_BASIS === 'clean' ? pctSessionsZeroViolations : pctSessionsNonLosing,
      pass: totalSessions > 0 &&
        (GATE.CONSISTENCY_BASIS === 'clean' ? pctSessionsZeroViolations : pctSessionsNonLosing) !== null &&
        (GATE.CONSISTENCY_BASIS === 'clean' ? pctSessionsZeroViolations : pctSessionsNonLosing) >= GATE.MIN_CONSISTENCY_SESSION_PCT &&
        violations.per20 <= GATE.MAX_VIOLATIONS_PER_20_TRADES,
      pctSessionsNonLosing: pctSessionsNonLosing,
      pctSessionsZeroViolations: pctSessionsZeroViolations,
      per10: violations.per10,
      per20: violations.per20
    },
    time: {
      pass: spanDays >= GATE.MIN_RECORD_SPAN_DAYS,
      spanDays: spanDays,
      firstTs: firstTs,
      lastTs: lastTs,
      minDays: GATE.MIN_RECORD_SPAN_DAYS
    },
    drawdown: {
      // A curve that never rose above its start has no peak to measure
      // a % against: any drawdown on such a curve fails this light.
      // The light carries two lines and passes only when BOTH hold:
      // the overall peak-to-trough cap, and the monthly line — no
      // calendar month may draw down past its own, tighter line.
      overallPass: ddDollars.amount === 0 ||
        (ddDollars.pct !== null && ddDollars.pct <= GATE.MAX_DD_PCT),
      monthlyPass: monthlyDD.amount === 0 ||
        (monthlyDD.pct !== null && monthlyDD.pct <= GATE.MAX_MONTHLY_DD_PCT),
      pass: (ddDollars.amount === 0 ||
        (ddDollars.pct !== null && ddDollars.pct <= GATE.MAX_DD_PCT)) &&
        (monthlyDD.amount === 0 ||
        (monthlyDD.pct !== null && monthlyDD.pct <= GATE.MAX_MONTHLY_DD_PCT)),
      amount: ddDollars.amount,
      pct: ddDollars.pct,
      maxPct: GATE.MAX_DD_PCT,
      monthlyAmount: monthlyDD.amount,
      monthlyPct: monthlyDD.pct,
      monthlyMaxPct: GATE.MAX_MONTHLY_DD_PCT,
      monthlyMonth: monthlyDD.month
    }
  };
  gate.ready = gate.notLosing.pass && gate.edge.status === 'pass' &&
    gate.consistent.pass && gate.time.pass && gate.drawdown.pass;

  return {
    totalTrades: n, totalSessions: totalSessions,
    wins: wins, losses: losses, flats: flats,
    winRatePct: winRatePct,
    avgWinR: avgWinR, avgLossR: avgLossR, realizedRR: realizedRR,
    expectancyR: expectancyR, netR: netR, netDollars: netDollars,
    cumR: cumR, cumDollars: cumDollars,
    maxDDDollars: ddDollars.amount, maxDDDollarsPct: ddDollars.pct,
    ddPeakIdx: ddDollars.peakIdx, ddTroughIdx: ddDollars.troughIdx,
    maxDDR: ddR.amount,
    maxMonthlyDDDollars: monthlyDD.amount, maxMonthlyDDPct: monthlyDD.pct,
    worstDDMonth: monthlyDD.month,
    violations: violations,
    marketEvents: { slippedStops: slippedStops },
    sessionRows: sessionRows,
    pctSessionsNonLosing: pctSessionsNonLosing,
    pctSessionsZeroViolations: pctSessionsZeroViolations,
    bestSession: bestSession, worstSession: worstSession,
    sessionNetRStdDev: sessionNetRStdDev,
    longestWinStreak: longestWinStreak, longestLossStreak: longestLossStreak,
    accountBase: accountBase,
    spanDays: spanDays,
    gate: gate
  };
}

// Short names for every light the gate is failing, each with its
// number — used by the gate verdict and the weekly evaluation verdict,
// so both name the same failing lights the same way.
function gateFailingLights(stats) {
  const g = stats.gate;
  const out = [];
  if (!g.notLosing.pass) {
    out.push('NOT LOSING (net R ' + fmtR(stats.netR) + ' across the record)');
  }
  if (g.edge.status === 'unproven') {
    out.push('REAL EDGE — not proven yet (' + g.edge.trades + ' of ' + g.edge.minTrades + ' closed trades)');
  } else if (g.edge.status === 'fail') {
    out.push('REAL EDGE (expectancy ' + fmtR(g.edge.expectancyR) + ' per trade — not above zero)');
  }
  if (!g.consistent.pass) {
    out.push('CONSISTENT (' +
      (g.consistent.basis === 'clean' ? 'zero-violation sessions: ' : 'sessions at net R ≥ 0: ') +
      (g.consistent.basisPct === null ? '—' : g.consistent.basisPct.toFixed(1) + '%') +
      ' against the ' + GATE.MIN_CONSISTENCY_SESSION_PCT + '% standard; violations ' +
      stats.violations.per20.toFixed(2) + ' per 20 trades against the ' +
      GATE.MAX_VIOLATIONS_PER_20_TRADES + ' standard)');
  }
  if (!g.time.pass) {
    out.push('TIME (record spans ' + Math.floor(g.time.spanDays) + ' of the ' +
      g.time.minDays + ' days — 4 weeks of observed practice required)');
  }
  if (!g.drawdown.pass) {
    const monthlyBreach = 'worst month ' +
      (g.drawdown.monthlyPct === null ? 'unmeasurable — that month\'s curve never rose above its start before falling'
        : g.drawdown.monthlyPct.toFixed(1) + '%' + (g.drawdown.monthlyMonth ? ' in ' + g.drawdown.monthlyMonth : '')) +
      ' against the ' + g.drawdown.monthlyMaxPct + '% monthly line';
    if (!g.drawdown.overallPass) {
      // One entry for the one light: the overall breach as always,
      // with the monthly breach named inside it when both lines fail.
      out.push('DRAWDOWN CONTROL (worst drawdown ' +
        (g.drawdown.pct === null ? 'unmeasurable — the curve never rose above its start before falling'
          : g.drawdown.pct.toFixed(1) + '% down from the peak') +
        ' against the ' + g.drawdown.maxPct + '% standard' +
        (!g.drawdown.monthlyPass ? '; ' + monthlyBreach : '') + ')');
    } else {
      out.push('DRAWDOWN — monthly (' + monthlyBreach + ')');
    }
  }
  return out;
}

/* ================= Weekly evaluation ================= */

function recordTimes(records) {
  const times = [];
  ((records && records.trades) || []).forEach(function (t) {
    const ms = Date.parse(t.ts || '');
    if (isFinite(ms)) times.push(ms);
  });
  ((records && records.sessions) || []).forEach(function (s) {
    const ms = Date.parse(s.date || '');
    if (isFinite(ms)) times.push(ms);
  });
  return times;
}

// The evaluation window: the most recent 7 days of the record when the
// record spans more than that; otherwise the whole record, labelled
// honestly as all sessions so far.
function selectPeriod(records) {
  const trades = (records && records.trades) || [];
  const sessions = (records && records.sessions) || [];
  const times = recordTimes(records);
  if (!times.length) {
    return { trades: trades, sessions: sessions, label: 'All sessions so far', full: true, from: null, to: null };
  }
  const latest = Math.max.apply(null, times);
  const earliest = Math.min.apply(null, times);
  const SEVEN_DAYS = 7 * 24 * 60 * 60 * 1000;
  if (latest - earliest <= SEVEN_DAYS) {
    return { trades: trades, sessions: sessions, label: 'All sessions so far', full: true, from: earliest, to: latest };
  }
  const cutoff = latest - SEVEN_DAYS;
  return {
    trades: trades.filter(function (t) { const ms = Date.parse(t.ts || ''); return isFinite(ms) && ms >= cutoff; }),
    sessions: sessions.filter(function (s) { const ms = Date.parse(s.date || ''); return isFinite(ms) && ms >= cutoff; }),
    label: 'Last 7 days', full: false, from: cutoff, to: latest
  };
}

const ASSIGNMENTS = {
  sample: 'Build the sample first: keep running full sessions until your record holds at least 100 closed trades. Below 100, no edge can be proven and nothing else can be judged.',
  manual: 'Run 2 full simulator sessions and place at least 10 trades. Zero manual exits — every trade finishes at its stop or its target.',
  refused: 'Before every order this week, complete all four checklist boxes before touching Buy or Sell: 10 trades, zero refused attempts.',
  limit: 'Finish 2 sessions without the daily loss limit ending either one.',
  drawdown: 'Finish 2 sessions without the daily loss limit ending either one.',
  expectancy: 'Run 2 full sessions and at least 10 trades, and let the plan finish every trade — zero manual exits, zero refused attempts — so the next expectancy reading is a clean one.',
  rr: 'Before every order, read the planned reward against the planned loss on the preview line: 10 trades, every plan at 1:1 or better before the order is placed.',
  sessions: 'Finish 2 sessions this week and end both at or above flat in net R. A finished session counts; an unfinished week does not.',
  clean: 'Keep the same process: 2 more sessions, same checklist discipline — the goal is the same record again, not a bigger one.'
};

function fmtR(v) { return (v > 0 ? '+' : '') + v.toFixed(2) + 'R'; }
function fmtRPlain(v) { return v.toFixed(2) + 'R'; }

function computeEvaluation(records) {
  const period = selectPeriod(records);
  const stats = computeStats({ trades: period.trades, sessions: period.sessions });
  const overall = computeStats(records);
  const n = stats.totalTrades;
  const totalN = overall.totalTrades;
  const v = stats.violations;

  /* ---- KEEP DOING: only strengths the record actually shows ---- */
  const strengths = [];
  if (n > 0 && v.total === 0) {
    strengths.push('Zero rule violations across ' + n + ' trades — the record is clean.');
  }
  if (n > 0 && v.manual === 0) {
    strengths.push('Every trade exited at its planned stop or target — nothing was closed by hand.');
  }
  if (stats.expectancyR !== null && stats.expectancyR > 0) {
    strengths.push('Expectancy is positive: ' + fmtR(stats.expectancyR) + ' per trade across ' + n + ' trades.');
  }
  if (stats.totalSessions > 0 && stats.pctSessionsNonLosing > 50) {
    const nl = stats.sessionRows.filter(function (s) { return s.netR >= 0; }).length;
    strengths.push('Most sessions finished at or above flat: ' + nl + ' of ' + stats.totalSessions + ' sessions ended with net R of 0 or better.');
  }
  if (stats.totalSessions > 0 && v.dailyLimitSessions === 0) {
    strengths.push('The daily loss limit never ended a session — drawdown stayed inside the discipline.');
  }
  if (!strengths.length) {
    strengths.push('Nothing to protect yet — build the record first.');
  }

  /* ---- WORK ON: weaknesses, each with its number, worst first ---- */
  const weaknesses = [];
  function addWeakness(key, severity, text, blocker) {
    weaknesses.push({ key: key, severity: severity, text: text, blocker: blocker });
  }
  if (totalN < EVAL_MIN_SAMPLE) {
    addWeakness('sample', 1000,
      'Only ' + totalN + ' closed trade' + (totalN === 1 ? '' : 's') + ' on the whole record — below the ' +
      EVAL_MIN_SAMPLE + '-trade sample the edge standard requires. Too small a sample to judge.',
      'the sample is too small to judge');
  }
  if (stats.expectancyR !== null && stats.expectancyR < 0) {
    addWeakness('expectancy', 500 + Math.min(400, Math.abs(stats.expectancyR) * 100),
      'Expectancy is negative: ' + fmtR(stats.expectancyR) + ' per trade across ' + n + ' trades — the record is losing, not just unlucky.',
      'expectancy is negative');
  }
  if (v.dailyLimitSessions > 0) {
    addWeakness('limit', 400 + 25 * v.dailyLimitSessions,
      'The daily loss limit ended ' + v.dailyLimitSessions + ' of ' + stats.totalSessions + ' sessions.',
      'the daily loss limit is ending sessions');
  }
  if (v.manual > 0) {
    addWeakness('manual', 300 + 15 * v.manual,
      v.manual + ' trade' + (v.manual === 1 ? ' was' : 's were') + ' closed by hand before the stop or target — the plan was not allowed to finish.',
      'trades are being closed by hand');
  }
  if (v.refused > 0) {
    addWeakness('refused', 250 + 10 * v.refused,
      v.refused + ' order attempt' + (v.refused === 1 ? ' was' : 's were') + ' refused (' + v.refusedIncomplete +
      ' incomplete checklist, ' + v.refusedWrongSide + ' wrong side) — orders were reached for before the plan was complete.',
      'orders are being attempted before the checklist is complete');
  }
  if (stats.avgWinR !== null && stats.avgLossR !== null && Math.abs(stats.avgLossR) > stats.avgWinR) {
    const ratio = Math.abs(stats.avgLossR) / stats.avgWinR;
    addWeakness('rr', 200 + (ratio - 1) * 100,
      'The average loss (' + fmtRPlain(Math.abs(stats.avgLossR)) + ') is bigger than the average win (' +
      fmtRPlain(stats.avgWinR) + ') — losses are outweighing wins trade for trade.',
      'the average loss is bigger than the average win');
  }
  if (stats.totalSessions >= 2 && stats.pctSessionsNonLosing !== null && stats.pctSessionsNonLosing < 50) {
    const losing = stats.totalSessions - stats.sessionRows.filter(function (s) { return s.netR >= 0; }).length;
    addWeakness('sessions', 150 + (100 - stats.pctSessionsNonLosing),
      losing + ' of ' + stats.totalSessions + ' sessions finished negative — most sessions are losing sessions.',
      'most sessions finish negative');
  }
  // Drawdown counts as a weakness only when it is material against the
  // account (at least 2% of the largest session account on record) — a
  // large percentage of a tiny early peak is noise, not a slide.
  const ddMaterial = stats.accountBase ? stats.maxDDDollars >= 0.02 * stats.accountBase : true;
  if (stats.maxDDDollarsPct !== null && stats.maxDDDollarsPct >= 5 && stats.maxDDDollars > 0 && ddMaterial) {
    addWeakness('drawdown', 100 + Math.min(90, stats.maxDDDollarsPct),
      'The worst drawdown on the equity curve reached ' + fmtMoney(stats.maxDDDollars) + ' (' +
      stats.maxDDDollarsPct.toFixed(1) + '% down from the peak).',
      'drawdown is running too deep');
  }
  weaknesses.sort(function (a, b) { return b.severity - a.severity; });
  const workOn = weaknesses.slice(0, 3);
  const worst = weaknesses.length ? weaknesses[0] : null;

  /* ---- YOUR ASSIGNMENT: one, from the worst weakness ---- */
  const assignment = ASSIGNMENTS[worst ? worst.key : 'clean'];

  /* ---- PROGRESS VERDICT ---- */
  const periodClean = n > 0 && stats.netR >= 0 && v.per20 <= GATE.MAX_VIOLATIONS_PER_20_TRADES;
  const failingLights = gateFailingLights(overall);
  let verdict;
  if (overall.gate.ready) {
    verdict = { ready: true, line: 'READY TO PROGRESS — the graduation gate passes on the full record: not losing, an edge demonstrated in simulation, consistent, four weeks observed, and drawdown inside the standard.' };
  } else if (periodClean) {
    verdict = { ready: true, line: 'READY TO PROGRESS — this period shows no loss and no unaddressed violation pattern. The graduation gate itself still fails on: ' + failingLights.join('; ') + '.' };
  } else {
    let blocker;
    if (worst) blocker = worst.blocker;
    else if (n === 0) blocker = 'there is no record to judge yet';
    else if (stats.netR < 0) blocker = 'the record is still negative';
    else blocker = 'the violation rate is still too high';
    verdict = { ready: false, line: 'NOT YET — ' + blocker + '. Graduation gate still failing: ' + failingLights.join('; ') + '.' };
  }

  const evaluation = {
    periodLabel: period.label,
    periodFull: period.full,
    periodFrom: period.from,
    periodTo: period.to,
    stats: stats,
    strengths: strengths,
    weaknesses: weaknesses,
    workOn: workOn,
    worst: worst,
    assignment: assignment,
    verdict: verdict,
    gateReady: overall.gate.ready,
    failingLights: failingLights
  };
  evaluation.message = buildEvaluationMessage(evaluation);
  return evaluation;
}

function buildEvaluationMessage(ev) {
  const lines = [];
  lines.push('Your weekly evaluation — ' + ev.periodLabel.toLowerCase() + '.');
  lines.push('');
  lines.push('KEEP DOING');
  ev.strengths.forEach(function (s) { lines.push('- ' + s); });
  lines.push('');
  lines.push('WORK ON');
  if (ev.workOn.length) {
    ev.workOn.forEach(function (w) { lines.push('- ' + w.text); });
  } else {
    lines.push('- Nothing flagged this period — the process held.');
  }
  lines.push('');
  lines.push('YOUR ASSIGNMENT');
  lines.push(ev.assignment);
  lines.push('');
  lines.push('PROGRESS VERDICT');
  lines.push(ev.verdict.line);
  return lines.join('\n');
}

function fmtMoney(n) {
  const s = (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return s;
}

/* ================= Export ================= */

function csvCell(value) {
  const s = value === null || value === undefined ? '' : String(value);
  return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function recordsToCSV(records) {
  const trades = (records && records.trades) || [];
  const sessions = (records && records.sessions) || [];
  const out = [];
  out.push(['sessionId', 'timestamp', 'n', 'direction', 'entry', 'stop', 'target', 'exit', 'size', 'pnl', 'r', 'reason', 'checklistComplete', 'sizeByRule', 'plannedLoss'].join(','));
  trades.forEach(function (t) {
    out.push([t.sessionId, t.ts, t.n, t.dir, t.entry, t.stop, t.target, t.exit, t.size, t.pnl, t.r, t.reason, t.checklistComplete, t.sizeByRule, t.plannedLoss].map(csvCell).join(','));
  });
  out.push('');
  out.push('# Sessions');
  out.push(['id', 'date', 'condition', 'volatility', 'announcement', 'account', 'riskPct', 'trades', 'wins', 'losses', 'netR', 'netDollars', 'maxDD', 'maxDDPct', 'score', 'letter', 'blocksIncomplete', 'blocksWrongSide', 'locked', 'slippedCount'].join(','));
  sessions.forEach(function (s) {
    const st = s.settings || {};
    out.push([s.id, s.date, st.condition, st.volatility, st.announcement, st.account, st.riskPct, s.trades, s.wins, s.losses, s.netR, s.netDollars, s.maxDD, s.maxDDPct, s.score, s.letter,
      s.blocks ? s.blocks.incomplete : '', s.blocks ? s.blocks.wrongSide : '', s.locked, s.slippedCount].map(csvCell).join(','));
  });
  return out.join('\n');
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = {
    GATE: GATE, GATE_MAX_DD_PCT: GATE_MAX_DD_PCT, GATE_MAX_MONTHLY_DD_PCT: GATE_MAX_MONTHLY_DD_PCT,
    EVAL_MIN_SAMPLE: EVAL_MIN_SAMPLE,
    tradeViolationCount: tradeViolationCount, sessionBlockCount: sessionBlockCount,
    maxDrawdown: maxDrawdown, worstMonthlyDrawdown: worstMonthlyDrawdown,
    computeStats: computeStats, gateFailingLights: gateFailingLights,
    selectPeriod: selectPeriod, computeEvaluation: computeEvaluation,
    buildEvaluationMessage: buildEvaluationMessage, recordsToCSV: recordsToCSV
  };
}

/* ================= Browser rendering ================= */
if (typeof document !== 'undefined') {

  const $ = function (id) { return document.getElementById(id); };
  const esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  const fmtPct = function (v) { return v === null ? '—' : v.toFixed(1) + '%'; };
  const fmtR2 = function (v) { return v === null ? '—' : fmtR(v); };
  const fmtDate = function (iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
  };
  const fmtDateTime = function (iso) {
    if (!iso) return '—';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }) + ', ' +
      d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
  };

  function loadStoredRecords() {
    try {
      const raw = localStorage.getItem(RECORDS_KEY);
      if (!raw) return { trades: [], sessions: [] };
      const rec = JSON.parse(raw);
      if (!rec || !Array.isArray(rec.trades) || !Array.isArray(rec.sessions)) return { trades: [], sessions: [] };
      return rec;
    } catch (e) {
      return { trades: [], sessions: [] };
    }
  }

  function statBox(label, value, cls) {
    return '<div class="stat"><span>' + esc(label) + '</span><strong' + (cls ? ' class="' + cls + '"' : '') + '>' + esc(value) + '</strong></div>';
  }

  function drawEquity(stats) {
    const cv = $('equityChart');
    if (!cv) return;
    const ctx = cv.getContext('2d');
    const W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    const padL = 10, padR = 64, padT = 14, padB = 24;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const n = stats.cumDollars.length - 1;

    // shade the worst drawdown stretch (peak -> trough of the $ curve)
    if (stats.maxDDDollars > 0 && n > 0) {
      const x0 = padL + (stats.ddPeakIdx / n) * plotW;
      const x1 = padL + (stats.ddTroughIdx / n) * plotW;
      ctx.fillStyle = 'rgba(207,58,58,0.10)';
      ctx.fillRect(x0, padT, Math.max(2, x1 - x0), plotH);
      ctx.fillStyle = '#cf3a3a';
      ctx.font = '11px sans-serif';
      ctx.textAlign = 'left';
      ctx.fillText('worst drawdown', x0 + 4, padT + 12);
    }

    function series(curve, color, dashed) {
      let lo = Math.min.apply(null, curve), hi = Math.max.apply(null, curve);
      if (hi === lo) { hi += 1; lo -= 1; }
      const pad = (hi - lo) * 0.08;
      lo -= pad; hi += pad;
      const y = function (v) { return padT + (hi - v) / (hi - lo) * plotH; };
      // zero line
      if (lo < 0 && hi > 0) {
        ctx.strokeStyle = '#d9dee6';
        ctx.beginPath(); ctx.moveTo(padL, y(0)); ctx.lineTo(padL + plotW, y(0)); ctx.stroke();
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = 2;
      ctx.setLineDash(dashed || []);
      ctx.beginPath();
      curve.forEach(function (v, i) {
        const x = padL + (n > 0 ? (i / n) * plotW : plotW / 2);
        if (i === 0) ctx.moveTo(x, y(v)); else ctx.lineTo(x, y(v));
      });
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.lineWidth = 1;
      // end label
      ctx.fillStyle = color;
      ctx.font = 'bold 12px sans-serif';
      ctx.textAlign = 'left';
      const lastY = y(curve[curve.length - 1]);
      ctx.fillText(curve === stats.cumDollars ? fmtMoney(curve[curve.length - 1]) : fmtR(curve[curve.length - 1]),
        padL + plotW + 6, Math.max(12, Math.min(H - 6, lastY + 4)));
    }
    series(stats.cumDollars, '#0b2447', null);
    series(stats.cumR, '#bf953f', null);
  }

  function lightHTML(kind, title, detail) {
    // kind: 'pass' | 'fail' | 'unproven'
    const cls = kind === 'pass' ? 'light-pass' : (kind === 'fail' ? 'light-fail' : 'light-unproven');
    const mark = kind === 'pass' ? '●' : (kind === 'fail' ? '●' : '●');
    return '<div class="gate-light"><span class="light-dot ' + cls + '">' + mark + '</span>' +
      '<div><div class="gate-title">' + esc(title) + '</div><div class="gate-detail">' + esc(detail) + '</div></div></div>';
  }

  function render() {
    // The two settled standards are printed from the constants block,
    // so what the constants say is what the page says.
    const stdC = $('stdConsistency');
    if (stdC) {
      stdC.textContent = GATE.CONSISTENCY_BASIS === 'clean'
        ? 'at least ' + GATE.MIN_CONSISTENCY_SESSION_PCT + '% of sessions end with zero rule violations'
        : 'at least ' + GATE.MIN_CONSISTENCY_SESSION_PCT + '% of sessions end at net R of 0 or better';
    }
    const stdD = $('stdDrawdown');
    if (stdD) stdD.textContent = GATE.MAX_DD_PCT + '% overall, ' + GATE.MAX_MONTHLY_DD_PCT + '% in any month';

    const records = loadStoredRecords();
    const hasData = records.trades.length > 0 || records.sessions.length > 0;
    $('emptyState').hidden = hasData;
    $('dashMain').hidden = !hasData;
    if (!hasData) return;

    const stats = computeStats(records);
    const v = stats.violations;

    /* ---- headline stats ---- */
    $('statGrid').innerHTML =
      statBox('Closed trades', String(stats.totalTrades)) +
      statBox('Sessions graded', String(stats.totalSessions)) +
      statBox('Win rate', fmtPct(stats.winRatePct)) +
      statBox('Average win', fmtR2(stats.avgWinR), 'pos') +
      statBox('Average loss', fmtR2(stats.avgLossR), 'neg') +
      statBox('Realized avg R:R', stats.realizedRR === null ? '—' : stats.realizedRR.toFixed(2) + ' : 1') +
      statBox('Expectancy / trade', fmtR2(stats.expectancyR), stats.expectancyR > 0 ? 'pos' : (stats.expectancyR < 0 ? 'neg' : '')) +
      statBox('Net R', fmtR(stats.netR), stats.netR > 0 ? 'pos' : (stats.netR < 0 ? 'neg' : '')) +
      statBox('Net $', fmtMoney(stats.netDollars), stats.netDollars > 0 ? 'pos' : (stats.netDollars < 0 ? 'neg' : ''));

    /* ---- equity + drawdown ---- */
    drawEquity(stats);
    $('ddLine').innerHTML =
      'Max drawdown from the equity curve: <strong>' + fmtMoney(stats.maxDDDollars) + '</strong>' +
      (stats.maxDDDollarsPct === null ? '' : ' (<strong>' + stats.maxDDDollarsPct.toFixed(1) + '%</strong> down from the peak)') +
      ' · in R: <strong>' + stats.maxDDR.toFixed(2) + 'R</strong>. The shaded stretch is the worst peak-to-trough fall.';

    /* ---- violations ---- */
    $('violPanel').innerHTML =
      '<div class="viol-total">Total rule violations: <strong>' + v.total + '</strong> · ' +
      v.per20.toFixed(2) + ' per 20 trades</div>' +
      '<ul class="breakdown">' +
      '<li>Trades closed by hand (manual exits): <strong>' + v.manual + '</strong></li>' +
      '<li>Refused order attempts — incomplete checklist: <strong>' + v.refusedIncomplete + '</strong></li>' +
      '<li>Refused order attempts — stop/target on the wrong side: <strong>' + v.refusedWrongSide + '</strong></li>' +
      '<li>Sessions ended by the daily loss limit: <strong>' + v.dailyLimitSessions + '</strong></li>' +
      '<li>Closed trades with an incomplete checklist: <strong>' + v.badChecklist + '</strong></li>' +
      '<li>Closed trades not sized by the rule: <strong>' + v.badSize + '</strong></li>' +
      '</ul>' +
      '<p class="market-events">Market events (never counted against you): slipped stops — <strong>' +
      stats.marketEvents.slippedStops + '</strong>. A stop that slips in a fast market is the market, not a broken rule.</p>';

    /* ---- consistency ---- */
    const rows = stats.sessionRows.map(function (s) {
      return '<tr><td>' + esc(fmtDateTime(s.date)) + '</td><td>' + s.trades + '</td>' +
        '<td class="' + (s.netR > 0 ? 'pos' : (s.netR < 0 ? 'neg' : '')) + '">' + fmtR(s.netR) + '</td>' +
        '<td>' + esc(s.letter ? (s.letter + (s.score !== null ? ' (' + s.score + ')' : '')) : '—') + '</td>' +
        '<td>' + s.violations + '</td></tr>';
    }).join('');
    $('sessionBody').innerHTML = rows || '<tr><td colspan="5" class="empty">No graded sessions yet.</td></tr>';
    const best = stats.bestSession, worst = stats.worstSession;
    $('consistSummary').innerHTML =
      '<li>Sessions finishing at or above flat (net R ≥ 0): <strong>' +
      (stats.pctSessionsNonLosing === null ? '—' : stats.pctSessionsNonLosing.toFixed(1) + '%') + '</strong></li>' +
      '<li>Sessions with zero violations: <strong>' +
      (stats.pctSessionsZeroViolations === null ? '—' : stats.pctSessionsZeroViolations.toFixed(1) + '%') + '</strong></li>' +
      '<li>Best session: <strong>' + (best ? fmtR(best.netR) + ' (' + fmtDate(best.date) + ')' : '—') +
      '</strong> · Worst session: <strong>' + (worst ? fmtR(worst.netR) + ' (' + fmtDate(worst.date) + ')' : '—') + '</strong></li>' +
      '<li>Session-to-session spread (standard deviation of net R): <strong>' +
      (stats.sessionNetRStdDev === null ? '—' : stats.sessionNetRStdDev.toFixed(2) + 'R') + '</strong></li>' +
      '<li>Longest winning streak: <strong>' + stats.longestWinStreak + ' trades</strong> · Longest losing streak: <strong>' +
      stats.longestLossStreak + ' trades</strong></li>';

    /* ---- graduation gate ---- */
    const g = stats.gate;
    const edgeKind = g.edge.status === 'pass' ? 'pass' : (g.edge.status === 'fail' ? 'fail' : 'unproven');
    const edgeTitle = g.edge.status === 'pass' ? 'EDGE DEMONSTRATED — SIMULATOR' : 'REAL EDGE';
    const edgeDetail = g.edge.status === 'unproven'
      ? 'NOT PROVEN YET — sample too small: ' + g.edge.trades + ' of ' + g.edge.minTrades + ' closed trades. An edge is never claimed on a small sample.'
      : (g.edge.status === 'pass'
        ? 'Expectancy is ' + fmtR(g.edge.expectancyR) + ' per trade across ' + g.edge.trades + ' closed trades — an edge demonstrated in simulation. Demonstrated in simulation is not lasting proof, and it is not a live guarantee.'
        : 'Expectancy is ' + fmtR(g.edge.expectancyR) + ' per trade across ' + g.edge.trades + ' closed trades — not above zero.');
    const consistDetail =
      (g.consistent.basis === 'clean' ? 'Sessions with zero violations: ' : 'Sessions at net R ≥ 0: ') +
      (g.consistent.basisPct === null ? '—' : g.consistent.basisPct.toFixed(1) + '%') +
      ' (standard: at least ' + GATE.MIN_CONSISTENCY_SESSION_PCT + '%) · Violations: ' + v.per20.toFixed(2) +
      ' per 20 trades (standard: at most ' + GATE.MAX_VIOLATIONS_PER_20_TRADES + ').';
    const timeDetail = g.time.pass
      ? 'The record spans ' + Math.floor(g.time.spanDays) + ' days from the first recorded session/trade to the last — at least 4 weeks (' + g.time.minDays + ' days) of observed practice.'
      : 'NOT YET — 4 weeks of observed practice required. The record spans ' + Math.floor(g.time.spanDays) + ' of the ' + g.time.minDays + ' days from the first recorded session/trade to the last, even if the trades come sooner.';
    const ddMonthlyDetail = g.drawdown.monthlyAmount === 0
      ? 'No calendar month drew down at all.'
      : (g.drawdown.monthlyPct === null
        ? 'The worst calendar month fell ' + fmtMoney(g.drawdown.monthlyAmount) + ' without ever rising above its start, so no monthly percentage can be measured — the monthly line fails.'
        : 'Worst calendar month: ' + fmtMoney(g.drawdown.monthlyAmount) + ' (' + g.drawdown.monthlyPct.toFixed(1) +
          '% down from that month\'s peak' + (g.drawdown.monthlyMonth ? ', ' + g.drawdown.monthlyMonth : '') + ').') +
        ' Monthly line: at most ' + g.drawdown.monthlyMaxPct + '% in any calendar month.';
    const ddDetail = (g.drawdown.amount === 0
      ? 'No drawdown on the equity curve — 0.0% down from the peak. The standard is at most ' + g.drawdown.maxPct + '%. A profitable curve alone does not pass this light.'
      : (g.drawdown.pct === null
        ? 'The equity curve fell ' + fmtMoney(g.drawdown.amount) + ' without ever rising above its start, so there is no peak to measure a percentage against — the light fails. The standard is at most ' + g.drawdown.maxPct + '%.'
        : 'Worst peak-to-trough fall on the equity curve: ' + fmtMoney(g.drawdown.amount) + ' (' + g.drawdown.pct.toFixed(1) + '% down from the peak). The standard is at most ' + g.drawdown.maxPct + '%. A profitable curve alone does not pass this light.')) +
      ' ' + ddMonthlyDetail;
    $('gateLights').innerHTML =
      lightHTML(g.notLosing.pass ? 'pass' : 'fail', 'NOT LOSING',
        'Net result across the whole record: ' + fmtR(stats.netR) + ' (' + fmtMoney(stats.netDollars) + '). The standard is net R of 0 or better.') +
      lightHTML(edgeKind, edgeTitle, edgeDetail) +
      lightHTML(g.consistent.pass ? 'pass' : 'fail', 'CONSISTENT', consistDetail) +
      lightHTML(g.time.pass ? 'pass' : 'unproven', 'TIME', timeDetail) +
      lightHTML(g.drawdown.pass ? 'pass' : 'fail', 'DRAWDOWN CONTROL', ddDetail);

    const fails = gateFailingLights(stats);
    $('gateVerdict').innerHTML = g.ready
      ? '<div class="verdict verdict-ready">READY TO GRADUATE — all five lights pass. The record shows a trader who is not losing, holds an edge demonstrated in simulation on a full sample, trades the same way session after session, has been observed for at least four weeks, and kept drawdown inside the standard.</div>'
      : '<div class="verdict verdict-not">NOT YET — still failing: ' + fails.map(esc).join('; ') + '.</div>';

    /* ---- weekly evaluation ---- */
    const ev = computeEvaluation(records);
    $('evalPeriod').textContent = ev.periodFull
      ? 'Period: all sessions so far (the record spans less than a week).'
      : 'Period: the last 7 days of the record (' + fmtDate(new Date(ev.periodFrom).toISOString()) + ' – ' + fmtDate(new Date(ev.periodTo).toISOString()) + ').';
    $('evalKeep').innerHTML = ev.strengths.map(function (s) { return '<li>' + esc(s) + '</li>'; }).join('');
    $('evalWork').innerHTML = ev.workOn.length
      ? ev.workOn.map(function (w) { return '<li>' + esc(w.text) + '</li>'; }).join('')
      : '<li>Nothing flagged this period — the process held.</li>';
    $('evalAssignment').textContent = ev.assignment;
    $('evalVerdict').innerHTML = '<span class="' + (ev.verdict.ready ? 'pos' : 'neg') + '">' + esc(ev.verdict.line) + '</span>';
    $('copyEvalBtn').onclick = function () {
      const done = function () {
        $('copyEvalBtn').textContent = 'Copied ✓';
        setTimeout(function () { $('copyEvalBtn').textContent = 'Copy evaluation message'; }, 2000);
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(ev.message).then(done, function () { fallbackCopy(ev.message); done(); });
      } else {
        fallbackCopy(ev.message); done();
      }
    };
  }

  function fallbackCopy(text) {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    try { document.execCommand('copy'); } catch (e) { /* clipboard unavailable */ }
    document.body.removeChild(ta);
  }

  function download(filename, text, type) {
    const blob = new Blob([text], { type: type });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = filename;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
  }

  $('exportJsonBtn').addEventListener('click', function () {
    download('uv-simulator-record.json', JSON.stringify(loadStoredRecords(), null, 2), 'application/json');
  });
  $('exportCsvBtn').addEventListener('click', function () {
    download('uv-simulator-record.csv', recordsToCSV(loadStoredRecords()), 'text/csv');
  });
  $('clearBtn').addEventListener('click', function () {
    if (window.confirm('Clear your whole simulator record — every saved trade and session? This cannot be undone.')) {
      try { localStorage.removeItem(RECORDS_KEY); } catch (e) { /* storage blocked */ }
      render();
    }
  });

  render();
}
