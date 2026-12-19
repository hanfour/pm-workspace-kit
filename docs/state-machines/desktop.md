# 桌面端狀態機

[入口](../../apps/desktop/src/renderer/src/main.tsx) 掛載 [App](../../apps/desktop/src/renderer/src/App.tsx)，實際使用 [ChatApp][app]，按需載入 [Workspace][ws]。下表以「明」標出有具名狀態值或聯集型別的流程，以「隱」標出由旗標、資料、計時器、事件或 Promise 推導的流程。箭頭表示可能的轉移，允許跳過中間畫面。

## Electron、preload 與 IPC

| 流程與來源 | 觸發與狀態 | 失敗與復原 | 不變條件與邊界 |
| --- | --- | --- | --- |
| 隱 · [應用程式與視窗][main] | 啟動補 PATH → ready 註冊 IPC → 隱藏視窗載入開發 URL 或打包 HTML → ready-to-show 顯示 | 載入失敗記錄日誌，沒有自動重試 | 最後視窗關閉後，macOS 留在背景，activate 且無視窗才重建，其餘平台結束 |
| 隱 · [導覽][main]、[網址判斷][security] | 開窗、導覽或重新導向 → 比對 → 留在可信文件或攔截 | 無效網址拒絕，外部 HTTP(S) 開窗或導覽交系統瀏覽器 | 一律拒絕新視窗，非信任重新導向直接攔截，比對只忽略 hash |
| 隱 · [橋接][pre]、[呼叫端檢查][trust] | 文件載入 → 核對預期 URL → 隔離環境透過 contextBridge 暴露 API，非隔離分支直接指派 | 暴露失敗記錄錯誤，缺橋接時可重啟，未通過檢查的 IPC 拋錯 | 每次處理 IPC 都驗證主框架身分、框架 URL 與 webContents URL |
| 隱 · [根目錄][root]、[目錄樹][fs] | 啟動向上尋找 .git → 固定根目錄，列舉時讀取追蹤清單 → 遞迴建樹 | 找不到根目錄用起點，Git 失敗視檔案為未追蹤，列目錄失敗由呼叫端顯示 | 排除指定目錄與多數隱藏項目，深度達 6 後不再遞迴 |
| 隱 · [檔案讀寫][fs] | 收到路徑 → 驗證字面路徑與最近存在祖先的實際路徑 → 讀 UTF-8 或建目錄、寫入、stat | 越界或 I/O 失敗拒絕請求，stat 失敗時寫入可能已完成 | 檢查先於 I/O，沒有原子替換或版本比對 |
| 隱 · [金鑰與模型][llm] | status 或 chat → 載入設定 → 缺金鑰才嘗試解密本機值 → 解析 provider | 解密失敗當作缺值，解析失敗回 none 與提示或拒絕聊天 | 每次請求重新解析，空白金鑰或無法加密時拒絕儲存，解析成功不保證對話成功 |
| 隱 · [串流訂閱][pre]、[請求鎖][llm] | 建 UUID 頻道 → 先訂閱再 invoke → 主程序依 sender 上鎖 → 轉送片段 → 完成 | 重入或無 provider 會拒絕，已取得的鎖與訂閱各由 finally 釋放 | 同一 webContents 的兩個聊天入口共用一把鎖，離開面板不會取消 IPC，未結束的請求仍佔鎖 |

## 主聊天與資料

| 流程與來源 | 觸發與狀態 | 失敗與復原 | 不變條件與邊界 |
| --- | --- | --- | --- |
| 隱 · [載入與遷移][store] | 啟動或匯入 → 驗證 v1 → 補角色、偏好與 activeId → 可用 | 無紀錄用預設，無效資料拋錯，找不到選取項回第一個 Bot | Bot 清單非空、ID 唯一，舊預設的名稱、說明與指令未修改才自動換文案 |
| 隱 · [本機保存][app] | 可寫 → 資料變更後等待 250 ms 或 pagehide 立即寫 → 已保存 | 讀取失敗改用暫存預設並停寫，確認使用新資料才恢復。寫入失敗顯示備份提示，下次變更再試 | 新變更取消舊計時器，只保存 ChatState，草稿、待送附件與串流片段不落盤 |
| 隱 · [備份][dialogs]、[替換資料][app] | 選檔 → 限 20 MiB → 讀取與驗證 → 確認 → 替換並清空草稿、附件、錯誤 | 拒絕、解析失敗或主聊天忙碌時保留目前資料，可重新選檔 | 關閉設定未取消已開始的讀檔。匯出無效原始資料或目前狀態後約 1 秒撤銷 Blob URL |
| 隱 · [連線][app]、[設定表單][dialogs] | 掛載 checking → provider 名稱或 none。輸入金鑰 → busy → 已儲存、清空輸入 → 重查 | 寫入失敗顯示錯誤並解除 busy，none 可手動重查或儲存金鑰 | 手動重查沿用舊狀態直到回覆，已儲存與已連線分開表示 |
| 明 · [FirstRun][first]（未掛載） | probing → need-auth → saving → probing → ok，亦可直接重查 | 缺橋接、探測或保存失敗回 need-auth | 成功呼叫 onResolved 並隱藏，現行入口使用設定對話框 |
| 隱 · [Bot 編輯][dialogs]、[選取與刪除][app] | 新增或編輯 → 選角色 → 儲存並選取。可切換釘選，確認後清空訊息或刪除並選第一個 | 空白名稱不能提交，取消保留原資料，回覆中的 Bot 禁止清空與刪除 | 最後一個 Bot 不能刪。切換角色只替換空白或原預設欄位，編輯提交保留最新訊息 |
| 隱 · [輸入與附件][app] | 每個 Bot 分別維護草稿、組字與否由輸入框追蹤。檔案讀取成功 → 附加 → 手動移除或送出清空 | 空白、組字中按 Enter、Shift+Enter 不觸發一般 Enter 送出，附件超長截斷並提示 | 每 Bot 一份待送附件，最多 24,000 個 UTF-16 碼元，只讀取該 ID 自有屬性 |
| 隱 · [送出與重試][app]、[歷史裁剪][store] | 閒置 → 新增 user → 等待 → 按畫面更新串流 → 完整回覆寫入 assistant → 閒置 | checking 或已有請求時略過，none 轉設定。失敗或空回覆丟棄片段，重試沿用末筆 user | 主聊天一次一筆，切換 Bot 仍寫回原 ID。預設 80,000 碼元預算從最舊回合移除，至少保留末筆 |
| 隱 · [捲動與提示][app] | 距底部小於 100 px 時跟隨，切換 Bot、視圖或送出恢復跟隨。複製成功提示 1.8 秒，一般通知 5 秒 | 剪貼簿失敗提示手動複製 | 通知變更清除舊計時器，複製提示的舊計時器可能提早清掉新提示 |

## 導覽與工作區

| 流程與來源 | 觸發與狀態 | 失敗與復原 | 不變條件與邊界 |
| --- | --- | --- | --- |
| 明 · [選單與對話框][app]、[焦點][ui] | 選單關閉 ↔ profile 或 bot，方向鍵循環。對話框關閉 ↔ search、bot、settings 或 confirm | Escape、點外部或取消關閉，原焦點元素仍連接才還原 | 各自同時最多一個，對話框 Tab 循環，快捷鍵開搜尋或設定會關閉選單並讓舊讀取失效 |
| 明 · [偏好][store]、[設定分頁][dialogs] | general、connection、data、about 切換。名稱、語言、強調色、拼字、動態及主題切換即更新 | 未提供的翻譯沿用原文，載入缺少偏好時補預設 | system 主題跟隨系統深淺色，關閉設定不復原偏好 |
| 隱 · [搜尋][dialogs] | 開啟 → 載入清單 → 有結果或空。all 與 pages、關鍵字改變重設選取，方向鍵移動、Enter 或快捷鍵選取 | 列舉失敗顯示錯誤，重新開啟再載入，卸載忽略回覆 | 附件與工作區搜尋初始只查文件，檔案依副檔名篩選，最多顯示 50 筆 |
| 隱 · [切換視圖][app]、[換檔][ws] | 聊天 → 延遲載入 → 空白或指定文件工作區 → 返回聊天 | 有修改時換檔或返回需確認，取消維持文件。延遲載入只提供等待畫面 | 主聊天仍掛載，返回取消待處理讀取並清除初始檔案，應用程式關窗沒有同等確認 |
| 隱 · [檔案樹][tree] | 掛載列舉 → 顯示，逐目錄展開或收合 → 點檔讀取 | 列舉失敗可重開工作區，讀檔失敗保留舊文件並可再選 | 第一層預設展開，儲存中停用檔案按鈕，開檔使用最新回呼 |
| 隱 · [讀取順序][doc]、[搜尋開檔][app] | startRead 遞增世代 → 等待寫入結束 → 讀取 → 最新結果生效。新請求或 cancel 使舊世代失效 | 過期成功與錯誤都忽略，當前錯誤顯示於檔案樹或通知 | 搜尋、附件與樹共用世代，取消只抑制結果，不終止底層讀取 |
| 明 · [工作模式][ws] | author 編輯與預覽 ↔ stakeholder 唯讀預覽，寫入 pmk.mode | 缺值或非法模式回 author，儲存空間存取例外未攔截 | 切換保留工作區文件，唯讀模式未掛載編輯器 |
| 隱 · [文件快照][doc]、[儲存][ws] | 開檔建立 session → 內容不同為 dirty → 按鈕或快捷鍵寫入快照 → 更新基準 | 失敗保留修改並顯示同 session 錯誤，可重試。無路徑、無修改或寫入中拒絕儲存 | 回執須符合 session 與路徑，只確認快照內容，寫入期間新增修改仍為 dirty。開始寫入使先前讀取失效，成功與失敗都會解除等待 |
| 隱 · [Monaco][editor]、[診斷][lint] | 掛載或內容變更 → 解析 front matter → 覆蓋警告標記 | YAML 錯誤、PRD 必填欄位或編號異常產生警告，修正後重算 | 警告不阻止儲存，快捷鍵取最新 save 回呼 |
| 明 · [預覽][preview] | rendered 顯示 Markdown ↔ graph 顯示本文件關聯 ↔ chat 掛載聊天 | 缺少或損壞 front matter、無關聯時圖中顯示占位文字 | 切走 chat 即卸載該聊天，單純換檔可沿用同一面板 |
| 隱 · [Mermaid][mermaid] | 圖表變更 → 按需載入繪圖模組 → 非同步繪製 → SVG 或錯誤 | 修改圖表即可從錯誤狀態重新繪製，無須切換分頁 | 只顯示對應目前圖表的結果，[繪圖模組](../../apps/desktop/src/renderer/src/components/render-mermaid.ts) 使用 strict 模式 |
| 明＋隱 · [文件聊天][panel] | discuss、debug、tdd 選提示詞。可附目前內容 → 送出 → assistant 占位 → 串流 → 完整取代 | 失敗移除占位、保留 user 並解除忙碌，可再送。閒置可重設對話 | 各模式共用面板歷史，送出採當時內容與模式，與主聊天歷史分離 |

## 角色與動畫

| 流程與來源 | 觸發與狀態 | 失敗與復原 | 不變條件與邊界 |
| --- | --- | --- | --- |
| 明 · [頭像][icons]、[聊天活動][app] | idle → thinking → replying → done → 約 2.5 秒後 idle | 失敗清除串流，無片段時可略過 replying | 主聊天非選取角色、關閉動態、系統減少動態、對話框或工作區開啟時使用 none，角色編輯預覽另判斷 |
| 隱 · [Duck][duck]、[其他角色][art]、[畫布][avatar] | 初次請求 → 共用待載入 Promise → 圖層就緒 → 以最新活動啟動動畫 | 圖層失敗清快取，初始化失敗顯示靜態圖，重新掛載可再試 | 每個角色分開快取，卸載忽略晚到結果並銷毀動畫 |
| 隱 · [繪製迴圈][face] | 可見時排程 → 繪製 → 再排程，背景或離開視口暫停，再次可見恢復 | 停止清除時間基準，卸載移除監聽和觀察器 | 每個畫布最多一個待執行動畫幀，游標離開或 1.8 秒無移動後停止追蹤 |
| 明＋隱 · [姿態][pose] | 閒置輪替四種變化，定時閉眼再張開。思考固定視線、回覆動嘴、完成眨單眼後回閒置 | 非有限或負時間增量當零，插值每步最多 0.05 秒 | 同活動不重設起點，切換清除閒置變化，done 暫停一般眨眼 |

[main]: ../../apps/desktop/src/main/index.ts
[security]: ../../apps/desktop/src/security.ts
[pre]: ../../apps/desktop/src/preload/index.ts
[trust]: ../../apps/desktop/src/main/ipc/trust.ts
[root]: ../../apps/desktop/src/main/workspace.ts
[fs]: ../../apps/desktop/src/main/ipc/fs.ts
[llm]: ../../apps/desktop/src/main/ipc/llm.ts
[app]: ../../apps/desktop/src/renderer/src/ChatApp.tsx
[ws]: ../../apps/desktop/src/renderer/src/Workspace.tsx
[store]: ../../apps/desktop/src/renderer/src/chat/store.ts
[dialogs]: ../../apps/desktop/src/renderer/src/chat/dialogs.tsx
[first]: ../../apps/desktop/src/renderer/src/components/FirstRun.tsx
[ui]: ../../apps/desktop/src/renderer/src/chat/ui.tsx
[tree]: ../../apps/desktop/src/renderer/src/components/FileTree.tsx
[doc]: ../../apps/desktop/src/renderer/src/workspace-document.ts
[editor]: ../../apps/desktop/src/renderer/src/components/Editor.tsx
[lint]: ../../apps/desktop/src/renderer/src/lint/frontmatter.ts
[preview]: ../../apps/desktop/src/renderer/src/components/Preview.tsx
[mermaid]: ../../apps/desktop/src/renderer/src/components/MermaidBlock.tsx
[panel]: ../../apps/desktop/src/renderer/src/components/ChatPanel.tsx
[icons]: ../../apps/desktop/src/renderer/src/chat/icons.tsx
[duck]: ../../apps/desktop/src/renderer/src/chat/duck-art.ts
[art]: ../../apps/desktop/src/renderer/src/chat/character-motion-art.ts
[avatar]: ../../apps/desktop/src/renderer/src/chat/AnimatedAvatar.tsx
[face]: ../../apps/desktop/src/renderer/src/chat/face-animator.ts
[pose]: ../../apps/desktop/src/renderer/src/chat/duck-pose.ts
