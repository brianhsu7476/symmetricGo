# 對稱棋伺服器

`server.js` 同時提供網頁（`index.html`、`history.html`、`logic.js`、`ai.js`、`model.js`、`config.js`）、保存對局紀錄、帳號與積分、連線對戰的 API。
不需要安裝任何套件，只要 Node.js 18 以上，也不需要 root 權限。預設 port 為 **7007**。

## 快速啟動

```bash
git clone <你的 repo> ~/symmetricGo
cd ~/symmetricGo
node server/server.js
# 朋友打開 http://<server 的位址>:7007/
```

第一次啟動時會自動產生管理密碼，存在 `data/admin_token`，只有你讀得到。

| 環境變數 | 預設 | 說明 |
|---|---|---|
| `PORT` | `7007` | 監聽的 port |
| `HOST` | `0.0.0.0` | 監聽位址（`0.0.0.0` = 外部可以連；放在 nginx 後面時用 `127.0.0.1`） |
| `DATA_DIR` | `<專案>/data` | 對局紀錄存放處 |
| `ADMIN_TOKEN` | 讀 `data/admin_token` | 管理 API 的密碼 |
| `TRUST_PROXY` | （空） | 放在 nginx 或通道後面時設 `1`，限流才會用到真正的來源 IP |
| `ALLOWED_ORIGINS` | `https://brianhsu7476.github.io` | 允許跨網域上傳紀錄的網頁來源（逗號分隔） |

如果 7007 已被主機上其他人佔用，伺服器會直接提示錯誤並結束，可以改用 `PORT=7008 node server/server.js`。

## 搭配 GitHub Pages：沒有 root、學校防火牆擋住 port 也能用

架構：

- 玩家一律打開 GitHub Pages 的網址（`https://brianhsu7476.github.io/symmetricGo/`）。
- 遊戲本身完全在瀏覽器裡執行。
- 每下一手，網頁就把紀錄上傳到你的 server。
- server 當機時遊戲照常可以玩，紀錄暫存在玩家的瀏覽器，等 server 恢復後自動補傳。

GitHub Pages 是 HTTPS 網頁，瀏覽器不允許它連到 `http://` 的網址，所以 server 必須有 HTTPS 網址。
沒有 root 的情況下，用 **Tailscale Funnel** 取得：

- 它在你的帳號下執行，主動往外連到 Tailscale，再把外部的 HTTPS 請求轉送到本機的 7007。
- 不需要開防火牆，也不需要 root。
- 網址固定，免費。

> 在學校主機上對外提供服務前，請先確認不違反學校的使用規範。

### 1. 安裝並啟動 Tailscale（userspace 模式）

到 <https://pkgs.tailscale.com/stable/#static> 找到最新的 `amd64` 版本號，然後執行：

```bash
cd ~
curl -fsSLO https://pkgs.tailscale.com/stable/tailscale_<版本號>_amd64.tgz
tar xzf tailscale_*_amd64.tgz && mv tailscale_*_amd64 tailscale && rm tailscale_*_amd64.tgz
mkdir -p ~/.tailscale

# 常駐執行 tailscaled（systemd 使用者服務；也可以改在 tmux 裡執行下面 ExecStart 那行指令）
mkdir -p ~/.config/systemd/user
cp ~/symmetricGo/server/tailscaled.service ~/.config/systemd/user/
systemctl --user daemon-reload && systemctl --user enable --now tailscaled

alias ts="$HOME/tailscale/tailscale --socket=$HOME/.tailscale/tailscaled.sock"
ts up            # 打開它印出的網址，用 Google / GitHub 帳號登入
```

### 2. 啟動對稱棋伺服器，只聽本機

在 `~/.config/systemd/user/symgo.service` 的 `[Service]` 區塊加上兩行：

```
Environment=HOST=127.0.0.1
Environment=TRUST_PROXY=1
```

然後執行 `systemctl --user daemon-reload && systemctl --user restart symgo`。
如果改用 tmux，就執行 `HOST=127.0.0.1 TRUST_PROXY=1 node server/server.js`。

### 3. 用 Funnel 公開

```bash
ts funnel --bg 7007     # 第一次執行時，會給你一個網址去開啟 HTTPS 憑證和 Funnel 功能，照著開啟後再執行一次
ts funnel status        # 會顯示公開網址，例如 https://<機器名>.<你的 tailnet>.ts.net
curl https://<上面的網址>/api/health     # 應該回傳 {"ok":true}
```

`--bg` 會讓 Funnel 設定保留在 tailscaled 裡，tailscaled 重啟後也會自動恢復。

### 4. 讓 GitHub Pages 的網頁把紀錄送到這個網址

1. 修改 repo 裡的 `config.js`：

   ```js
   window.SYMGO_API = 'https://<機器名>.<你的 tailnet>.ts.net/';
   ```

2. commit 並 push 到 GitHub。
3. 在 repo 的 **Settings → Pages** 設定 Source 為 `main` 分支、`/ (root)` 資料夾。

伺服器預設只接受來自 `https://brianhsu7476.github.io` 的跨網域上傳。
如果 GitHub Pages 換了網域，就用 `ALLOWED_ORIGINS=https://新網域` 啟動伺服器。

完成後，Funnel 網址本身也能直接玩，紀錄會存到同一個地方。

### 替代方案：Cloudflare Tunnel

`cloudflared` 也不需要 root。但如果要有固定網址，需要一個交給 Cloudflare 管理的網域，每年大約 10 美元。
免費的 quick tunnel（`trycloudflare.com`）每次重啟網址都會變，不適合寫在 `config.js` 裡。

## 在多人共用的主機上

- `data/` 資料夾權限是 700、檔案是 600，其他使用者讀不到對局紀錄和管理密碼。
  伺服器啟動時會自動設定，不用手動處理。
- 程式碼本身（`index.html`、`model.js` 等）本來就會公開給所有連線的人，所以其他使用者讀得到也沒關係。
- 管理密碼不要寫在指令列或 shell history 裡。用自動產生的 `data/admin_token` 最安全。
- 防火牆要開放 7007 port，朋友才連得進來。這通常要請主機管理員處理。
  可以在另一台電腦用 `curl http://<server 的位址>:7007/api/health` 測試。

## 讓伺服器常駐

### 方法一：systemd 使用者服務（推薦，不需要 root）

```bash
mkdir -p ~/.config/systemd/user
cp ~/symmetricGo/server/symgo.service ~/.config/systemd/user/
# 必要時修改裡面的專案路徑和 node 路徑（`which node`）
systemctl --user daemon-reload
systemctl --user enable --now symgo
systemctl --user status symgo
journalctl --user -u symgo -f        # 看 log
```

登出後仍要繼續執行，需要啟用 lingering：`loginctl enable-linger $USER`。
如果顯示沒有權限，請主機管理員幫你執行 `sudo loginctl enable-linger <你的帳號>`。

### 方法二：tmux / screen

```bash
tmux new -s symgo
cd ~/symmetricGo && node server/server.js
# 按 Ctrl-b 再按 d 離開，伺服器會繼續執行；之後用 tmux attach -t symgo 回來
```

主機重開機後要手動再啟動。

### 方法三：crontab 開機自動啟動

`crontab -e` 加入一行：

```
@reboot cd $HOME/symmetricGo && /usr/bin/node server/server.js >> $HOME/symgo.log 2>&1
```

## 更新

```bash
cd ~/symmetricGo && git pull
systemctl --user restart symgo      # 或在 tmux 裡 Ctrl-C 後重新啟動
```

只換 `model.js` 的話不用重啟，伺服器會自動讀到新檔案。

## 帳號、積分與排行榜

- **登入與註冊**：網頁右上方可以註冊和登入。
  - 密碼用 scrypt 加鹽雜湊後才存在 `data/users.json`，不存明碼。
  - 登入狀態保留 90 天。
  - 登入、註冊每個 IP 每分鐘最多 20 次。
- **我的對局與排行榜**：`history.html`。
  - 列出自己所有的對局，包含計分局和登入時下的本機練習，並顯示準確度與得分。
  - 點「回放」就會用 `index.html?game=<id>` 打開那一局，可以回放和分析。
- **計分**：只有透過伺服器進行的對局會計分，因為電腦和規則都在伺服器上執行，無法偽造。
  - 得分 = 基本分 × 準確度（0～100%）。準確度在對局結束後由伺服器分析每一手算出，公式和賽後回顧相同。
  - 對電腦、不能悔棋：贏 20 / 12 / 4、輸 10 / 6 / 2，依序對應強 / 標準 / 快速。
  - 對電腦、可以悔棋：上面的一半。
  - 兩人對戰：贏 20、輸 10；開放悔棋的房間減半。
  - 訪客、自己對自己、整局少於 10 手（例如開局就認輸）不計分。
  - 每次得分都會追加記錄到 `data/points.jsonl`。
- **本機練習不計分**：網頁上的「本機練習」是在玩家瀏覽器裡跑的，可以被改動，所以不計分。

## 連線對戰／計分局／觀戰

建立房間時可以選擇：

| 選項 | 可選 | 預設 |
|---|---|---|
| 對手 | 真人 / 電腦（強、標準、快速） | 真人 |
| 悔棋 | 開放（積分減半）/ 不開放 | 不開放 |
| ×（標示不能下的格子） | 可以 / 不行 | 不行 |
| 對稱軸 | 可以 / 不行 | 不行 |
| 勝率 | 所有人 / 只有觀戰者 / 都不能看 | 只有觀戰者 |
| 限時 | 每人總共 x 秒，每走一步 +y 秒（不超過 x） | 不限時 |

- **悔棋**：對電腦時會直接退回到你上一次下棋前；對人時要對手同意。
- **限時**：由伺服器計時，時間用完判負。
- **對局結束後**：所有人都能分析和回放，「再來一局」會交換顏色。
- **入座與觀戰**：建立房間會得到 5 碼代碼和邀請連結。座位坐滿後，再進來的人自動變成觀戰者。重新整理或斷線後會回到原座位。
- **存檔**：連線對局由伺服器直接存檔。`mode` 為 `online`（兩人）或 `online-ai`（對電腦），`users` 記錄雙方帳號，`rated` 記錄準確度與得分。
- **伺服器重啟**：房間只存在記憶體裡，伺服器重啟後房間會消失，但已經下過的棋步都已存檔。沒人連線的房間閒置 2 小時後會自動刪除，還沒下任何一手的房間是 30 分鐘。
- **電腦棋手與賽後分析**：在獨立的執行緒（`engine-worker.js`）裡跑，不會卡住其他連線。更新 `model.js` 後要重啟伺服器，計分局的電腦才會換成新模型。

即時更新使用 Server-Sent Events，經過 Tailscale Funnel 或從 GitHub Pages 跨網域連線都可以使用。

## 紀錄怎麼存

- 每下一手，網頁就把整局棋步上傳一次，所以沒下完的對局也會留下。
- 伺服器會用 `logic.js` 重放每一手，不合法的紀錄會被拒絕。
- `data/games/<id>.json`：每局的最新狀態，包括棋步、勝負、時間、對手模式、電腦強度、模型版本、匿名玩家代號。
- `data/games/<id>.txt`：同一局的棋譜，可直接用 `train/symgo analyze -m train/model.bin data/games/<id>.txt` 分析。
- `data/log/<日期>.jsonl`：每次上傳都追加一行，只會增加、不會覆寫，所以悔棋前下過的棋步也查得到。
- 不保存 IP。IP 只暫存在記憶體中，用來限流（每個 IP 每分鐘最多 600 次上傳）。

備份只要複製 `data/` 資料夾，裡面包含對局、帳號、積分。

## 管理 API

```bash
TOKEN=$(cat ~/symmetricGo/data/admin_token)
curl -H "Authorization: Bearer $TOKEN" http://localhost:7007/api/admin/games          # 所有對局摘要
curl -H "Authorization: Bearer $TOKEN" http://localhost:7007/api/admin/games/<id>.txt # 單局棋譜
```

在 server 上也可以直接讀 `data/games/` 裡的檔案。

## （選用）nginx 與 HTTPS

這需要 root 權限，可以請主機管理員設定。在 nginx 的 server 區塊加上：

```nginx
location /symgo/ {
    proxy_pass http://127.0.0.1:7007/;
    proxy_set_header X-Forwarded-For $remote_addr;
}
```

網頁的 API 用相對路徑，所以放在子路徑（例如 `https://example.com/symgo/`）也能正常運作。
這時伺服器要用 `HOST=127.0.0.1 TRUST_PROXY=1` 啟動，讓外部只能透過 nginx 連進來。
