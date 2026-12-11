# Ultra CRM（Cloudflare Worker）

後台、LINE 頁面（LIFF）和排程都在這個資料夾。程式是 Hono＋D1（SQLite）＋Nunjucks 模板。

## 怎麼上線

不用在自己電腦打指令，也不用設定權杖：

1. 在新分支改好，開 PR 到 `richmenu-manager`。GitHub 會自動跑測試（Actions 的「測試」）。
2. 測試通過就合併。Cloudflare 收到 `richmenu-manager` 的新 commit 會自己建置並上線（Workers Builds，設定在 Cloudflare 後台 Workers & Pages → ultra-crm → Settings → Builds）。
   - Root directory：`/worker`
   - Build command：`npm run build`
   - Deploy command：`npx wrangler deploy`
   - 其他分支不建置（避免預覽版連到正式資料庫）
3. 建置進度與紀錄在 Cloudflare 的 Deployments 頁，GitHub 的 commit 旁邊也會出現 Cloudflare 的檢查結果。

## 資料庫變更

- 每次改資料表就在 `migrations/` 加一個新的編號檔，例如 `0015_xxx.sql`。已經上線過的檔案不要再改。
- 建置時 `scripts/build-migrations.mjs` 會把這些檔案打包進程式；上線後的第一個請求（或每天的排程）會自動套用還沒跑過的變更，記錄在 D1 的 `d1_migrations` 表，和 `wrangler d1 migrations apply` 用的是同一張表，兩種方式可以混用。
- 套用失敗時那一個檔案會整個退回，網站照常運作，錯誤會寫在 Worker 的記錄裡，一分鐘後再試。
- `*.workers.dev` 網址（例如預覽版）不會套用資料庫變更。

## 金鑰

金鑰和密碼只放在 Cloudflare 後台（Settings → Variables and secrets）或用 `npx wrangler secret put 名稱` 設定，不要寫進程式或 commit（這個 repo 是公開的）。需要哪些金鑰寫在 `wrangler.jsonc` 最後的註解。

## 在自己電腦測試

```bash
cd worker
npm ci
npm test        # 編譯模板、打包資料庫變更，再跑所有測試
npx wrangler dev   # 本機預覽（用本機的 D1）
```
