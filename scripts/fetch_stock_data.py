"""
fetch_stock_data.py
--------------------
在 GitHub Actions（伺服器端）執行，向 Yahoo Finance 取得報價 / 基本面 / 歷史K線，
在本地計算技術指標與支撐壓力，再呼叫 Anthropic API 產生產業判讀、優缺點與亮點簡評，
最後把結果寫成靜態 JSON 檔（data/{symbol}.json + data/manifest.json）給 GitHub Pages 前端讀取。

伺服器端呼叫 Yahoo Finance 沒有瀏覽器 CORS 限制，這是本架構相較於「前端直接 fetch」
更穩定的原因。
"""

import json
import os
import sys
import time
from datetime import datetime, timezone, timedelta

import requests

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SYMBOLS_FILE = os.path.join(ROOT, "symbols.json")
DATA_DIR = os.path.join(ROOT, "data")

YAHOO_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
                  "(KHTML, like Gecko) Chrome/124.0 Safari/537.36",
    "Accept": "application/json",
}

ANTHROPIC_API_KEY = os.environ.get("ANTHROPIC_API_KEY", "")
ANTHROPIC_MODEL = "claude-sonnet-5"
ANTHROPIC_URL = "https://api.anthropic.com/v1/messages"

TAIPEI_TZ = timezone(timedelta(hours=8))


def log(msg):
    print(f"[fetch_stock_data] {msg}", flush=True)


def load_symbols():
    with open(SYMBOLS_FILE, "r", encoding="utf-8") as f:
        return json.load(f)


def save_symbols(symbols):
    with open(SYMBOLS_FILE, "w", encoding="utf-8") as f:
        json.dump(symbols, f, ensure_ascii=False, indent=2)


def fetch_chart(symbol, range_="1y", interval="1d"):
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}"
    params = {"range": range_, "interval": interval, "includePrePost": "false"}
    r = requests.get(url, params=params, headers=YAHOO_HEADERS, timeout=15)
    r.raise_for_status()
    data = r.json()
    result = (data.get("chart") or {}).get("result") or []
    if not result:
        return None
    result = result[0]
    if not result.get("meta") or result["meta"].get("regularMarketPrice") is None:
        return None
    return result


def fetch_quote_summary(symbol):
    try:
        url = f"https://query1.finance.yahoo.com/v10/finance/quoteSummary/{symbol}"
        params = {
            "modules": "defaultKeyStatistics,financialData,summaryProfile,price,summaryDetail"
        }
        r = requests.get(url, params=params, headers=YAHOO_HEADERS, timeout=15)
        if r.status_code != 200:
            return None
        data = r.json()
        result = (data.get("quoteSummary") or {}).get("result") or []
        return result[0] if result else None
    except Exception as e:
        log(f"quoteSummary failed for {symbol}: {e}")
        return None


def resolve_symbol(raw):
    """Try raw as-is, then .TW / .TWO for bare Taiwan numeric codes."""
    raw = raw.strip().upper()
    candidates = [raw]
    if raw.replace(".", "").isdigit() or (raw[:-1].isdigit() and raw[-1].isalpha()):
        candidates = [raw + ".TW", raw + ".TWO"]
    for c in candidates:
        try:
            chart = fetch_chart(c)
            if chart:
                return c, chart
        except Exception as e:
            log(f"chart fetch failed for {c}: {e}")
    return None, None


# ---------- technical calculations ----------

def sma(values, period):
    if len(values) < period:
        return None
    window = values[-period:]
    return sum(window) / period


def ema_series(values, period):
    if len(values) < period:
        return []
    k = 2 / (period + 1)
    out = [sum(values[:period]) / period]
    for v in values[period:]:
        out.append(v * k + out[-1] * (1 - k))
    return out


def rsi(closes, period=14):
    if len(closes) < period + 1:
        return None
    window = closes[-(period + 1):]
    gains = losses = 0.0
    for i in range(1, len(window)):
        diff = window[i] - window[i - 1]
        if diff >= 0:
            gains += diff
        else:
            losses -= diff
    avg_gain, avg_loss = gains / period, losses / period
    if avg_loss == 0:
        return 100.0
    rs = avg_gain / avg_loss
    return 100 - (100 / (1 + rs))


def macd(closes):
    if len(closes) < 35:
        return None
    ema_fast = ema_series(closes, 12)
    ema_slow = ema_series(closes, 26)
    offset = len(ema_fast) - len(ema_slow)
    macd_line = [ema_fast[i + offset] - v for i, v in enumerate(ema_slow)]
    signal_arr = ema_series(macd_line, 9)
    hist = [macd_line[len(macd_line) - len(signal_arr) + i] - v for i, v in enumerate(signal_arr)]
    return {
        "macd": macd_line[-1],
        "signal": signal_arr[-1],
        "hist": hist[-1],
        "prev_hist": hist[-2] if len(hist) > 1 else None,
    }


def pivot_levels(last_high, last_low, last_close):
    pivot = (last_high + last_low + last_close) / 3
    r1 = 2 * pivot - last_low
    s1 = 2 * pivot - last_high
    r2 = pivot + (last_high - last_low)
    s2 = pivot - (last_high - last_low)
    return {"pivot": pivot, "r1": r1, "s1": s1, "r2": r2, "s2": s2}


def g(d, key):
    if not d:
        return None
    v = d.get(key)
    if isinstance(v, dict):
        return v.get("raw")
    return v


def macd_trend_label(macd_res):
    if not macd_res or macd_res["hist"] is None or macd_res["prev_hist"] is None:
        return "--"
    h, ph = macd_res["hist"], macd_res["prev_hist"]
    if ph < 0 <= h:
        return "柱狀翻紅，黃金交叉"
    if ph > 0 >= h:
        return "柱狀翻綠，死亡交叉"
    return "多方動能持續" if h > 0 else "空方動能持續"


def call_claude_for_qualitative(bundle):
    if not ANTHROPIC_API_KEY:
        log("ANTHROPIC_API_KEY not set, skipping qualitative analysis")
        return None

    system_prompt = """你是專業的股市研究助理，熟悉台股與美股上市公司。使用者會提供一檔股票的量化數據(JSON)，你需要據此輸出質化分析。
規則：
1. 只能根據提供的數據與你對該公司/產業的既有知識做合理判斷，不可捏造未提供的具體財報數字。
2. 若 fundamentalDataAvailable 為 false，代表基本面細節數據取得受限，優缺點分析請更依賴技術面/產業面觀察，並可提及此限制。
3. 產業分類請用繁體中文，盡量具體（例如「半導體晶圓代工」而非泛稱「科技業」）。
4. 只能輸出純 JSON，不要任何前言、註解或 markdown code fence。
5. JSON 格式：
{
  "sector": "產業大類(中文)",
  "industry": "細分產業(中文)",
  "pros": ["優點1","優點2","優點3"],
  "cons": ["缺點1","缺點2","缺點3"],
  "highlight": "100字以內的亮點簡評(中文，需精煉有洞見)"
}
pros/cons 各 2-4 項，每項不超過28個字。"""

    try:
        resp = requests.post(
            ANTHROPIC_URL,
            headers={
                "x-api-key": ANTHROPIC_API_KEY,
                "anthropic-version": "2023-06-01",
                "content-type": "application/json",
            },
            json={
                "model": ANTHROPIC_MODEL,
                "max_tokens": 1000,
                "system": system_prompt,
                "messages": [{"role": "user", "content": json.dumps(bundle, ensure_ascii=False)}],
            },
            timeout=60,
        )
        resp.raise_for_status()
        data = resp.json()
        text_block = next((b for b in data.get("content", []) if b.get("type") == "text"), None)
        if not text_block:
            return None
        t = text_block["text"].strip()
        t = t.replace("```json", "").replace("```", "").strip()
        return json.loads(t)
    except Exception as e:
        log(f"Claude API call failed: {e}")
        return None


def build_record(symbol_used, chart, qs):
    meta = chart["meta"]
    quote = chart["indicators"]["quote"][0]
    closes_raw = quote.get("close") or []
    highs_raw = quote.get("high") or []
    lows_raw = quote.get("low") or []
    vols_raw = quote.get("volume") or []

    closes, highs, lows, vols = [], [], [], []
    for c, h, l, v in zip(closes_raw, highs_raw, lows_raw, vols_raw):
        if c is not None and h is not None and l is not None:
            closes.append(c)
            highs.append(h)
            lows.append(l)
            vols.append(v or 0)

    if len(closes) < 10:
        return None

    last_close = meta.get("regularMarketPrice", closes[-1])
    prev_close = meta.get("previousClose") or meta.get("chartPreviousClose") or closes[-2]
    change = last_close - prev_close
    change_pct = (change / prev_close * 100) if prev_close else 0
    currency = meta.get("currency", "")
    day_high = meta.get("regularMarketDayHigh", highs[-1])
    day_low = meta.get("regularMarketDayLow", lows[-1])
    volume = meta.get("regularMarketVolume", vols[-1])
    w52h = meta.get("fiftyTwoWeekHigh", max(highs))
    w52l = meta.get("fiftyTwoWeekLow", min(lows))

    price_mod = (qs or {}).get("price") or {}
    summary_detail = (qs or {}).get("summaryDetail") or {}
    key_stats = (qs or {}).get("defaultKeyStatistics") or {}
    fin_data = (qs or {}).get("financialData") or {}
    profile = (qs or {}).get("summaryProfile") or {}

    long_name = price_mod.get("longName") or price_mod.get("shortName") or meta.get("longName") or symbol_used
    exch = meta.get("fullExchangeName") or meta.get("exchangeName") or ""

    market_cap = g(price_mod, "marketCap") or g(summary_detail, "marketCap")
    pe_ttm = g(summary_detail, "trailingPE")
    pe_fwd = g(summary_detail, "forwardPE") or g(key_stats, "forwardPE")
    eps = g(key_stats, "trailingEps")
    pb = g(key_stats, "priceToBook")
    div_yield = g(summary_detail, "dividendYield")
    roe = g(fin_data, "returnOnEquity")
    target_mean = g(fin_data, "targetMeanPrice")
    sector_y = profile.get("sector")
    industry_y = profile.get("industry")

    ma5, ma20, ma60 = sma(closes, 5), sma(closes, 20), sma(closes, 60)
    rsi14 = rsi(closes, 14)
    macd_res = macd(closes)
    macd_trend = macd_trend_label(macd_res)

    avg_vol5 = sum(vols[-5:]) / 5 if len(vols) >= 5 else None
    avg_vol20 = sum(vols[-20:]) / 20 if len(vols) >= 20 else None
    volume_trend = "--"
    if avg_vol5 and avg_vol20:
        volume_trend = "近5日均量放大，短線動能增溫" if avg_vol5 > avg_vol20 else "近5日均量縮減，短線動能轉弱"

    support20 = min(lows[-20:])
    resistance20 = max(highs[-20:])
    support60 = min(lows[-60:])
    resistance60 = max(highs[-60:])
    piv = pivot_levels(highs[-1], lows[-1], closes[-1])

    fundamental_available = qs is not None

    bundle = {
        "symbol": symbol_used, "name": long_name, "exchange": exch, "currency": currency,
        "price": last_close, "changePct": round(change_pct, 2),
        "marketCap": market_cap, "peTTM": pe_ttm, "peFwd": pe_fwd, "eps": eps, "pb": pb,
        "divYieldPct": round(div_yield * 100, 2) if div_yield else None,
        "roePct": round(roe * 100, 2) if roe else None,
        "sectorFromYahoo": sector_y, "industryFromYahoo": industry_y,
        "ma5": ma5, "ma20": ma20, "ma60": ma60,
        "rsi14": round(rsi14, 1) if rsi14 is not None else None,
        "macdTrend": macd_trend,
        "support20": support20, "resistance20": resistance20,
        "support60": support60, "resistance60": resistance60,
        "volumeTrend": volume_trend,
        "fundamentalDataAvailable": fundamental_available,
    }

    log(f"calling Claude for qualitative analysis: {symbol_used}")
    qualitative = call_claude_for_qualitative(bundle)

    record = {
        "symbol": symbol_used,
        "name": long_name,
        "exchange": exch,
        "currency": currency,
        "updatedAt": datetime.now(TAIPEI_TZ).isoformat(),
        "quote": {
            "price": last_close, "prevClose": prev_close, "change": change,
            "changePct": round(change_pct, 2), "dayHigh": day_high, "dayLow": day_low,
            "volume": volume, "week52High": w52h, "week52Low": w52l,
        },
        "fundamental": {
            "available": fundamental_available,
            "marketCap": market_cap, "peTTM": pe_ttm, "peFwd": pe_fwd, "eps": eps, "pb": pb,
            "divYieldPct": bundle["divYieldPct"], "roePct": bundle["roePct"],
            "targetMeanPrice": target_mean,
        },
        "technical": {
            "ma5": ma5, "ma20": ma20, "ma60": ma60, "rsi14": bundle["rsi14"],
            "macdTrend": macd_trend,
            "sparkline": closes[-90:],
        },
        "levels": {
            "support20": support20, "resistance20": resistance20,
            "support60": support60, "resistance60": resistance60,
            "pivot": piv,
        },
        "flow": {
            "avgVol5": avg_vol5, "avgVol20": avg_vol20, "trend": volume_trend,
        },
        "qualitative": qualitative or {
            "sector": sector_y or "資料不足", "industry": industry_y or "資料不足",
            "pros": [], "cons": [], "highlight": "AI 分析暫時無法生成，請於下次排程更新後查看。",
        },
    }
    return record


def main():
    os.makedirs(DATA_DIR, exist_ok=True)
    symbols = load_symbols()

    extra = os.environ.get("EXTRA_SYMBOL", "").strip().upper()
    if extra and extra not in symbols:
        symbols.append(extra)
        save_symbols(symbols)
        log(f"added new symbol to watchlist: {extra}")

    manifest = []
    for raw in symbols:
        log(f"processing {raw}")
        symbol_used, chart = resolve_symbol(raw)
        if not chart:
            log(f"!! failed to fetch chart for {raw}, skipping")
            continue
        qs = fetch_quote_summary(symbol_used)
        record = build_record(symbol_used, chart, qs)
        if not record:
            log(f"!! insufficient history for {raw}, skipping")
            continue

        safe_name = symbol_used.replace(".", "_")
        out_path = os.path.join(DATA_DIR, f"{safe_name}.json")
        with open(out_path, "w", encoding="utf-8") as f:
            json.dump(record, f, ensure_ascii=False, indent=2)
        log(f"wrote {out_path}")

        manifest.append({
            "symbol": symbol_used,
            "file": f"data/{safe_name}.json",
            "name": record["name"],
            "price": record["quote"]["price"],
            "changePct": record["quote"]["changePct"],
            "updatedAt": record["updatedAt"],
        })
        time.sleep(1)  # be polite to Yahoo + Anthropic APIs

    manifest_path = os.path.join(DATA_DIR, "manifest.json")
    with open(manifest_path, "w", encoding="utf-8") as f:
        json.dump({
            "generatedAt": datetime.now(TAIPEI_TZ).isoformat(),
            "items": manifest,
        }, f, ensure_ascii=False, indent=2)
    log(f"wrote manifest with {len(manifest)} symbols")


if __name__ == "__main__":
    sys.exit(main())
