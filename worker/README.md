# stock-terminal-proxy（Cloudflare Worker）

輕量 serverless 代理，讓 GitHub Pages 上的靜態前端可以：

1. 免 CORS 問題直接查 Yahoo Finance 任意股票代碼
2. 安全地在伺服器端呼叫 Anthropic API 產生 AI 質化分析（Key 不會出現在前端）

免費額度足夠個人使用（Cloudflare Workers Free：每日 100,000 次請求）。

## 部署步驟

1. 安裝 wrangler（Cloudflare 官方 CLI）：
   ```bash
   npm install -g wrangler
   ```

2. 登入 Cloudflare 帳號（沒有的話免費註冊一個即可）：
   ```bash
   wrangler login
   ```

3. 進入這個資料夾，設定 Anthropic API Key（會加密存在 Cloudflare，不會出現在程式碼裡）：
   ```bash
   cd worker
   wrangler secret put ANTHROPIC_API_KEY
   # 貼上你的 key 後按 Enter
   ```

4. 設定存取密碼（必要；沒設定時 `/ai/analyze` 一律拒絕）：
   ```bash
   wrangler secret put APP_KEY
   # 自訂一組至少 20 字元的密碼；網頁第一次用 AI 分析時會問你，之後存在該裝置的瀏覽器
   ```
   `wrangler.toml` 的 `ALLOWED_ORIGIN` 已限定為 GitHub Pages 網址，其他網站無法呼叫；
   換網域時改這個值（可用逗號分隔多個，不接受 `"*"`）

5. 部署：
   ```bash
   wrangler deploy
   ```
   完成後會得到一個網址，格式類似：
   ```
   https://stock-terminal-proxy.<你的cloudflare帳號>.workers.dev
   ```

6. 把這個網址填進主專案 `index.html` 裡的 `WORKER_URL` 常數，重新 push 到 GitHub Pages

## 測試

部署後可以直接用瀏覽器打開確認：
```
https://stock-terminal-proxy.<帳號>.workers.dev/health
```
應該會回傳 `{"status":"ok"}`。

再測試報價代理：
```
https://stock-terminal-proxy.<帳號>.workers.dev/yahoo/chart?symbol=2330.TW&range=1mo&interval=1d
```

## 費用

- Cloudflare Workers：免費額度每日 10 萬次請求，個人使用完全夠
- Anthropic API：依實際呼叫量計費（每次查詢清單外新股票才會呼叫一次 `/ai/analyze`），
  可在 Anthropic Console 設定用量上限避免超支
