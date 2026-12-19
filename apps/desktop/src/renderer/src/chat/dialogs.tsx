import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { TreeNode } from "../pmk";
import { Avatar, Icon, type IconName } from "./icons";
import { getCharacter, ONEAD_CHARACTERS, type CharacterId } from "./characters";
import { IconButton, Modal, useText } from "./ui";
import { newId, parseChatState, downloadConversations, type Bot, type ChatState, type Preferences } from "./store";

export interface WorkspaceFile { name: string; path: string; }
function flatten(nodes: TreeNode[]): WorkspaceFile[] {
  return nodes.flatMap((node) => node.type === "directory" ? flatten(node.children ?? [])
    : /\.(mdx?|txt|json|ya?ml|[cm]?[jt]sx?|css|sql|py|sh)$/i.test(node.name) ? [{ name: node.name, path: node.path }] : []);
}

export function SearchDialog({ bots, attachment, onlyFiles, onBot, onFile, onClose }: {
  bots: Bot[]; attachment?: boolean; onlyFiles?: boolean; onBot: (id: string) => void; onFile: (file: WorkspaceFile) => void; onClose: () => void;
}) {
  const t = useText();
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState(attachment || onlyFiles ? "pages" : "all");
  const [files, setFiles] = useState<WorkspaceFile[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(0);
  useEffect(() => {
    let alive = true;
    void (async () => {
      try {
        if (!window.pmk) throw new Error("桌面連線不可用，請重新啟動應用程式。");
        const workspace = await window.pmk.fs.listWorkspace();
        if (alive) setFiles(flatten(workspace.entries));
      } catch (error) { if (alive) setError((error as Error).message); }
      finally { if (alive) setLoading(false); }
    })();
    return () => { alive = false; };
  }, []);
  const results = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const matchedBots = tab === "all" ? bots.filter((bot) => [bot.name, bot.description, ...bot.messages.map((m) => m.content)].some((text) => text.toLocaleLowerCase().includes(needle))) : [];
    return [
      ...matchedBots.map((bot) => ({ key: bot.id, name: bot.name, detail: bot.messages.at(-1)?.content || bot.description, bot, file: undefined as WorkspaceFile | undefined })),
      ...files.filter((file) => `${file.name} ${file.path}`.toLocaleLowerCase().includes(needle)).slice(0, 50).map((file) => ({ key: file.path, name: file.name, detail: file.path, file, bot: undefined as Bot | undefined })),
    ];
  }, [query, tab, bots, files]);
  useEffect(() => { setSelected(0); }, [query, tab]);
  useEffect(() => { document.querySelector(".search-result.selected")?.scrollIntoView({ block: "nearest" }); }, [selected]);
  const choose = (index: number) => {
    const result = results[index];
    if (result?.bot) onBot(result.bot.id);
    else if (result?.file) onFile(result.file);
  };
  return <Modal title="搜尋" className="search-dialog" onClose={onClose}>
    <div className="search-field"><Icon name="search" size={22} />
      <input data-autofocus data-testid="search-input" aria-label={t("搜尋")} placeholder={t("搜尋 Bot、對話或工作區文件…")} value={query} onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") { event.preventDefault(); setSelected((current) => Math.max(0, Math.min(results.length - 1, current + (event.key === "ArrowDown" ? 1 : -1)))); }
          if (event.key === "Enter") { event.preventDefault(); choose(selected); }
          if ((event.metaKey || event.ctrlKey) && /^[1-9]$/.test(event.key)) { event.preventDefault(); choose(Number(event.key) - 1); }
        }} />
      <kbd>esc</kbd>
    </div>
    {!attachment && !onlyFiles && <div className="search-tabs" role="tablist" aria-label={t("搜尋")}>
      {[['all', '全部'], ['pages', '頁面']].map(([id, title]) => <button type="button" role="tab" aria-selected={tab === id} key={id} onClick={() => setTab(id)}>{t(title)}</button>)}
    </div>}
    {attachment && <p className="search-caption">{t("附加工作區文件")}</p>}
    <div className="search-results">
      {results.map((result, index) => <button type="button" className={`search-result ${selected === index ? "selected" : ""}`} key={result.key} onPointerMove={() => setSelected(index)} onClick={() => choose(index)}>
        {result.bot ? <Avatar character={result.bot.character} size={38} /> : <span className="file-icon"><Icon name="file" size={24} /></span>}
        <span className="result-copy"><strong>{result.name}</strong><span>{result.detail}</span></span>
        {index < 9 && <kbd>⌘{index + 1}</kbd>}
      </button>)}
      {!results.length && <p className="empty-result">{t(loading ? "正在讀取工作區…" : "找不到符合的結果")}</p>}
      {error && <p className="inline-error" role="alert">{error}</p>}
    </div>
    <div className="search-footer"><span>↑ ↓ <span>{t("搜尋")}</span></span><span>↵ <span>{t(attachment ? "附加文件" : "開啟文件")}</span></span></div>
  </Modal>;
}

export function BotDialog({ bot, animate = false, onSave, onClose }: { bot?: Bot; animate?: boolean; onSave: (bot: Bot) => void; onClose: () => void }) {
  const t = useText();
  const [name, setName] = useState(bot?.name ?? "");
  const [characterId, setCharacterId] = useState<CharacterId>(bot?.character ?? "duck");
  const selected = getCharacter(characterId);
  const [instructions, setInstructions] = useState(bot?.instructions ?? selected.instructions);
  const chooseCharacter = (id: CharacterId) => {
    const next = getCharacter(id);
    if (!name.trim() || name === selected.name) setName(next.name);
    if (!instructions.trim() || instructions === selected.instructions) setInstructions(next.instructions);
    setCharacterId(id);
  };
  return <Modal title={bot ? "編輯 Bot" : "建立新 Bot"} className="bot-dialog" onClose={onClose}>
    <form onSubmit={(event) => {
      event.preventDefault();
      if (!name.trim()) return;
      onSave({ id: bot?.id ?? newId(), name: name.trim(), instructions: instructions.trim(),
        description: instructions.trim() === selected.instructions ? selected.description : instructions.trim().split("\n")[0] || selected.description,
        character: characterId, color: bot?.character === characterId ? bot.color : selected.color,
        shape: bot?.shape ?? ONEAD_CHARACTERS.findIndex((character) => character.id === characterId),
        pinned: bot?.pinned ?? false, messages: bot?.messages ?? [] });
    }}>
      <div className="modal-heading"><h2>{t(bot ? "編輯 Bot" : "建立新 Bot")}</h2><IconButton icon="close" label="關閉" onClick={onClose} /></div>
      <div className="bot-dialog-body">
        <div className="avatar-preview"><Avatar character={characterId} size={128} motion={animate ? "idle" : "none"} /></div>
        <div className="character-caption"><strong>{selected.name}</strong><span>{selected.value} <i>·</i> {selected.englishValue}</span></div>
        <input data-autofocus data-testid="bot-name" className="bot-name-input" aria-label={t("名稱")} placeholder={t("為你的 Bot 取個名字")} value={name} maxLength={40} onChange={(event) => setName(event.target.value)} />
        <div className="character-picker" role="group" aria-label={t("選擇 OneAD 角色")}>
          {ONEAD_CHARACTERS.map((character) => <button type="button" key={character.id} className={characterId === character.id ? "picked" : ""}
            aria-label={character.name} aria-pressed={characterId === character.id} onClick={() => chooseCharacter(character.id)}>
            <Avatar character={character.id} size={48} /><strong>{character.name.split(" ")[0]}</strong><small>{character.value}</small>
          </button>)}
        </div>
        <details className="bot-instructions" open={bot ? true : undefined}><summary>{t("角色說明")} <span>{bot ? "" : "+"}</span></summary>
          <textarea aria-label={t("角色說明")} placeholder={t("描述它的專長，以及你希望它如何協助你。")} value={instructions} onChange={(event) => setInstructions(event.target.value)} rows={3} maxLength={6000} />
        </details>
      </div>
      <div className="modal-actions"><button type="button" className="pill-button" onClick={onClose}>{t("取消")}</button><button type="submit" data-testid="save-bot" className="pill-button primary" disabled={!name.trim()}>{t(bot ? "儲存" : "建立")}</button></div>
    </form>
  </Modal>;
}

function SettingRow({ label, children, detail }: { label: string; children: ReactNode; detail?: string }) {
  const t = useText();
  return <div className="setting-row"><div><span>{t(label)}</span>{detail && <small>{t(detail)}</small>}</div>{children}</div>;
}
export function SettingsDialog({ state, provider, hint, onChange, onImport, onCheck, onClose, initialTab = "general" }: {
  state: ChatState; provider: string; hint: string; onChange: (preferences: Partial<Preferences>, name?: string) => void;
  onImport: (state: ChatState) => void; onCheck: () => Promise<void>; onClose: () => void; initialTab?: string;
}) {
  const t = useText();
  const [tab, setTab] = useState(initialTab);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [saved, setSaved] = useState(false);
  const p = state.preferences;
  const tabs: Array<[string, string, IconName]> = [["general", "一般", "settings"], ["connection", "模型連線", "connect"], ["data", "資料與儲存", "download"], ["about", "關於", "info"]];
  const title = tabs.find(([id]) => id === tab)?.[1] ?? "設定";
  return <Modal title="設定" className="settings-dialog" onClose={onClose}>
    <nav className="settings-nav" aria-label={t("設定")}>
      {tabs.map(([id, name, icon]) => <button type="button" key={id} className={tab === id ? "selected" : ""} onClick={() => setTab(id)}><Icon name={icon} size={21} />{t(name)}</button>)}
    </nav>
    <div className="settings-main"><div className="settings-heading"><h2>{t(title)}</h2><IconButton icon="close" label="關閉" onClick={onClose} /></div>
      <div className="settings-scroll">
        {tab === "general" && <>
          <h3>{t("個人資料")}</h3><div className="settings-card"><SettingRow label="顯示名稱"><input aria-label={t("顯示名稱")} value={state.name} placeholder={t("輸入你的名字")} maxLength={40} onChange={(event) => onChange({}, event.target.value)} /></SettingRow></div>
          <h3>{t("外觀")}</h3><div className="settings-card">
            <SettingRow label="主題"><select aria-label={t("主題")} value={p.theme} onChange={(event) => onChange({ theme: event.target.value as Preferences["theme"] })}>{[["system", "跟隨系統"], ["dark", "深色"], ["light", "淺色"]].map(([value, title]) => <option value={value} key={value}>{t(title)}</option>)}</select></SettingRow>
            <SettingRow label="強調色"><select aria-label={t("強調色")} value={p.accent} onChange={(event) => onChange({ accent: event.target.value as Preferences["accent"] })}>{[["bot", "Bot 顏色"], ["blue", "藍色"], ["purple", "紫色"]].map(([value, title]) => <option value={value} key={value}>{t(title)}</option>)}</select></SettingRow>
            <SettingRow label="語言"><select aria-label={t("語言")} value={p.language} onChange={(event) => onChange({ language: event.target.value as Preferences["language"] })}><option value="zh-TW">繁體中文</option><option value="en">English</option></select></SettingRow>
            <SettingRow label="輸入時檢查拼字"><button type="button" className="toggle" role="switch" aria-checked={p.spellcheck} aria-label={t("輸入時檢查拼字")} onClick={() => onChange({ spellcheck: !p.spellcheck })}><span /></button></SettingRow>
            <SettingRow label="角色表情" detail="顯示角色動態與表情變化"><button type="button" className="toggle" role="switch" aria-checked={p.characterMotion !== false} aria-label={t("角色表情")} onClick={() => onChange({ characterMotion: p.characterMotion === false })}><span /></button></SettingRow>
          </div>
        </>}
        {tab === "connection" && <>
          <h3>{t("目前連線")}</h3><div className="settings-card connection-status"><span className={`status-dot ${provider !== "none" && provider !== "checking" ? "online" : ""}`} /><div><strong>{provider === "checking" ? t("正在確認連線…") : provider === "none" ? t("尚未連線") : provider}</strong>{hint && <p>{hint}</p>}</div></div>
          <h3>{t("使用 Anthropic API key")}</h3><form className="settings-card connection-form" onSubmit={async (event) => {
            event.preventDefault(); if (!key.trim() || busy) return; setBusy(true); setError(""); setSaved(false);
            try { if (!window.pmk) throw new Error("桌面連線不可用"); await window.pmk.llm.saveApiKey(key.trim()); setKey(""); setSaved(true); await onCheck(); }
            catch (error) { setError((error as Error).message); } finally { setBusy(false); }
          }}>
            <input type="password" aria-label="Anthropic API key" autoComplete="off" placeholder="sk-ant-…" value={key} onChange={(event) => setKey(event.target.value)} />
            <p>{t("金鑰會透過作業系統安全儲存，不會寫入對話。")}</p>
            {saved && <p role="status">{t("已儲存。下一次對話會使用目前可用的模型連線。")}</p>}
            {error && <p className="inline-error" role="alert">{error}</p>}
            <div className="connection-actions"><button className="pill-button" type="button" disabled={busy} onClick={async () => { setBusy(true); try { await onCheck(); } finally { setBusy(false); } }}>{t("重新檢查")}</button><button className="pill-button primary" type="submit" disabled={busy || !key.trim()}>{t(busy ? "處理中…" : "儲存金鑰")}</button></div>
          </form><p className="settings-note">{t("也可以使用已登入的 Claude Code，再按重新檢查。")}</p>
        </>}
        {tab === "data" && <BackupSettings state={state} onImport={onImport} />}
        {tab === "about" && <div className="about-panel"><Avatar character="duck" size={90} /><h3>PM Workspace Kit</h3><p>{t("你的產品工作夥伴。")}</p><p className="settings-note">PM / SA · Documents · Conversations</p><small>Electron {window.pmk?.version() ?? "—"}</small></div>}
      </div>
    </div>
  </Modal>;
}

function BackupSettings({ state, onImport }: { state: ChatState; onImport: (state: ChatState) => void }) {
  const t = useText();
  const [error, setError] = useState("");
  const latestSelection = useRef(0);

  async function importBackup(input: HTMLInputElement) {
    const file = input.files?.[0];
    if (!file) return;
    input.value = "";
    const selection = ++latestSelection.current;
    const isCurrent = () => input.isConnected && selection === latestSelection.current;
    setError("");
    try {
      if (file.size > 20 * 1024 * 1024) throw new Error("備份超過 20 MB 上限。");
      const contents = await file.text();
      if (!isCurrent()) return;
      const parsed = parseChatState(contents);
      if (!window.confirm("匯入備份會取代目前的 Bot 與對話。要繼續嗎？")) return;
      if (isCurrent()) onImport(parsed);
    } catch (error) {
      if (isCurrent()) setError((error as Error).message);
    }
  }

  return <>
    <h3>{t("對話資料")}</h3>
    <div className="settings-card data-summary">
      <strong>{state.bots.length} Bots <span>·</span> {state.bots.reduce((n, bot) => n + bot.messages.length, 0)} {state.preferences.language === "en" ? "messages" : "則訊息"}</strong>
      <p>{t("資料保存在這台電腦。你可以匯出備份，在其他裝置匯入。")}</p>
      <div className="data-actions">
        <button type="button" className="pill-button" onClick={() => downloadConversations(state)}><Icon name="download" size={17} />{t("匯出所有對話")}</button>
        <label className="pill-button import-button">{t("匯入備份")}
          <input type="file" accept="application/json,.json" aria-label={t("匯入備份")} onChange={(event) => importBackup(event.currentTarget)} />
        </label>
      </div>
      {error && <p className="inline-error" role="alert">{error}</p>}
    </div>
  </>;
}
