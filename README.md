# 個股分析終端（GitHub Actions + GitHub Pages + Cloudflare Worker 混合架構）

台股 / 美股個股分析頁面，三層架構：

1. **已收錄股票（快取層）**：GitHub Actions 排程預先向 Yahoo Finance 抓資料、算技術指標、
   呼叫 Claude API 產生質化分析，寫成靜態 JSON。查這些股票時前端只讀本地檔案，零 API 呼叫、零延遲
2. **清單外任意代碼（即時層，選配）**：部署 `worker/` 資料夾（Cloudflare Worker，免費額度）當
   輕量 serverless 代理，前端透過它即時查 Yahoo Finance（無 CORS 問題）並即時呼叫 Claude API 生成
   AI 分析——Anthropic API Key 只存在 Worker 端，不會出現在前端程式碼
3. **沒部署 Worker 時的備援**：量化數據還是能透過瀏覽器直連 Yahoo Finance（+ 第三方 CORS proxy
   備援）即時查到；但 AI 質化分析無法在純靜態頁面安全生成，會改成提示手動觸發 GitHub Actions

換句話說：**只要花幾分鐘部署 Worker，任意代碼查詢（含 AI 分析）就是真即時體驗；不部署也能用，
只是新股票的 AI 分析要多等一次 Actions 執行。**

## 檔案結構

```
symbols.json              追蹤股票清單（快取層用，可自行增減）
scripts/fetch_stock_data.py   排程腳本：抓資料 + 算指標 + 呼叫 Claude API，寫入 data/
.github/workflows/update-data.yml   排程 (台股/美股收盤後) + 手動觸發（可帶 extra_symbol）
data/manifest.json         已收錄股票索引
data/{SYMBOL}.json         各股完整分析結果
index.html                 前端頁面：查已收錄股票讀本地 JSON；查清單外代碼視 WORKER_URL 是否設定
                            走 Worker 即時查詢，或退回直連 Yahoo + 手動觸發 Actions
worker/                    Cloudflare Worker（CORS 代理 + AI 分析代理），選配但強烈建議部署
  src/index.js
  wrangler.toml
  README.md                 Worker 專屬部署步驟
```

## 部署步驟

### A. 快取層（GitHub Actions + Pages，必要）

1. 建立一個新的 GitHub repo（例如 `stock-analysis-terminal`），把這個資料夾的內容全部推上去
2. 到 repo 的 **Settings → Secrets and variables → Actions**，新增一組 secret：
   - `ANTHROPIC_API_KEY`：你的 Anthropic API Key（用來產生產業判讀 / 優缺點 / 亮點簡評，若不設定則這幾個欄位會顯示「資料不足」，其餘量化資料仍正常）
3. 到 **Settings → Pages**，Source 選擇 `Deploy from a branch`，Branch 選 `main` / `(root)`
4. **修改 `index.html` 裡的 `REPO_URL` 常數**，改成你自己的 repo 網址
   （例如 `https://github.com/MaxTrader0207/stock-analysis-terminal`）
5. 到 **Actions** 頁籤，手動執行一次 `Update Stock Data` workflow（`Run workflow`），
   等它跑完（約 1-3 分鐘，視追蹤股票數量而定）並自動 commit `data/` 資料夾
6. GitHub Pages 部署完成後，即可用 `https://<你的帳號>.github.io/<repo名稱>/` 開啟頁面

### B. 即時層（Cloudflare Worker，選配但建議）

1. 依照 `worker/README.md` 的步驟部署 Worker（`wrangler login` → `wrangler secret put ANTHROPIC_API_KEY` → `wrangler deploy`）
2. 部署完成會拿到一個 `https://xxx.workers.dev` 網址
3. **把這個網址填進 `index.html` 的 `WORKER_URL` 常數**，重新 push
4. 之後查任意清單外的代碼，量化數據跟 AI 分析都會即時生成，不必再手動觸發 Actions
   （不過該股票不會自動寫回 `symbols.json`，如果想讓它變成「已收錄」永久快取，
   還是可以額外去 Actions 手動觸發一次）

## 新增追蹤股票的方式

- **有部署 Worker**：直接在頁面上查任意代碼，量化數據與 AI 分析都即時生成，不需要額外動作
- **沒部署 Worker**：查任意代碼時量化數據即時顯示，AI 分析卡片會出現「開啟 Actions 頁面」按鈕，
  點進去手動執行 workflow 並在 `extra_symbol` 欄位輸入代碼即可，執行後自動加進 `symbols.json`
  並產生完整資料檔，之後每次查詢都秒出
- **直接編輯設定檔**：手動編輯 `symbols.json` 加入代碼（台股格式如 `2454.TW`，美股直接
  `AAPL`），push 後下次排程或手動觸發都會抓這檔

## 排程時間

- 台股收盤後：台灣時間 14:30（`cron: '30 6 * * 1-5'`，UTC）
- 美股收盤後：台灣時間隔日 05:30（`cron: '30 21 * * 1-5'`，UTC）

可依需求在 `.github/workflows/update-data.yml` 調整 cron 時間。

## 已知限制

- Yahoo Finance 未提供台股三大法人買賣超、融資融券等籌碼面數據，`籌碼面` 卡片改以近5日/20日均量變化作為短線動能的替代參考指標
- 台股基本面（本益比、EPS、ROE 等）取決於 Yahoo `quoteSummary` 端點是否回應完整，偶爾會有欄位缺漏，頁面會標示「資料不足」而非顯示錯誤數字
- 產業判讀、優缺點、亮點簡評由 Claude API 依據當下量化數據生成，屬於輔助參考，非投資建議
