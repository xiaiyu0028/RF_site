# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## 專案概觀

RF（逆統戰）遊戲攻略網站：**沒有 build step 的靜態網站**，直接由 GitHub Pages 部署整個 repo 根目錄（`.github/workflows/deploy-pages.yml` 上傳 `path: .`）。HTML/CSS/JS 是手寫的原生檔案，沒有 npm、bundler、framework 或測試框架。搭配一組 Python 腳本，在**本機**登入遊戲 API 抓資料、轉成 JSON，再由前端 `fetch()` 讀取。

介面文字、註解、commit message 都使用繁體中文。

## 常用指令

```powershell
# 本地預覽（必須用 HTTP server，直接開 file:// 會因 CORS 無法 fetch JSON）
python -m http.server 8000        # http://localhost:8000

# 更新國策/城鎮公開資料（本機執行，需 RF_EMAIL / RF_PASSWORD 環境變數）
.\scripts\update_game_data.ps1 -DryRun   # 只驗證，不寫檔
.\scripts\update_game_data.ps1
.\scripts\update_game_data.ps1 -PoolsOnly  # 只更新卡池，幾秒就好
.\scripts\commit_game_data.ps1           # commit 國策/城鎮/卡池 + 角色資料 + 圖片（不 push）；-ActorsOnly / -GameOnly / -PoolsOnly 可縮小範圍

# 匯入其他陣營帳號的 actor_pools 回應（合併進 gacha_pools.json；不帶檔名則讀 return_data_example/actor_pools.json）
python scripts/actor_pools.py 臺灣.json 香港.json

# 更新角色資料：抓取 → 解析並記錄變動 → 補齊圖片 → commit（不 push）
.\scripts\update_actor_data.ps1
.\scripts\update_actor_data.ps1 -SkipFetch           # 沿用現有 actors.jsonl，中途失敗時接續用
.\scripts\update_actor_data.ps1 -SkipFetch -DryRun   # 只列出角色變動與缺少的圖片
.\scripts\update_actor_data.ps1 -NoCommit            # 更新檔案但不 commit

# 以下是上面各步驟的單獨指令。抓角色原始資料（附加到目前目錄的 actors.jsonl，所以要在 cal_power/ 執行）
cd cal_power
python get_actors.py -a <email> -p <password>
python run_all_get_actors.py --config config.json   # 批次跑多帳號；會先清空 actors.jsonl（備份成 .bak），--append 保留
cd ..
python cal_power/resolve_actors.py               # 解析 actors.jsonl → 角色 JSON，並記錄角色變動；--dry-run 只列出變動

# 城內地點預設就會一併抓（visitable）；要跳過或抓全部：
.\scripts\update_game_data.ps1 -CitySites off
.\scripts\update_game_data.ps1 -CitySites all

# 從遊戲 media server 補齊缺少的圖片（自動轉 WebP 並重建索引，需 ffmpeg；--dry-run 只列出）
python scripts/download_images.py
python scripts/download_images.py /images/actor/gif/tachieTW04.gif   # 指定路徑會強制重抓（官方換圖時用）

# 手動放入圖片後：把 PNG / GIF 轉成 WebP（驗證後刪除原檔，需 ffmpeg；--keep 保留、--dry-run 只列出）
python scripts/convert_images.py

# 重建角色圖片索引（掃描 passionfruit/images/actor/，要在轉檔之後跑）
python generate_image_index.py
```

Python 依賴見 `requirements-data-update.txt`；`scripts/update_game_data.ps1` 會優先使用專案的 `.venv\Scripts\python.exe`。

## 資料流

遊戲 API (`api.komisureiya.com`) → Python 抓取 → JSON 檔 → 前端 `fetch()`：

- **國策 / 城鎮**：`scripts/update_game_data.py` 用 HTTP 登入取得 token，再開 WebSocket 送 Phoenix channel 訊息，寫入 `return_data_example/nation.json`、`cities.json`、`update_metadata.json`（原子寫入，且寫入前先 `validate_snapshots()`）。`.gitignore` 只放行這幾個檔，`return_data_example/` 其他內容都不進版控。
- **城內地點（工作站 / 劇情點）**：同一支腳本會逐城送 `city_sites` 事件，寫入 `return_data_example/city_sites.json`（`{mode, requested, failed, sites}`）。預設 `--city-sites visitable`（只抓可進入的城市，約 269 次呼叫）；`all` 會打 271 次，`off` 則完全跳過，一律以 `--city-sites-delay` 節流。`pages/cities.html` 的詳情視窗會自動讀取，缺檔則靜默略過。
- **卡池**：`actor_pools` 事件 → `scripts/actor_pools.py` 整理 → `return_data_example/gacha_pools.json`（`{updated_at, pools}`，含各角色機率），首頁「本週重點」讀這個。限時 PU 池由 `update_game_data.py` 自動更新，抓取失敗只沿用舊檔；陣營池只有該陣營的帳號看得到，要手動匯入，以卡池 id 合併。新池多在週末開始，所以另有每週日 21:00 的排程 `RF_site_pools_update`（`scheduled_update.ps1 -PoolsOnly`，由 `scripts/register_pools_update_task.ps1` 註冊）。常駐 / 陣營池的 `valid_to` 停在過去卻仍開放，**只有 `limited_time` 的池能用結束時間判斷過期**。原始回應 `actor_pools.json` 含帳號的招募券數量，不進版控。`pages/characters.html` 也用這份資料推算「限定」（所有非限時池都沒列出，**或列出但機率為 0**）與「紅軍專屬」（只有 `alliance_id` 1 的池抽得到）標籤，不要另外寫死名單。
- **角色**：`cal_power/get_actors.py` 把 WebSocket 回應**附加**到 `cal_power/actors.jsonl` → `cal_power/resolve_actors.py` 解析，產出：
  - `parsed_actors.json`（基本資料 + 天賦）
  - `parsed_actors_skill.json`（多一層解析後的被動技能，依等級分段）← 兩個計算器都讀這個；`relation_level_cap` 是羈絆（親密度）上限
  - `unique_actors.json`（去重後的原始角色資料）← characters.html 讀這個
  - `visit_plots.json`（角色可拜訪地點，3.0 新欄位）← characters.html 選用讀取，缺檔則不顯示該列。需先以 3.0 API 重跑 `get_actors.py`，舊的 `actors.jsonl` 不含 `has_visit_plot` / `visitable_city_id`
  
  改解析邏輯就是改 `resolve_actors.py`（`resolve_actors.ipynb` 是舊版，已不再維護）。同名角色以最新資料為準；因為 `run_all_get_actors.py` 會清空 `actors.jsonl`，腳本會以現有 `unique_actors.json` 為底再覆蓋，沒有帳號持有的角色會沿用舊資料而不會消失（`--drop-missing` 可關閉）。穿著 ★ 造型時天賦與被動會 ×1.2（以 `gif_image` 是否等於同名基本造型的圖判斷，見 `changelog.wears_outfit()`），所以同一角色優先取沒穿造型的那筆，變動比對也會忽略只因造型造成的天賦 / 被動差異。
- **commit 範圍**：排程（`scheduled_update.ps1`）會自動 push，所以只用 `-GameOnly` / `-PoolsOnly` 提交，不會帶到還沒檢查的角色資料。排程在更新資料後會自動跑 `download_images.py` 補圖，補圖失敗時資料仍會上線，但排程以非 0 結束並發通知。所有模式都會提交圖片與 `image_index.json`；圖片只提交新增或更新的 `.webp`，刪除要自己 commit。
- **首頁「最近更新」**：`scripts/changelog.py` 比對新舊快照，寫入 `return_data_example/changelog.json`（`{entries: [{date, items}]}`，同日合併、保留 30 筆）。國策 / 新城鎮 / 新地點由 `update_game_data.py` 寫檔前自動比對（只看策略 id 與新增的城市、地點 id，忽略佔領者、積分等每週浮動欄位）；角色由 `resolve_actors.py` 寫檔前和現有 `unique_actors.json` 比對（`--no-changelog` 可略過）。另有 `python scripts/changelog.py actors` 可與 git HEAD 版本比對補記。
- **圖片**：`passionfruit/` 存放遊戲素材，大部分子目錄被 gitignore；`cal_power/image_index.json` 是檔名索引。GitHub Pages 上限 1 GB，所以進版控的圖一律是 `.webp`；JSON 仍保留遊戲原始的 `.png` / `.gif` 路徑（變動比對會用到），由 `js/app.js` 的 `getAssetPath()` 換成 `.webp`。缺圖用 `scripts/download_images.py` 補：網址是 `https://media.komisureiya.com` + JSON 裡的 `/images/...` 路徑（同遊戲主程式的 `remoteAssets`，不需登入），清單來自各 JSON 與 `actors.jsonl`，再依角色代碼推出全身圖、祕笈等 JSON 沒列的圖，`.gitignore` 排除的不抓。只補缺檔，不會偵測官方換圖。自由勢力（`00FR`）的 7 張陣營圖伺服器上本來就沒有，每次都會列出，屬正常。手動放入的圖才需要另外跑 `scripts/convert_images.py`。

前端頁面各自 hardcode 相對路徑（例如 `../cal_power/parsed_actors_skill.json?t=${Date.now()}`，帶 timestamp 破 cache，失敗再 retry 不帶參數）。新增資料來源時沿用這個模式。

## 前端結構

- `index.html` 在根目錄，其他頁面在 `pages/`，共用 `css/style.css` + `css/design-system.css` + `js/app.js`。因為兩層目錄並存，路徑前綴要小心：`app.js` 的 `upgradeNavigation()` 靠 `/\/pages\//` 判斷目前深度來產生連結，圖片路徑則有 `getAssetPath()`（給 `pages/`）與 `getAssetPathFromRoot()`（給 `index.html`）兩個版本。
- **共用 CSS / JS 帶版本號**：各頁引用 `css/style.css`、`css/design-system.css`、`js/app.js` 時都加了 `?v=YYYYMMDD`。GitHub Pages 會讓瀏覽器快取這些檔案，改了共用檔卻沒改版本號，舊訪客會拿到新 HTML 配舊 CSS，版面就會跑掉。改共用檔時記得把所有頁面的版本號一起更新。
- **導覽列由 JS 產生**：`upgradeNavigation()` 會覆寫 `#navMenu` 的 innerHTML。頁面 HTML 裡的 `<ul id="navMenu">` 只是 fallback；要改選單項目請改 `js/app.js`，不要改各頁 HTML。
- `js/app.js` 提供共用工具：`loadJSON`、`showLoading/showError/showEmpty`、`parseMarkdown`、`initTabs/initAccordion/initSearch`、`storage`、`getNationName/getRoleName/getScarcityClass`、深色模式（`data-theme` attribute + localStorage）。頁面專屬邏輯則寫在各 HTML 的 inline `<script>`。
- `pages/guide.html` 在 client 端載入 `guides/*.md` 並用 `parseMarkdown()` 渲染，還會把 md 裡的 `src="images/` 改寫成 `src="../guides/images/`。新增教學章節要同時建立 md 檔並加進該頁的 `guideSections` 陣列。
- `pages/query.html` 直接在瀏覽器對遊戲 API 做登入 + WebSocket 查詢（帳號查詢、庫存、抽卡紀錄），不經過後端。「記住帳密」把帳密未加密存在 localStorage（`rfSavedAccounts`，登入成功才寫入），同網域的任何頁面都讀得到，所以**所有頁面顯示玩家自取的文字（暱稱、軍團、標語等）一律要 `escapeHtml()`**，外部 script 要鎖版本並加 `integrity`。抓到角色後「國戰配隊」分頁會自動用 `js/team-optimizer-worker.js`（Web Worker）枚舉所有五人隊伍，算單隊與三隊（角色不重複）最佳（每隊最多一名匕首／重擊／刀劍是固定規則，不給使用者關），分三種等級（`TEAM_MODES`）：「目前等級」`now`（預設，抓資料當下的實際等級，不用祕笈）、「練到上限」`current`（目前突破的等級上限）、「滿級」`max`；`now` 常有很多 1 級角色、隊伍差距極小，所以給 worker `tolerance: 1`（和最佳解差 1 戰力以內就停），其他兩種求到最佳；戰力公式須與計算器、`cal_power/find_top_teams.py` 保持一致；等級上限 = 稀有度上限（SSR 300／SR 160／R 90）＋羈絆每升一級 +5，「練到上限」（目前突破的上限）和「滿級」都以羈絆練滿（`relation_level_cap`）計算，被動取不超過等級的最高一階；API 的 `level_cap` 應已含羈絆加成（尚無羈絆 2 級以上的實例），用 `getBreakCap()` 換回突破階梯，不要直接相加；隊伍戰力是**每個角色（含國策）先四捨五入再加總**，和遊戲相同，搜尋過程才用原始小數。三隊有兩種版本：`best`（總和最高）與 `strongestFirst`（最強的一隊固定，其餘再配），用按鈕切換、一次只顯示一種（`teamPlan`），看後者時標出和 `best` 的差距（`renderDelta()`）；等級與配法的按鈕在「國戰配隊」和「符文怎麼換」都有，兩邊共用同一個狀態。配隊算完後同一個 worker 會接著跑 `task: 'advise'` 產生「抽卡建議」（逐一試算抽到各角色的戰力提升；突破 4 次、每池 200 抽保底必出看板角色）。卡池與機率由 `actor_pools` 事件即時取得：每個池的保底角色是 `feature_actor_prototype`（限時池的 `mark_up` 是 false，不能拿來判斷）；`original` 的「革命手記」是常駐池；有 `nation_id` 的是陣營池，只有該陣營能抽，API 也只回傳玩家自己陣營的那一個。「練到上限」預設會先用掉背包的祕笈（`backpack` 的 `actor_pieces`，1 本突破 1 階：SSR +55／SR +25／R +15），所以背包必須在角色之前查詢。可選國戰所在陣營與敵對陣營（選填），以 `nation.json` 的本週國策算出每個角色的倍率 `boost` 傳給 worker，公式同 `calculator_nation.html`；預設為玩家自己的陣營（由陣營池的 `nation_id` 得知，所以卡池也要在角色之前查詢）。抽卡建議刻意不套用國策，因為國策每週會換。角色的 `outfits` 只列玩家擁有的造型，有名稱帶 ★ 的就以被動 ×1.2 計算。「等復刻」名單是目前沒有 PU 的限定 SSR，由 `gacha_pools.json` 判斷，規則同 `characters.html`。版面以圖示為主：平常只顯示角色頭像＋符文圖示，文字放在提示框（`renderUnit()`），其餘說明與表格一律加 `team-detail-only`，按「詳細資料」才出現（記在 localStorage 的 `teamDetails`）；新增資訊時預設放詳細資料，不要加回平常的畫面。提到角色或符文一律用圖示（`renderActorIcon()`／`renderRuneIcon()`），不要寫名字；A 位（重擊／匕首／刀劍）固定排最左。玩家總覽的「目前隊伍」共用同一套圖示，但戰力是遊戲給的 `team.power`（等級 × 稀有度 × 符文，不含被動），和國戰配隊的戰力不能直接比。「角色查詢」（頭像牆）與「庫存查詢」（背包格子）也用 `renderUnit()`，沒編隊的角色遊戲不給 `team.power`，由 `getBasePower()` 以同公式補算。「抽獎歷史」把 SSR 分成常駐與限定（`getGachaTier()`，規則同 `characters.html`，以目前卡池判斷），篩選與標籤分開，機率只顯示 SSR 總機率與其中的限定，統計一律用全部紀錄；遊戲的紀錄沒有卡池欄位，無法算單一卡池的機率。`renderUnitImage()` 遇到網站沒有的圖會改從 media server 載入（`useFallbackImage()`），兩邊都沒有才顯示文字。「符文怎麼換」（符文調度，`planRunes()`／`renderRuneDispatch()`）把配隊結果對應到背包裡的每一把符文：已裝對的不動，其餘依序拿閒置的、沒上場的、上場的；手上沒有的列入「還缺這些符文」並先用同屬性最好的頂著，配隊圖示的虛線圈也用同一份 `missing`；上場用不到的閒置符文再分給沒上場的角色（那段的增幅是 `getBasePower()` 的基礎戰力）。只在「我的符文」時有效。符文可選「我的符文」（預設）或「全部保定」：前者（`task: 'runes'`）把背包 `weapons` 裡比高等強的符文（保定／雞腿／庚子／排名）當成數量有限、同屬性才能用的資源一起最佳化，其餘角色一律給刷得到的高等 5 倍（暗器沒有高等，用強化 2.1 倍）；`task: 'buyRune'` 試算再買一把保定該買哪個屬性。抽卡建議固定以全部保定試算，選「目前等級」時沿用「練到上限」的結果（`getAdviceMode()`）。保底是同一池每 200 抽固定必出，中途抽到**不會**重置（`averagePulls()`）。卡池排行與等復刻由 `task: 'simulate'`（獨立 worker）模擬抽卡 100 次、每次整隊重算後取平均，每 10 次回報一次初步結果並顯示預估剩餘時間；不要改回把各角色的提升相加，角色會互搶位置，會高估約一倍。改 worker 時記得更新頁面裡 `new Worker()` 的 `?v=`。

## 注意事項

- **不要把帳密進版控**。`cal_power/config.json` 內含明文帳密且**未被 .gitignore 涵蓋**——不要 `git add` 它，也不要把它的內容貼進輸出。Python 腳本一律從環境變數或 CLI 參數取得憑證。
- GitHub Actions 只做部署，**不會**登入遊戲或抓資料；所有資料更新都是本機執行後 commit。
- `cal_power/` 內另有一批離線分析腳本（`calculate_power.py`、`find_top_teams.py`、`test_teams.json`、各種 `top_teams*.csv/json`），它們與網站無關，是自用的隊伍搜尋工具。
