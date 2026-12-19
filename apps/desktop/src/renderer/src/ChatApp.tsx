import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type Dispatch, type SetStateAction } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { BASE_RULES } from "@pmk/shared";
import { Avatar, Icon } from "./chat/icons";
import { getCharacter } from "./chat/characters";
import { BotDialog, SearchDialog, SettingsDialog, type WorkspaceFile } from "./chat/dialogs";
import { IconButton, LanguageContext, Modal, useText } from "./chat/ui";
import { CHAT_STORAGE_KEY, downloadConversations, getBotValue, initialChatState, modelHistory, newId, parseChatState, type Bot, type ChatState, type Message } from "./chat/store";
import { DocumentRequests } from "./workspace-document";
import "./pmk.d.ts";
import "./chat/chat.css";

const Workspace = lazy(() => import("./Workspace").then((module) => ({ default: module.Workspace })));
type Dialog = { kind: "search"; attachTo?: string } | { kind: "bot"; bot?: Bot } | { kind: "settings"; tab?: string } | { kind: "confirm"; action: "clear" | "delete"; bot: Bot };

export function App() {
  const [loaded] = useState(() => {
    try { const raw = localStorage.getItem(CHAT_STORAGE_KEY); return { data: raw ? parseChatState(raw) : initialChatState(), error: "" }; }
    catch { return { data: initialChatState(), error: "無法讀取已保存的對話，原始資料仍保留。請先匯出原始備份，再選擇是否使用新資料。" }; }
  });
  const [state, setState] = useState(loaded.data);
  const [canPersist, setCanPersist] = useState(!loaded.error);
  const [storageError, setStorageError] = useState(loaded.error);
  useEffect(() => {
    if (!canPersist) return;
    const save = () => {
      try { localStorage.setItem(CHAT_STORAGE_KEY, JSON.stringify(state)); setStorageError(""); }
      catch { setStorageError("本機儲存空間不足，最新對話尚未保存。請匯出備份。"); }
    };
    const timer = setTimeout(save, 250);
    window.addEventListener("pagehide", save);
    return () => { clearTimeout(timer); window.removeEventListener("pagehide", save); };
  }, [state, canPersist]);
  return <LanguageContext.Provider value={state.preferences.language}>
    <ChatShell state={state} setState={setState} storageError={storageError} onResetStorage={() => {
      if (window.confirm("原始資料會被目前的工作區取代。請確認已下載備份。")) { setCanPersist(true); setStorageError(""); }
    }} />
  </LanguageContext.Provider>;
}

function ChatShell({ state, setState, storageError, onResetStorage }: {
  state: ChatState; setState: Dispatch<SetStateAction<ChatState>>; storageError: string; onResetStorage: () => void;
}) {
  const t = useText();
  const active = state.bots.find((bot) => bot.id === state.activeId) ?? state.bots[0];
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [menu, setMenu] = useState<"profile" | "bot" | null>(null);
  const [provider, setProvider] = useState("checking");
  const [hint, setHint] = useState("");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [attachments, setAttachments] = useState<Record<string, Message["attachment"]>>({});
  const [stream, setStream] = useState<{ botId: string; text: string } | null>(null);
  const [completed, setCompleted] = useState<string | null>(null);
  const [error, setError] = useState<{ botId: string; message: string } | null>(null);
  const [notice, setNotice] = useState("");
  const [copied, setCopied] = useState<string | null>(null);
  const [workspace, setWorkspace] = useState<false | { path: string; content: string }>(false);
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [systemDark, setSystemDark] = useState(() => matchMedia("(prefers-color-scheme: dark)").matches);
  const [reducedMotion, setReducedMotion] = useState(() => matchMedia("(prefers-reduced-motion: reduce)").matches);
  const request = useRef<string | null>(null);
  const [fileRequests] = useState(() => new DocumentRequests());
  const composing = useRef(false);
  const scroll = useRef<HTMLDivElement>(null);
  const followBottom = useRef(true);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const draft = getBotValue(drafts, active.id, "");
  const attachment = getBotValue(attachments, active.id, undefined);
  const dark = state.preferences.theme === "dark" || (state.preferences.theme === "system" && systemDark);
  const accent = state.preferences.accent === "blue" ? "#2388ff" : state.preferences.accent === "purple" ? "#9360ff" : active.color === "#f4f4f5" ? "#2388ff" : active.color;
  const style = { "--accent": accent } as CSSProperties;

  const checkProvider = useCallback(async () => {
    try {
      if (!window.pmk) throw new Error("桌面連線不可用，請重新啟動應用程式。");
      const status = await window.pmk.llm.status();
      setProvider(status.providerName); setHint(status.hint ?? "");
    } catch (error) { setProvider("none"); setHint((error as Error).message); }
  }, []);
  useEffect(() => { void checkProvider(); }, [checkProvider]);
  useEffect(() => {
    const media = matchMedia("(prefers-color-scheme: dark)");
    const update = () => setSystemDark(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  useEffect(() => { document.documentElement.style.colorScheme = dark ? "dark" : "light"; }, [dark]);
  useEffect(() => {
    const media = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); event.stopPropagation(); fileRequests.cancel(); setMenu(null); setDialog({ kind: "search" }); }
      if ((event.metaKey || event.ctrlKey) && event.key === ",") { event.preventDefault(); event.stopPropagation(); fileRequests.cancel(); setMenu(null); setDialog({ kind: "settings" }); }
      if (event.key === "Escape") setMenu(null);
    };
    document.addEventListener("keydown", handle, true);
    return () => document.removeEventListener("keydown", handle, true);
  }, [fileRequests]);
  useLayoutEffect(() => {
    if (!menu) return;
    const previous = document.activeElement as HTMLElement | null;
    const frame = requestAnimationFrame(() => menuRef.current?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus());
    const close = (event: PointerEvent) => { if (!menuRef.current?.contains(event.target as Node)) setMenu(null); };
    document.addEventListener("pointerdown", close);
    return () => { cancelAnimationFrame(frame); document.removeEventListener("pointerdown", close); if (previous?.isConnected) previous.focus(); };
  }, [menu]);
  useEffect(() => {
    followBottom.current = true;
    if (scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [active.id, workspaceOpen]);
  useEffect(() => {
    if (followBottom.current && scroll.current) scroll.current.scrollTop = scroll.current.scrollHeight;
  }, [active.messages, stream?.text]);
  useEffect(() => {
    if (textarea.current) { textarea.current.style.height = "0px"; textarea.current.style.height = `${Math.min(180, textarea.current.scrollHeight)}px`; }
  }, [draft, active.id]);
  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(""), 5000);
    return () => clearTimeout(timer);
  }, [notice]);
  useEffect(() => {
    if (!completed) return;
    const timer = setTimeout(() => setCompleted(null), 2500);
    return () => clearTimeout(timer);
  }, [completed]);
  const updateBot = (id: string, update: (bot: Bot) => Bot) => setState((previous) => ({ ...previous, bots: previous.bots.map((bot) => bot.id === id ? update(bot) : bot) }));
  const selectBot = (id: string) => { fileRequests.cancel(); setCompleted(null); setState((previous) => ({ ...previous, activeId: id })); setDialog(null); setMenu(null); };

  async function send(retry = false) {
    if (request.current || provider === "checking") return;
    if (provider === "none" || !window.pmk) { setDialog({ kind: "settings", tab: "connection" }); return; }
    const last = active.messages.at(-1);
    const user: Message = retry && last?.role === "user" ? last
      : { id: newId(), role: "user", content: draft.trim(), attachment, at: Date.now() };
    if (!user.content) return;
    const botId = active.id;
    request.current = botId;
    const history = retry ? active.messages : [...active.messages, user];
    if (!retry) {
      updateBot(botId, (bot) => ({ ...bot, messages: [...bot.messages, user] }));
      setDrafts((previous) => ({ ...previous, [botId]: "" }));
      setAttachments((previous) => ({ ...previous, [botId]: undefined }));
    }
    setCompleted(null); setError(null); setStream({ botId, text: "" }); followBottom.current = true;
    let text = "";
    let frame: number | undefined;
    try {
      const character = getCharacter(active.character);
      const extraInstructions = active.instructions === character.instructions ? "" : `\n\n在上述角色個性下，協助以下任務：\n${active.instructions}`;
      const full = await window.pmk.llm.chat(`${BASE_RULES}\n\n${character.instructions}\n\nYour display name is ${active.name}.${extraInstructions}`, modelHistory(history), (chunk) => {
        text += chunk;
        if (frame === undefined) frame = requestAnimationFrame(() => { frame = undefined; setStream({ botId, text }); });
      });
      if (!full.trim()) throw new Error("這次沒有產生可顯示的回覆，請重新傳送。");
      updateBot(botId, (bot) => ({ ...bot, messages: [...bot.messages, { id: newId(), role: "assistant", content: full, at: Date.now() }] }));
      setCompleted(botId);
    } catch (error) { setError({ botId, message: (error as Error).message }); }
    finally { if (frame !== undefined) cancelAnimationFrame(frame); request.current = null; setStream(null); }
  }

  async function openFile(file: WorkspaceFile, attachTo?: string) {
    const currentRequest = await fileRequests.startRead();
    if (!currentRequest()) return;
    try {
      if (!window.pmk) throw new Error("桌面連線不可用");
      const content = await window.pmk.fs.readFile(file.path);
      if (!currentRequest()) return;
      if (attachTo) {
        setAttachments((previous) => ({ ...previous, [attachTo]: { name: file.name, text: content.slice(0, 24_000) } }));
        if (content.length > 24_000) setNotice("文件較長，已附加前 24,000 字元。");
      } else { setWorkspace({ path: file.path, content }); setWorkspaceOpen(true); }
      setDialog(null);
    } catch (error) { if (currentRequest()) setNotice((error as Error).message); }
  }

  function contextItem(action: () => void) { return () => { setMenu(null); action(); }; }
  const pinned = state.bots.filter((bot) => bot.pinned);
  const isBusy = stream?.botId === active.id;
  const motionEnabled = state.preferences.characterMotion !== false && !reducedMotion && !dialog && !workspaceOpen;
  const avatarMotion = !motionEnabled ? "none" : isBusy ? stream.text ? "replying" : "thinking" : completed === active.id ? "done" : "idle";
  useEffect(() => { document.querySelector(".pinned-bot.selected")?.scrollIntoView({ block: "nearest", inline: "nearest" }); }, [active.id, active.pinned]);
  return <div className="chat-shell" data-theme={dark ? "dark" : "light"} data-character-motion={state.preferences.characterMotion !== false ? "enabled" : "disabled"} style={style}>
    {workspaceOpen ? <Suspense fallback={<div className="workspace-loading">{t("正在讀取工作區…")}</div>}><Workspace onBack={() => { fileRequests.cancel(); setWorkspaceOpen(false); setWorkspace(false); }} provider={provider} initialFile={workspace || undefined} fileRequests={fileRequests} /></Suspense> : <>
      <aside className="chat-sidebar" aria-label="Bots">
        <div className="sidebar-titlebar"><span className="app-wordmark">pmk<span> / </span>workspace</span><div className="sidebar-tools"><IconButton icon="search" label="搜尋" data-testid="open-search" onClick={() => setDialog({ kind: "search" })} /><IconButton icon="plus" label="建立新 Bot" data-testid="new-bot" onClick={() => setDialog({ kind: "bot" })} /></div></div>
        {pinned.length > 0 && <div className="pinned-bots" aria-label={t("釘選 Bot")}>
          {pinned.map((bot) => <button type="button" className={`pinned-bot ${active.id === bot.id ? "selected" : ""}`} key={bot.id} onClick={() => selectBot(bot.id)} title={bot.name} aria-pressed={active.id === bot.id}>
            <span className="pinned-avatar"><Avatar character={bot.character} size={63} motion={bot.id === active.id ? avatarMotion : "none"} />{bot.id === active.id && <span className="pin-badge"><Icon name="pin" size={10} /></span>}</span><span>{bot.name}</span>
          </button>)}
        </div>}
        <div className="chat-list">
          {state.bots.map((bot) => <button type="button" className={`chat-list-item ${active.id === bot.id ? "selected" : ""}`} data-bot-id={bot.id} key={bot.id} onClick={() => selectBot(bot.id)} aria-current={active.id === bot.id ? "true" : undefined}>
            <Avatar character={bot.character} size={43} motion={bot.id === active.id ? avatarMotion : "none"} />
            <span className="chat-list-copy"><span><strong>{bot.name}</strong>{bot.pinned && <Icon name="pin" size={11} />}</span><small>{stream?.botId === bot.id ? t("正在回覆") + "…" : bot.messages.at(-1)?.content || bot.description}</small></span>
            {stream?.botId === bot.id && <span className="activity-dot" />}
          </button>)}
        </div>
        <div className="sidebar-footer">
          <input className="profile-name" aria-label={t("顯示名稱")} placeholder={t("輸入你的名字")} maxLength={40} value={state.name} onChange={(event) => setState((previous) => ({ ...previous, name: event.target.value }))} />
          <div className="profile-actions"><button type="button" className="profile-avatar" data-testid="profile-menu" aria-label={t("個人選單")} aria-expanded={menu === "profile"} onClick={() => setMenu(menu === "profile" ? null : "profile")}>{Array.from(state.name.trim())[0] || <Icon name="person" size={22} />}</button>
            <button type="button" className="connection-button" onClick={() => setDialog({ kind: "settings", tab: "connection" })}><Icon name="connect" size={17} />{t("模型連線")}<span className={`status-dot ${provider !== "none" && provider !== "checking" ? "online" : ""}`} /></button>
            <IconButton icon="folder" label="文件工作區" data-testid="open-workspace" onClick={() => setWorkspaceOpen(true)} />
          </div>
        </div>
      </aside>
      <main className="chat-main">
        <header className="conversation-header"><button type="button" className="conversation-pill" data-testid="bot-menu" aria-label={t("更多選項")} aria-expanded={menu === "bot"} onClick={() => setMenu(menu === "bot" ? null : "bot")}><Avatar character={active.character} size={27} motion={avatarMotion} /><span>{active.name}</span><Icon name="down" size={13} /></button></header>
        <div className="messages-scroll" ref={scroll} onScroll={() => { if (scroll.current) followBottom.current = scroll.current.scrollHeight - scroll.current.scrollTop - scroll.current.clientHeight < 100; }}>
          {active.messages.length === 0 && !isBusy ? <div className="chat-empty"><Avatar character={active.character} size={128} motion={avatarMotion} /><h1>{t("今天，想一起完成什麼？")}</h1><p>{t("把想法說出來，我們一起往前推進。")}</p><div className="starter-prompts">{["幫我釐清一個需求", "一起比較解決方案", "整理下一步行動"].map((prompt) => <button type="button" key={prompt} onClick={() => { setDrafts((previous) => ({ ...previous, [active.id]: t(prompt) })); textarea.current?.focus(); }}><Icon name="spark" size={16} />{t(prompt)}<Icon name="chevron" size={14} /></button>)}</div></div>
            : <div className="message-column" role="log" aria-label={active.name}>
              {active.messages.map((message, index) => <div key={message.id}>
                {(index === 0 || new Date(message.at).toDateString() !== new Date(active.messages[index - 1].at).toDateString()) && <div className="date-divider">{new Intl.DateTimeFormat(state.preferences.language, { month: "long", day: "numeric" }).format(message.at)}</div>}
                <article className={`message ${message.role}`}><div className="message-bubble">
                  {message.attachment && <div className="message-attachment"><Icon name="file" size={16} />{message.attachment.name}</div>}
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{message.content}</ReactMarkdown>
                </div><button type="button" className="message-copy" aria-label={t(copied === message.id ? "已複製" : "複製訊息")} onClick={async () => {
                  try { await navigator.clipboard.writeText(message.content); setCopied(message.id); setTimeout(() => setCopied(null), 1800); } catch { setNotice("無法複製，請選取文字後再試一次。"); }
                }}><Icon name={copied === message.id ? "check" : "copy"} size={15} /></button></article>
              </div>)}
              {isBusy && <article className="message assistant"><div className="message-bubble streaming" aria-live="polite">{stream.text ? <ReactMarkdown remarkPlugins={[remarkGfm]}>{stream.text}</ReactMarkdown> : <span className="thinking-dots" aria-label={t("正在回覆")}><i /><i /><i /></span>}</div></article>}
            </div>}
        </div>
        <div className="composer-region">
          {error?.botId === active.id && <div className="chat-error" role="alert"><span>{error.message}</span><button type="button" disabled={!!stream} onClick={() => void send(true)}>{t("重新傳送")}</button></div>}
          {provider === "none" && <button type="button" className="provider-notice" onClick={() => setDialog({ kind: "settings", tab: "connection" })}><span className="status-dot" />{t("連接模型，開始對話")}<Icon name="chevron" size={15} /></button>}
          {attachment && <div className="attachment-chip"><Icon name="file" size={16} /><span>{attachment.name}</span><IconButton icon="close" label="移除附件" onClick={() => setAttachments((previous) => ({ ...previous, [active.id]: undefined }))} /></div>}
          <form className="composer" onSubmit={(event) => { event.preventDefault(); void send(); }}>
            <IconButton icon="plus" label="附加工作區文件" onClick={() => setDialog({ kind: "search", attachTo: active.id })} />
            <textarea ref={textarea} data-testid="chat-input" aria-label={t("傳送訊息")} value={draft} rows={1} maxLength={16_000} spellCheck={state.preferences.spellcheck}
              placeholder={state.preferences.language === "en" ? `Message ${active.name}` : `傳訊息給 ${active.name}`}
              onChange={(event) => setDrafts((previous) => ({ ...previous, [active.id]: event.target.value }))}
              onCompositionStart={() => { composing.current = true; }} onCompositionEnd={() => { composing.current = false; }}
              onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && !composing.current && event.keyCode !== 229) { event.preventDefault(); void send(); } }} />
            <button type="submit" className="send-button" data-testid="send-message" aria-label={t(stream ? "正在回覆" : "傳送訊息")} disabled={!draft.trim() || !!stream || provider === "checking"}>{stream ? <span className="spinner" /> : <Icon name="arrow" size={22} />}</button>
          </form>
          <div className="composer-caption"><span>PM Workspace Kit</span><span>↵ {state.preferences.language === "en" ? "send" : "傳送"} <b>·</b> ⇧ ↵ {state.preferences.language === "en" ? "new line" : "換行"}</span></div>
        </div>
      </main>
    </>}
    {menu && <div ref={menuRef} className={`context-menu ${menu === "profile" ? "profile-menu" : "bot-menu"}`} role="menu" onKeyDown={(event) => {
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      const items = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? [])];
      const index = items.indexOf(document.activeElement as HTMLButtonElement);
      items[(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
    }}>
      {menu === "profile" ? <>
        <div className="menu-profile"><span className="profile-avatar small">{Array.from(state.name.trim())[0] || <Icon name="person" size={18} />}</span><div><strong>{state.name || t("使用者")}</strong><small>PM Workspace Kit</small></div></div>
        <button type="button" role="menuitem" onClick={contextItem(() => setDialog({ kind: "settings" }))}><Icon name="settings" />{t("設定")}<kbd>⌘ ,</kbd></button>
        <button type="button" role="menuitem" onClick={contextItem(() => setDialog({ kind: "settings", tab: "connection" }))}><Icon name="connect" />{t("模型連線")}</button>
        <button type="button" role="menuitem" onClick={contextItem(() => setWorkspaceOpen(true))}><Icon name="folder" />{t("文件工作區")}</button><div className="menu-separator" />
        <button type="button" role="menuitem" onClick={contextItem(() => downloadConversations(state))}><Icon name="download" />{t("匯出所有對話")}</button>
        <button type="button" role="menuitem" onClick={contextItem(() => setDialog({ kind: "bot" }))}><Icon name="plus" />{t("新增 Bot")}</button>
      </> : <>
        <button type="button" role="menuitem" onClick={contextItem(() => updateBot(active.id, (bot) => ({ ...bot, pinned: !bot.pinned })))}><Icon name="pin" />{t(active.pinned ? "取消置頂" : "釘選 Bot")}</button>
        <button type="button" role="menuitem" onClick={contextItem(() => setDialog({ kind: "bot", bot: active }))}><Icon name="edit" />{t("編輯 Bot")}</button><div className="menu-separator" />
        <button type="button" role="menuitem" disabled={isBusy || !active.messages.length} onClick={contextItem(() => setDialog({ kind: "confirm", action: "clear", bot: active }))}><Icon name="close" />{t("清除對話")}</button>
        <button type="button" className="danger" role="menuitem" disabled={isBusy || state.bots.length === 1} onClick={contextItem(() => setDialog({ kind: "confirm", action: "delete", bot: active }))}><Icon name="trash" />{t("刪除 Bot")}</button>
      </>}
    </div>}
    {dialog?.kind === "search" && <SearchDialog bots={state.bots} attachment={!!dialog.attachTo} onlyFiles={workspaceOpen} onClose={() => { fileRequests.cancel(); setDialog(null); }} onBot={selectBot} onFile={(file) => void openFile(file, dialog.attachTo)} />}
    {dialog?.kind === "bot" && <BotDialog bot={dialog.bot} animate={state.preferences.characterMotion !== false && !reducedMotion} onClose={() => setDialog(null)} onSave={(bot) => {
      setState((previous) => ({ ...previous, activeId: bot.id, bots: previous.bots.some((item) => item.id === bot.id) ? previous.bots.map((item) => item.id === bot.id ? { ...bot, messages: item.messages } : item) : [...previous.bots, bot] }));
      setDialog(null);
    }} />}
    {dialog?.kind === "settings" && <SettingsDialog state={state} provider={provider} hint={hint} onCheck={checkProvider} initialTab={dialog.tab} onClose={() => setDialog(null)}
      onChange={(preferences, name) => setState((previous) => ({ ...previous, preferences: { ...previous.preferences, ...preferences }, name: name ?? previous.name }))}
      onImport={(imported) => { if (request.current) { setNotice("請等待目前的回覆完成後再匯入。"); return; } setState(imported); setDrafts({}); setAttachments({}); setError(null); setDialog(null); }} />}
    {dialog?.kind === "confirm" && <Modal title={dialog.action === "clear" ? "清除對話" : "刪除 Bot"} className="confirm-dialog" onClose={() => setDialog(null)}><h2>{t(dialog.action === "clear" ? "清除對話" : "刪除 Bot")}「{dialog.bot.name}」？</h2><p>{t("這個動作無法復原。")}</p><div className="modal-actions"><button type="button" className="pill-button" onClick={() => setDialog(null)}>{t("取消")}</button><button type="button" className="pill-button destructive" onClick={() => {
      if (dialog.action === "clear") updateBot(dialog.bot.id, (bot) => ({ ...bot, messages: [] }));
      else setState((previous) => { const bots = previous.bots.filter((bot) => bot.id !== dialog.bot.id); return { ...previous, bots, activeId: bots[0].id }; });
      setError(null); setDialog(null);
    }}>{t(dialog.action === "clear" ? "確認清除" : "刪除")}</button></div></Modal>}
    {storageError && <div className="storage-error" role="alert"><span>{storageError}</span><button type="button" onClick={() => {
      const raw = localStorage.getItem(CHAT_STORAGE_KEY);
      if (!loadedRawValid(raw)) {
        const url = URL.createObjectURL(new Blob([raw ?? ""], { type: "application/json" }));
        const anchor = document.createElement("a"); anchor.href = url; anchor.download = "pmk-original-backup.json"; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else downloadConversations(state);
    }}>{t("匯出備份")}</button>{storageError.includes("原始") && <button type="button" onClick={onResetStorage}>使用新資料</button>}</div>}
    {notice && <div className="toast" role="status">{notice}</div>}
  </div>;
}
function loadedRawValid(raw: string | null): boolean {
  try { if (!raw) return true; parseChatState(raw); return true; } catch { return false; }
}
