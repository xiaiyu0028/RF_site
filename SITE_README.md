# RF 攻略網站

這是一個使用 GitHub Pages 建置的 RF 遊戲攻略網站。

## 功能特色

- 🏰 **城鎮資訊** - 查看城鎮詳細資料、劇情標題、通關獎勵與掉落物資訊
- 👤 **角色資訊** - 完整角色數據，包含職業、陣營、天賦表、符文類型、等級數值
- ⚔️ **戰力計算器** - 自由編隊計算角色與隊伍戰力，規劃最強陣容
- 📖 **新手教學** - 詳細的遊戲入門指南，幫助新手快速上手
- 🔍 **查詢功能** - 查詢已擁有角色、庫存道具、符文裝備與抽獎歷史
- 🏴 **國策資訊** - 各陣營國策一覽，查看戰力加成與本地援助效果

## 網站結構

```
rf_site/
├── index.html          # 首頁
├── css/
│   └── style.css       # 共用樣式
├── js/
│   └── app.js          # 共用 JavaScript
├── pages/
│   ├── cities.html     # 城鎮資訊
│   ├── characters.html # 角色資訊
│   ├── calculator.html # 戰力計算器
│   ├── guide.html      # 新手教學
│   ├── query.html      # 查詢功能
│   └── nations.html    # 國策資訊
├── guides/             # Markdown 教學文件
│   └── basic-guide.md
└── cal_power/          # 角色資料與計算工具
    ├── parsed_actors.json
    └── parsed_actors_skill.json
```

## 本地開發

由於網站使用 fetch API 載入 JSON 資料，直接開啟 HTML 檔案會遇到 CORS 限制。
請使用本地 HTTP 伺服器：

### Python 方式

```bash
# Python 3
python -m http.server 8000

# 然後在瀏覽器開啟 http://localhost:8000
```

### Node.js 方式

```bash
# 安裝 http-server
npm install -g http-server

# 啟動伺服器
http-server -p 8000
```

### VS Code Live Server

安裝 VS Code 的 Live Server 擴充套件，右鍵點擊 index.html 選擇「Open with Live Server」。

## 部署到 GitHub Pages

1. 將此專案推送到 GitHub 倉庫
2. 進入倉庫設定 → Pages
3. 選擇 Source 為「GitHub Actions」
4. 推送到 `main` 後，`.github/workflows/deploy-pages.yml` 會部署網站

部署後，網站將可透過 `https://[你的用戶名].github.io/[倉庫名稱]/` 存取。

## 更新內容

### 更新教學文件

教學文件存放在 `guides/` 資料夾，使用 Markdown 格式撰寫。
直接編輯 `.md` 檔案並提交即可更新。

### 更新角色資料

角色資料存放在 `cal_power/` 資料夾：
- `parsed_actors.json` - 角色基本資料與天賦
- `parsed_actors_skill.json` - 包含解析後的被動技能效果

### 在本機更新國策與城鎮資料

遊戲登入只在本機執行。可將專案根目錄的 `.env.example` 複製為 `.env`，填入 `RF_EMAIL`、`RF_PASSWORD` 與補抓帳號設定。更新程式會自動讀取這個檔案，同名環境變數優先。`.env` 已列入 Git 忽略清單。

`.env` 使用 UTF-8，每行一組 `KEY=VALUE`。空行與以 `#` 開頭的整行註解會被略過，值可以用單引號或雙引號包住。引號內的空白會保留，內容依字面讀取。

### 隱藏城鎮補抓

主帳號先抓國策、城鎮與城內地點。主帳號缺少指定城鎮的 `city_sites` 時，更新程式會用已解鎖且就位的補抓帳號查詢，將工作站、劇情點與城王榜一起寫入快照。程式會透過查詢 API 補資料，角色停留在原城鎮。

`RF_CITY_SITE_ACCOUNTS` 是 JSON 物件，鍵為帳號設定的前綴，值為城鎮 ID 清單。例如主帳號負責米蘭（595），另一個帳號負責中壢（589）時，將以下設定放在 `.env`：

```dotenv
RF_CITY_SITE_ACCOUNTS='{"RF_ZHONGLI":[589]}'
RF_ZHONGLI_EMAIL=
RF_ZHONGLI_PASSWORD=
```

將該補抓帳號的登入名稱及密碼分別設在 `RF_ZHONGLI_EMAIL`、`RF_ZHONGLI_PASSWORD`。新增帳號時，在 JSON 加一組前綴和城鎮 ID，並設定對應的 `_EMAIL`、`_PASSWORD`。同一帳號可對應多座城鎮，同一城鎮也可以依 JSON 順序使用多個帳號補抓。已抓到的城鎮會跳過後續帳號；仍查不到的城鎮會保留在快照的 `failed` 清單。

用 `-DryRun` 可驗證補抓結果。`-CitySites off` 會跳過所有城內地點查詢。

先驗證登入與資料格式（不寫入檔案）：

```powershell
.\scripts\update_game_data.ps1 -DryRun
```

確認後更新本機資料，再自行檢查、提交與推送：

```powershell
.\scripts\update_game_data.ps1
git diff -- return_data_example/nation.json return_data_example/cities.json return_data_example/update_metadata.json
.\scripts\commit_game_data.ps1
git push
```

#### 更新角色資料與圖片

```powershell
.\scripts\update_actor_data.ps1
git push
```

會依序抓取角色、解析並記錄變動、從遊戲 media server 補齊缺少的圖片，最後 commit。中途失敗可加 `-SkipFetch` 接續；加 `-NoCommit` 則只更新檔案。圖片轉檔需要 ffmpeg。

#### 可選：每週 Windows 工作排程器

以下指令會建立每週三 18:17 的本機工作排程器；它只更新檔案，**不會** commit 或 push：

```powershell
.\scripts\register_data_update_task.ps1
```

此排程以目前 Windows 使用者「登入時」執行，因此電腦需開機且使用者已登入。排程會讀取同一份專案根目錄的 `.env`，也可使用該 Windows 使用者持久設定的環境變數。

## API 參考

網站使用以下 API 格式查詢遊戲資料：

| 功能 | API 格式 |
|------|----------|
| 角色查詢 | `["6","39","player:{ID}","actors",{"body":""}]` |
| 庫存查詢 | `["6","32","player:{ID}","backpack",{}]` |
| 抽獎歷史 | `["6","37","player:{ID}","used_recruit_coupons",{}]` |
| 城鎮資訊 | `["6","15","player:{ID}","cities",{"body":""}]` |
| 國策資訊 | `["6","14","player:{ID}","nations",{"body":""}]` |
| 符文資訊 | `["6","18","player:{ID}","weapon_prototypes",{}]` |

## 授權

此專案僅供學習與個人使用。
