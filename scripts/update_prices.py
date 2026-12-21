"""data/prices.csv (date,tqqq,usd,qqq,qraw)에 새 거래일 종가를 이어 붙인다. 여러 출처를 쓰고 서로 교차 확인한다.

출처 (기본 순서, 앞이 우선)
  yahoo         여러 날   yfinance, 수정 전 종가
  nasdaq        여러 날   api.nasdaq.com 과거 시세
  mirror        여러 날   jabcho10/tqqq-solid 저장소가 따로 받아 둔 종가 (raw.githubusercontent.com)
  alphavantage  여러 날   ALPHAVANTAGE_KEY 환경변수가 있을 때만 (무료 키)
  google        하루치    Google Finance 페이지의 마감 종가 ("Closed:" 표시가 있을 때만)
  cnbc          하루치    CNBC 시세 (장중이 아닐 때만)

규칙
- 오늘(뉴욕) 봉은 장 마감(16:10 ET) 전이면 모든 출처에서 버린다 (장중 가격 저장 방지).
- 기존 CSV 값이 여러 날 출처 두 곳 이상과 어긋나고 그 출처끼리는 일치하면, CSV 값을 고친다 (잘못 저장된 값 자동 복구).
- 그 뒤 각 출처를 기존 CSV와 겹치는 날짜로 대조해, 어긋나면 그 출처는 버린다.
- 새 날짜는 세 종목(TQQQ·USD·QQQ)이 모두 있는 출처 중 우선순위가 가장 높은 값을 쓴다.
  다른 출처와 0.5% 넘게 다르면 아무것도 쓰지 않고 실패한다.
- 하루치 출처(google, cnbc)만 가진 날짜는 바로 다음 평일일 때만 추가한다 (빈 날 방지).
- qraw 열은 qqq와 같은 무조정 종가를 쓴다 (2025-06 이후 두 열은 같다).
- 기존 행의 글자는 고친 값이 아니면 그대로 둔다. 결과와 출처는 data/meta.json 에 남긴다.

python scripts/update_prices.py                  # 갱신
python scripts/update_prices.py --dry-run        # 쓰지 않고 결과만 출력
python scripts/update_prices.py --test-truncate 5   # CSV 끝 5일을 지웠다고 치고 다시 받아 실제 값과 비교 (쓰지 않음)
PRICE_SOURCES=nasdaq,google python scripts/update_prices.py   # 출처 지정
"""
import argparse
import io
import json
import os
import re
import sys
import time
from datetime import datetime, timezone, time as dtime
from pathlib import Path
from zoneinfo import ZoneInfo

import pandas as pd
import requests

ROOT = Path(__file__).resolve().parent.parent / 'data'
CSV = ROOT / 'prices.csv'
META = ROOT / 'meta.json'
TICKERS = {'tqqq': 'TQQQ', 'usd': 'USD', 'qqq': 'QQQ'}
EXCHANGE = {'TQQQ': 'NASDAQ', 'USD': 'NYSEARCA', 'QQQ': 'NASDAQ'}
DEFAULT_ORDER = ['yahoo', 'nasdaq', 'mirror', 'alphavantage', 'google', 'cnbc']
LATEST_ONLY = {'google', 'cnbc'}
NAMES = {'yahoo': 'Yahoo', 'nasdaq': 'Nasdaq', 'mirror': 'tqqq-solid', 'alphavantage': 'Alpha Vantage',
         'google': 'Google', 'cnbc': 'CNBC'}
MIRROR = 'https://raw.githubusercontent.com/jabcho10/tqqq-solid/main/docs/'
NY = ZoneInfo('America/New_York')
CLOSED_AFTER = dtime(16, 10)          # 종가 경매는 ~16:01 ET에 끝남, 여유를 둠
CROSS_TOL = 0.005                     # 출처끼리 허용 차이 (0.5%)
UA = {'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) '
                    'Chrome/130.0 Safari/537.36', 'Accept-Language': 'en-US,en;q=0.9'}


def overlap_tol(price):
    """기존 값과 대조할 때 허용 차이: 0.011 (100달러 넘으면 비례)"""
    return 0.011 * max(1.0, abs(price) / 100)


def fmt(x):
    return f'{x:.4f}'.rstrip('0').rstrip('.')


# ───────── 출처별 수집 (DataFrame: index=날짜, columns=tqqq, usd, qqq; 일부 종목만 있어도 됨) ─────────
def fetch_yahoo(start):
    import yfinance as yf
    tickers = list(TICKERS.values())
    for k in range(4):
        raw = yf.download(tickers, start=start, auto_adjust=False, progress=False, threads=False)
        if not raw.empty and all(t in raw['Close'].columns and raw['Close'][t].notna().any() for t in tickers):
            break
        time.sleep(5 * (k + 1))
    else:
        raise RuntimeError('다운로드 불완전')
    raw.index = pd.to_datetime(raw.index).tz_localize(None).normalize()
    return pd.DataFrame({c: raw['Close'][t] for c, t in TICKERS.items()})


def fetch_nasdaq(start):
    out = {}
    today = datetime.now(timezone.utc).strftime('%Y-%m-%d')
    for c, t in TICKERS.items():
        url = (f'https://api.nasdaq.com/api/quote/{t}/historical?assetclass=etf'
               f'&fromdate={start}&todate={today}&limit=100')
        r = requests.get(url, headers=dict(UA, Accept='application/json'), timeout=20)
        r.raise_for_status()
        rows = ((r.json().get('data') or {}).get('tradesTable') or {}).get('rows') or []
        if not rows:
            raise RuntimeError(f'{t} 데이터 없음')
        out[c] = pd.Series({pd.Timestamp(datetime.strptime(x['date'], '%m/%d/%Y')): float(x['close'].replace('$', '').replace(',', ''))
                            for x in rows})
    return pd.DataFrame(out).sort_index()


def fetch_mirror(start):
    def get(path):
        r = requests.get(MIRROR + path, timeout=20)
        r.raise_for_status()
        return pd.read_csv(io.StringIO(r.text), parse_dates=['date']).set_index('date')
    a, b = get('data/prices.csv'), get('usd/data/prices.csv')
    usd_col = 'usd' if 'usd' in b.columns else b.columns[0]
    df = pd.DataFrame({'tqqq': a['tqqq'], 'qqq': a['qqq'], 'usd': b[usd_col]})
    return df[df.index >= pd.Timestamp(start)]


def fetch_alphavantage(start):
    key = os.environ.get('ALPHAVANTAGE_KEY')
    if not key:
        raise RuntimeError('ALPHAVANTAGE_KEY 없음 (건너뜀)')
    out = {}
    for c, t in TICKERS.items():
        r = requests.get('https://www.alphavantage.co/query', timeout=20,
                         params={'function': 'TIME_SERIES_DAILY', 'symbol': t, 'outputsize': 'compact', 'apikey': key})
        ts = r.json().get('Time Series (Daily)')
        if not ts:
            raise RuntimeError(f'{t} 응답 이상: {str(r.json())[:120]}')
        out[c] = pd.Series({pd.Timestamp(d): float(v['4. close']) for d, v in ts.items()})
        time.sleep(1.5)
    df = pd.DataFrame(out).sort_index()
    return df[df.index >= pd.Timestamp(start)]


MONTHS = {m: i for i, m in enumerate(['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'], 1)}


def fetch_google(start):
    vals, dates = {}, set()
    now = datetime.now(timezone.utc)
    for c, t in TICKERS.items():
        r = requests.get(f'https://www.google.com/finance/quote/{t}:{EXCHANGE[t]}?hl=en', headers=UA, timeout=20)
        r.raise_for_status()
        m = re.search(r'\$([\d,]+\.\d+)</span>(?:(?!\$[\d,]+\.\d+).){0,1500}?Closed:(?:&nbsp;|\s)+([A-Z][a-z]{2}) (\d{1,2}),',
                      r.text, re.S)
        if not m:
            raise RuntimeError(f'{t} 마감 종가를 찾지 못함 (장중이거나 페이지 구조 변경)')
        mon, day = MONTHS[m.group(2)], int(m.group(3))
        year = now.year - (1 if mon > now.month else 0)
        vals[c] = float(m.group(1).replace(',', ''))
        dates.add(pd.Timestamp(year, mon, day))
    if len(dates) != 1:
        raise RuntimeError(f'종목별 날짜가 다름 {dates}')
    return pd.DataFrame([vals], index=[dates.pop()])


def fetch_cnbc(start):
    r = requests.get('https://quote.cnbc.com/quote-html-webservice/restQuote/symbolType/symbol', headers=UA, timeout=20,
                     params={'symbols': '|'.join(TICKERS.values()), 'requestMethod': 'itv', 'noform': 1,
                             'partnerId': 2, 'fund': 1, 'exthrs': 1, 'output': 'json'})
    r.raise_for_status()
    q = {x['symbol']: x for x in r.json()['FormattedQuoteResult']['FormattedQuote']}
    vals, dates = {}, set()
    for c, t in TICKERS.items():
        x = q[t]
        if x.get('curmktstatus') == 'REG_MKT':
            raise RuntimeError('장중이라 종가 아님')
        vals[c] = float(str(x['last']).replace(',', ''))
        dates.add(pd.Timestamp(x['last_time'][:10]))
    if len(dates) != 1:
        raise RuntimeError(f'종목별 날짜가 다름 {dates}')
    return pd.DataFrame([vals], index=[dates.pop()])


FETCHERS = {'yahoo': fetch_yahoo, 'nasdaq': fetch_nasdaq, 'mirror': fetch_mirror,
            'alphavantage': fetch_alphavantage, 'google': fetch_google, 'cnbc': fetch_cnbc}


# ───────── CSV (기존 행 글자 보존) ─────────
def read_csv():
    lines = CSV.read_text().splitlines()
    head, body = lines[0], lines[1:]
    cur = pd.read_csv(CSV, parse_dates=['date']).set_index('date')[list(TICKERS)]
    return head, body, cur


def write_csv(head, body, cur, fixed_dates, new_rows):
    idx = {ln.split(',', 1)[0]: i for i, ln in enumerate(body)}
    for d in fixed_dates:
        k = f'{d:%Y-%m-%d}'
        r = cur.loc[d]
        cells = body[idx[k]].split(',')
        cells[1], cells[2], cells[3], cells[4] = fmt(r.tqqq), fmt(r.usd), fmt(r.qqq), fmt(r.qqq)
        body[idx[k]] = ','.join(cells)
    for d, r in new_rows:
        body.append(f'{d:%Y-%m-%d},{fmt(r["tqqq"])},{fmt(r["usd"])},{fmt(r["qqq"])},{fmt(r["qqq"])}')
    CSV.write_text('\n'.join([head] + body) + '\n')


# ───────── 본체 ─────────
def update(cur, order, log=print):
    """반환: (고친 cur, 새 행 [(날짜, dict)], 추가 정보, 출처 상태, 고친 값). 교차 확인 실패 시 RuntimeError"""
    last = cur.index.max()
    start = (last - pd.Timedelta(days=40)).strftime('%Y-%m-%d')
    got, status = {}, {}
    for name in order:
        try:
            df = FETCHERS[name](start)
            df = df[[c for c in TICKERS if c in df.columns]].dropna(how='all')
            if df.empty:
                raise RuntimeError('빈 응답')
            got[name] = df
            status[name] = f'ok ({len(df)}일, ~{df.index.max().date()})'
        except Exception as e:                      # noqa: BLE001  출처 하나 실패는 다음 출처로
            status[name] = f'실패: {str(e)[:140]}'
        log(f'  {NAMES[name]:14s} {status[name]}')

    # 장 마감 전이면 오늘(뉴욕) 봉은 장중 가격이므로 버린다
    now_ny = datetime.now(NY)
    if now_ny.weekday() < 5 and now_ny.time() < CLOSED_AFTER:
        today = pd.Timestamp(now_ny.date())
        for name, df in list(got.items()):
            if today in df.index:
                df = df.drop(today)
                log(f'  {NAMES[name]:14s} 오늘({today.date()}) 봉은 장중이라 버림')
                if df.empty:
                    del got[name]
                    status[name] = '버림: 장중 하루치만 있음'
                    continue
                got[name] = df

    def val(df, d, c):
        if d in df.index and c in df.columns and pd.notna(df.at[d, c]):
            return float(df.at[d, c])
        return None

    # 잘못 저장된 기존 값 복구: 여러 날 출처 두 곳 이상이 서로 일치하면서 CSV와 다르면 CSV를 고친다
    cur = cur.copy()
    fixes, fixed_dates = [], set()
    multi = [n for n in order if n in got and n not in LATEST_ONLY]
    for d in sorted({d for n in multi for d in got[n].index if d in cur.index}):
        for c in TICKERS:
            vals = [(n, v) for n in multi if (v := val(got[n], d, c)) is not None]
            if len(vals) < 2 or pd.isna(cur.at[d, c]):
                continue
            a = vals[0][1]
            if not all(abs(v / a - 1) <= CROSS_TOL for _, v in vals):
                continue
            if abs(cur.at[d, c] - a) > overlap_tol(cur.at[d, c]):
                log(f'  수정: {d.date()} {TICKERS[c]} {cur.at[d, c]} → {round(a, 4)} ({", ".join(NAMES[n] for n, _ in vals)} 일치)')
                fixes.append({'date': f'{d:%Y-%m-%d}', 'ticker': TICKERS[c], 'old': float(cur.at[d, c]), 'new': round(a, 4),
                              'sources': [n for n, _ in vals]})
                cur.at[d, c] = round(a, 4)
                fixed_dates.add(d)

    # 기존 데이터와 대조
    valid = {}
    for name, df in got.items():
        ov = df.index.intersection(cur.index)
        bad = [(d, c, cur.at[d, c], v) for d in ov for c in TICKERS
               if (v := val(df, d, c)) is not None and pd.notna(cur.at[d, c]) and abs(cur.at[d, c] - v) > overlap_tol(cur.at[d, c])]
        if bad:
            d, c, a, b = bad[0]
            status[name] = f'버림: 기존 값과 다름 ({d.date()} {TICKERS[c]} {a} vs {b})'
            log(f'  {NAMES[name]:14s} {status[name]}')
            continue
        if not len(ov) and name not in LATEST_ONLY:
            status[name] = '버림: 겹치는 날짜가 없어 대조 불가'
            continue
        valid[name] = df

    if not valid:
        raise RuntimeError('쓸 수 있는 출처가 하나도 없음')

    # 새 날짜 결정: 종목마다 우선순위가 가장 높은 출처 값을 쓰고, 나머지 출처와 대조
    new_dates = sorted({d for df in valid.values() for d in df.index if d > last})
    rows, added, prev = [], [], last
    for d in new_dates:
        row, used, checked, latest_only = {}, set(), set(), True
        for c in TICKERS:
            have = [(n, v) for n in order if n in valid and (v := val(valid[n], d, c)) is not None]
            if not have:
                break
            p, base = have[0]
            ok_n = []
            for n, v in have[1:]:
                if abs(v / base - 1) <= CROSS_TOL:
                    ok_n.append(n)
                elif n in LATEST_ONLY and p not in LATEST_ONLY:
                    # 하루치 시세(마지막 체결가·시간외)가 여러 날 출처의 공식 종가와 다른 것은 실패로 보지 않는다
                    log(f'  {d.date()} {TICKERS[c]} {NAMES[n]} {v} 무시 (기준 {NAMES[p]} {base})')
                else:
                    raise RuntimeError(f'{d.date()} {TICKERS[c]} 출처 불일치: {NAMES[p]} {base} vs {NAMES[n]} {v}')
            row[c] = round(base, 4)
            used.add(p); checked.update(ok_n)
            if p not in LATEST_ONLY:
                latest_only = False
        if len(row) < len(TICKERS):
            log(f'  {d.date()} 건너뜀: 세 종목 값이 다 모이지 않음 ({", ".join(TICKERS[c] for c in row)})')
            break                                   # 빈 날 없이 순서대로만 잇는다
        if latest_only and len(pd.bdate_range(prev, d)) - 1 != 1:
            log(f'  {d.date()} 건너뜀: 하루치 출처만 있고 앞에 빠진 평일이 있음')
            break
        rows.append((d, row))
        added.append({'date': f'{d:%Y-%m-%d}', 'source': sorted(used, key=order.index),
                      'checked': sorted(checked - used, key=order.index)})
        prev = d
    return cur, rows, added, status, fixes, fixed_dates


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--dry-run', action='store_true')
    ap.add_argument('--test-truncate', type=int, default=0)
    a = ap.parse_args()
    order = [s.strip() for s in os.environ.get('PRICE_SOURCES', ','.join(DEFAULT_ORDER)).split(',') if s.strip() in FETCHERS]
    head, body, cur = read_csv()
    truth = None
    if a.test_truncate:
        truth = cur.iloc[-a.test_truncate:]
        cur = cur.iloc[:-a.test_truncate]
        print(f'[테스트] CSV 끝 {a.test_truncate}일을 지우고 다시 받기 (마지막 {cur.index.max().date()})')
    print(f'출처: {", ".join(NAMES[o] for o in order)}')
    try:
        cur2, rows, added, status, fixes, fixed_dates = update(cur, order)
    except RuntimeError as e:
        print(f'실패: {e}')
        sys.exit(1)
    for (d, r), info in zip(rows, added):
        chk = f" (교차 확인: {', '.join(NAMES[n] for n in info['checked'])})" if info['checked'] else ' (교차 확인 없음)'
        line = (f"  + {info['date']}  TQQQ {r['tqqq']}  USD {r['usd']}  QQQ {r['qqq']}  "
                f"← {', '.join(NAMES[n] for n in info['source'])}{chk}")
        if truth is not None and d in truth.index:
            ok = all(abs(r[c] - truth.at[d, c]) <= overlap_tol(truth.at[d, c]) for c in TICKERS)
            line += f"   실제 {truth.at[d, 'tqqq']}/{truth.at[d, 'usd']}/{truth.at[d, 'qqq']} {'일치' if ok else '불일치!'}"
        print(line)
    if not rows:
        print(f'추가할 데이터 없음 (마지막 {cur.index.max().date()})')
    if a.dry_run or a.test_truncate:
        return
    if rows or fixes:
        write_csv(head, body, cur2, fixed_dates, rows)
    meta = {}
    if META.exists():
        try:
            meta = json.loads(META.read_text(encoding='utf-8'))
        except ValueError:
            meta = {}
    hist = (meta.get('rows') or []) + added
    last_date = rows[-1][0] if rows else cur.index.max()
    meta.update({'checked_at': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
                 'last_date': f'{last_date:%Y-%m-%d}', 'sources': status, 'rows': hist[-60:]})
    if fixes:
        meta['fixes'] = ((meta.get('fixes') or []) + fixes)[-30:]
    if rows or fixes:
        meta['updated_at'] = meta['checked_at']
    META.write_text(json.dumps(meta, ensure_ascii=False, indent=1) + '\n', encoding='utf-8')
    if not any(v.startswith('ok') for v in status.values()):
        print('모든 출처 실패')
        sys.exit(1)


if __name__ == '__main__':
    main()
