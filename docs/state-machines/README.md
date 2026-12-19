# 狀態機索引

每列描述一個能獨立等待、失敗、重試、取消或重設的流程。同一流程跨檔案時，以控制轉移的程式為入口。先找觸發事件，再查失敗時應保留的資料與重試前提。

| 範圍 | 全部流程 | 隱含流程 | 適合追查 |
|---|---:|---:|---|
| [Desktop](desktop.md) | 31 | 24 | 串流、表單、工作區、IPC、動畫 |
| [Gateway](gateway.md) | 83 | 57 | Slack、知識、審查、程序與音訊 |
| [CLI、套件與維運](cli.md) | 63 | 47 | 對話、工具、同步、建置、部署 |
| [文件網站](site.md) | 6 | 4 | 導覽、載入、主題、語系 |
| 合計 | 183 | 132 | 另有 47 個顯式、2 個混合及 2 個提示詞流程 |

隱含狀態由旗標、檔案、計時器或非同步操作的先後順序決定。混合流程同時依賴具名狀態與隱含條件。兩個提示詞流程只描述模型應遵循的步驟。這是對目前專案原始碼的人工盤點，未展開第三方函式庫內部狀態，也無法證明不存在未觸發的事件交錯。

## 從代理或命令列查詢

在專案根目錄執行。第一行驗證來源檔案、表格和分類後輸出 JSON。第二行需要 jq。

```sh
node scripts/state-machines.mjs
node scripts/state-machines.mjs | jq '.[] | select(.kind == "implicit" and .area == "desktop") | {name,sources,transitions,recovery,constraint}'
```

修改狀態轉移時，同步更新對應表格。新增一種等待狀態時，至少驗證成功、失敗、離開後回覆及被新操作取代。工具只讀取索引，不會從新程式碼自動推斷流程。

## 已重現的儲存競態

舊版的 `Current` 規則要求「寫入完成後，重新開啟不能套用舊快照」。TLC 找到最短反例，Electron 也重現了相同結果。

1. 寫入進行中，從搜尋選取同一文件。
2. 讀取提前完成，得到舊標題 `Saved with shortcut`。
3. 寫入完成，磁碟標題已改為 `Reopened snapshot`，畫面仍顯示舊標題。

### 舊版的完整轉移

```mermaid
stateDiagram-v2
  state "Legend" as legend {
    lg0: Breaks Current
    lg1: Path to the Current bug
  }
  class lg0 breaks
  class lg1 bugPath
  s0: write="Saving" read="Idle"
  s1: write="Saved" read="Idle"
  s2: write="Saving" read="Reading"
  s3: write="Saved" read="Reading"
  s4: write="Saving" read="Stale"
  s5: write="Saved" read="Fresh"
  s6: write="Saved" read="Stale"
  [*] --> s0
  s0 --> s1: Commit
  s0 --> s2: Select
  s1 --> s3: Select
  s2 --> s3: Commit
  s2 --> s4: Receive
  s3 --> s5: Receive
  s4 --> s6: Commit
  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834
  class s0 bugPath
  class s2 bugPath
  class s4 bugPath
  class s6 breaks
  class s6 bugPath
```

### 修正版的完整轉移

現在 [DocumentRequests](../../apps/desktop/src/renderer/src/workspace-document.ts) 在開始儲存時使較早的讀取失效。之後的選取等待寫入結束，且只有最新、未取消的選取能生效。失敗時也會解除等待，未儲存修改仍受換檔確認保護。

```mermaid
stateDiagram-v2
  s0: write="Saving" read="Idle"
  s1: write="Saved" read="Idle"
  s2: write="Saving" read="Waiting"
  s3: write="Saved" read="Reading"
  s4: write="Saved" read="Waiting"
  s5: write="Saved" read="Fresh"
  [*] --> s0
  s0 --> s1: Commit
  s0 --> s2: Select
  s1 --> s3: Select
  s2 --> s4: Commit
  s3 --> s5: Receive
  s4 --> s3: Resume
```

[模型](models/Reopen.tla) 限於一次成功寫入、一次同檔重開與讀取回覆。修正後可達 6 個狀態，未違反 Current 或遇到死鎖。圖省略結束後的自迴圈。寫入失敗、取消、多次選取和編輯期間的內容變動由[單元測試](../../apps/desktop/test/workspace-document.test.ts)與[正式建置操作測試](../../apps/desktop/test/smoke.cjs)另行檢查。外部程序改寫檔案不在模型內。

用 pstack 的 statechart 執行檔重建完整圖表。第一次預期回報反例。輸出目錄須為空或尚未建立。

```sh
cd docs/state-machines/models
statechart Reopen.tla --config before.cfg --out /tmp/pmk-before
statechart Reopen.tla --config after.cfg --out /tmp/pmk-after
```

## 已驗證的授權鎖交接

[授權鎖](../../packages/cli/src/gateway/authorization-lock.ts) 每次取得鎖都建立唯一標記。舊持有者延遲釋放時只能移除自己的標記。[回歸測試](../../packages/cli/test/authorization-lock.test.ts) 涵蓋同 PID 重新取鎖、另一程序競爭、持有者離開及權限不足。升級前須先停止舊版寫入程序，詳見[維運說明](../../apps/docs/i18n/zh-TW/docusaurus-plugin-content-docs/current/gateway/lifecycle.md)。

## 已驗證的音訊用量

[月帳本](../../packages/cli/src/gateway/audio/quota.ts) 在同一把月鎖內檢查與更新每日用量，並從每日用量推算月總額。[測試](../../packages/cli/test/audio-quota.test.ts) 涵蓋跨月退回、寫入中斷與兩個程序競爭最後一分鐘。這只能保證本機帳目一致，無法判斷程序中斷前外部服務是否完成轉錄。升級與復原請見[維運說明](../../apps/docs/i18n/zh-TW/docusaurus-plugin-content-docs/current/gateway/lifecycle.md)。

## 已驗證的連續斷線計時

[連線健康](../../packages/cli/src/gateway/socket-health.ts) 保留最新 SDK 狀態，並從啟動或最近一次離開 `connected` 時起計算連續未連線時間。只有恢復 `connected` 才結束這段計時。重複的 `connected` 事件不會縮短已累積的穩定時間。

[Watchdog 測試](../../packages/cli/test/socket-watchdog.test.ts) 模擬第 1 秒斷線，之後每 30 秒檢查。第 30、60 秒仍在寬限期，第 90 秒已連續中斷 89 秒，觸發一次重連。第 91 秒恢復連線，第 120 秒不再重連。另有獨立的 pong 逾時判定。

## 已驗證的備份匯入取消

[備份匯入](../../apps/desktop/src/renderer/src/chat/dialogs.tsx) 只接受目前「資料與儲存」分頁的最新選擇。關閉設定、離開分頁或改選檔案後，原檔可能仍在背景讀取，但讀取完成或失敗時都不再觸發提示、顯示錯誤或取代資料。重開分頁也不會恢復舊請求。

[Electron 操作測試](../../apps/desktop/test/smoke.cjs) 控制多次讀取的完成順序，並驗證拒絕取代、格式錯誤、20 MiB 上限及重新選檔。有效備份仍須使用者確認，聊天回覆進行中仍會拒絕取代。
