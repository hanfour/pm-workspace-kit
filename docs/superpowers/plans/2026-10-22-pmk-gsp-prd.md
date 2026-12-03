# PMK PRD 能力接入 GSP Desktop

目標：在 React／TypeScript 專案 `/Users/hanfourhuang/Projects/gsp-desktop` 的同一個 PM 助理對話裡，完成需求討論、明確產生 PRD、由 PMK 保存，再於既有文件面板顯示成果。

## 架構審查

依使用者 AGENTS 規則 A，先以初步 Plan 交由 architect 審查，再補核確定的 GSP 目標與保存策略。實際角色為 architect，工具設定模型 `gpt-6.1-sol`、推理強度 high；審查僅讀取與分析，未修改程式或執行測試。工具未提供可核實的 OS 唯讀沙箱設定。審查材料與結果位於 `/tmp/pmk-gsp-prd-20261022/` 及該任務的 architect 訊息。

審查要求已納入：服務入口獨立、模型由 GSP 持有、保存 operation 固定目標及內容、提交後不能誤報取消、保存後的對話掛接可恢復、PMK draft 與 GSP 原生文件區塊格式不競爭。

## 執行順序

1. 在 PMK 建立無 import 副作用的 PRD leaf API：prepare 回傳 interview／draft 指示；save 驗證完整回覆與 YAML、只於 frontmatter 蓋上權威文件 ID，回傳 `{docId,title,path,content}`。CLI propose 共用保存邊界，其他命令不重構。
2. 以一次請求／回應、protocol version 1 的 JSON stdio bridge 包裝 prepare／save。限制輸入與輸出大小，結構化錯誤；stdout 僅為 JSON。用既有 esbuild 產出自足的 CJS artifact 與來源 digest，供 GSP 的 `resources/pmk/` 打包。
3. 保存先建立永久 ID reservation，再以原子方式建立固定 operation journal，包含最終檔名、stamped content／hash、文件 ID。最終檔名帶 docId，避免不同 operation 的同標題競爭。完整暫存檔以 exclusive hardlink 發布；同一 operation 重試重播相同計畫與文件，對既有內容不符則明確拒絕。ID 可跳號，不重用。
4. 在 GSP 加入單一 PM 助理模板與明確「產生 PRD」動作。保留既有對話 endpoint、protocol、model、串流及附件脈絡。PM workflow 使用 PMK prepare 的唯一輸出格式，draft 不套用 `gsp-document`／圖片區塊保存器。
5. 保存資料夾由可信主程序的原生選擇器取得。第一次 save 前持久化 `{operationId,conversationId,messageId,canonicalWorkspace,rawDraft/hash}`；之後重試使用此快照，不讀更新後的資料夾設定。文件插入與唯一 operation mapping 同一 DB 交易；保存成功但對話掛接失敗時，可用同一 operation 重取結果。對話已刪除則保留已保存檔案、不重建對話。
6. GSP 主程序用固定絕對 bridge 路徑與 Electron 自帶的 Node runtime 啟動 worker，`shell:false`、`ELECTRON_RUN_AS_NODE=1`，不依賴外部 Node 或全域 pmk。正式入口為 `app.getAppPath()/resources/pmk/prd-bridge.cjs`；不接受 renderer 提供命令、憑證或任意保存路徑。驗證開發版與打包後入口；若只完成其中一種，交付需明列缺口。
7. 執行 PMK 邊界／跨程序測試、CLI 相容性及 GSP DB／協定／UI 驗證。使用本機模型 fixture、暫存資料與選定測試目錄，避免真實憑證、資料與模型額度。依規則 B，任何測試失敗先暫停程式修改並交 architect 排查；完成前依規則 C 做 diff 與邊界補核。

## 執行與發布隔離

PMK source/build 驗證使用 `/tmp/pmk-gsp-prd-20261022/pmk`；GSP 使用同目錄下的獨立 checkout。PMK bundle 由此輸出至測試 GSP 的 `resources/pmk/`，建置不寫入現行 gateway 的任何 dist。

運行中的 gateway 為 `/Users/hanfourhuang/.pmk/releases/0.46.2-68242b3`，不在本次改動或部署範圍。最終將可審查的來源與生成 bridge 套用回兩個原始專案；不提交、推送或部署新版本。

## 驗收邊界

正常流程、多輪需求脈絡、模型／端點不變、缺 marker／格式錯誤、同標題與不同程序 ID 競爭、operation 重試／回傳遺失、journal／file／receipt 各提交邊界、保存後 DB 掛接失敗、取消跨越提交、切換／刪除對話、一般聊天與既有文件功能均需覆蓋。

發布只允許使用者選定的可信 root 下的新文件。root 正規化後拒絕子路徑與 journal 的 symlink；不宣稱可防禦另一個具有同等本機檔案權限的程序在檢查與寫入間惡意替換整個目錄樹。hardlink 不支援／跨裝置／權限錯誤直接失敗，不退回覆寫。
