import type { IpcMainInvokeEvent } from "electron";
import { isTrustedDocument } from "../../security";

export type AssertSender = (event: IpcMainInvokeEvent) => void;

export function makeSenderGuard(rendererUrl: string): AssertSender {
  return (event) => {
    if (event.senderFrame !== event.sender.mainFrame ||
        !isTrustedDocument(event.senderFrame?.url ?? "", rendererUrl) ||
        !isTrustedDocument(event.sender.getURL(), rendererUrl)) {
      throw new Error("IPC request from an untrusted document");
    }
  };
}
