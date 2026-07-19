/**
 * Cloudflare Worker — 輕量 serverless 代理
 * ------------------------------------------------
 * 1. /yahoo/chart          代理 Yahoo Finance v8 chart API，加上 CORS header
 * 2. /yahoo/quotesummary   代理 Yahoo Finance v10 quoteSummary API
 * 3. /ai/analyze           伺服器端呼叫 Anthropic API 產生產業判讀/優缺點/亮點簡評
 *                          （API Key 只存在 Worker 的 secret，前端永遠看不到）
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

function corsHeaders(env){
  const origin = env.ALLOWED_ORIGIN || "*";
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
  };
}

function jsonResponse(obj, env, status=200){
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(env) },
  });
}

async function handleYahooChart(url, env){
  const symbol = url.searchParams.get("symbol");
  if(!symbol) return jsonResponse({error:"missing symbol"}, env, 400);
  const range = url.searchParams.get("range") || "1y";
  const interval = url.searchParams.get("interval") || "1d";

  const cacheKey = new Request(`https://cache.internal/chart/${symbol}/${range}/${interval}`);
  const cache = caches.default;
  let cached = await cache.match(cacheKey);
  if(cached) return new Response(cached.body, { headers: { ...Object.fromEntries(cached.headers), ...corsHeaders(env) } });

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
  if(!symbol) return jsonResponse({error:"missing symbol"}, env, 400);
  const modules = url.searchParams.get("modules") || "defaultKeyStatistics,financialData,summaryProfile,price,summaryDetail";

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
  let bundle;
  try{ bundle = await request.json(); }catch(e){ return jsonResponse({error:"invalid json body"}, env, 400); }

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
    const errText = await resp.text();
    return jsonResponse({ error: "anthropic api error", detail: errText }, env, 502);
  }

  const data = await resp.json();
  const textBlock = (data.content || []).find(b => b.type === "text");
  if(!textBlock) return jsonResponse({ error: "no text in anthropic response" }, env, 502);

  let parsed;
  try{
    const cleaned = textBlock.text.trim().replace(/^```json/, "").replace(/^```/, "").replace(/```$/, "").trim();
    parsed = JSON.parse(cleaned);
  }catch(e){
    return jsonResponse({ error: "failed to parse model output", raw: textBlock.text }, env, 502);
  }
  return jsonResponse(parsed, env, 200);
}

export default {
  async fetch(request, env){
    const url = new URL(request.url);

    if(request.method === "OPTIONS"){
      return new Response(null, { headers: corsHeaders(env) });
    }

    try{
      if(url.pathname === "/yahoo/chart") return await handleYahooChart(url, env);
      if(url.pathname === "/yahoo/quotesummary") return await handleYahooQuoteSummary(url, env);
      if(url.pathname === "/ai/analyze" && request.method === "POST") return await handleAiAnalyze(request, env);
      if(url.pathname === "/" || url.pathname === "/health") return jsonResponse({ status: "ok" }, env);
      return jsonResponse({ error: "not found" }, env, 404);
    }catch(e){
      return jsonResponse({ error: "worker exception", detail: String(e) }, env, 500);
    }
  },
};
