# Archie、Ben、Cora、Echo 動態圖層

Archie、Ben、Echo 各有九張圖層，Cora 有十張，從既有角色設定圖的中性、喜悅與憤怒特寫裁切、拆分及局部補底，未呼叫影像生成服務。來源裁切記錄在 `output/onead-face-study/create_study.py`，重建圖層及座標記錄在 `apps/desktop/scripts/prepare-character-motion.py`，需要 Pillow、NumPy、SciPy 及已產生的 256px 表情參考圖。

Archie、Ben、Echo 保留原本點狀眼睛；Cora 分離眼白與瞳孔，另以固定前景圖層保留紅色眼鏡。Ben 的鏡框直接保留在臉底，只有鏡片內的眼睛移動。嘴型取自各自的角色設定圖，不共用其他角色五官。依角色構造，只有 Cora 載入及繪製托下巴；其手部由參考手勢裁切調色，仍屬測試素材。其他三位沒有手勢圖層或手部座標。

`rigs.json` 定義每位角色的眼睛、眉毛、嘴型支點及手勢位置。共用 `face-animator.ts` 管理播放與清理，`character-renderer.ts` 依每位角色座標繪製。時序沿用使用者通過的 Duck：待機眨眼與視線跟隨、思考偏上視線與挑眉／托下巴、回覆嘴型、成功完成單眼 wink。嘴型尚未同步語音。

原灰底保留作為頭像底色，顯示時統一圓角裁切。補底、眼皮及嘴緣仍可美術修整。動態圖層載入失敗、關閉角色表情或偏好減少動態時，使用原本的靜態中性頭像。
