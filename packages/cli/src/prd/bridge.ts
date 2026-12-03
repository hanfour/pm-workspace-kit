import { preparePrd, savePrd, PrdError, PRD_PROTOCOL_VERSION } from "./index";

const MAX_REQUEST_BYTES = 2_097_152;

async function main(): Promise<void> {
  try {
    const args = process.argv.slice(2);
    const workspace = args[0] === "--workspace" && args.length === 2 ? args[1] : undefined;
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await (const chunk of process.stdin) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      bytes += buffer.length;
      if (bytes > MAX_REQUEST_BYTES) throw new PrdError("INVALID_REQUEST", "PRD 請求過大。");
      chunks.push(buffer);
    }
    let request: unknown;
    try { request = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch { throw new PrdError("INVALID_REQUEST", "PRD 請求必須是 JSON。"); }
    if (!request || typeof request !== "object" || Array.isArray(request)) throw new PrdError("INVALID_REQUEST", "PRD 請求無效。");
    const r = request as Record<string, unknown>;
    const allowed = r.action === "prepare" ? ["version", "action", "phase"] : ["version", "action", "operationId", "response"];
    if (r.version !== PRD_PROTOCOL_VERSION || Object.keys(r).some((key) => !allowed.includes(key))) throw new PrdError("INVALID_REQUEST", "PRD 請求版本或欄位無效。");
    let result: unknown;
    if (r.action === "prepare") result = preparePrd(r.phase as "interview" | "draft");
    else if (r.action === "save" && workspace) result = savePrd({ workspace }, { operationId: r.operationId as string, response: r.response as string });
    else throw new PrdError("INVALID_REQUEST", "PRD 操作或主程序保存目錄無效。");
    process.stdout.write(JSON.stringify({ version: PRD_PROTOCOL_VERSION, ok: true, result }) + "\n");
  } catch (error) {
    const known = error instanceof PrdError ? error : new PrdError("INTERNAL_ERROR", "PRD 服務未能完成請求。");
    process.stdout.write(JSON.stringify({ version: PRD_PROTOCOL_VERSION, ok: false, error: { code: known.code, message: known.message } }) + "\n");
    process.exitCode = 1;
  }
}

void main();
