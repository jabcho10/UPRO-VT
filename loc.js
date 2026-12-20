// 3일 종가평균 LOC 분할매매 — loc-v2 엔진과 같은 로직 + 예수금 이자
// 매수: 종가 ≤ 3일평균 × (1+buy), 매도: 종가 ≥ 3일평균 × (1+sell) 전량. 하루 1티어, 평소 base분할,
// 사이클 시작 전일 QQQ 12개월 수익률 < 0 이면 20분할. 1티어 금액 = 사이클 시작 현금 ÷ 분할 수.
export function runLoc(P, o = {}) {
  const { start = '2007-03-01', end = null, base = 7, sell = 0.012, buy = -0.005, fee = 0.0007,
          filter = true, rateOf = () => 0, capital = 10000 } = o;
  const { dates, px, qneg } = P;
  let i0 = dates.findIndex(d => d >= start); if (i0 < 2) i0 = 2;
  let i1 = dates.length - 1; if (end) while (dates[i1] > end) i1--;
  let cash = capital, lots = [], div = base, tier = 0, cycStart = -1, cycCost = 0;
  const equity = [], cycles = [];
  for (let i = i0; i <= i1; i++) {
    const p = px[i], s2 = px[i - 2] + px[i - 1];
    const bl = s2 * (1 + buy) / (2 - buy), sl = s2 * (1 + sell) / (2 - sell);
    if (lots.length && p >= sl) {
      const q = lots.reduce((a, b) => a + b, 0), pr = q * p * (1 - fee);
      cash += pr; cycles.push({ s: dates[cycStart], e: dates[i], ret: pr / cycCost - 1, t: lots.length, div }); lots = [];
    }
    if (p <= bl) {
      let ok;
      if (!lots.length) { div = filter && qneg[i] ? 20 : base; tier = cash / div; ok = true; }
      else ok = lots.length < div;
      if (ok) {
        let q = Math.floor(tier / p), cost = q * p * (1 + fee);
        if (q > 0 && cost > cash) { q = Math.floor(cash / (p * (1 + fee))); cost = q * p * (1 + fee); }
        if (q > 0) { if (!lots.length) { cycStart = i; cycCost = 0; } cash -= cost; cycCost += cost; lots.push(q); }
      }
    }
    const r = rateOf(dates[i]); if (r) cash *= Math.pow(1 + r, 1 / 252);
    const pos = lots.reduce((a, b) => a + b, 0) * p;
    equity.push({ d: dates[i], eq: cash + pos, inv: pos / (cash + pos), n: lots.length, div });
  }
  return { equity, cycles, open: lots.length ? { tiers: lots.length, div, start: dates[cycStart] } : null };
}
