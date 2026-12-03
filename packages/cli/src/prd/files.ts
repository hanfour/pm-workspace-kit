import * as fs from "node:fs";
import * as path from "node:path";
import { randomUUID } from "node:crypto";
import { PrdError } from "./types";

export function exists(file: string): boolean {
  try { fs.lstatSync(file); return true; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

export function regularFile(file: string): void {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new PrdError("UNSAFE_PATH", "保存路徑包含非一般檔案或符號連結。");
}

export function directoryInside(root: string, relative: string): string {
  if (!relative || relative.includes("\\") || path.isAbsolute(relative) || relative.split("/").some((part) => !part || part === "." || part === "..")) {
    throw new PrdError("UNSAFE_PATH", "PRD 保存目錄必須位於工作區內。");
  }
  let current = root;
  for (const segment of relative.split("/")) {
    current = path.join(current, segment);
    try { fs.mkdirSync(current, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    const stat = fs.lstatSync(current);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new PrdError("UNSAFE_PATH", "保存目錄不可包含符號連結。");
  }
  return current;
}

/** Publish complete bytes on the same filesystem, never overwriting a file. */
export function publishExclusive(file: string, content: string): boolean {
  const temp = path.join(path.dirname(file), `.pmk-write-${randomUUID()}.tmp`);
  let descriptor: number | undefined;
  try {
    descriptor = fs.openSync(temp, "wx", 0o600);
    fs.writeFileSync(descriptor, content, "utf8");
    fs.fsyncSync(descriptor);
    fs.closeSync(descriptor); descriptor = undefined;
    try { fs.linkSync(temp, file); return true; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "EEXIST") return false; throw error; }
  } finally {
    if (descriptor !== undefined) fs.closeSync(descriptor);
    try { fs.unlinkSync(temp); } catch { /* preserve the original failure */ }
  }
}

export function replaceJournal(file: string, content: string): void {
  regularFile(file);
  const temp = path.join(path.dirname(file), `.pmk-write-${randomUUID()}.tmp`);
  try {
    fs.writeFileSync(temp, content, { flag: "wx", mode: 0o600 });
    fs.renameSync(temp, file);
  } finally {
    try { fs.unlinkSync(temp); } catch { /* renamed or not created */ }
  }
}
