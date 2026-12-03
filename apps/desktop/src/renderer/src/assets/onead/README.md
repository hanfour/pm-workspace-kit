# OneAD 怪物素材

目前介面改用 [faces/ 面部表情](faces/README.md)。以下全身圖為先前處理紀錄，保留供參考，正式角色圖引用已切換為面部特寫。

來源：使用者提供的 `Onead怪物/800x800/` 角色 PNG（實際為 2048×2048）；名稱及核心價值以 `怪物Naming.pptx` 為準。

| 角色 | 核心價值 | 原始檔 |
| --- | --- | --- |
| Archie 阿奇 | 敏捷實驗／Experiment with agility | Archie阿奇.png |
| Ben 本 | 科技敏銳／Tech Savvy | Ben本.png |
| Cora 柯拉 | 持續精進／Always evolving | Cora柯拉.png |
| Duck 杜克 | 勇於發聲／Speak up with conviction | Duck杜克.png |
| Echo 艾可 | 跨域能力／Cross domain ability | Echo艾可.png |

原始素材的 alpha 原本全部為 255，含有白色背景。現有 PNG 使用 macOS Vision 的前景分離在本機去背，再正規化為 512×512 透明角色圖；`*-portrait.png` 是 320×320 的透明頭像裁切版。十張圖片均已驗證 alpha 同時包含 0 與 255，並在深色、白色與彩色背景上檢查。原角色未重繪，Downloads 原檔未修改。

可用 macOS 14+ 的 `apps/desktop/scripts/remove-character-background.swift` 重新執行前景分離。這是離線素材處理工具，應用程式執行時不需要 Swift、Vision 或外部影像 API。

角色對話指引依核心價值轉化為助理行為，並非簡報原文逐字敘述。部署只依賴這些已內附的素材，不會讀取使用者 Downloads 路徑。

目前動態為透明靜態角色的整體呼吸、浮動、思考與回覆狀態變形，可在設定關閉，並尊重 `prefers-reduced-motion`。自然眨眼、揮手或嘴型需要額外的表情／分層或逐格素材。
