// 두 계좌 혼합과 성과 지표
const D = s => new Date(s + 'T00:00:00Z');
// a, b: [{d, eq}] (날짜 오름차순). 날짜 합집합에 이전 값으로 채운 뒤, 기간 첫 거래일에 비중 w로 다시 맞춘다
export function blend(a, b, w = 0.5, freq = 'Y') {
  const ds = [...new Set([...a.map(x => x.d), ...b.map(x => x.d)])].sort();
  const start = a[0].d > b[0].d ? a[0].d : b[0].d;
  const A = new Map(a.map(x => [x.d, x.eq])), B = new Map(b.map(x => [x.d, x.eq]));
  const key = d => freq === 'Y' ? d.slice(0, 4) : freq === 'Q' ? d.slice(0, 4) + Math.ceil(+d.slice(5, 7) / 3) : freq === 'M' ? d.slice(0, 7) : 'N';
  let pa = null, pb = null, va = w, vb = 1 - w, last = null; const out = [];
  for (const d of ds) {
    const xa = A.get(d) ?? pa, xb = B.get(d) ?? pb;
    if (d < start || xa == null || xb == null) { pa = xa; pb = xb; continue; }
    if (pa != null && pb != null) {
      if (key(d) !== last && freq !== 'N') { const t = va + vb; va = t * w; vb = t * (1 - w); }
      va *= xa / pa; vb *= xb / pb;
    }
    last = key(d); pa = xa; pb = xb;
    out.push({ d, eq: va + vb, a: va, b: vb });
  }
  return out;
}
export function metrics(eq) {
  const v0 = eq[0].eq, vN = eq[eq.length - 1].eq;
  const yrs = (D(eq[eq.length - 1].d) - D(eq[0].d)) / 864e5 / 365.25;
  const cagr = Math.pow(vN / v0, 1 / yrs) - 1;
  let pk = v0, pkD = eq[0].d, mdd = 0, mP = null, mT = null, ss = 0, uw = 0, uwS = null, uwMax = 0;
  for (const e of eq) {
    if (e.eq >= pk) { if (uwS) uwMax = Math.max(uwMax, (D(e.d) - D(uwS)) / 864e5); uwS = null; pk = e.eq; pkD = e.d; }
    else if (!uwS) uwS = pkD;
    const dd = e.eq / pk - 1; ss += (dd * 100) ** 2;
    if (dd < mdd) { mdd = dd; mP = pkD; mT = e.d; }
  }
  if (uwS) uwMax = Math.max(uwMax, (D(eq[eq.length - 1].d) - D(uwS)) / 864e5);
  const ui = Math.sqrt(ss / eq.length);
  const ys = yearly(eq);
  return { cagr, mdd, mP, mT, calmar: mdd < 0 ? cagr / -mdd : null, martin: ui > 0 ? cagr * 100 / ui : null, ui,
           worst: Math.min(...ys.map(y => y.ret)), losses: ys.filter(y => y.ret < 0).length, nY: ys.length,
           uw: uwMax / 365.25, final: vN / v0, cur: vN / pk - 1 };
}
export function yearly(eq) {
  const by = new Map(); for (const e of eq) { const y = e.d.slice(0, 4); if (!by.has(y)) by.set(y, []); by.get(y).push(e.eq); }
  let prev = eq[0].eq; const out = [];
  for (const [y, v] of by) { let pk = prev, m = 0; for (const x of v) { pk = Math.max(pk, x); m = Math.min(m, x / pk - 1); }
    out.push({ y: +y, ret: v[v.length - 1] / prev - 1, mdd: m }); prev = v[v.length - 1]; }
  return out;
}
