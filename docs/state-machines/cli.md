# CLI、共用套件與維運流程的狀態機

範圍涵蓋 `packages` 中 Gateway 以外的執行程式、`scripts` 與 GitHub Actions。**明**代表程式或協定為狀態命名，也涵蓋只觀察外部狀態的介面。**隱**代表由旗標、事件、佇列、檔案或呼叫順序推得。箭頭表示轉移，斜線分隔可能結果。共用同一轉移規則的入口合併列出。提示詞描述的步驟另標為「提示」，由模型遵循。

## 命令與工作階段

| 型別與來源 | 觸發 | 狀態與轉移 | 失敗與恢復 | 不變條件或限制 |
|---|---|---|---|---|
| 隱 [CLI](../../packages/cli/src/index.ts) | 啟動 | 記錄首次使用 → 解析參數 → 動態載入命令 → 分派 | 解析錯誤結束，部分 action 未等待命令回傳的 Promise | 分派完成不保證非同步工作已完成 |
| 隱 [家目錄防護](../../packages/cli/src/home.ts) | 解析 PMK 儲存位置 | 一般程序取家目錄，測試程序比對實際路徑 → 放行或拒絕 | 測試指向帳號真實家目錄時拋錯，改用隔離目錄再試 | 僅在呼叫 homeDir 時檢查 |
| 隱 [首次使用](../../packages/cli/src/run-markers.ts)／[報表](../../packages/cli/src/adoption.ts) | 啟動或 propose 存檔 | 未記錄 → firstRunAt、firstPrdAt 各自首次填入 → 計算時差 | 讀不到視為空，寫入失敗略過，後續可再記 | 已讀到的時間保留，升級前已有狀態時不推估首次耗時 |
| 隱 [REPL](../../packages/cli/src/io.ts) | line、計時器、close | 等待 → 緩衝 → 靜默 30 ms → 暫停輸入並處理 → 等待 | 回呼拋錯後恢復，EOF、/done、/quit、stop 關閉 | busy 時不重入，關閉時取消尚未送出的計時器 |
| 隱 [對話](../../packages/cli/src/commands/discuss.ts)／[除錯](../../packages/cli/src/commands/debug.ts)／[TDD](../../packages/cli/src/commands/tdd.ts) | 開場或輸入 | 加入 user → 串流 → 加入 assistant → 下一輪 | 互動中失敗可續問，已加入的 user 留在歷史 | [暫存命令](../../packages/cli/src/commands/park-hook.ts) 攔截後略過模型 |
| 提示 [工作方法](../../packages/shared/src/index.ts) | debug、tdd | 症狀 → 假設 → 驗證 → 修正假設，或 Red → Green → Refactor | 驗證未過時由對話引導重試 | CLI 未執行測試或持久化這些階段 |
| 隱 [Session](../../packages/cli/src/session.ts)／[resume](../../packages/cli/src/commands/resume.ts) | /park、resume | 記憶體歷史 → 具名 JSON 快照 → 載入副本 → 可再存 | 缺檔或 JSON 讀取錯誤列出可用名稱，找不到提示鍵回退 discuss | 暫存後可繼續，同名會覆寫，恢復不刪快照 |
| 提示 [訪談](../../packages/shared/src/index.ts#L100) | propose 訪談 | Problem → Context → Scope → Priority → Impact | 資訊不足時追問，亦可由使用者要求產稿 | 進度依對話內容推定，沒有獨立階段欄位 |
| 隱 [propose](../../packages/cli/src/commands/propose.ts) | 規格或訪談 | 指定訪談優先，其次檔案、非空管線、貼上、預設訪談 → 產稿 → 嘗試保存 | 缺標記時單次模式提示結束，訪談可續問或 /save | 每輪均可因成功保存而結束，每次保存產生新 UUID |
| 隱 [apply](../../packages/cli/src/commands/apply.ts) | 未勾選任務 | 依序提案 → a 中止／s 跳過／其他輸入產出 → 下一項，或平行預覽 | 無待辦即結束，模型失敗向外傳遞 | 各任務獨立 Session，兩模式皆未回寫勾選，平行上限 3 |
| 隱 [pLimit](../../packages/cli/src/concurrency.ts) | 批次工作 | 等候 → 游標分配 → worker 執行 → 寫回原索引 → 再取 | 任一拒絕使總 Promise 拒絕，其他 worker 未自動取消 | 依輸入順序回傳，無效上限降至 1 |
| 隱 [worktree](../../packages/cli/src/commands/worktree.ts) | add、list、remove | 驗分支 → 建分支與工作樹 → 可列出／移除 | 建立失敗再嘗試掛接既有分支，仍失敗則退出 | remove 呼叫 git worktree remove，未刪分支 |
| 隱 [knowledge](../../packages/cli/src/commands/knowledge/handlers.ts) | channel、capture-thread、forget-thread | 驗參數 → 建操作環境 → 委派新增／移除／列出／擷取／忘記 → 彙報 | 缺 token、輸入失敗或任一連結受阻回報失敗 | 批次保留逐筆結果，資料狀態由 Gateway 管理 |
| 隱 [demo](../../packages/cli/src/commands/demo.ts) | seed、unseed、run | 植入／撤除範例，或檢查 Gateway 與雙方身分 → 選頻道或開 DM → 逐題送出／預覽 → 逐字稿 | 開 DM 可換另一方嘗試，驗證失敗停止 | run 先檢查使用者與 bot，dry-run 不送題 |
| 隱 [demo 回覆](../../packages/cli/src/commands/demo.ts#L129) | 送出題目 | 等 turn → 輪詢訊息 → 最終文字維持穩定 → 收錄 | 文字變動重計穩定時間，逾時取最後候選或回報讀取問題 | 進度訊息不算穩定答案 |

## 案件與 PRD 檔案

| 型別與來源 | 觸發 | 狀態與轉移 | 失敗與恢復 | 不變條件或限制 |
|---|---|---|---|---|
| 明 [案件](../../packages/cli/src/commands/case.ts) | open、resume、close | 新建 open → closed → 再開 open | 不合法名稱拒絕，已有案件載入原紀錄 | 離開對話會保存，結案須另下 close |
| 明 [假設](../../packages/cli/src/case.ts#L205) | 手動或模型新增、確認、排除 | open → confirmed／ruled-out，後續仍可改判 | 索引不存在則不改 | 以 1 起算的序號定位，改判不會結案 |
| 隱 [問題與證據](../../packages/cli/src/case.ts#L236) | evidence、next、resolve | 證據追加，問題加入待解清單 → 解決後移出 | 無效 ID 或序號不移除 | 解決以清單成員資格表示，移除後序號會變 |
| 隱 [自動追蹤](../../packages/cli/src/commands/case.ts#L313) | case-update、/undo | 解析動作 → 存單份前態 → 套用 → 可還原一次 | 無快照或案件名不同則拒絕，下一批取代前態 | 只還原症狀、假設、證據、問題，其間手動變更也可能被還原 |
| 隱 [案件鎖](../../packages/cli/src/case.ts#L98) | withCaseLock | 依路徑排隊 → 等前件 → 執行 → 釋放 → 尾端移除 | 前件失敗仍可進入，finally 釋放 | 只涵蓋同程序且有呼叫此函式的操作 |
| 明 [PRD 橋接](../../packages/cli/src/prd/bridge.ts)／[階段](../../packages/cli/src/prd/index.ts) | stdin JSON v1 | 收齊 → 驗欄位 → prepare 選 interview／draft 提示，或 save → 回應 | 過大、版本錯誤、保存缺 workspace 等回傳錯誤並退出 1 | 一次一請求，無跨請求階段鎖 |
| 隱 [草稿](../../packages/cli/src/prd/format.ts) | parsePrdResponse | 檢大小 → 定位唯一首尾 → 驗 YAML、標題及正文 → 可編號 | 標記錯誤為 INCOMPLETE_DRAFT，其他格式錯誤為 INVALID_DRAFT | 上限 1 MiB，驗證完成才進入保存 |
| 隱 [編號](../../packages/cli/src/prd/storage.ts#L23) | 新操作 | 掃同年文件與預留號 → 最大值加一 → 排他預留 | 撞號遞增，耗盡停止，異常中斷可留下空號 | 預留檔用 wx，編號不保證連續 |
| 明 [保存日誌](../../packages/cli/src/prd/storage.ts#L76)／[檔案](../../packages/cli/src/prd/files.ts) | savePrd | 無紀錄 → prepared → 發布文件 → saved | 同操作、輸入與目錄可續作，衝突、內容變更或已保存文件消失則停止 | published 是檢查點，日誌僅兩態。排他發布不覆蓋異文 |

## 模型、檢索與外部程序

| 型別與來源 | 觸發 | 狀態與轉移 | 失敗與恢復 | 不變條件或限制 |
|---|---|---|---|---|
| 隱 [供應者](../../packages/llm/src/resolver.ts) | 載入設定後解析 | 指定後檢查可用性，auto 優先 API key，再找 Claude 執行檔 | 指定缺依賴或自動全無則報錯 | 自動選擇發生在送出前，無執行中切換 |
| 隱 [Claude Agent](../../packages/llm/src/claude-agent.ts) | chat 或圖片 | 建查詢 → 收文字增量 → result 成功 → 回傳文字／結構化結果 | 取消、中斷、缺結果、模型失敗拋錯，上下文過長轉專屬錯誤 | 結構化模式不送文字增量，圖片不接受 schema |
| 隱 [Anthropic API](../../packages/llm/src/anthropic-api.ts) | chat 或圖片 | 文字累積串流，結構化等 end_turn 並解析 JSON，圖片走單次請求 | 結構化不完整即拒絕，一般文字用量讀取失敗仍可回傳 | 有 actor 與 reporter 才回報用量，圖片不接受 schema |
| 隱 [切塊與建索引](../../packages/rag/src/index.ts)／[index](../../packages/cli/src/commands/index-cmd.ts) | indexDocs | 掃檔 → 累積段落 → 標題、長度或結尾切塊 → 統計 → 存檔 | 檔案間檢查取消，失敗可重建 | 非空塊才納入，CLI 建完才寫 .pmk/rag-index.json |
| 隱 [ask](../../packages/cli/src/commands/ask.ts) | 問題 | 向上找索引 → 載入 → 排序 → 組上下文 → 串流回答 | 索引缺失或損壞提示重建，零命中仍可送模型 | 有命中才列來源 |
| 隱 [ingest](../../packages/cli/src/commands/ingest.ts)／[explore](../../packages/cli/src/commands/explore.ts) | 檔案或 MRA 專案 | ingest 讀檔／彙整 PKB → 模型確認 → 討論，explore 驗環境 → 啟動子程序 → exit 時嘗試暫存委派摘要 | 部分缺漏、過舊或過長警告，全缺停止，explore 暫存失敗警告，仍依退出碼結束 | 過舊警告不直接觸發重建 |
| 隱 [MRA 專案定位](../../packages/cli/src/adapters/mra.ts#L1034) | 提供 GitHub slug 或列舉 PKB | 先比對清單內未封存專案 origin → 找不到再掃工作區目錄 | 清單不可讀仍可由目錄找，均不符回 undefined | 列舉有 PKB 的專案只讀清單，不做目錄回退 |
| 明 [PKB 狀態](../../packages/cli/src/adapters/mra.ts#L206) | pkb-status | 探測支援 → 讀 missing／incomplete／invalid／stale／fresh／unknown | help 失敗快取為不支援，查詢失敗或未知值回 undefined | unknown 是有效回覆，與讀不到分開 |
| 隱 [程序群組](../../packages/cli/src/adapters/process-group.ts)／[監護程序](../../packages/cli/src/adapters/process-leash.cjs) | spawn、結束、取消、超時、父端管線斷開 | 啟動 → 回報 PID → 執行 → 正常退出或 TERM → 等待 → 必要時 KILL | PID 回報有等待上限，收尾後回報程序錯誤 | 停止以程序群組為單位，監護程序另有期限 |
| 隱 [MRA 問答](../../packages/cli/src/adapters/mra.ts#L471) | ask | 啟動 → 累積輸出與進度 → 成功或判斷暫時錯誤 → 重試 | 預設最多再試一次，缺執行檔、超時、輸出超限或 stderr 非空不重試 | 回傳 attempts，每次嘗試只結算一次 |
| 隱 [MRA 共用執行](../../packages/cli/src/adapters/mra.ts#L718) | analyze、review、why | 啟動 → 串流進度 → close 結算 | 取消、輸出上限或超時觸發停止，等停止作業完成 | 審查重試由呼叫端決定 |
| 隱 [原始碼摘錄](../../packages/cli/src/adapters/code-sources.ts) | MRA 報告含引用 | 列受追蹤檔 → 引用去重 → 逐一 loaded／unavailable／omitted | 歧義或不安全來源無法讀取，超額略過，取消向外傳遞 | 最多處理 32 個引用，採用至多 12 檔 |

## 審查與 GitHub 介面

| 型別與來源 | 觸發 | 狀態與轉移 | 失敗與恢復 | 不變條件或限制 |
|---|---|---|---|---|
| 明 [路徑選擇](../../packages/cli/src/adapters/mra.ts#L139) | 探測、快取到期、指定路徑 | integration describe → protocol／legacy，legacy 指定供應者再查 yes／no／unknown | 已選 protocol 卻失去能力則失敗，legacy 不支援指定供應者須升級 | protocol 限預設或 codex，已指定路徑不切換發布者 |
| 明 [歷史擷取](../../packages/cli/src/adapters/mra-why-capture.ts) | 啟用歷史 | 探測支援 → 解析 base → 線上擷取 → 完成或 budget-requests／budget-seconds | 能力未知可重探，命令失敗或結果無效回報原因 | 預算耗盡可有部分結果，擷取本身不決定是否審查 |
| 隱 [protocol 執行](../../packages/cli/src/adapters/mra.ts#L916) | runMraReview | 綁定 head、base → 寫請求 → 分析 → 讀結果 → 清暫存 | 缺 SHA 或結果即失敗，讀取解析異常由 finally 清理 | 請求有獨立 ID 和內容摘要，分析與發布分開 |
| 明 [結果驗證](../../packages/cli/src/adapters/mra-review-protocol.ts#L300) | 收到 artifact | 驗完整性 → 分析與供應者 complete → pass 映為 COMMENT，block 映為 CHANGES_REQUESTED | 損壞、未完成、明示不可重試分流，程序失敗仍為失敗 | verdict 須與阻擋項及 ledger 相符，pass 不直接批准 |
| 明 [legacy](../../packages/cli/src/adapters/mra-review-protocol.ts#L114) | 舊版命令退出 | 成功 → 取末筆狀態及計數 → 完整／incomplete | REVIEW_INCOMPLETE 或缺狀態，即使退出 0 也標未完成 | 狀態與是否實際完成分析分開判定 |
| 明 [GitHub 探測](../../packages/cli/src/adapters/github.ts#L149) | 查倉庫或身分 | 找 gh、解析 remote、驗登入 → 可讀身分或可見性 public／private／unknown | 無法判讀回未知或不可用，修正環境再查 | internal 歸 private |
| 隱 [GitHub 寫入](../../packages/cli/src/adapters/github.ts#L203) | issue、clone、draft PR 各自啟動 | 組參數 → 呼叫 gh → 回傳網址或完成複製 | 失敗拋錯，呼叫端須確認外部結果再重試 | 三者獨立，無跨步驟交易 |
| 隱 [PR 討論](../../packages/cli/src/adapters/github.ts#L791) | 讀取上下文 | 平行抓 inline、comment、review → 過濾 → 按時間合併 | 單一類別失敗回空集合，保留其他類別 | 空集合無法區分無留言和讀取失敗 |
| 明 [批准保護與門檻](../../packages/cli/src/adapters/github.ts#L482) | 判斷分支規則 | 保護先查 Rules 再查 classic，門檻只查 Rules → true／false／undefined | 保護查不到回 false，門檻查詢 404 回 false，其他錯誤回 undefined | 保護須同時撤銷過期批准並要求最後推送批准，門檻只看需要幾票 |
| 隱 [送審與批准](../../packages/cli/src/adapters/github.ts#L644) | POST review／approval | 送出 → 驗回應 → 確認／拒絕／結果未知 | 一般審查可依 4xx（408 除外）判定拒絕，批准請求出錯一律回報未知 | 驗回應中的提交識別，發表意見和批准分開 |
| 明 [結果回查](../../packages/cli/src/adapters/github.ts#L362) | 確認是否已發布 | 依 run ID、舊版提交與身分時間，或批准摘要查詢 → 命中／未命中／未知 | 參數不合法或讀取失敗回 undefined，未命中為 null 或 false | 舊版查詢排除未完成占位留言，避免阻斷重試 |

## 文件、排程與發行

| 型別與來源 | 觸發 | 狀態與轉移 | 失敗與恢復 | 不變條件或限制 |
|---|---|---|---|---|
| 明 [文件狀態](../../packages/shared/src/index.ts#L20)／[標籤](../../packages/core/src/confluence-sync.js#L61) | 同步頁面 | 任意原狀態 → 首個匹配值，優先序 Approved、In Review、Deprecated、Draft | 無匹配或相同則保留 | 優先序不限制狀態前進或倒退 |
| 隱 [同步游標](../../packages/core/src/confluence-sync.js#L270) | sync | 載入各頁已見 ID → 讀標籤與留言 → 寫差異 → 更新已見集合 → 批末存狀態 | 抓取失敗跳頁，保存其他頁後整批報錯，文件與狀態分開寫入 | dry-run 不寫，去重以頁面及留言 ID 為準 |
| 隱 [追溯檢查](../../packages/core/src/traceability.js#L115) | check 或 matrix | 掃描 → 解析 → 略過／有效／失敗，或建圖 → 反向連結、孤點與缺失參照 → 輸出 | YAML 或必要欄位錯誤使 check 非零退出，修正文件後重跑 | 檢查與矩陣產生為兩個入口 |
| 隱 [PKB 排程](../../scripts/pkb-refresh.plist)／[更新](../../scripts/pkb-refresh.sh) | 每日 04:00 或手動 | 探測 → 排除指定倉庫 → incomplete、invalid、stale 排入，missing 僅近期活躍時排入 → 分批 analyze | fresh、unknown 略過，讀不到狀態或任一重建失敗使總結果失敗 | dry-run 只列計畫，仍計狀態錯誤，每批等全部退出 |
| 隱 [成績單排程](../../scripts/review-scorecard.plist)／[蒐集](../../scripts/review-scorecard-run.mjs) | 每月 8 日 05:17 或手動 | 選上個完整 UTC 月 → 找有發布事件的倉庫 → 逐庫蒐集驗證 → 產報 → 寫 Markdown → 選擇性通知 | 無事件或任何蒐集驗證失敗即停止產報，保留逐庫日誌，通知錯誤僅警告 | 檢查期間、分類模型、分類失敗數與 PR 讀取 |
| 隱 [成績單快照](../../scripts/review-scorecard.mjs#L401) | 單獨執行或排程呼叫 | 讀事件與歷史 → 統計、渲染 → 暫存改名為日期 JSON → stdout | 既有日期需 --replace，歷史無法讀取先停止 | JSON 與上層 Markdown 分步發布，後者失敗可能只留下 JSON |
| 隱 [離線保護](../../scripts/lib/continuity-offline-guard.mjs) | 載入回放環境 | 安裝攔截 → 限制網路、子程序及舊錄製路徑 → 還原 | 禁用操作拋錯，結束時反序還原 | execFileSync 只放行指定形式的讀回程序 |
| 明 [連續性回放](../../scripts/replay-continuity.mjs) | 新輸出目錄與錄製資料 | 驗案例摘要 → 啟動 → 逐輪執行 → completed／native-failure → 寫檢查點 → 驗證 → 停止 | 特定案例注入一次上下文溢位或[另起程序讀回](../../scripts/lib/continuity-readback.mjs)，驗證失敗中止 | 輸出目錄必須新建，檢查點供查閱，無續跑入口 |
| 隱 [錄製游標](../../scripts/lib/continuity-recording.mjs) | 每次模型請求 | 比對案例、階段、提示、訊息、schema → 游標加一 → 回傳錄製輸出 | 多呼叫、漏呼叫、內容或畫面回覆漂移均失敗 | 固定 20 輪、40 次呼叫，順序一致才推進 |
| 隱 [執行套件建置](../../scripts/build-runtime.mjs) | runtime build | shared → rag → llm → cli，desktop 模式只建 shared → llm | 子命令失敗即停止，修正後重跑 | 按相依順序串行 |
| 隱 [PRD 打包](../../scripts/build-prd-bridge.mjs) | bridge build | 建輸出目錄 → bundle → 計算來源及 bundle 摘要 → manifest | 中途失敗可留下新 bundle 和舊 manifest，須重建 | manifest 同時記協定與套件版本 |
| 隱 [升版](../../scripts/bump-version.mjs) | 提供版本 | 驗格式 → 逐份寫 package.json → 更新 lockfile | 後段失敗保留已寫版本，可用相同版本重跑 | 只要求 npm 更新鎖檔，無整批回滾 |

## GitHub Actions

| 型別與來源 | 觸發 | 狀態與轉移 | 失敗與恢復 | 不變條件或限制 |
|---|---|---|---|---|
| 隱 [測試](../../.github/workflows/test.yml) | PR、main 推送 | 安裝 → 建函式庫 → 六工作區各測試 → 檢查 HOME，另跑文件、桌面建置與煙霧測試、PKB、成績單 | 同 workflow、ref 新執行取消前次，矩陣 fail-fast 關閉 | HOME 檢查在測試成功後執行，不能涵蓋取消路徑 |
| 隱 [追溯](../../.github/workflows/traceability-check.yml) | 指定路徑的 PR | 取新增、修改的 Markdown → 有檔才 check → 重建矩陣 → 檢查差異 | 欄位或矩陣差異失敗，修正或提交重建結果後重跑 | 無變更檔仍執行矩陣步驟，差異檢查有檔案存在條件 |
| 隱 [Confluence](../../.github/workflows/confluence-sync.yml) | 每 30 分鐘或手動 | 還原 ref 快取 → 同步 → 有差異時建立或更新固定分支 PR | 同步失敗中止 PR 步驟，後續重新排程 | 快取可在 PR 合併前記住留言，關閉 PR 後不保證重現相同差異 |
| 隱 [Pages](../../.github/workflows/deploy.yml) | main 指定路徑推送或手動 | 建站 → 上傳產物 → deploy → 環境網址 | build 失敗阻止 deploy，可重跑 | 共用 pages 並行群組，不取消執行中的部署 |
