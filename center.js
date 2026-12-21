// USD 중심주가 + 단기 추세 점수 매매법 — 브라우저 엔진 (usd-opti/docs/engine.js 그대로, 2001~2006 금리만 추가)
// backtest.py 와 같은 로직 (scripts/check_parity.mjs 로 결과 일치 확인)

export const TIERS = {
  bottom: { w: [.07, .11, .22, .22, .16, .11, .11], buy: Array(7).fill(.04), tp: Array(7).fill(.04) },
  middle: { w: [.07, .11, .11, .20, .20, .20, .11], buy: Array(7).fill(.02), tp: Array(7).fill(.005) },
  top:    { w: [.07, .11, .22, .22, .16, .11, .11], buy: [-.007, .02, .02, .02, .02, .02, .02],
            tp: [.008, .025, .025, .025, .025, .025, .025] },
};
const LIMIT_CAP = { bottom: true, middle: false, top: true };
const NO_BUY_ON_MOC = { bottom: false, middle: false, top: true };

export const VARIANTS = {
  // 최종안: 추세 점수 + 기한 30/3/4 + 계좌 낙폭 비례 투입 + 주간 시드 갱신 + 현금 RP 이자(과거 단기금리)
  final:    { trend: true,  days: { bottom: 30, middle: 3, top: 4 }, scale: 'dd', cashRate: 'hist', seedEvery: 'W' },
  // 이전안: 추세 점수 + 50/10/5, 전액 투입
  prev:     { trend: true,  days: { bottom: 50, middle: 10, top: 5 }, scale: 1, cashRate: 0, seedEvery: 'D' },
  // 원안: 추세 점수 없음, 50/50/7, 전액 투입
  original: { trend: false, days: { bottom: 50, middle: 50, top: 7 }, scale: 1, cashRate: 0, seedEvery: 'D' },
};
// 연평균 미국 3개월 국채 금리 근사 (현금 RP 이자 대용). 2025~2026은 추정치
// 계좌 낙폭 비례 투입 비중: 전고점이면 100%, 낙폭 1%p마다 2%p 줄이고 40% 아래로는 내리지 않는다
export const ddScale = (dd, mul = 1) => mul * Math.max(0.4, 1 + 2 * dd);
export const HIST_RATE = { 2001: .034, 2002: .016, 2003: .010, 2004: .014, 2005: .032, 2006: .047, 2007: .044, 2008: .014, 2009: .0015, 2010: .0014, 2011: .0005, 2012: .0009, 2013: .0006, 2014: .0003,
  2015: .0005, 2016: .0032, 2017: .0093, 2018: .0194, 2019: .0206, 2020: .0036, 2021: .0005, 2022: .0202, 2023: .0507,
  2024: .0497, 2025: .041, 2026: .036 };

export const FEE = 0.0005, SEC = 0.0000278, TICK = 0.9999;
const EXTRA_RANGE = 0.8, EXTRA_DIV = 5, EXTRA_N = 50;
export const MODE_KO = { bottom: '바닥', middle: '중간', top: '천장' };

// ── 날짜 유틸 (UTC 기준 'YYYY-MM-DD') ──────────────────────────
const D = s => new Date(s + 'T00:00:00Z');
const iso = d => d.toISOString().slice(0, 10);
export function weekKey(s) {
  const d = D(s); const wd = (d.getUTCDay() + 6) % 7; // 월=0 … 일=6
  d.setUTCDate(d.getUTCDate() + ((4 - wd + 7) % 7));
  return iso(d);
}
export function centerPrice(s) {
  const y = +s.slice(0, 4), m = +s.slice(5, 7);
  return 100.31 * Math.pow(1.0132, (y - 2016) * 12 + (m - 1));
}
export const modeOf = disp => disp < 0.05 ? 'bottom' : (disp <= 0.15 ? 'middle' : 'top');

export function parsePrices(text) {
  const rows = text.trim().split(/\r?\n/).slice(1).map(l => l.split(','));
  return { dates: rows.map(r => r[0]), usd: rows.map(r => +r[1]), qqq: rows.map(r => +r[2]) };
}

export function weeklyModes(dates, qqq, center = centerPrice) {
  const weeks = [];
  dates.forEach((d, i) => {
    const k = weekKey(d);
    if (weeks.length && weeks[weeks.length - 1].key === k) Object.assign(weeks[weeks.length - 1], { last: d, close: qqq[i] });
    else weeks.push({ key: k, last: d, close: qqq[i] });
  });
  const idx = {};
  weeks.forEach((w, i) => { w.center = typeof center === 'function' ? center(w.last, i, weeks) : centerPrice(w.last); w.disp = w.close / w.center - 1; w.mode = modeOf(w.disp); idx[w.key] = i; });
  const modes = dates.map(d => { const i = idx[weekKey(d)]; return i > 0 ? weeks[i - 1].mode : null; });
  return { modes, weeks };
}

export function trendScore(c, t) {
  let s = 0;
  for (let k = 0; k < 4; k++) { const a = c[t - 1 - k], b = c[t - 5 - k]; s += (a > b) - (a < b); }
  if (s === 3 || s === -3) s = s > 0 ? 4 : -4;
  else if (s === 1 || s === -1) s = 0;
  return s;
}
export function multiplier(mode, s, trend) {
  if (!trend) return 1;
  if (mode === 'bottom') return s === -4 ? 0 : 1;
  if (s === -4) return 1.5;
  if (s === -2) return 0;
  return 1;
}

export function run(P, opt = {}) {
  const V = VARIANTS[opt.variant || 'final'];
  const { start = '2007-03-01', end = null, days = {}, capital = 10000, fee = FEE, firstWeekTop = true,
          scale = V.scale, cashRate = V.cashRate, seedEvery = V.seedEvery, scaleRule = null, slip = 0 } = opt;
  let peakEq = capital, lastEq = capital;
  const periodKey = d => seedEvery === 'W' ? weekKey(d) : seedEvery === 'M' ? d.slice(0, 7) : seedEvery === 'Q' ? d.slice(0, 4) + 'Q' + Math.ceil(+d.slice(5, 7) / 3) : seedEvery === 'Y' ? d.slice(0, 4) : d;
  let orderSeed = capital;
  const rateOf = d => cashRate === 'hist' ? (HIST_RATE[+d.slice(0, 4)] ?? .036) : cashRate;
  const dRate = d => Math.pow(1 + rateOf(d), 1 / 252) - 1;
  const cfg = { ...V, days: { ...V.days, ...days }, scale, cashRate, seedEvery };
  const { dates, usd, qqq } = P;
  const { modes, weeks } = P._wm || (P._wm = weeklyModes(dates, qqq));
  const i0 = dates.findIndex(d => d >= start);
  let i1 = dates.length - 1;
  if (end) while (dates[i1] > end) i1--;
  const firstWk = weekKey(dates[i0]);

  let cash = capital, seed = capital, lots = [];
  const trades = [], buys = [], equity = [];
  for (let t = i0; t <= i1; t++) {
    const d = dates[t], c = usd[t];
    let mode = modes[t];
    if (mode == null || (firstWeekTop && weekKey(d) === firstWk)) mode = 'top';
    // 주문 (전일 마감 기준)
    let order = null;
    const s = t >= 8 ? trendScore(usd, t) : 0;
    const k = multiplier(mode, s, cfg.trend);
    if (lots.length < 7 && k > 0) {
      const tier = lots.length + 1, p = TIERS[mode];
      const sc = scaleRule ? scaleRule({ mode, t, usd, eq: lastEq, peak: peakEq, s }) : scale === 'dd' ? ddScale(lastEq / peakEq - 1, cfg.scaleMul ?? 1) : scale;
      const B = Math.min(orderSeed * sc * p.w[tier - 1] * k, cash);
      let L = usd[t - 1] * (1 + p.buy[tier - 1]);
      let skip = false;
      if (LIMIT_CAP[mode] && lots.length) L = Math.min(L, Math.min(...lots.map(l => l.tp)) * TICK);
      if (NO_BUY_ON_MOC[mode] && lots.some(l => l.exp === t)) skip = true;
      if (!skip && B > 0 && L > 0) order = { tier, B, L, k, s };
    }
    // 매도
    let realized = 0; const keep = [];
    for (const l of lots) {
      const kind = t === l.exp ? 'MOC' : (c >= l.tp ? 'LOC' : null);
      if (kind) {
        const proceeds = l.qty * c * (1 - slip) * (1 - fee - SEC), pnl = proceeds - l.cost;
        cash += proceeds; realized += pnl;
        trades.push({ buy: l.d, sell: d, mode: l.mode, tier: l.tier, kind, qty: l.qty, px: l.px, out: c, ret: c / l.px - 1, pnl, hold: t - l.i });
      } else keep.push(l);
    }
    lots = keep;
    // 매수
    if (order && c <= order.L && order.B >= c) {
      const { B, L, tier } = order, F = L * EXTRA_RANGE, q0 = Math.floor(B / L);
      let qty = q0;
      if (tier < 7) {
        const dq = Math.floor((B / F - B / L) / EXTRA_DIV);
        if (dq > 0) for (let j = 1; j < EXTRA_N; j++) { const pj = B / (q0 + j * dq); if (pj >= F && pj >= c) qty += dq; }
      }
      const cb = c * (1 + slip);
      while (qty > 0 && qty * cb * (1 + fee) > cash + 1e-9) qty--;
      if (qty > 0) {
        const p = TIERS[mode], cost = qty * cb * (1 + fee);
        cash -= cost;
        lots.push({ i: t, d, mode, tier, qty, px: cb, cost, tp: cb * (1 + p.tp[tier - 1]), exp: t + cfg.days[mode], k: order.k, s: order.s });
        buys.push({ d, mode, tier, qty, px: c, k: order.k, s: order.s });
      }
    }
    if (cashRate && t > i0) { const it = cash * dRate(d); cash += it; realized += it; }
    seed += realized;
    // 시드 반영: 매일(D) 또는 주·월·분기·연 마지막 거래일에만 다음 주문 시드로 넘긴다
    if (seedEvery === 'D' || (t + 1 < dates.length && periodKey(dates[t + 1]) !== periodKey(d))) orderSeed = seed;
    const held = lots.reduce((a, l) => a + l.qty, 0) * c;
    lastEq = cash + held; peakEq = Math.max(peakEq, lastEq);
    equity.push({ d, eq: cash + held, cash, seed, orderSeed, n: lots.length, mode, usd: c });
  }
  return { equity, trades, buys, lots, start: dates[i0], end: dates[i1], capital, cfg, i1 };
}

export function metrics(res) {
  const eq = res.equity, cap = res.capital;
  const yrs = ((D(eq[eq.length - 1].d) - D(eq[0].d)) / 864e5 + 1) / 365.2425;
  const last = eq[eq.length - 1].eq;
  const cagr = Math.pow(last / cap, 1 / yrs) - 1;
  let peak = cap, peakD = eq[0].d, mdd = 0, mddD = null, cur = 0, curPeakD = null;
  for (const e of eq) {
    if (e.eq > peak) { peak = e.eq; peakD = e.d; }
    const dd = e.eq / peak - 1;
    if (dd < mdd) { mdd = dd; mddD = e.d; }
    cur = dd; curPeakD = peakD;
  }
  return { final: last, cagr, mdd, mddD, calmar: mdd < 0 ? cagr / -mdd : null, trades: res.trades.length, years: yrs, curDD: cur, curPeakD };
}

export function yearly(res) {
  const by = new Map();
  for (const e of res.equity) { const y = e.d.slice(0, 4); if (!by.has(y)) by.set(y, []); by.get(y).push(e.eq); }
  let prev = res.capital; const out = [];
  for (const [y, v] of by) {
    let peak = prev, mdd = 0;
    for (const x of v) { peak = Math.max(peak, x); mdd = Math.min(mdd, x / peak - 1); }
    out.push({ year: +y, ret: v[v.length - 1] / prev - 1, mdd, partial: false });
    prev = v[v.length - 1];
  }
  return out;
}

export function buyHold(P, start, capital = 10000, end = null) {
  const i0 = P.dates.findIndex(d => d >= start), base = P.usd[i0];
  const equity = P.dates.slice(i0).map((d, j) => ({ d, eq: capital * P.usd[i0 + j] / base })).filter(e => !end || e.d <= end);
  return { equity, trades: [], capital };
}

export function tradeStats(res) {
  const out = {};
  for (const m of ['bottom', 'middle', 'top']) for (const k of ['LOC', 'MOC']) {
    const xs = res.trades.filter(t => t.mode === m && t.kind === k);
    out[m + k] = { n: xs.length, avg: xs.length ? xs.reduce((a, t) => a + t.ret, 0) / xs.length : 0,
                   worst: xs.length ? Math.min(...xs.map(t => t.ret)) : 0 };
  }
  return out;
}

// ── 미국 증시 휴장일 (NYSE) — 다음 거래일·청산 예정일 계산용 ──────────
export const HOLIDAYS = new Set([
  '2026-01-01', '2026-01-19', '2026-02-16', '2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-09-07', '2026-11-26', '2026-12-25',
  '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-05-31', '2027-06-18', '2027-07-05', '2027-09-06', '2027-11-25', '2027-12-24',
  '2028-01-17', '2028-02-21', '2028-04-14', '2028-05-29', '2028-06-19', '2028-07-04', '2028-09-04', '2028-11-23', '2028-12-25',
]);
export function nextTradingDays(fromIso, n) {
  const out = []; const d = D(fromIso);
  while (out.length < n) {
    d.setUTCDate(d.getUTCDate() + 1);
    const wd = d.getUTCDay(), s = iso(d);
    if (wd !== 0 && wd !== 6 && !HOLIDAYS.has(s)) out.push(s);
  }
  return out;
}

// 마지막 데이터 다음 거래일의 주문
export function nextOrder(P, res) {
  const { dates, usd } = P, { weeks } = P._wm;
  const last = dates[dates.length - 1];
  const future = nextTradingDays(last, 60);
  const day = future[0];
  const wk = weekKey(day);
  const prevWeeks = weeks.filter(w => w.key < wk);
  const pw = prevWeeks[prevWeeks.length - 1];
  const mode = pw.mode;
  const tN = dates.length; // 다음 날의 인덱스
  const s = trendScore(usd, tN);
  const k = multiplier(mode, s, res.cfg.trend);
  const lastE = res.equity[res.equity.length - 1], lots = res.lots, cash = lastE.cash;
  // 다음 날 주문 시드: 매일 갱신이면 오늘 마감 시드, 주기 갱신이면 다음 날이 새 주기일 때만 갱신
  const pk = { D: x => x, W: weekKey, M: x => x.slice(0, 7), Q: x => x.slice(0, 4) + Math.ceil(+x.slice(5, 7) / 3), Y: x => x.slice(0, 4) }[res.cfg.seedEvery];
  const seed = pk(day) !== pk(last) ? lastE.seed : lastE.orderSeed;
  const out = { day, mode, week: pw, score: s, k, held: lots.length, prevClose: usd[tN - 1], seed, cash, order: null, reason: null };
  // 주문일이 속한 주가 아직 진행 중이면, 지금까지의 QQQ 종가로 다음 주 모드를 미리 본다
  const curWk = weeks[weeks.length - 1];
  out.preview = curWk.key === wk ? curWk : null;
  if (lots.length >= 7) { out.reason = '보유 7건 — 신규 매수 없음'; return out; }
  if (k === 0) { out.reason = `추세 점수 ${s > 0 ? '+' : ''}${s} — ${MODE_KO[mode]} 모드에서 매수 안 함`; return out; }
  const tier = lots.length + 1, p = TIERS[mode];
  if (NO_BUY_ON_MOC[mode] && lots.some(l => l.exp === tN)) { out.reason = '천장 모드: 오늘 청산 기한인 보유분이 있어 매수 안 함'; return out; }
  const dd = lastE.eq / Math.max(...res.equity.map(e => e.eq), res.capital) - 1;
  const sc = res.cfg.scale === 'dd' ? ddScale(dd, res.cfg.scaleMul ?? 1) : res.cfg.scale;
  out.dd = dd; out.scale = sc;
  const B = Math.min(seed * sc * p.w[tier - 1] * k, cash);
  const base = usd[tN - 1] * (1 + p.buy[tier - 1]);
  let L = base;
  if (LIMIT_CAP[mode] && lots.length) L = Math.min(L, Math.min(...lots.map(l => l.tp)) * TICK);
  const F = L * EXTRA_RANGE, q0 = Math.floor(B / L);
  const ladder = [{ px: B / q0, qty: q0 }];
  if (tier < 7) {
    const dq = Math.floor((B / F - B / L) / EXTRA_DIV);
    if (dq > 0) for (let j = 1; j < EXTRA_N; j++) { const pj = B / (q0 + j * dq); if (pj >= F) ladder.push({ px: pj, qty: dq }); }
  }
  const days = res.cfg.days[mode];
  out.order = { tier, weight: p.w[tier - 1], B, L, base, F, q0, ladder, tpRate: p.tp[tier - 1], days,
                expiry: future[days], buyTarget: p.buy[tier - 1] };
  return out;
}

export function openLots(P, res) {
  const last = P.dates[P.dates.length - 1];
  const future = nextTradingDays(last, 80);
  const tN = P.dates.length - 1;
  return res.lots.map(l => ({ ...l, expDate: l.exp <= tN ? P.dates[l.exp] : future[l.exp - tN - 1], now: P.usd[tN] }));
}
