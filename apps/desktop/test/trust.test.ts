import { it } from "node:test";
import assert from "node:assert/strict";
import type { IpcMainInvokeEvent } from "electron";
import { isExternalWebUrl, isTrustedDocument } from "../src/security";
import { makeSenderGuard } from "../src/main/ipc/trust";

const expected = "file:///app/out/renderer/index.html";
it("trusts only the configured document, including file paths and dev ports", () => {
  assert.equal(isTrustedDocument(`${expected}#preview`, expected), true);
  for (const url of ["https://example.com", "file:///tmp/index.html", `${expected}?redirect=1`, "data:text/html,test"]) {
    assert.equal(isTrustedDocument(url, expected), false);
  }
  assert.equal(isTrustedDocument("http://localhost:5174", "http://localhost:5173"), false);
  assert.equal(isExternalWebUrl("javascript:alert(1)"), false);
  assert.equal(isExternalWebUrl("file:///etc/passwd"), false);
  assert.equal(isExternalWebUrl("https://example.com"), true);
});
it("rejects subframes, foreign documents, and senders navigating away", () => {
  const frame = { url: expected };
  const event = { senderFrame: frame, sender: { mainFrame: frame, getURL: () => expected } };
  const guard = makeSenderGuard(expected);
  assert.doesNotThrow(() => guard(event as unknown as IpcMainInvokeEvent));
  for (const forged of [
    { ...event, senderFrame: { url: expected } },
    { ...event, sender: { ...event.sender, getURL: () => "https://evil.invalid" } },
    { ...event, senderFrame: null },
  ]) assert.throws(() => guard(forged as unknown as IpcMainInvokeEvent), /untrusted/);
});
