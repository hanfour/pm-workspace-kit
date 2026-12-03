# GSP Desktop 的 PM 助理

整合目標是 `/Users/hanfourhuang/Projects/gsp-desktop`（React／TypeScript）。GSP 負責訪談介面、既有模型連線與串流；PMK 提供訪談／產出指示及 PRD 格式驗證、編號、保存。無須啟動 PMK gateway，也不使用 Slack review 的服務端口。

## 使用

1. 在 GSP 側欄選「PM 助理 · 需求與 PRD」，使用目前設定的模型建立對話。
2. 討論使用者、問題、範圍與驗收條件。這時不會保存 PRD。
3. 按「產生 PRD」。首次由系統選擇器選定工作區，文件保存在其中的 `docs/prds/`。
4. 完整回覆通過驗證後，對話顯示文件 ID 與完整路徑，既有成果面板顯示同一份 Markdown。

格式不完整可按「重試」重新產出。保存結果不明或掛接失敗時，重試重取同一個 operation 的文件，不重新呼叫模型或改用新資料夾。生成中停止不保存；開始保存後會完成收據處理，不能把已保存的文件誤報為取消。

每次明確產生是新文件；同標題不覆寫。成果面板與磁碟目前是保存當下的快照，不是雙向同步。刪除 GSP 對話不刪磁碟 PRD；外部修改或刪除已保存 PRD 時，同一 operation 重試會明確拒絕覆寫或補副本。

## PMK leaf API

建置後可從 `@pmk/cli/prd` 匯入 `preparePrd`、`savePrd` 與 `PrdError`，不會載入 CLI 入口、模型設定或憑證，也不會在匯入時輸出或退出程序。

```ts
const { systemPrompt } = preparePrd('draft');
// 由宿主使用自己的模型與對話歷史產生 response。
const result = savePrd({ workspace: '/trusted/workspace' }, {
  operationId: 'stable-operation-id', response,
});
// result: { docId, title, path, content }
```

模型回覆必須有唯一一組完整 `=== PRD ===`／`=== END ===` 標記，內含 YAML frontmatter、非空白 title 與正文。PMK 只蓋寫 frontmatter 的 `doc_id`；正文中的引用不變。上限為 1 MiB。

宿主必須先持久化穩定 operation ID、workspace 與完整回覆，再呼叫保存。相同 operation 的重試必須使用同一快照。GSP 使用 SQLite 交易將文件與 operation mapping 一起保存；若已刪除對話，返回已保存磁碟收據，不重建對話。

## GSP 內嵌服務資源

在 PMK 根目錄重建獨立 CJS bridge：

```sh
node scripts/build-prd-bridge.mjs --out /absolute/gsp-desktop/resources/pmk
```

需要已安裝的 PMK 開發依賴（既有 esbuild）。產出 `prd-bridge.cjs` 與 `manifest.json`；兩者須一起納入 GSP。manifest 包含 protocol version、PMK package version、來源與 bundle SHA-256。此工作樹的功能尚未發行，package version 不代表現行 gateway 已包含此功能。

GSP 主程序驗證資源雜湊，固定從 `app.getAppPath()/resources/pmk/prd-bridge.cjs` 啟動；以自身 `process.execPath`、`ELECTRON_RUN_AS_NODE=1` 執行，不依賴 PATH 或外部 Node。renderer 只能提供 conversation ID，不能提供執行檔、金鑰或任意保存路徑。worker 不繼承供應商憑證或 NODE_OPTIONS。

bridge 是一次 JSON stdio 請求／回覆，版本 1；支援 prepare（phase）與 save（operationId、response）。可信主程序以 `--workspace` 傳入保存位置。stdout 僅含結構化結果；輸入、輸出及執行時間皆有限制。

Electron 的 [ELECTRON_RUN_AS_NODE](https://www.electronjs.org/docs/latest/api/environment-variables#electron_run_as_node) 必須維持啟用；若未來關閉該 fuse，需先更換 worker 啟動方式。

## 保存與失敗邊界

最終檔名包含日期、標題與 docId。先永久保留 ID，再建立 operation journal，最後以同資料夾暫存檔加 exclusive hardlink 發布完整文件。中斷重試恢復相同計畫；編號可能跳號，不重用。硬碟必須支援 hardlink，不支援時明確失敗，不退回覆寫。

`.pmk/prd/operations/` 的 journal 保留完整文件快照，與 PRD 一樣應視為工作資料；請勿在仍可能重試時手動刪除。工作區正規化後，子目錄／journal／最終文件拒絕 symlink。不涵蓋其他同權限本機程序在檢查與寫入間惡意替換整棵目錄的情境。

本次沒有更新執行中的 Slack gateway，也沒有發送測試 Slack 訊息或 GitHub review。

## 開發驗證

在 GSP 根目錄執行 `npm run typecheck`、`npm test`、`npm run build`。建置後可執行 `npm run smoke:pmk`，用正式 main／preload／renderer、假本機模型及獨立 userData 驗證畫面；不讀寫日常設定或系統鑰匙圈。測試結果、假資料與畫面截圖會保留在終端顯示的暫存目錄。

smoke 涵蓋多輪需求、選定模型與端點、明確產生、格式錯誤後重試、磁碟與面板內容一致、一般文件流程、停止生成，以及背景對話完成時不開啟目前對話的面板。GSP 單元測試另外覆蓋保存後 DB 掛接失敗恢復、固定原工作區及提交後刪除對話。
