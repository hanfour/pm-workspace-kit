# Gateway 狀態機

範圍為 `packages/cli/src/gateway`。**顯式**代表程式用列舉、聯集或事件標記狀態，**隱式**代表需從檔案、計時器、集合或呼叫順序還原。表中的中文是行為摘要，斜線表示分支。每列以能獨立中斷、重試或重設的流程為單位，純格式轉換與單次條件判斷併入呼叫端。

## 程序與健康

|形式與來源|觸發|狀態轉換|失敗與恢復|不變條件或邊界|
|---|---|---|---|---|
|隱式 [啟動](../../packages/cli/src/gateway/index.ts)|啟動指令|驗設定 → 回收殘留工作 → 啟動介面|設定無效中止，重啟再掃描|審查、核准、音訊各有回收規則|
|顯式 [執行紀錄](../../packages/cli/src/gateway/service-control/run-state.ts)|啟動與就緒|無 → starting → ready → 清除|舊紀錄可能缺 release|判讀版本前需確認程序仍活著|
|隱式 [心跳](../../packages/cli/src/gateway/heartbeat.ts)|定時寫入、重啟|更新 → 停寫 → 下次辨識離線與正常關閉標記|缺檔無前次時間，標記讀後消耗|程序存活與心跳時效分開|
|顯式 [健康判定](../../packages/cli/src/gateway/health-verdict.ts)|讀取快照|fresh → aging → stale，更新可恢復|PID 死亡或過期為 down，老化為 degraded|無 socket 資料最多報 running|
|顯式 [連線](../../packages/cli/src/gateway/socket-health.ts)|SDK 事件、pong 逾時|connecting / connected / reconnecting / disconnecting / disconnected|60 秒內至少 3 次 pong 逾時或連續未連線超過 60 秒判異常|只有進出 connected 才重新計時，reset 只清 pong 證據|
|隱式 [重連](../../packages/cli/src/gateway/slack/socket-watchdog.ts)|定時評估|監看 → 強制重連 → 待評估 → 穩定|再異常累加失敗，達限封閉入口並退出|重連中不重入，持續穩定才清失敗數|
|隱式 [上下線通知](../../packages/cli/src/gateway/slack/presence.ts)|啟停、離線恢復|決定略過或廣播 → 有限並行 → 收尾|個別 DM 失敗不阻塞其他收件者|快速重啟有抑制條件|
|隱式 [防休眠](../../packages/cli/src/gateway/keep-awake.ts)|啟停|未啟動 → 子程序 → 已停止|異常結束記錄警告|僅 macOS 啟動|
|隱式 [停收與排空](../../packages/cli/src/gateway/slack/index.ts)|關閉或 watchdog|停收 → 停計時器、等佇列 → 處理背景工作|超時轉中斷通知，個別工作自行善後|審查、音訊、修復另有追蹤集合|
|顯式 [終止](../../packages/cli/src/gateway/terminate.ts)|signal / startup-failed / uncaught / watchdog|閒置 → 選定終止策略 → 排空或中斷 → 結束|致命事件可介入，通知有時間上限|重複相同事件被忽略|
|隱式 [例外處理](../../packages/cli/src/gateway/crash-guard.ts)|程序例外或拒絕|註冊 → 捕捉 → 記錄或終止|未捕捉例外交由終止流程|區分 rejection 與 exception|
|顯式 [診斷](../../packages/cli/src/gateway/doctor.ts)|執行檢查|逐項執行 → pass / warn / fail → 彙整|依失敗項修正後重跑|診斷結果與 daemon 就緒分開|

## 服務控制與部署

|形式與來源|觸發|狀態轉換|失敗與恢復|不變條件或邊界|
|---|---|---|---|---|
|隱式 [控制鎖](../../packages/cli/src/gateway/service-control/lock.ts)|變更服務|建立 → 持有 → finally 釋放|已持有則拒絕，死鎖檔提示人工清理|釋放核對 PID 與啟動時間|
|顯式 [觀測](../../packages/cli/src/gateway/service-control/observe.ts)|控制前與等待中|launchd 工作、plist、PID → 所有權與監管狀態|無法辨識回 unknown|foreign 程序不視為 gateway|
|顯式 [停止與重啟](../../packages/cli/src/gateway/service-control/decide.ts)|stop / restart|已載入走 bootout 或 kickstart，否則停獨立程序或 bootstrap / spawn|未知或外來工作拒絕，停止中等待|替換獨立程序須等原程序退出|
|顯式 [執行與安裝](../../packages/cli/src/gateway/service-control/execute.ts)|install / uninstall、執行控制決策|重查 → 寫入、載入或卸載 → 驗證|狀態變動回 changed，未退出可回 stopping|寫入 plist 不代表已載入，外來工作不卸載|
|隱式 [建置](../../packages/cli/src/gateway/deploy/build.ts)|指定 ref|解析 commit → 暫存建置 → 驗版 → 發布目錄|版本不符中止，既有成品可重用|完成標記區別成品與暫存|
|顯式 [切換與回滾](../../packages/cli/src/gateway/deploy/activate.ts)|activate / rollback|更新 previous、current → 重啟 → 比對 ready 版本|拒絕或失敗視舊連結恢復，可能 rolled-back 或 failed|非此入口可只改連結，回復前比對連結|
|隱式 [清理](../../packages/cli/src/gateway/deploy/prune.ts)|保留策略|列舉 → 排除保護版本 → 清除舊版及過期暫存|目錄不存在回空|保護 current、previous|
|隱式 [授權互斥](../../packages/cli/src/gateway/authorization-lock.ts)|設定寫入或核准|非同步排隊 → 發布帶唯一標記的鎖目錄 → 只釋放自身標記|確認死亡才回收持有人標記，僅空目錄按時間回收，無法確認時拒絕|同程序同步競爭立即失敗，重複釋放不影響接手者|
|隱式 [設定版本](../../packages/cli/src/gateway/config.ts)|讀取、管理指令寫入|載入並記摘要 → 取得鎖 → 比對 → 寫入更新摘要|版本衝突須重讀|已讀快照與磁碟版本比對|
|隱式 [加入專案](../../packages/cli/src/gateway/workspace-repos.ts)|管理員加 repo|鎖定 → 驗證身分與遠端 → 暫存或沿用 → 更新清單 → 複驗|衝突拒絕，finally 清暫存與鎖|發布前重查授權及 manifest|
|隱式 [JSON 異常診斷](../../packages/cli/src/gateway/json-store.ts)|讀取、解析或驗證失敗|辨識錯誤 → 嘗試備份 → 記錄簽章|讀取錯誤略過備份，相同簽章一分鐘內抑制|診斷快取至多 512 筆|
|隱式 [JSON 落盤](../../packages/cli/src/gateway/json-store.ts)|建立或覆寫|準備內容 → 暫存或獨占建立 → 發布|建立衝突回失敗，清理暫存|建立與覆寫語意不同|
|隱式 [稽核記錄](../../packages/cli/src/gateway/monthly-jsonl.ts)|事件及跨月|依月份追加 → 跨檔讀取|寫入失敗累計，讀取跳過壞行|兼讀舊檔，按查詢時間篩選|
|隱式 [日誌輪替](../../packages/cli/src/gateway/log-rotate.ts)|檢查大小|未超限 → 超限 → 輪替|錯誤回報呼叫端|只在觸發檢查時輪替|

## Slack、對話與答案

|形式與來源|觸發|狀態轉換|失敗與恢復|不變條件或邊界|
|---|---|---|---|---|
|隱式 [事件去重](../../packages/cli/src/gateway/slack/envelope-dedup.ts)|收到 envelope|未見 → 記住 → 淘汰最舊|淘汰或重啟後可再處理|每個 adapter 預設保留 2,000 筆|
|隱式 [受眾設定](../../packages/cli/src/gateway/slack/admin-audience.ts)|管理員設定與取消|預設 → 使用者或頻道覆寫 → 移除覆寫|無效類型拒絕，重複取消無作用|移除覆寫保留工作區預設|
|顯式 [案件指令](../../packages/cli/src/gateway/slack/slash-command.ts)|建立、選用或結案|建立或載入 → 頻道選用 → 結案|名稱不合法或案件不存在時提示|僅結束目前選用的案件才清除 activeCase|
|隱式 [頻道案件回合](../../packages/cli/src/gateway/slack/channel-mention.ts)|頻道提及|依 activeCase 分流 → 鎖內存輸入 → 生成 → 套用更新|上下文過長可重試，生成失敗時輸入已存|案件內序列化，顯示文字移除更新區塊|
|隱式 [訊息分流](../../packages/cli/src/gateway/slack/index.ts)|DM、提及、指令|過濾 → 指令、接手回覆或一般對話|無效或封鎖略過，retry 優先找音訊|已處理的專用指令提早返回|
|隱式 [依鍵排隊](../../packages/cli/src/gateway/slack/inflight-queue.ts)|新工作|空 → 執行 → 依序排空 → 刪鍵|滿載拋 QueueFullError|同鍵共用一個 worker|
|隱式 [進度節流](../../packages/cli/src/gateway/throttle.ts)|推送文字|首筆立即送 → 視窗保留最新 → 補送或取消|取消清計時器|尾筆與上次相同則略過|
|隱式 [模擬傳輸](../../packages/cli/src/gateway/slack/dry-run-wrapper.ts)|dry-run 呼叫|攔截寫入 → 模擬回傳、累計 → 報表|未模擬的讀取依包裝器處理|統計隨包裝實例保存|
|顯式 [舊對話遷移](../../packages/cli/src/gateway/conversation/history.ts)|首次開啟|備份 → import-begin → legacy → import-done|中斷可依摘要續作，來源或備份改變則拒絕|完成後以 journal 為準|
|隱式 [事件索引](../../packages/cli/src/gateway/conversation/journal.ts)|讀取、追加|掃描 → 快取 → 驗證檔案 → 追加並更新投影|檔案變更重建，壞行或衝突中止，容量超限淘汰|相同事件 ID 只接受相同內容|
|顯式 [任務投影](../../packages/cli/src/gateway/conversation/task-card.ts)|回放事件|user 待確認 → produced → delivered，證據 unseen / available / unavailable|工具失敗標不可用，未送達保留待確認|產生答案不等於已送達|
|隱式 [會話快照](../../packages/cli/src/gateway/conversation/session-store.ts)|DM 或頻道活動|建立或讀取 → 更新 → 保存及近期清單|歷史另由 journal 復原|使用者與頻道討論串分開存放|
|隱式 [對話回合](../../packages/cli/src/gateway/slack/free-chat-turn.ts)|開始一般問答|登記 → 注入種子與知識 → 裁剪 → 生成 → 查碼或審核 → 送出|無法開始或生成可中止為 unfinished|只在空會話加入預設種子|
|顯式 [長上下文](../../packages/cli/src/gateway/slack/context-retry.ts)|first-call 或 synthesise 溢位|初次 → 縮減 → 再試一次|再失敗分 context / other|非長度錯誤不走縮減|
|隱式 [取得證據](../../packages/cli/src/gateway/slack/source-acquisition.ts)|模型要求查碼|doctor → MRA → 報告、原始碼節錄 → 合成|查詢失敗保留失敗資訊，來源優先模式另走核對|查詢成功與可引用證據分開|
|顯式 [答案查核](../../packages/cli/src/gateway/answer-grounding.ts)|候選答案|審核 → accepted 或修一次再審 → corrected|證據不足、超時、修正無效則 withheld|需要工作區證據時必須有可引用來源|
|顯式 [送達](../../packages/cli/src/gateway/slack/answer-delivery.ts)|更新 Slack 回覆|已產生 → 更新 → delivered|例外或未確認寫 failure 並拋錯|只接受 ok 為 true|
|顯式 [附件](../../packages/cli/src/gateway/attachments/ingest.ts)|收到多檔|分類 → 下載 → 抽取 → ok / skipped|超時、過大或不支援逐檔略過|已有同串檔案先去重，音訊另處理|
|隱式 [附件快取](../../packages/cli/src/gateway/attachments/store.ts)|保存與重讀|未見 → 追加 → 後續載入|壞行及空文字略過|按 threadKey、fileId 判重|

## 音訊與知識

|形式與來源|觸發|狀態轉換|失敗與恢復|不變條件或邊界|
|---|---|---|---|---|
|隱式 [首次告知](../../packages/cli/src/gateway/audio/consent.ts)|音訊上傳|無標記 → 寫標記 → 呼叫端發通知|發送失敗仍可能留下標記|按 scope 去重，標記不證明送達|
|隱式 [檔案認領](../../packages/cli/src/gateway/audio/claim.ts)|收到檔案或 retry|獨占建立 → 處理 → 成功保留|失敗釋放，啟動掃除過期或無法解析紀錄|相同 fileId 有標記即略過，完成與執行中共用格式|
|隱式 [音訊工作](../../packages/cli/src/gateway/audio/coordinator.ts)|通過設定及認領|登記 → 下載、探測 → 預扣 → 轉錄 → 摘要 → 發布|關機中斷，retry 先檢查本機執行集合|發布中的摘要另追蹤，finally 清暫存|
|隱式 [用量](../../packages/cli/src/gateway/audio/quota.ts)|預扣、退款|鎖定 UTC 月份 → 匯入或讀取帳本 → 檢查上限 → 原子替換帳本|無可用轉錄退回原期別，帳本異常停止預扣|月額由日額加上舊帳差額推算，退款不超過本人的當日用量|
|顯式 [分段轉錄](../../packages/cli/src/gateway/audio/transcribe.ts)|開始轉錄|分段 → 逐段嘗試 → 完整、部分或失敗|可重試的轉錄錯誤退避，非 429 的 4xx 立即停止該段重試|部分產出仍計費|
|隱式 [摘要入庫](../../packages/cli/src/gateway/audio/atom-marker.ts)|摘要收到書本反應|標記 → 認領 → 存 approved → 刪標記|寫入失敗還原，已有同串知識略過|僅上傳者或管理員可操作|
|隱式 [轉交人工](../../packages/cli/src/gateway/slack/escalation.ts)|要求協助、回覆、定時掃描|等待 → 提醒 → 認領回答或過期|入庫前失敗歸還，逾期可回覆一次遲答提示|只接受被點名者，提醒先記錄再發送|
|隱式 [轉交保存](../../packages/cli/src/gateway/conversation/session-store.ts)|認領、到期、啟動清掃|待答檔 → 取走或移到已關閉 → 清除|並行取走後其餘請求略過|過期紀錄與待答清單分離|
|顯式 [知識審核](../../packages/cli/src/gateway/knowledge/atoms.ts)|建檔、核准或刪除|pending → approved 或刪除，音訊可直接核准|找不到唯一 ID 不變更，重複核准沿用|檢索另受過期及範圍限制|
|隱式 [反應分流](../../packages/cli/src/gateway/slack/reaction-router.ts)|reaction_added|審查、核准、音訊、開單或知識回饋|找不到 atom 時負評可查引用紀錄|一般知識核准與拒絕核對貢獻者|
|隱式 [引用統計](../../packages/cli/src/gateway/knowledge/atom-telemetry.ts)|引用或負面回饋|累計次數與最近時間 → 持久化|失敗略過，不中斷對話|質疑去重保留最近 2,000 個鍵|
|隱式 [排名索引](../../packages/cli/src/gateway/knowledge/atom-index.ts)|查詢|檢查快取 → 建立或沿用 → 排名|無排名命中改用詞彙比對|用檔案數與最近修改時間偵測變化|
|隱式 [可見性](../../packages/cli/src/gateway/slack/atom-access.ts)|注入知識前|查公開狀態及成員 → 快取 → 到期重查|無法驗證受限來源時不放行|受限來源另檢查目的頻道|
|隱式 [頻道與擷取](../../packages/cli/src/gateway/knowledge-threads/operations.ts)|加入、改專案、擷取或更新|查工作區 → 檢查讀取權 → 加入清單 → 擷取|拒絕不同工作區，批次記錄各筆失敗|未列入需指定專案才可自動加入|
|顯式 [分頁](../../packages/cli/src/gateway/knowledge-threads/reader.ts)|讀討論串|定位根訊息 → 逐頁去重 → complete / partial|首頁失敗 unavailable，後頁缺漏標 partial，限流依預算重試|依 ts 去重並核對回覆數|
|顯式 [快照與遺忘](../../packages/cli/src/gateway/knowledge-threads/store.ts)|擷取、儲存、forget|取票 → 讀取 → 鎖內比對 → 建立、更新或不變|鎖忙重試，損壞拒寫，舊票可回 forgotten / superseded|部分結果不覆蓋完整快照，遺忘阻止較舊擷取回寫|

## PR、開單與修復

|形式與來源|觸發|狀態轉換|失敗與恢復|不變條件或邊界|
|---|---|---|---|---|
|隱式 [審查入口](../../packages/cli/src/gateway/slack/review.ts)|指令、反應、retry / rerun|讀訊息與串 → 解析 PR → 交給 runner|無法讀取或無目標回報|重跑與一般重試有不同去重條件|
|顯式 [容量](../../packages/cli/src/gateway/slack/review-admission.ts)|請求執行|檢查全域 → 個人 → 同專案 → 放行或拒絕|可登記候補通知，空位釋出再提示|通知不自動替使用者重跑|
|顯式 [認領](../../packages/cli/src/gateway/review/claim.ts)|解析出 PR 與版本|none → running → finalized，階段 claimed → child-started → posting|失主可成 unsettled 或 interrupted，壞檔 unreadable|完成紀錄去重，普通釋放須仍持有|
|顯式 [對帳](../../packages/cli/src/gateway/review/claim.ts)|啟動或再次請求|查 run → found / none / pending / unknown|找到則完成，確定無結果釋放，其餘保留 unconfirmed|同 runId 才能結算，posting 有等待期|
|隱式 [工作目錄](../../packages/cli/src/gateway/review/workspace.ts)|審查啟動與結束|準備隔離工作區 → 使用 → 清理|啟動掃描殘留目錄|按執行個體隔離|
|隱式 [審查生命週期](../../packages/cli/src/gateway/slack/review-runner.ts)|取得名額與認領|建 PKB → 準備工作區 → 選擇性取歷史 → 分析 → 發布 → 收尾|關機取消，失敗依階段對帳或釋放，換 head 可再跑|已發布不因後續通知失敗重送|
|顯式 [進度](../../packages/cli/src/gateway/slack/review-progress.ts)|子程序輸出、計時器|prepare → history → pkb → analyze → posting → done|可自動推進，更新失敗可另發結果|顯示進度不代表已發布|
|隱式 [分析重試](../../packages/cli/src/gateway/slack/review-backend.ts)|MRA 失敗或不完整|初次 → 退避 → 可再試一次|不可恢復、取消或不准重試則停止|重試前再查是否允許|
|顯式 [發布審查](../../packages/cli/src/gateway/slack/review-backend.ts)|協定 v1 結果|重驗政策、身分與 head → POST → 確認|回應不明查 GitHub，可恢復或標未確認|head 已變不發布舊分析|
|隱式 [核准邀請](../../packages/cli/src/gateway/review/approval.ts)|可核准結果、確認、啟動清掃|可用 → 預留 → posting → consumed|發送前可歸還，可能已送轉 pending-reconcile，過期或被取代關閉|同串有預留時禁止另存邀請|
|隱式 [核准執行](../../packages/cli/src/gateway/slack/review-approve-flow.ts)|管理員確認|先對帳 → 預留 → 鎖內複驗 → 發布|不確定時保留，確認不存在且過等待期才可恢復|限單一目標，複驗身分、政策、token、head 和 base|
|隱式 [回報](../../packages/cli/src/gateway/slack/issue.ts)|指令或開單反應|同鍵排他 → 擷取對話 → 建候選 → 授權 → 開單|已開單沿用 URL，忙碌或權限不足回報|自動修復另受並行上限與關機控制|
|隱式 [開單與修復認領](../../packages/cli/src/gateway/issue-candidate.ts)|開單、修復或回收|候選 → .claiming / .repairing → 寫 URL → 還原檔名|已有 URL 補完成，過舊修復可釋放，過舊開單提示人工查核|兩種認領各用自己的完成欄位|
|隱式 [修復 PR](../../packages/cli/src/gateway/slack/auto-fix.ts)|已開單且要求修復|準備分支 → Codex → 驗差異 → 推送 → 草稿 PR|超限、敏感路徑或機密阻止推送，關機可中斷|推送成功與建立 PR 分兩步|
|隱式 [示範資料](../../packages/cli/src/gateway/demo-seed.ts)|seed / unseed|無 → 建立已標記 atom → 移除|已存在則略過|依示範標籤辨識|
|隱式 [範例專案](../../packages/cli/src/gateway/acme-ads-seed.ts)|seed / unseed|空 → 批次建檔 → 清除|已有項目即略過，部分建立不自動補齊|使用專案專屬標籤|
|隱式 [展示劇本](../../packages/cli/src/gateway/demo/demo-runner.ts)|逐題執行|張貼 → 等符合事件 → 讀回覆 → 下一題|逾時記錄後繼續|dry-run 不發送|

## 跨模組的等待與重試

|形式與來源|觸發|狀態轉換|失敗與恢復|不變條件或邊界|
|---|---|---|---|---|
|隱式 [診斷請求](../../packages/cli/src/gateway/slack/doctor-client.ts)|檢查 Slack|計算剩餘時間 → 呼叫 → 回傳或退避|僅部分傳輸錯誤重試一次，期限不足則停止|每次送出前重查中止與期限，SDK 不另行重試|
|顯式 [討論串讀權](../../packages/cli/src/gateway/knowledge-threads/read-check.ts)|驗證頻道|讀最新訊息 → 空頻道或嘗試讀回覆 → 結果|失敗轉成分類錯誤|空頻道尚未驗證 replies 權限|
|隱式 [並行廣播](../../packages/cli/src/gateway/slack/concurrency.ts)|收到工作清單|排隊 → 有限個 worker 領取 → 耗盡|單一任務失敗不會中止其他通知|整批結束不保證每則送達|
|隱式 [附件下載](../../packages/cli/src/gateway/attachments/download.ts)|檔案通過分類|檢查來源 → 讀串流 → 累積位元組 → 完成|超量取消讀取，拒絕錯誤主機與轉址|以實收大小限制下載|
|隱式 [音訊下載](../../packages/cli/src/gateway/audio/download-stream.ts)|音訊任務啟動|檢查主機與大小 → 逐段寫暫存 → 結束|超量或中斷時取消讀取、清理寫入端|每次寫入完成才讀下一段|
