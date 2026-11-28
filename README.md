# ⛺ Secret Base 秘密基地 — 正式版部署包 (V7.0.1)

這是可直接上線運行的 **Secret Base 秘密基地** 正式版專案，包含：
- **放大版像素小帳篷大廳**：依真實時間切換早（鳥語花香）／中（黃昏營火）／晚（《怪奇物語》顛倒世界與紅眼怪物），並以精準 SVG 物品輪廓點擊睡袋、煤油燈、木箱桌、背包與帳篷布牆。
- **真實帳號與雲端同步後端 (`server.js`)**：Node.js + Express + `bcryptjs` 密碼加密 + JWT 登入驗證 + `Socket.IO` 多人即時房間同步。
- **關閉網頁也能收到的背景推播通知 (`public/sw.js` + `web-push`)**：內建 VAPID 金鑰自動生成與 Service Worker，對方新增提醒、點床休息、記帳或傳訊息皆可推送到手機與電腦。
- **真實語音與視訊鏡頭通話房**：支援 `getUserMedia` 真實麥克風／鏡頭＋即時音量條，並於後端內建 `Socket.IO` WebRTC 自動信令通道。
- **PWA 應用程式安裝 (`public/manifest.json` + `public/icon-tent.svg`)**：內建 16×16 像素發光小帳篷圖標，支援 iOS / Android / 桌面「加到主畫面」。

## 本機啟動（3 步驟）

```bash
npm install
npm start
```

啟動後開啟瀏覽器前往 `http://localhost:3000` 即可使用（本機 `localhost` 瀏覽器即允許麥克風、鏡頭與 Service Worker 推播測試）。

## 免費部署上線（取得 HTTPS，讓手機與好友一起用）

麥克風、視訊鏡頭與關閉分頁後的 Web Push 推播在正式網域上需要 **HTTPS**。建議直接將此資料夾推送到 GitHub，並部署到以下任一平台：
1. **Render / Railway / Zeabur**：選擇 Node.js 專案，Build 指令 `npm install`，Start 指令 `npm start`。
2. Render 請設定 `DATABASE_URL` 為現有 Supabase PostgreSQL 連線字串，並保留既有的 `JWT_SECRET`。正式站請使用 Web Service 的 HTTPS 網址。推播金鑰會保存在 Supabase。既有的 `VAPID_PUBLIC_KEY` 與 `VAPID_PRIVATE_KEY` 如已設定，請保留兩者。
3. 部署完成後，在各裝置登入 HTTPS 網址，從基地的通知面板按「開啟系統通知」或「更新訂閱並測試」。iPhone 請先加入主畫面，再從主畫面開啟並授權。
