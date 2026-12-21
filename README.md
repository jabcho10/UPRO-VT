# 중심주가 USD + TQQQ(RSI 전환) 반반 백테스트

페이지: https://jabcho10.github.io/UPRO-VT/

두 계좌를 반씩 운용하는 조합을 브라우저에서 다시 계산하는 백테스트입니다.

| 계좌 | 매매법 |
|---|---|
| A · USD | 중심주가 + 추세 점수 최종안 (기한 30/3/4, 계좌 낙폭 비례 투입, 주간 시드) |
| B · TQQQ | 3일 종가평균 LOC (× 0.995 매수, × 1.012 전량 매도, 7분할, QQQ 12개월 < 0이면 20분할) |

매년 1월 첫 거래일에 현금만 옮겨 50:50으로 맞춥니다. 페이지에서 기간, 비중, 리밸런싱, 수수료, 예수금 이자, 각 매매법의 파라미터를 바꿀 수 있습니다.

## 구성

| 경로 | 내용 |
|---|---|
| `index.html` | 페이지 (차트는 cdnjs의 Chart.js 4) |
| `center.js` | 중심주가 엔진 (usd-opti `docs/engine.js`와 같음, 2001~2006 금리만 추가) |
| `loc.js` | LOC 엔진 (loc-v2 엔진 + 예수금 이자) |
| `blend.js` | 두 계좌 혼합, CAGR·MDD·칼마·마틴 |
| `data/prices.csv` | `date,tqqq,usd,qqq` 일별 종가. TQQQ 2010-02 이전, USD 2007-02 이전은 합성. QQQ는 배당 조정(2025-06 이후 무조정) |
| `scripts/update_prices.py` | 여러 출처(Yahoo·Nasdaq·tqqq-solid·Google·CNBC, 키가 있으면 Alpha Vantage)를 교차 확인해 종가를 이어 붙임. 결과는 `data/meta.json` |
| `.github/workflows/prices.yml` | 미국 장 마감 뒤부터 한국 18시까지 20분마다, 이후 1시간마다 자동 갱신 |

## 기준 결과 (2007-03 ~ 2026-12-18, 수수료 0.07%, 국채 금리 이자)

CAGR 27.8% · MDD −20.9% · 칼마 1.33 · 마틴 8.39 · 손실 난 해 0 / 20.
몬테카를로(블록 10일) 기대치는 CAGR 19%, MDD 중앙값 −32%, 최악 5% −43%입니다.

이전 UPRO/TQQQ 모드 변경 전략은 git 기록에 남아 있습니다. 세금·환전 비용은 반영하지 않았고, 투자 권유가 아닙니다.

## 로컬에서 보기

```
python -m http.server 8000   # http://localhost:8000
```
