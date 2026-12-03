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

  start(): () => boolean {
    const generation = ++this.generation;
    return () => generation === this.generation;
  }

  cancel(): void {
    this.generation++;
  }
}
