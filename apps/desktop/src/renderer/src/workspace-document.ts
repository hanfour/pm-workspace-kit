export interface WorkspaceDocument {
  session: symbol;
  path: string | null;
  content: string;
  savedContent: string;
}

export function openDocument(path: string | null, content = ""): WorkspaceDocument {
  return { session: Symbol(), path, content, savedContent: content };
}

export function isDocumentDirty(document: WorkspaceDocument): boolean {
  return document.content !== document.savedContent;
}

/** A completed write acknowledges only its snapshot and its original open session. */
export function acknowledgeSave(current: WorkspaceDocument, saved: WorkspaceDocument): WorkspaceDocument {
  if (current.session !== saved.session || current.path !== saved.path) return current;
  return { ...current, savedContent: saved.content };
}

/** Search and the file tree share one generation so their reads cannot overtake each other. */
export class DocumentRequests {
  private generation = 0;
  private pendingWrite: Promise<void> | null = null;

  get saving(): boolean {
    return this.pendingWrite !== null;
  }

  // Invalidate reads of the previous snapshot. Later selections wait for disk to settle.
  beginSave(): () => void {
    if (this.saving) throw new Error("A document save is already in progress");
    this.cancel();
    let release!: () => void;
    const pending = new Promise<void>((resolve) => { release = resolve; });
    this.pendingWrite = pending;
    return () => {
      if (this.pendingWrite === pending) this.pendingWrite = null;
      release();
    };
  }

  async startRead(): Promise<() => boolean> {
    const generation = ++this.generation;
    if (this.pendingWrite) await this.pendingWrite;
    return () => generation === this.generation;
  }

  cancel(): void {
    this.generation++;
  }
}
