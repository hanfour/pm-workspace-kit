import assert from "node:assert/strict";
import { it } from "node:test";
import { acknowledgeSave, DocumentRequests, isDocumentDirty, openDocument } from "../src/renderer/src/workspace-document";

it("marks only the content actually written as saved when editing continues during a write", () => {
  const opened = openDocument("/workspace/requirements.md", "original");
  const writing = { ...opened, content: "first edit" };
  const newer = { ...writing, content: "second edit while saving" };
  const completed = acknowledgeSave(newer, writing);
  assert.equal(completed.content, "second edit while saving");
  assert.equal(completed.savedContent, "first edit");
  assert.equal(isDocumentDirty(completed), true);
  assert.equal(isDocumentDirty(acknowledgeSave(completed, completed)), false);
});

it("does not mark a different file clean when an earlier write completes", () => {
  const writing = { ...openDocument("/workspace/first.md", "original"), content: "saved edit" };
  const other = { ...openDocument("/workspace/second.md", "second"), content: "unsaved second" };
  assert.equal(acknowledgeSave(other, writing), other);
  assert.equal(isDocumentDirty(other), true);
});

it("keeps reopened copies separate even when they have the same path", () => {
  const writing = { ...openDocument("/workspace/first.md", "original"), content: "in flight" };
  const reopened = openDocument("/workspace/first.md", "reread from disk");
  assert.equal(acknowledgeSave(reopened, writing), reopened);
  assert.equal(reopened.savedContent, "reread from disk");
});

it("recognizes undo to the saved content without requiring another disk write", () => {
  const opened = openDocument("/workspace/first.md", "original");
  const edited = { ...opened, content: "changed" };
  assert.equal(isDocumentDirty(edited), true);
  assert.equal(isDocumentDirty({ ...edited, content: "original" }), false);
});

it("undo to the old baseline becomes unsaved when an already pending newer snapshot finishes", () => {
  const original = openDocument("/workspace/first.md", "A");
  const writing = { ...original, content: "B" };
  const undone = { ...writing, content: "A" };
  const completed = acknowledgeSave(undone, writing);
  assert.equal(completed.content, "A");
  assert.equal(completed.savedContent, "B");
  assert.equal(isDocumentDirty(completed), true);
});

it("orders reads across search and tree and invalidates reads when the selection is cancelled", async () => {
  const requests = new DocumentRequests();
  const applied: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const treeCurrent = await requests.startRead();
  const tree = gate.then(() => { if (treeCurrent()) applied.push("old tree selection"); });
  const searchCurrent = await requests.startRead();
  if (searchCurrent()) applied.push("new search selection");
  release(); await tree;
  assert.deepEqual(applied, ["new search selection"]);
  const closedSearch = await requests.startRead();
  requests.cancel();
  assert.equal(closedSearch(), false);
  assert.equal((await requests.startRead())(), true);
});

it("a save invalidates previous reads and only the latest selection resumes", async () => {
  const requests = new DocumentRequests();
  const earlier = await requests.startRead();
  const finish = requests.beginSave();
  assert.equal(earlier(), false);
  assert.throws(() => requests.beginSave());
  const first = requests.startRead();
  let resumed = false;
  const last = requests.startRead().then(current => { resumed = true; return current(); });
  await Promise.resolve();
  assert.equal(resumed, false);
  finish();
  assert.equal((await first)(), false);
  assert.equal(await last, true);
  assert.equal(requests.saving, false);
});

it("closing search invalidates a waiting selection even when the write fails", async () => {
  const requests = new DocumentRequests();
  const finish = requests.beginSave();
  const current = requests.startRead();
  requests.cancel();
  finish();
  assert.equal((await current)(), false);
  const finishNext = requests.beginSave();
  finish();
  assert.equal(requests.saving, true);
  finishNext();
});
