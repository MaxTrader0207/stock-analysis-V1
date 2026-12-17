/**
 * Cloudflare Worker — 輕量 serverless 代理
 * ------------------------------------------------
 * 1. /yahoo/chart          代理 Yahoo Finance v8 chart API，加上 CORS header
 * 2. /yahoo/quotesummary   代理 Yahoo Finance v10 quoteSummary API
 * 3. /ai/analyze           伺服器端呼叫 Anthropic API 產生產業判讀/優缺點/亮點簡評
 *                          （API Key 只存在 Worker 的 secret，前端永遠看不到）
 *
 * 防護：
 *   - 來源限制：只接受 ALLOWED_ORIGIN 名單內的網頁來源（預設 https://maxtrader0207.github.io）
 *   - /ai/analyze 必須帶 X-App-Key，且等於 Secret APP_KEY（至少 20 字元）；沒設定就一律拒絕
 *   - /ai/analyze 每個 IP 每分鐘、全體每日各有次數上限；Yahoo 代理只接受白名單內的參數
 *
 * 部署後把網址填進 index.html 的 WORKER_URL 常數即可讓「任意代碼即時查」
 * 連同 AI 分析都變成真正的即時體驗，不再需要 allorigins.win 之類第三方 CORS proxy，
 * 也不需要等 GitHub Actions 跑完才有 AI 分析。
 */

const YAHOO_HEADERS = {
  "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36",
  "Accept": "application/json",
};

const ANTHROPIC_MODEL = "claude-sonnet-5";

const SYSTEM_PROMPT = `你是專業的股市研究助理，熟悉台股與美股上市公司。使用者會提供一檔股票的量化數據(JSON)，你需要據此輸出質化分析。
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
pros/cons 各 2-4 項，每項不超過28個字。`;

const DEFAULT_ORIGINS = "https://maxtrader0207.github.io";
const KEY_MIN = 20;            // 存取密碼最短長度，太短視同未設定
const MAX_BODY_BYTES = 20000;  // /ai/analyze 請求本文上限
const SYMBOL_RE = /^[A-Za-z0-9.^=\-]{1,15}$/;
const RANGES = ["1d","5d","1mo","3mo","6mo","1y","2y","5y","10y","ytd","max"];
const INTERVALS = ["1d","1wk","1mo"];
const MODULES = ["defaultKeyStatistics","financialData","summaryProfile","price","summaryDetail"];
const perIp = new Map();       // 每個 IP 的近期 AI 請求時間（同一個執行個體內有效）

// 來源限制：ALLOWED_ORIGIN 可填一個或多個（逗號分隔）。"*" 不再接受，會退回預設值
function allowedOrigins(env){
  const list = (env.ALLOWED_ORIGIN || "").split(",").map(s => s.trim()).filter(s => s && s !== "*");
  return list.length ? list : [DEFAULT_ORIGINS];
}
function pickOrigin(request, env){
  const o = request.headers.get("Origin");
  return o && allowedOrigins(env).includes(o) ? o : null;
}

function corsHeaders(env){
  const h = {
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-App-Key",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
    "X-Content-Type-Options": "nosniff",
  };
  if(env.__origin) h["Access-Control-Allow-Origin"] = env.__origin;
  return h;
}

function jsonResponse(obj, env, status=200){
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(env) },
  });
}

// 兩邊先各自雜湊再比對，比對時間不會洩漏密碼內容或長度
async function sameKey(given, expected){
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(given)),
    crypto.subtle.digest("SHA-256", enc.encode(expected)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for(let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function overPerMinute(ip, max){
  const now = Date.now();
  const recent = (perIp.get(ip) || []).filter(t => now - t < 60000);
  if(recent.length >= max){ perIp.set(ip, recent); return true; }
  recent.push(now); perIp.set(ip, recent);
  if(perIp.size > 5000) perIp.clear();
  return false;
}

// 以 Cache API 記每日 AI 次數（每個機房各自計數，屬於盡力而為的上限）
async function overDaily(max){
  const day = new Date().toISOString().slice(0, 10);
  const key = new Request(`https://counter.internal/ai/${day}`);
  const hit = await caches.default.match(key);
  const n = hit ? parseInt(await hit.text(), 10) || 0 : 0;
  if(n >= max) return true;
  await caches.default.put(key, new Response(String(n + 1), { headers: { "Cache-Control": "max-age=86400" } }));
  return false;
}

async function handleYahooChart(url, env){
  const symbol = url.searchParams.get("symbol");
  if(!symbol || !SYMBOL_RE.test(symbol)) return jsonResponse({error:"invalid symbol"}, env, 400);
  const range = url.searchParams.get("range") || "1y";
  const interval = url.searchParams.get("interval") || "1d";
  if(!RANGES.includes(range) || !INTERVALS.includes(interval)) return jsonResponse({error:"invalid range or interval"}, env, 400);

  const cacheKey = new Request(`https://cache.internal/chart/${symbol}/${range}/${interval}`);
  const cache = caches.default;
  let cached = await cache.match(cacheKey);
  if(cached){
    // 快取裡存的是當時請求者的 CORS 標頭，這裡一律換成本次通過檢查的來源
    const h = new Headers(cached.headers);
    h.delete("Access-Control-Allow-Origin");
    for(const [k, v] of Object.entries(corsHeaders(env))) h.set(k, v);
    return new Response(cached.body, { headers: h });
  }

  const yUrl = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${range}&interval=${interval}&includePrePost=false`;
  const r = await fetch(yUrl, { headers: YAHOO_HEADERS });
  const body = await r.text();
  const resp = new Response(body, {
    status: r.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=30", ...corsHeaders(env) },
  });
  if(r.ok) await cache.put(cacheKey, resp.clone());
  return resp;
}

async function handleYahooQuoteSummary(url, env){
  const symbol = url.searchParams.get("symbol");
  if(!symbol || !SYMBOL_RE.test(symbol)) return jsonResponse({error:"invalid symbol"}, env, 400);
  const modules = url.searchParams.get("modules") || MODULES.join(",");
  if(!modules.split(",").every(m => MODULES.includes(m))) return jsonResponse({error:"invalid modules"}, env, 400);

  const yUrl = `https://query1.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(symbol)}?modules=${encodeURIComponent(modules)}`;
  const r = await fetch(yUrl, { headers: YAHOO_HEADERS });
  const body = await r.text();
  return new Response(body, {
    status: r.status,
    headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60", ...corsHeaders(env) },
  });
}

async function handleAiAnalyze(request, env){
  if(!env.ANTHROPIC_API_KEY){
    return jsonResponse({ error: "ANTHROPIC_API_KEY not configured on worker" }, env, 500);
  }
  // 存取密碼：沒設定 APP_KEY 就一律拒絕，避免 Anthropic 額度被任何人呼叫
  if(!env.APP_KEY || env.APP_KEY.length < KEY_MIN){
    return jsonResponse({ error: "APP_KEY not configured on worker (min 20 chars)" }, env, 503);
  }
  if(!(await sameKey(request.headers.get("X-App-Key") || "", env.APP_KEY))){
    return jsonResponse({ error: "invalid app key" }, env, 401);
  }
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  if(overPerMinute(ip, parseInt(env.PER_MIN_MAX, 10) || 5)) return jsonResponse({ error: "too many requests" }, env, 429);
  if(await overDaily(parseInt(env.DAILY_MAX, 10) || 100)) return jsonResponse({ error: "daily limit reached" }, env, 429);

  const raw = await request.text();
  if(raw.length > MAX_BODY_BYTES) return jsonResponse({ error: "body too large" }, env, 413);
  let bundle;
  try{ bundle = JSON.parse(raw); }catch(e){ return jsonResponse({error:"invalid json body"}, env, 400); }
  if(!bundle || typeof bundle !== "object" || Array.isArray(bundle)) return jsonResponse({error:"invalid json body"}, env, 400);

  const resp = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "x-api-key": env.ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      model: ANTHROPIC_MODEL,
      max_tokens: 1000,
      system: SYSTEM_PROMPT,
      messages: [{ role: "user", content: JSON.stringify(bundle) }],
    }),
  });

  if(!resp.ok){
    console.error(`anthropic ${resp.status}: ${(await resp.text()).slice(0, 500)}`);
    return jsonResponse({ error: "anthropic api error", status: resp.status }, env, 502);
  }

  const data = await resp.json();
  const textBlock = (data.content || []).find(b => b.type === "text");
  if(!textBlock) return jsonResponse({ error: "no text in anthropic response" }, env, 502);

  let parsed;
  try{
    const cleaned = textBlock.text.trim().replace(/^```json/, "").replace(/^```/, "").replace(/```$/, "").trim();
    parsed = JSON.parse(cleaned);
  }catch(e){
    return jsonResponse({ error: "failed to parse model output" }, env, 502);
  }
  return jsonResponse(parsed, env, 200);
}

export default {
  async fetch(request, env){
    const url = new URL(request.url);
    // 每個請求各自帶著通過檢查的來源；不改動共用的 env
    env = { ...env, __origin: pickOrigin(request, env) };

    // 健康檢查不需要來源，方便用瀏覽器直接打開確認
    if(request.method === "GET" && (url.pathname === "/" || url.pathname === "/health")){
      return jsonResponse({ status: "ok" }, env);
    }
    // 其餘路徑：來源不在名單內就拒絕（也不回 CORS 標頭，瀏覽器會擋下）
    if(!env.__origin) return jsonResponse({ error: "origin not allowed" }, env, 403);

    if(request.method === "OPTIONS"){
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }

    try{
      if(url.pathname === "/yahoo/chart" && request.method === "GET") return await handleYahooChart(url, env);
      if(url.pathname === "/yahoo/quotesummary" && request.method === "GET") return await handleYahooQuoteSummary(url, env);
      if(url.pathname === "/ai/analyze" && request.method === "POST") return await handleAiAnalyze(request, env);
      return jsonResponse({ error: "not found" }, env, 404);
    }catch(e){
      console.error(`worker exception: ${e && e.message}`);
      return jsonResponse({ error: "worker exception" }, env, 500);
    }
  },
};
