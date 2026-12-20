// TQQQ 계좌 엔진: LOC(3일 종가평균) · 솔리드 v2 · 주간 RSI 전환을 한 계좌(현금 공유)에서 돌린다.
// - mode 'loc' | 'solid' | 'rsi'. 'rsi'는 직전 완료 주 QQQ 주간 RSI가 임계값 이상이면 솔리드, 미만이면 LOC로 '새' 사이클을 연다.
// - 이미 열린 사이클은 원래 규칙대로 끝까지 정리한다(진행 중인 추가 매수 포함). 첫 주는 솔리드.
// - 솔리드 v2: 첫 매수 20%(전일 종가 +10% LOC), 매수1 −1%·매수2 −11%(산 금액의 25%씩, 7회까지),
//   마지막 매수가 +4.5% 전량 매도, 24거래일째 MOC, QQQ RSI(2) 엔진 15%(2회, 10일), 12개월 필터 ×0.25.
// Python 검증용 엔진(cmp/hybrid.py)을 그대로 옮겼다.
import { weekKey } from './center.js';

export const SOLID = { init: .20, b1: .99, b2: .89, add: .25, tp: 1.045, tstop: 24, rsi: .15, lev: 3 };
const rd = (x, n = 2) => { const f = 10 ** n; return Math.floor(x * f + 1e-9) / f; };
const ru = (x, n = 2) => { const f = 10 ** n; return Math.ceil(x * f - 1e-9) / f; };

function rsi2(px) {
  const n = 2, ag = new Array(px.length).fill(NaN), al = new Array(px.length).fill(NaN);
  let g = 0, l = 0; for (let i = 1; i <= n; i++) { const d = px[i] - px[i - 1]; g += Math.max(d, 0); l += Math.max(-d, 0); }
  ag[n] = g / n; al[n] = l / n;
  for (let i = n + 1; i < px.length; i++) { const d = px[i] - px[i - 1]; ag[i] = (ag[i - 1] * (n - 1) + Math.max(d, 0)) / n; al[i] = (al[i - 1] * (n - 1) + Math.max(-d, 0)) / n; }
  return { ag, al };
}
function rsiPx(tc, C, ag, al, r, lev, floor) {
  if (!isFinite(ag) || !isFinite(al)) return null;
  const k = 1; let pu = C - ag * k + al * k * r / (100 - r), pd = C + al * k - ag * k * (100 - r) / r;
  if (floor) { pu = Math.max(pu, .01); pd = Math.max(pd, .01); }
  let P; if (pu > C) P = pu; else if (pd < C) P = pd; else return null;
  let ch = P / C - 1; if (ch < 0) ch = Math.max(ch, -0.333);
  const px = rd(tc * (1 + lev * ch)); return px > 0 ? px : null;
}

// 주간 RSI(Wilder) — 금요일에 끝나는 주의 마지막 종가. 반환: 날짜별 '직전 완료 주' RSI
export function weeklyRsi(dates, q, n = 14) {
  const keys = dates.map(weekKey), wk = [], last = new Map();
  for (let i = 0; i < dates.length; i++) { if (q[i] == null) continue; if (!last.has(keys[i])) wk.push(keys[i]); last.set(keys[i], q[i]); }
  const val = new Map(); let ag = null, al = null, prev = null;
  for (const k of wk) {
    const c = last.get(k);
    if (prev != null) { const d = c - prev, u = Math.max(d, 0), v = Math.max(-d, 0);
      if (ag == null) { ag = u; al = v; } else { ag += (u - ag) / n; al += (v - al) / n; }
      val.set(k, al === 0 ? 100 : 100 - 100 / (1 + ag / al)); }
    prev = c;
  }
  const prevOf = new Map(); for (let i = 1; i < wk.length; i++) prevOf.set(wk[i], val.get(wk[i - 1]) ?? null);
  return { byDay: keys.map(k => prevOf.get(k) ?? null), weeks: wk.map(k => ({ k, rsi: val.get(k) ?? null })) };
}

export function runTqqq(D, o = {}) {
  const { start = '2007-03-01', end = null, mode = 'rsi', rsiN = 14, rsiTh = 50, fee = 0.0007, rateOf = () => 0, capital = 1e6, inner = 1e9,
          locBase = 7, locBuy = -0.005, locSell = 0.012, locFilter = true } = o;
  const { dates, tq, q, qraw, qneg } = D;     // q: QQQ(배당 조정, 주간 RSI), qraw: QQQ 종가(솔리드 RSI(2)·12개월 필터)
  let i0 = dates.findIndex(d => d >= start); if (i0 < 2) i0 = 2;
  let i1 = dates.length - 1; if (end) while (dates[i1] > end) i1--;
  let lo = Infinity; for (let i = i0; i <= i1; i++) lo = Math.min(lo, tq[i]);
  const sc = 10 ** Math.max(0, Math.ceil(Math.log10(100 / lo)));
  const S = tq.map(x => x * sc), sig = qraw;
  const mom = sig.map((x, i) => i >= 252 ? x / sig[i - 252] - 1 : NaN);
  const { ag, al } = rsi2(sig);
  const bpx = S.map((x, i) => rsiPx(x, sig[i], ag[i], al[i], 22, SOLID.lev, true));
  const spx = S.map((x, i) => rsiPx(x, sig[i], ag[i], al[i], 25, SOLID.lev, false));
  const wr = mode === 'rsi' ? weeklyRsi(dates, q, rsiN) : null;
  const firstWk = weekKey(dates[i0]);
  const P = SOLID;
  let cash = inner, sh = 0, adds = 0, day = -1, inv = 0, last = 0, cycMult = 1, cycEq = 0;
  let rsh = 0, rb = 0, rday = -1, rmult = 1, lots = [], ldiv = locBase, ltier = 0, cycStart = null, lStart = null;
  const equity = [];
  for (let t = i0; t <= i1; t++) {
    const d = dates[t], s = S[t], x = tq[t];
    let active = mode;
    if (mode === 'rsi') { const r = wr.byDay[t]; active = (r == null || weekKey(d) === firstWk || r >= rsiTh) ? 'solid' : 'loc'; }
    const eqPrev = cash + (sh + rsh) * S[t - 1] + lots.reduce((a, b) => a + b, 0) * tq[t - 1];
    const ord = [];
    const m = mom[t - 1], filt = isFinite(m) && m < 0, todayMult = filt ? .25 : 1;
    if (sh === 0) { if (active === 'solid') ord.push(['entry', 'B', eqPrev * P.init * todayMult, rd(S[t - 1] * 1.10)]); }
    else if (day + 1 >= P.tstop) ord.push(['tstop', 'S', sh, null]);
    else {
      ord.push(['tp', 'S', sh, ru(last * P.tp)]);
      if (adds < 7) { ord.push(['buy1', 'B', inv * P.add, rd(S[t - 1] * P.b1)]); ord.push(['buy2', 'B', inv * P.add, rd(S[t - 1] * P.b2)]); }
    }
    if (rsh > 0 && rday + 1 >= 10) ord.push(['rtime', 'S', rsh, null]);
    else {
      if (rsh > 0 && spx[t - 1] != null) ord.push(['rtp', 'S', rsh, spx[t - 1]]);
      if (rb < 2 && bpx[t - 1] != null && (sh > 0 || active === 'solid')) {
        const rm = rsh > 0 ? rmult : (sh > 0 ? cycMult : todayMult), base = sh > 0 ? cycEq : eqPrev;
        ord.push(['rbuy', 'B', base * P.rsi / 2 * rm, bpx[t - 1], rm]);
      }
    }
    // 매도
    let sold = false;
    for (const o2 of ord) { if (o2[1] !== 'S') continue;
      if (o2[3] == null || s >= o2[3]) { cash += o2[2] * s * (1 - fee);
        if (o2[0] === 'tp' || o2[0] === 'tstop') { sh = adds = 0; day = -1; inv = last = 0; sold = true; cycStart = null; } else { rsh = rb = 0; rday = -1; } } }
    if (sh) day++; if (rsh) rday++;
    let lsold = false; const s2 = tq[t - 2] + tq[t - 1];
    if (lots.length && x >= s2 * (1 + locSell) / (2 - locSell)) { cash += lots.reduce((a, b) => a + b, 0) * x * (1 - fee); lots = []; lsold = true; lStart = null; }
    // 매수: 솔리드 → LOC
    for (const o2 of ord) { if (o2[1] !== 'B' || s > o2[3] || (sold && (o2[0] === 'buy1' || o2[0] === 'buy2'))) continue;
      const amt = Math.min(o2[2], cash / (1 + fee)), n = Math.floor(amt / o2[3] + 1e-9); if (n <= 0) continue;
      const cost = n * s; cash -= cost * (1 + fee);
      if (o2[0] === 'rbuy') { if (rsh === 0) { rday = 0; rmult = o2[4]; } rsh += n; rb++; }
      else { if (o2[0] === 'entry') { day = 0; adds = 0; cycMult = todayMult; cycEq = eqPrev; cycStart = d; } else adds++; sh += n; inv += cost; last = s; } }
    if (x <= s2 * (1 + locBuy) / (2 - locBuy) && !lsold) {
      let go = false;
      if (!lots.length && active === 'loc') { ldiv = locFilter && qneg[t] ? 20 : locBase; ltier = eqPrev / ldiv; go = true; lStart = d; }
      else if (lots.length && lots.length < ldiv) go = true;
      if (go) { const n = Math.floor(Math.max(0, Math.min(ltier, cash / (1 + fee))) / x); if (n > 0) { cash -= n * x * (1 + fee); lots.push(n); } }
    }
    const r = rateOf(d); if (r) cash *= Math.pow(1 + r, 1 / 252);
    const held = (sh + rsh) * s + lots.reduce((a, b) => a + b, 0) * x, e = cash + held;
    equity.push({ d, eq: e * capital / inner, inv: held / e, active });
  }
  const t = i1;
  return { equity, weekly: wr ? wr.weeks : null,
    open: { solid: sh ? { adds, start: cycStart, last: last / sc, tp: ru(last * P.tp) / sc } : null, rsi: rsh ? { buys: rb } : null,
            loc: lots.length ? { tiers: lots.length, div: ldiv, start: lStart } : null } };
}
