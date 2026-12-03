import { createContext, useContext, useEffect, useId, useRef, type ButtonHTMLAttributes, type ReactNode } from "react";
import { Icon, type IconName } from "./icons";

const english: Record<string, string> = {
  "搜尋": "Search", "建立新 Bot": "Create a Bot", "編輯 Bot": "Edit Bot", "關閉": "Close", "取消": "Cancel", "建立": "Create", "儲存": "Save",
  "全部": "All", "頁面": "Pages", "找不到符合的結果": "No results found", "搜尋 Bot、對話或工作區文件…": "Search Bots, conversations, or workspace files…",
  "正在讀取工作區…": "Loading workspace…", "為你的 Bot 取個名字": "Give your Bot a name", "名稱": "Name", "角色說明": "Instructions",
  "描述它的專長，以及你希望它如何協助你。": "Describe its expertise and how it should help you.", "選擇 OneAD 角色": "Choose a OneAD character",
  "設定": "Settings", "一般": "General", "模型連線": "Model connection", "資料與儲存": "Data & storage", "關於": "About",
  "個人資料": "Profile", "顯示名稱": "Display name", "輸入你的名字": "Enter your name", "外觀": "Appearance", "主題": "Theme", "強調色": "Accent color",
  "跟隨系統": "System", "深色": "Dark", "淺色": "Light", "Bot 顏色": "Bot color", "藍色": "Blue", "紫色": "Purple", "語言": "Language",
  "輸入時檢查拼字": "Check spelling while typing", "目前連線": "Current connection", "尚未連線": "Not connected", "正在確認連線…": "Checking connection…",
  "角色表情": "Character expressions", "顯示角色動態與表情變化": "Show character animations and expression changes",
  "預覽表情": "Preview expressions", "中性": "Neutral", "喜悅": "Joy", "悲傷": "Sadness", "憤怒": "Anger", "驚訝": "Surprise", "恐懼": "Fear",
  "重新檢查": "Check again", "儲存金鑰": "Save key", "處理中…": "Working…", "使用 Anthropic API key": "Use an Anthropic API key", "金鑰會透過作業系統安全儲存，不會寫入對話。": "Your key is stored securely by the OS, separately from conversations.",
  "也可以使用已登入的 Claude Code，再按重新檢查。": "You can also sign in to Claude Code, then check again.", "對話資料": "Conversations", "匯出所有對話": "Export conversations", "匯入備份": "Import backup",
  "資料保存在這台電腦。你可以匯出備份，在其他裝置匯入。": "Conversations are stored on this computer. Export a backup to move them to another device.",
  "你的產品工作夥伴。": "Your product thinking partner.", "文件工作區": "Document workspace", "新增 Bot": "New Bot", "個人選單": "Profile menu",
  "釘選 Bot": "Pin Bot", "取消置頂": "Unpin Bot", "清除對話": "Clear conversation", "刪除 Bot": "Delete Bot", "刪除": "Delete", "確認清除": "Clear", "返回": "Back",
  "複製訊息": "Copy message", "已複製": "Copied", "附加工作區文件": "Attach a workspace file", "移除附件": "Remove attachment", "傳送訊息": "Send message", "正在回覆": "Replying",
  "今天，想一起完成什麼？": "What shall we work on today?", "把想法說出來，我們一起往前推進。": "Share an idea. Let's move it forward together.",
  "幫我釐清一個需求": "Help me clarify a requirement", "一起比較解決方案": "Compare possible solutions", "整理下一步行動": "Plan the next steps",
  "連接模型，開始對話": "Connect a model to start chatting", "選擇一個 Bot，開始新的想法。": "Choose a Bot and start something new.", "開始對話": "Start a conversation",
  "重新傳送": "Retry", "開啟文件": "Open document", "匯出備份": "Export backup", "確認": "Confirm", "這個動作無法復原。": "This action cannot be undone.",
  "使用者": "You", "附加文件": "Attached file", "更多選項": "More options", "瀏覽文件": "Browse documents", "檢查連線": "Check connection",
};
export const LanguageContext = createContext<"zh-TW" | "en">("zh-TW");
export function useText() {
  const language = useContext(LanguageContext);
  return (text: string) => language === "en" ? english[text] ?? text : text;
}

export function IconButton({ icon, label, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string }) {
  const t = useText();
  return <button type="button" className="icon-button" title={t(label)} aria-label={t(label)} {...props}><Icon name={icon} /></button>;
}

export function Modal({ title, className = "", children, onClose }: { title: string; className?: string; children: ReactNode; onClose: () => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const id = useId();
  const t = useText();
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => {
      const target = ref.current?.querySelector<HTMLElement>("[data-autofocus]") ?? ref.current?.querySelector<HTMLElement>("input, select, textarea, button");
      (target ?? ref.current)?.focus();
    });
    return () => { cancelAnimationFrame(frame); if (previous?.isConnected) previous.focus(); };
  }, []);
  return <div className="modal-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
    <div className={`modal ${className}`} ref={ref} tabIndex={-1} role="dialog" aria-modal="true" aria-label={t(title)} id={id}
      onKeyDown={(event) => {
        if (event.key === "Escape") { event.stopPropagation(); onClose(); }
        if (event.key === "Tab") {
          const focusable = [...(ref.current?.querySelectorAll<HTMLElement>('button:not(:disabled), input:not(:disabled), select, textarea, a[href], [tabindex="0"]') ?? [])].filter((element) => element.offsetParent !== null);
          const first = focusable[0], last = focusable[focusable.length - 1];
          if (!first) { event.preventDefault(); return; }
          if (event.shiftKey && (document.activeElement === first || document.activeElement === ref.current)) { event.preventDefault(); last.focus(); }
          if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus(); }
        }
      }}>{children}</div>
  </div>;
}
