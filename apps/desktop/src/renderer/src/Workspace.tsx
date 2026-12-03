import { useEffect, useRef, useState } from "react";
import { FileTree } from "./components/FileTree";
import { Editor } from "./components/Editor";
import { Preview } from "./components/Preview";
import { acknowledgeSave, isDocumentDirty, openDocument, type DocumentRequests } from "./workspace-document";
import "./pmk.d.ts";

type Mode = "author" | "stakeholder";

const MODE_STORAGE_KEY = "pmk.mode";

export function Workspace({ onBack, provider, initialFile, fileRequests }: { onBack: () => void; provider: string; initialFile?: { path: string; content: string }; fileRequests: DocumentRequests }) {
  const [document, setDocument] = useState(() => openDocument(initialFile?.path ?? null, initialFile?.content));
  const { path, content } = document;
  const dirty = isDocumentDirty(document);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [saveError, setSaveError] = useState<{ session: symbol; message: string } | null>(null);
  const openedRequest = useRef(initialFile);
  useEffect(() => {
    if (savingRef.current) return;
    if (!initialFile || initialFile === openedRequest.current) return;
    openedRequest.current = initialFile;
    if (dirty && !window.confirm("有尚未儲存的修改，仍要開啟其他文件？")) return;
    setDocument(openDocument(initialFile.path, initialFile.content));
    setSaveError(null);
  }, [initialFile, dirty, saving]);
  const [mode, setMode] = useState<Mode>(() => {
    if (typeof localStorage !== "undefined") {
      const saved = localStorage.getItem(MODE_STORAGE_KEY) as Mode | null;
      if (saved === "author" || saved === "stakeholder") return saved;
    }
    return "author";
  });

  useEffect(() => {
    localStorage.setItem(MODE_STORAGE_KEY, mode);
  }, [mode]);

  const gridCols =
    mode === "stakeholder"
      ? "grid-cols-[280px_1fr]"
      : "grid-cols-[260px_1fr_360px]";

  async function save() {
    if (!document.path || !dirty || savingRef.current) return;
    const snapshot = document;
    savingRef.current = true;
    setSaving(true);
    setSaveError(null);
    try {
      if (!window.pmk) throw new Error("桌面連線不可用，請重新啟動應用程式。");
      await window.pmk.fs.writeFile(snapshot.path!, snapshot.content);
      setDocument((current) => acknowledgeSave(current, snapshot));
    } catch (error) {
      setSaveError({ session: snapshot.session, message: `儲存失敗，修改仍保留：${error instanceof Error ? error.message : String(error)}` });
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  return (
    <div
      className={`relative grid h-screen ${gridCols} grid-rows-[1fr_auto] bg-neutral-950 text-neutral-100`}
    >


      <aside className="row-start-1 overflow-auto border-r border-neutral-800 pt-10">
        <button type="button" data-testid="workspace-back" disabled={saving} onClick={() => { if (!savingRef.current && (!dirty || window.confirm("有尚未儲存的修改，仍要返回聊天？"))) onBack(); }} className="mx-3 my-3 rounded-lg border border-neutral-700 px-3 py-2 text-sm text-neutral-300 hover:bg-neutral-800 disabled:opacity-40">← 返回聊天</button>
        <FileTree
          requests={fileRequests}
          disabled={saving}
          onOpen={(p, body) => {
            if (savingRef.current) return;
            if (dirty && !window.confirm("有尚未儲存的修改，仍要開啟其他文件？")) return;
            setDocument(openDocument(p, body));
            setSaveError(null);
          }}
          activePath={path}
        />
      </aside>

      {mode === "author" ? (
        <>
          <main className="row-start-1 flex min-w-0 flex-col">
            <header className="flex items-center justify-between border-b border-neutral-800 px-4 py-2 text-xs text-neutral-400">
              <span className="truncate">
                {path ?? "No file open"}
                {dirty && (
                  <span className="ml-2 text-amber-400">● unsaved</span>
                )}
              </span>
              <button
                type="button"
                data-testid="workspace-save"
                disabled={!path || !dirty || saving}
                onClick={() => void save()}
                className="rounded border border-neutral-700 px-2 py-0.5 text-neutral-300 enabled:hover:bg-neutral-800 disabled:opacity-40"
              >
                {saving ? "儲存中…" : "Save (⌘S)"}
              </button>
            </header>
            {saveError?.session === document.session && <div role="alert" data-testid="workspace-save-error" className="border-b border-red-900 px-4 py-2 text-sm text-red-300">{saveError.message}</div>}
            <div className="min-h-0 flex-1">
              <Editor
                value={content}
                path={path}
                onChange={(next) => {
                  setDocument((current) => ({ ...current, content: next }));
                }}
                onSaveShortcut={save}
              />
            </div>
          </main>

          <aside className="row-start-1 overflow-auto border-l border-neutral-800">
            <Preview content={content} path={path} />
          </aside>
        </>
      ) : (
        <main className="row-start-1 flex min-w-0 flex-col">
          <header className="flex items-center justify-between border-b border-neutral-800 px-4 py-2 text-xs text-neutral-400">
            <span className="truncate">
              {path ?? "Pick a doc from the tree →"}
            </span>
            <span className="text-[10px] uppercase tracking-widest text-neutral-600">
              read-only · stakeholder view
            </span>
          </header>
          <div className="min-h-0 flex-1 overflow-auto">
            <Preview content={content} path={path} />
          </div>
        </main>
      )}

      <footer
        className={`${mode === "stakeholder" ? "col-span-2" : "col-span-3"} row-start-2 flex items-center justify-between border-t border-neutral-800 px-4 py-1 text-[10px] text-neutral-500`}
      >
        <span>pmk desktop · provider: {provider ?? "—"}</span>
        <div className="flex items-center gap-1">
          <ModeButton
            active={mode === "author"}
            onClick={() => setMode("author")}
          >
            Author
          </ModeButton>
          <ModeButton
            active={mode === "stakeholder"}
            onClick={() => setMode("stakeholder")}
          >
            Stakeholder
          </ModeButton>
        </div>
      </footer>
    </div>
  );
}

function ModeButton({
  active,
  onClick,
  children,
}: {
  active: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={
        "rounded px-2 py-0.5 " +
        (active
          ? "bg-neutral-800 text-neutral-200"
          : "text-neutral-500 hover:text-neutral-300")
      }
    >
      {children}
    </button>
  );
}
