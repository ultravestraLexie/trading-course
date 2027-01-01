'use strict';
/*
 * ULTRA VESTRA — TRADING SIMULATOR
 * Simulated candles only. No real money, no real market data.
 * Education only — results in simulation do not predict real trading.
 */

/* ================= Pure helpers (also testable in Node) ================= */

// Deterministic seeded RNG (mulberry32).
function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Position sizing — computed, never typed.
// risk$ = equity * riskPct ; size = floor(risk$ / |entry - stop|)
// plannedLoss = size * |entry - stop|  (<= risk$ by construction)
function computeSize(equity, riskPct, entry, stop) {
  const riskDollars = equity * riskPct;
  const perUnit = Math.abs(entry - stop);
  if (!(perUnit > 0) || !(riskDollars > 0)) {
    return { size: 0, riskDollars: riskDollars, perUnit: perUnit, plannedLoss: 0 };
  }
  const size = Math.floor(riskDollars / perUnit);
  return { size: size, riskDollars: riskDollars, perUnit: perUnit, plannedLoss: size * perUnit };
}

// Scenario engine: build `count` candles from a seed.
// condition: 'Trend' | 'Range' | 'Panic'
// volatility: 'Calm' | 'Normal' | 'Wild'
// announcement: boolean — mid-session spike window of large fast candles.
function genCandles(opts) {
  const rand = mulberry32(opts.seed);
  const count = opts.count || 120;
  const volBase = { Calm: 0.0035, Normal: 0.007, Wild: 0.014 }[opts.volatility] || 0.007;
  const anncLen = 4;
  const anncStart = opts.announcement ? 40 + Math.floor(rand() * 35) : -1; // candle 41..75
  const trendDir = rand() < 0.5 ? -1 : 1;
  const anchor = 100;
  let price = anchor;
  const candles = [];
  for (let i = 0; i < count; i++) {
    const isAnnc = anncStart >= 0 && i >= anncStart && i < anncStart + anncLen;
    let vol = volBase * (0.6 + rand() * 0.8);
    let drift = 0;
    if (opts.condition === 'Trend') {
      drift = trendDir * volBase * 0.22;
    } else if (opts.condition === 'Range') {
      drift = ((anchor - price) / price) * 0.06; // mean reversion toward the anchor
    } else if (opts.condition === 'Panic') {
      drift = -volBase * 0.45;
      if (rand() < 0.08) drift -= volBase * 2.2;       // sudden legs down
      else if (rand() < 0.16) drift += volBase * 1.3;  // sharp relief bounces
    }
    let open = price;
    if (isAnnc) {
      vol *= 3.2;
      if (i === anncStart) {
        // gap into the release, then a fast directional run
        open = price * (1 + (rand() < 0.5 ? -1 : 1) * volBase * 1.6);
        drift += (rand() < 0.5 ? -1 : 1) * volBase * 2.6;
      }
    }
    const move = drift + (rand() * 2 - 1) * vol;
    let close = open * (1 + move);
    if (close < 2) close = 2; // keep prices sane
    const high = Math.max(open, close) * (1 + rand() * vol * 0.55);
    const low = Math.min(open, close) * (1 - rand() * vol * 0.55);
    candles.push({ o: open, h: high, l: low, c: close, annc: isAnnc });
    price = close;
  }
  return { candles: candles, anncStart: anncStart, anncLen: anncLen };
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { mulberry32: mulberry32, computeSize: computeSize, genCandles: genCandles };
}

/* ================= App (browser only) ================= */
if (typeof document !== 'undefined') {

  const $ = function (id) { return document.getElementById(id); };
  const fmt$ = function (n) {
    const s = (n < 0 ? '-$' : '$') + Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
    return s;
  };
  const fmtP = function (n) { return n.toFixed(2); };

  const TOTAL = 120;
  const BASE_MS = 900; // 1x speed = one candle every 900ms

  const state = {
    active: false,
    locked: false,          // daily loss limit hit
    finished: false,        // all candles revealed
    settings: null,
    candles: [],
    anncStart: -1,
    anncLen: 0,
    idx: 0,                 // candles revealed
    playing: false,
    timer: null,
    startEquity: 0,
    realized: 0,
    peakEquity: 0,
    maxDD: 0,               // dollars
    maxDDPct: 0,
    position: null,         // {dir, entry, stop, target, size, riskDollars, plannedLoss}
    journal: [],            // closed trades
    blocks: { incomplete: 0, wrongSide: 0 },
    slipRand: null,
    anncTradesTouched: 0,   // closed trades that were open during the announcement window
    slippedCount: 0,
    sessionId: null,        // id of the running session, stamped onto saved records
    lastGradeKey: null      // guards against saving the same graded session twice
  };

  /* ---------- saved records (Performance Dashboard) ----------
   * Every closed trade and every graded session is appended to a record in
   * localStorage under 'uv-sim-records-v1' = {trades: [], sessions: []}.
   * The dashboard reads this record. Storage is best-effort only: every
   * write is wrapped so a full or blocked localStorage can never break
   * the simulator. */

  const RECORDS_KEY = 'uv-sim-records-v1';

  function loadRecords() {
    try {
      const raw = localStorage.getItem(RECORDS_KEY);
      if (!raw) return { trades: [], sessions: [] };
      const rec = JSON.parse(raw);
      if (!rec || !Array.isArray(rec.trades) || !Array.isArray(rec.sessions)) {
        return { trades: [], sessions: [] };
      }
      return rec;
    } catch (e) {
      return { trades: [], sessions: [] };
    }
  }

  function saveRecords(rec) {
    try {
      localStorage.setItem(RECORDS_KEY, JSON.stringify(rec));
    } catch (e) { /* storage full or blocked — the session continues regardless */ }
  }

  function recordTrade(entry) {
    try {
      const rec = loadRecords();
      const copy = {};
      for (const k in entry) copy[k] = entry[k];
      copy.sessionId = state.sessionId || 'unknown';
      copy.ts = new Date().toISOString();
      rec.trades.push(copy);
      saveRecords(rec);
    } catch (e) { /* never let record-keeping break a trade */ }
  }

  function recordSession(summary) {
    try {
      const rec = loadRecords();
      rec.sessions.push(summary);
      saveRecords(rec);
    } catch (e) { /* never let record-keeping break grading */ }
  }

  /* ---------- session lifecycle ---------- */

  function readSettings() {
    const riskEl = document.querySelector('input[name="riskPct"]:checked');
    return {
      condition: $('condSel').value,
      volatility: $('volSel').value,
      announcement: $('anncSel').value === 'On',
      account: Math.max(100, parseFloat($('acctInput').value) || 10000),
      riskPct: riskEl ? parseFloat(riskEl.value) : 0.005,
      limitPct: Math.min(20, Math.max(0.5, parseFloat($('limitInput').value) || 2))
    };
  }

  function startSession() {
    const s = readSettings();
    state.settings = s;
    const seed = (Date.now() % 2147483647) ^ 0x9E3779B9;
    const gen = genCandles({
      seed: seed, count: TOTAL, condition: s.condition,
      volatility: s.volatility, announcement: s.announcement
    });
    state.candles = gen.candles;
    state.anncStart = gen.anncStart;
    state.anncLen = gen.anncLen;
    state.slipRand = mulberry32(seed ^ 0x51AB);
    state.idx = 0;
    state.active = true;
    state.locked = false;
    state.finished = false;
    state.startEquity = s.account;
    state.realized = 0;
    state.peakEquity = s.account;
    state.maxDD = 0;
    state.maxDDPct = 0;
    state.position = null;
    state.journal = [];
    state.blocks = { incomplete: 0, wrongSide: 0 };
    state.anncTradesTouched = 0;
    state.slippedCount = 0;
    state.sessionId = 's' + Date.now().toString(36) + Math.floor(Math.random() * 1679616).toString(36);
    state.lastGradeKey = null;
    stopPlay();
    $('reportCard').hidden = true;
    $('anncBanner').classList.remove('show');
    $('sessionLabel').textContent =
      'Condition: ' + s.condition + ' Day · Volatility: ' + s.volatility +
      ' · Announcement: ' + (s.announcement ? 'On' : 'Off') +
      ' · Risk/trade: ' + (s.riskPct * 100).toFixed(2) + '%' +
      ' · Daily limit: ' + s.limitPct + '% (' + fmt$(s.account * s.limitPct / 100) + ')';
    setSessionMsg('Session started. Press Play or Step to reveal candles. Complete the checklist before any order.');
    setTradeMsg('', '');
    renderJournal();
    advance(); // reveal candle 1 so there is a live price
    updateAll();
  }

  function currentPrice() {
    if (state.idx < 1) return null;
    return state.candles[state.idx - 1].c;
  }

  function openPnl() {
    if (!state.position) return 0;
    const p = currentPrice();
    if (p === null) return 0;
    const d = state.position.dir === 'Long' ? 1 : -1;
    return d * (p - state.position.entry) * state.position.size;
  }

  function equityNow() { return state.startEquity + state.realized + openPnl(); }

  function limitDollars() { return state.startEquity * state.settings.limitPct / 100; }

  /* ---------- replay ---------- */

  function startPlay() {
    if (!state.active || state.finished) return;
    state.playing = true;
    $('btnPlay').textContent = '⏸ Pause';
    const speed = parseFloat($('speedSel').value) || 1;
    clearInterval(state.timer);
    state.timer = setInterval(advance, BASE_MS / speed);
  }
  function stopPlay() {
    state.playing = false;
    $('btnPlay').textContent = '▶ Play';
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
  }

  function advance() {
    if (!state.active || state.finished) return;
    if (state.idx >= TOTAL) { finishData(); return; }
    state.idx++;
    const candle = state.candles[state.idx - 1];

    // Announcement banner while inside / just after the window
    if (state.anncStart >= 0 && state.idx - 1 >= state.anncStart && state.idx - 1 < state.anncStart + state.anncLen + 3) {
      $('anncBanner').classList.add('show');
      if (state.idx - 1 === state.anncStart) {
        setSessionMsg('Announcement released. Spreads are wide and stops can slip — this is the condition, not a surprise.');
      }
    } else {
      $('anncBanner').classList.remove('show');
    }

    if (state.position) {
      if (candle.annc) state.anncTradesTouched = Math.max(state.anncTradesTouched, 1);
      checkStopTarget(candle);
    }
    markEquity();
    checkDailyLimit();
    if (state.idx >= TOTAL) finishData();
    updateAll();
  }

  function finishData() {
    state.finished = true;
    stopPlay();
    setSessionMsg('All 120 candles are out. Close any open trade, then press “End Session & Grade”.');
  }

  function markEquity() {
    const eq = equityNow();
    if (eq > state.peakEquity) state.peakEquity = eq;
    const dd = state.peakEquity - eq;
    if (dd > state.maxDD) {
      state.maxDD = dd;
      state.maxDDPct = state.peakEquity > 0 ? (dd / state.peakEquity) * 100 : 0;
    }
  }

  /* ---------- exits ---------- */

  function checkStopTarget(candle) {
    const pos = state.position;
    if (!pos) return;
    let stopHit = false, targetHit = false;
    if (pos.dir === 'Long') {
      stopHit = candle.l <= pos.stop;
      targetHit = candle.h >= pos.target;
    } else {
      stopHit = candle.h >= pos.stop;
      targetHit = candle.l <= pos.target;
    }
    if (stopHit) {
      // If both were touched inside one candle, the stop is assumed first (conservative).
      let exitPrice = pos.stop;
      let slipped = false;
      if (candle.annc) {
        const slip = pos.stop * (0.0005 + state.slipRand() * 0.002); // 0.05%–0.25% beyond the stop
        exitPrice = pos.dir === 'Long' ? pos.stop - slip : pos.stop + slip;
        slipped = true;
        state.slippedCount++;
      }
      closeTrade(exitPrice, slipped ? 'Stop (slipped)' : 'Stop');
    } else if (targetHit) {
      closeTrade(pos.target, 'Target');
    }
  }

  function closeTrade(exitPrice, reason) {
    const pos = state.position;
    if (!pos) return;
    const d = pos.dir === 'Long' ? 1 : -1;
    const pnl = d * (exitPrice - pos.entry) * pos.size;
    state.realized += pnl;
    const r = pos.riskDollars > 0 ? pnl / pos.riskDollars : 0;
    state.journal.push({
      n: state.journal.length + 1,
      dir: pos.dir,
      entry: pos.entry, stop: pos.stop, target: pos.target,
      exit: exitPrice, size: pos.size,
      pnl: pnl, r: r, reason: reason,
      checklistComplete: pos.checklistComplete,
      sizeByRule: pos.sizeByRule,
      plannedLoss: pos.plannedLoss
    });
    recordTrade(state.journal[state.journal.length - 1]);
    state.position = null;
    markEquity();
    renderJournal();
    updatePosBox();
  }

  function checkDailyLimit() {
    if (!state.active || state.locked) return;
    const total = state.realized + openPnl();
    if (total <= -limitDollars()) {
      if (state.position) closeTrade(currentPrice(), 'Daily limit');
      state.locked = true;
      stopPlay();
      setSessionMsg('Daily loss limit reached — session over. This is the rule working.');
      setTradeMsg('Trading is locked for this session. The daily loss limit did its job.', 'err');
    }
  }

  /* ---------- checklist & orders ---------- */

  function checklistState() {
    const setup = $('setupSel').value;
    const conf = $('confSel').value;
    const stop = parseFloat($('stopInput').value);
    const target = parseFloat($('targetInput').value);
    return {
      setup: setup, conf: conf,
      stop: isFinite(stop) ? stop : null,
      target: isFinite(target) ? target : null,
      complete: setup !== '' && conf !== '' && isFinite(stop) && isFinite(target)
    };
  }

  function updatePreview() {
    const box = $('previewBox');
    const price = currentPrice();
    if (!state.active || price === null) {
      box.textContent = 'Start a session to trade. Size is computed from your risk rule once the checklist is filled.';
      return;
    }
    const cs = checklistState();
    if (cs.stop === null) {
      box.textContent = 'Entry would be at the current price ' + fmtP(price) + '. Enter a stop loss price to see your computed size and planned loss.';
      return;
    }
    const s = computeSize(equityNow(), state.settings.riskPct, price, cs.stop);
    let txt = 'At price ' + fmtP(price) + ' with stop ' + fmtP(cs.stop) +
      ': risk allowed ' + fmt$(s.riskDollars) + ' (' + (state.settings.riskPct * 100).toFixed(2) + '% of equity)' +
      ' → size ' + s.size.toLocaleString('en-US') + ' units · planned loss ' + fmt$(s.plannedLoss) + '.';
    if (cs.target !== null) {
      const perUnitReward = Math.abs(cs.target - price);
      txt += ' Planned reward to target: ' + fmt$(s.size * perUnitReward) +
        ' (' + (s.plannedLoss > 0 ? (s.size * perUnitReward / s.plannedLoss).toFixed(2) : '0') + 'R).';
    }
    if (s.size < 1) txt += ' Size is under 1 unit — that stop is too wide for your risk rule.';
    box.textContent = txt;
  }

  function placeOrder(dir) {
    if (!state.active) { setTradeMsg('Start a session first.', 'err'); return; }
    if (state.locked) { setTradeMsg('Trading is locked — the daily loss limit was reached. This is the rule working.', 'err'); return; }
    if (state.finished) { setTradeMsg('The session data is finished. Grade the session or start a new one.', 'err'); return; }
    if (state.position) { setTradeMsg('One position at a time. Close the open position first.', 'err'); return; }

    const cs = checklistState();
    if (!cs.complete) {
      state.blocks.incomplete++;
      setTradeMsg('Order refused — the checklist is incomplete. Setup, confirmation, stop loss and exit target are all required before any order.', 'err');
      return;
    }
    const entry = currentPrice();
    const stopOk = dir === 'Long' ? cs.stop < entry : cs.stop > entry;
    const targetOk = dir === 'Long' ? cs.target > entry : cs.target < entry;
    if (!stopOk || !targetOk) {
      state.blocks.wrongSide++;
      setTradeMsg('Order refused — for a ' + dir + ' trade the stop must be on the loss side of ' + fmtP(entry) +
        ' and the target on the profit side. Check your prices.', 'err');
      return;
    }
    const s = computeSize(equityNow(), state.settings.riskPct, entry, cs.stop);
    if (s.size < 1) {
      state.blocks.wrongSide++;
      setTradeMsg('Order refused — at your risk rule that stop is too wide: size would be under 1 unit. Move the stop closer or accept that this trade does not fit the rule.', 'err');
      return;
    }
    state.position = {
      dir: dir, entry: entry, stop: cs.stop, target: cs.target,
      size: s.size, riskDollars: s.riskDollars, plannedLoss: s.plannedLoss,
      checklistComplete: true, sizeByRule: true
    };
    setTradeMsg(dir + ' opened: ' + s.size.toLocaleString('en-US') + ' units at ' + fmtP(entry) +
      ' · stop ' + fmtP(cs.stop) + ' · target ' + fmtP(cs.target) + ' · planned loss ' + fmt$(s.plannedLoss) + '.', 'ok');
    updatePosBox();
    updateAll();
  }

  function updatePosBox() {
    const box = $('posBox');
    const pos = state.position;
    if (!pos) {
      box.textContent = 'No open position.';
      $('btnClose').disabled = true;
      return;
    }
    $('btnClose').disabled = false;
    box.innerHTML = '<strong>Open: ' + pos.dir + '</strong> · ' + pos.size.toLocaleString('en-US') +
      ' units · entry ' + fmtP(pos.entry) + ' · stop ' + fmtP(pos.stop) + ' · target ' + fmtP(pos.target) +
      ' · planned loss ' + fmt$(pos.plannedLoss) + ' · open P&amp;L <strong>' + fmt$(openPnl()) + '</strong>';
  }

  /* ---------- rendering ---------- */

  function renderStats() {
    const eq = state.active ? equityNow() : null;
    $('stEquity').textContent = eq === null ? '—' : fmt$(eq);
    const r = $('stRealized');
    r.textContent = state.active ? fmt$(state.realized) : '—';
    r.className = state.realized > 0 ? 'pos' : (state.realized < 0 ? 'neg' : '');
    const o = $('stOpen');
    const op = openPnl();
    o.textContent = state.active ? fmt$(op) : '—';
    o.className = op > 0 ? 'pos' : (op < 0 ? 'neg' : '');
    $('stDD').textContent = state.active ? fmt$(state.maxDD) + ' (' + state.maxDDPct.toFixed(2) + '%)' : '—';
    $('stTrades').textContent = String(state.journal.length + (state.position ? 1 : 0));
    $('candleInfo').textContent = 'Candle ' + state.idx + ' / ' + TOTAL;
    const p = currentPrice();
    $('priceNow').textContent = 'Price: ' + (p === null ? '—' : fmtP(p));
  }

  function renderJournal() {
    const body = $('journalBody');
    if (state.journal.length === 0) {
      body.innerHTML = '<tr><td colspan="11" class="empty">No closed trades yet.</td></tr>';
      return;
    }
    body.innerHTML = state.journal.map(function (t) {
      const rule = 'Checklist ' + (t.checklistComplete ? '✓ complete' : '✗') +
        ' · Size ' + (t.sizeByRule ? '✓ by rule' : '✗') +
        (t.reason === 'Manual' ? ' · ⚠ left the plan early (manual close)' : ' · Plan exit ✓');
      return '<tr><td>' + t.n + '</td><td>' + t.dir + '</td><td>' + fmtP(t.entry) + '</td><td>' + fmtP(t.stop) +
        '</td><td>' + fmtP(t.target) + '</td><td>' + fmtP(t.exit) + '</td><td>' + t.size.toLocaleString('en-US') +
        '</td><td class="' + (t.pnl > 0 ? 'pos' : (t.pnl < 0 ? 'neg' : '')) + '">' + fmt$(t.pnl) +
        '</td><td class="' + (t.r > 0 ? 'pos' : (t.r < 0 ? 'neg' : '')) + '">' + t.r.toFixed(2) + 'R</td><td>' +
        t.reason + '</td><td>' + rule + '</td></tr>';
    }).join('');
  }

  function drawChart() {
    const cv = $('chart');
    const ctx = cv.getContext('2d');
    const W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, W, H);
    if (!state.active || state.idx < 1) {
      ctx.fillStyle = '#5a6a7a';
      ctx.font = '16px sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Start a session to reveal the candles.', W / 2, H / 2);
      return;
    }
    const padR = 62, padL = 8, padT = 12, padB = 22;
    const plotW = W - padL - padR, plotH = H - padT - padB;
    const shown = state.candles.slice(0, state.idx);
    let lo = Infinity, hi = -Infinity;
    shown.forEach(function (c) { lo = Math.min(lo, c.l); hi = Math.max(hi, c.h); });
    if (state.position) {
      lo = Math.min(lo, state.position.stop, state.position.target);
      hi = Math.max(hi, state.position.stop, state.position.target);
    }
    const pad = (hi - lo) * 0.08 || 1;
    lo -= pad; hi += pad;
    const y = function (p) { return padT + (hi - p) / (hi - lo) * plotH; };
    const step = plotW / TOTAL;
    const x = function (i) { return padL + i * step + step / 2; };

    // announcement window shading
    if (state.anncStart >= 0) {
      const x0 = padL + state.anncStart * step;
      const x1 = padL + Math.min(TOTAL, state.anncStart + state.anncLen) * step;
      ctx.fillStyle = 'rgba(191,149,63,0.13)';
      ctx.fillRect(x0, padT, x1 - x0, plotH);
    }
    // gridlines + price labels
    ctx.strokeStyle = '#e6ebf1';
    ctx.fillStyle = '#5a6a7a';
    ctx.font = '11px sans-serif';
    ctx.textAlign = 'left';
    for (let g = 0; g <= 4; g++) {
      const p = lo + (hi - lo) * g / 4;
      const yy = y(p);
      ctx.beginPath(); ctx.moveTo(padL, yy); ctx.lineTo(padL + plotW, yy); ctx.stroke();
      ctx.fillText(fmtP(p), padL + plotW + 6, yy + 4);
    }
    // candles
    const bw = Math.max(2, step * 0.62);
    shown.forEach(function (c, i) {
      const up = c.c >= c.o;
      const col = c.annc ? '#bf953f' : (up ? '#178a4c' : '#cf3a3a');
      ctx.strokeStyle = col;
      ctx.fillStyle = col;
      ctx.beginPath();
      ctx.moveTo(x(i), y(c.h)); ctx.lineTo(x(i), y(c.l)); ctx.stroke();
      const yO = y(c.o), yC = y(c.c);
      const top = Math.min(yO, yC);
      const hgt = Math.max(1.5, Math.abs(yC - yO));
      ctx.fillRect(x(i) - bw / 2, top, bw, hgt);
    });
    // last price line
    const lp = currentPrice();
    if (lp !== null) {
      ctx.strokeStyle = '#bf953f';
      ctx.setLineDash([5, 4]);
      ctx.beginPath(); ctx.moveTo(padL, y(lp)); ctx.lineTo(padL + plotW, y(lp)); ctx.stroke();
      ctx.setLineDash([]);
    }
    // position lines
    if (state.position) {
      const pos = state.position;
      const lines = [
        { p: pos.entry, col: '#0b2447', label: 'Entry ' + fmtP(pos.entry) },
        { p: pos.stop, col: '#cf3a3a', label: 'Stop ' + fmtP(pos.stop) },
        { p: pos.target, col: '#178a4c', label: 'Target ' + fmtP(pos.target) }
      ];
      ctx.font = '11px sans-serif';
      lines.forEach(function (L) {
        ctx.strokeStyle = L.col;
        ctx.setLineDash([7, 4]);
        ctx.beginPath(); ctx.moveTo(padL, y(L.p)); ctx.lineTo(padL + plotW, y(L.p)); ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = L.col;
        ctx.textAlign = 'right';
        ctx.fillText(L.label, padL + plotW - 4, y(L.p) - 4);
      });
      ctx.textAlign = 'left';
    }
  }

  function updateAll() {
    drawChart();
    renderStats();
    updatePosBox();
    updatePreview();
  }

  /* ---------- messages ---------- */
  function setSessionMsg(t) { $('sessionMsg').textContent = t; }
  function setTradeMsg(t, cls) {
    const el = $('tradeMsg');
    el.textContent = t;
    el.className = 'trade-msg' + (cls ? ' ' + cls : '');
  }

  /* ---------- report card ---------- */

  function grade() {
    if (!state.active) { setSessionMsg('Start a session before grading.'); return; }
    stopPlay();
    if (state.position) closeTrade(currentPrice(), 'Session end');
    markEquity();
    const trades = state.journal;
    const n = trades.length;
    const wins = trades.filter(function (t) { return t.pnl > 0; }).length;
    const losses = trades.filter(function (t) { return t.pnl < 0; }).length;
    const netR = trades.reduce(function (a, t) { return a + t.r; }, 0);
    const net$ = trades.reduce(function (a, t) { return a + t.pnl; }, 0);
    const manual = trades.filter(function (t) { return t.reason === 'Manual'; }).length;

    let score = 100;
    const feedback = [];

    // Checklist discipline
    const totalBlocks = state.blocks.incomplete + state.blocks.wrongSide;
    if (state.blocks.incomplete > 0) {
      score -= Math.min(20, state.blocks.incomplete * 5);
      feedback.push('The checklist stopped ' + state.blocks.incomplete + ' order attempt(s) that were missing a setup, confirmation, stop or target. The block is the system working — the habit to build is completing the plan before you reach for the button.');
    } else {
      feedback.push('Every order you placed had a complete checklist — setup, confirmation, stop and target, every time.');
    }
    if (state.blocks.wrongSide > 0) {
      score -= Math.min(15, state.blocks.wrongSide * 5);
      feedback.push(state.blocks.wrongSide + ' order attempt(s) had the stop or target on the wrong side and were refused. Prices get checked before money is committed — in simulation and in the plan you will trade live.');
    }
    // Sizing
    feedback.push('Position size always came from the risk rule (' + (state.settings.riskPct * 100).toFixed(2) + '% of equity ÷ stop distance). It was never typed and never overridden — that is the rule doing its job.');
    // Plan exits vs manual exits
    if (n > 0 && manual > 0) {
      score -= Math.min(32, manual * 8);
      feedback.push('You closed ' + manual + ' of ' + n + ' trade(s) by hand before the stop or target. A plan only proves itself when it is allowed to finish — note in your journal what you felt at the moment you reached for the button.');
    } else if (n > 0) {
      feedback.push('Every trade exited at its planned stop or target. The plan finished its work on every trade.');
    }
    // Daily limit
    if (state.locked) {
      score -= 10;
      feedback.push('The daily loss limit ended this session. That is the rule protecting the account — the work now is reviewing the trades that walked you to the limit, one by one.');
    } else {
      feedback.push('The daily loss limit was never reached this session.');
    }
    // Announcement / slippage
    if (state.slippedCount > 0) {
      feedback.push(state.slippedCount + ' stop exit(s) slipped during the announcement window. Stops are a plan, not a guarantee — size must absorb the difference, and yours did.');
    }
    // Sample size
    if (n < 3) {
      feedback.push('Fewer than 3 closed trades — too small a sample to judge. The grade below is provisional; run a fuller session.');
    }
    if (n === 0) score = 0;
    score = Math.max(0, Math.min(100, score));
    const letter = n === 0 ? '—' : (score >= 90 ? 'A' : (score >= 75 ? 'B' : (score >= 60 ? 'C' : 'Needs work')));

    // Save the session summary for the Performance Dashboard. The grade key
    // keeps a repeated press of the grade button (with no new trades since)
    // from saving the same session twice.
    const gradeKey = (state.sessionId || '') + '|' + n + '|' + score + '|' + netR.toFixed(4);
    if (state.lastGradeKey !== gradeKey) {
      state.lastGradeKey = gradeKey;
      recordSession({
        id: state.sessionId || 'unknown',
        date: new Date().toISOString(),
        settings: state.settings,
        trades: n, wins: wins, losses: losses,
        netR: netR, netDollars: net$,
        maxDD: state.maxDD, maxDDPct: state.maxDDPct,
        score: score, letter: letter,
        blocks: { incomplete: state.blocks.incomplete, wrongSide: state.blocks.wrongSide },
        locked: state.locked,
        slippedCount: state.slippedCount
      });
    }

    const rc = $('reportCard');
    rc.hidden = false;
    rc.innerHTML =
      '<h3>Session report card</h3>' +
      '<div class="grade">' + letter + ' <small>process grade — how you followed the rules, not what the market did</small></div>' +
      '<div class="rc-stats">' +
      '<span>Trades taken: <strong>' + n + '</strong></span>' +
      '<span>Wins / Losses: <strong>' + wins + ' / ' + losses + '</strong></span>' +
      '<span>Net result: <strong>' + fmt$(net$) + '</strong></span>' +
      '<span>Net R: <strong>' + netR.toFixed(2) + 'R</strong></span>' +
      '<span>Max drawdown: <strong>' + fmt$(state.maxDD) + ' (' + state.maxDDPct.toFixed(2) + '%)</strong></span>' +
      '</div>' +
      '<ul>' + feedback.map(function (f) { return '<li>' + f + '</li>'; }).join('') + '</ul>' +
      '<p style="margin-top:12px;font-weight:600">Simulator — practice only. No real capital. Education only — results in simulation do not predict real trading.</p>';
    updateAll();
  }

  /* ---------- wiring ---------- */

  $('startBtn').addEventListener('click', startSession);
  $('btnNew').addEventListener('click', startSession);
  $('btnPlay').addEventListener('click', function () { state.playing ? stopPlay() : startPlay(); });
  $('btnStep').addEventListener('click', function () { stopPlay(); advance(); });
  $('speedSel').addEventListener('change', function () { if (state.playing) startPlay(); });
  $('btnLong').addEventListener('click', function () { placeOrder('Long'); });
  $('btnShort').addEventListener('click', function () { placeOrder('Short'); });
  $('btnClose').addEventListener('click', function () {
    if (state.position) {
      closeTrade(currentPrice(), 'Manual');
      setTradeMsg('Position closed by hand at ' + fmtP(currentPrice()) + '. The journal marks it as a manual exit.', 'ok');
      checkDailyLimit();
      updateAll();
    }
  });
  $('btnGrade').addEventListener('click', grade);
  ['setupSel', 'confSel', 'stopInput', 'targetInput'].forEach(function (id) {
    $(id).addEventListener('input', updatePreview);
    $(id).addEventListener('change', updatePreview);
  });

  drawChart();
  renderStats();
}
