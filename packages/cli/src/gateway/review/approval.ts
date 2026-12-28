import * as fs from "node:fs";
import * as path from "node:path";
import { gatewayDir } from "../config";
import type { ProtocolProvider } from "../../adapters/mra";

export interface ApprovalOfferRef {
  owner: string;
  repo: string;
  number: number;
  url: string;
  headSha: string;
  baseRef: string;
  artifactSha256: string;
  contextVersion?: string;
  /**
   * The provider the reviewed run used, kept so approve can ask the approval
   * policy again. Absent on an offer saved before this field existed.
   */
  provider?: string;
  /**
   * The independent review that confirmed this one, when the approval policy
   * asked for one: its provider and its artifact. Absent: not confirmed.
   */
  confirmation?: { by: ProtocolProvider; artifactSha256: string };
}

interface ApprovalOffer {
  channelId: string;
  threadTs: string;
  createdAt: string;
  expiresAt: string;
  refs: ApprovalOfferRef[];
}

export interface ApprovalReservation {
  id: string;
  channelId: string;
  threadTs: string;
  refs: ApprovalOfferRef[];
  expiresAt: string;
  reservedPath: string;
}

function safe(value: string): string {
  return value.replace(/[^A-Za-z0-9._-]/g, "_");
}

function offerDir(): string {
  const dir = path.join(gatewayDir(), "review-approval-offers");
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function offerPath(channelId: string, threadTs: string): string {
  return path.join(offerDir(), `${safe(channelId)}__${safe(threadTs)}.json`);
}

function writeOfferAtomic(target: string, offer: ApprovalOffer): void {
  const tmp = `${target}.tmp.${process.pid}.${Math.random().toString(16).slice(2)}`;
  const fd = fs.openSync(tmp, "wx", 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(offer));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, target);
}

function acquireOfferLock(target: string): string | undefined {
  const lock = `${target}.lock`;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.mkdirSync(lock, { mode: 0o700 });
      fs.writeFileSync(path.join(lock, "owner"), String(process.pid), { mode: 0o600 });
      return lock;
    } catch {
      try {
        const pid = Number(fs.readFileSync(path.join(lock, "owner"), "utf8"));
        process.kill(pid, 0);
        return undefined;
      } catch {
        try { fs.rmSync(lock, { recursive: true, force: true }); } catch { return undefined; }
      }
    }
  }
  return undefined;
}

function releaseOfferLock(lock: string): void {
  try { fs.rmSync(lock, { recursive: true, force: true }); } catch { /* best-effort */ }
}

/**
 * A reservation file's stage, read from its name:
 *   `<offer>.reserved.<id>`                    reserved, nothing sent to GitHub yet
 *   `<offer>.reserved.<id>.posting`            the approve POST may have been sent
 *   `….pending-reconcile`                      outcome unknown, waits for the ledger
 *   `….consumed` / `.invalidated` / `.expired` finished
 * Only the first three are live. A finished one is history: it must not hold
 * back the offer for the next commit reviewed in the same thread.
 */
const FINISHED_RESERVATION = /\.(consumed|invalidated|expired)$/;

function liveReservationNames(offerFile: string): string[] {
  const prefix = `${path.basename(offerFile)}.reserved.`;
  return fs.readdirSync(offerDir()).filter((name) => name.startsWith(prefix) && !FINISHED_RESERVATION.test(name));
}

export type SaveOfferResult =
  | { saved: true; refCount: number }
  | { saved: false; reason: "approve-in-flight" | "lock-busy" };

/**
 * Record that this thread's review is approvable. The result says whether an
 * offer now exists and how many PRs it covers, so the caller only invites an
 * `approve` reply that can actually be honoured.
 */
export function saveApprovalOffer(
  channelId: string,
  threadTs: string,
  ref: ApprovalOfferRef,
  ttlMs = 24 * 60 * 60_000,
): SaveOfferResult {
  const p = offerPath(channelId, threadTs);
  const lock = acquireOfferLock(p);
  if (!lock) return { saved: false, reason: "lock-busy" };
  try {
  if (liveReservationNames(p).length > 0) return { saved: false, reason: "approve-in-flight" };
  let refs: ApprovalOfferRef[] = [];
  try {
    const old = JSON.parse(fs.readFileSync(p, "utf8")) as ApprovalOffer;
    if (Date.parse(old.expiresAt) > Date.now()) refs = old.refs;
  } catch { /* new offer */ }
  refs = [...refs.filter((r) => !(r.owner === ref.owner && r.repo === ref.repo && r.number === ref.number)), ref];
  const offer: ApprovalOffer = {
    channelId,
    threadTs,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + ttlMs).toISOString(),
    refs,
  };
  writeOfferAtomic(p, offer);
  return { saved: true, refCount: refs.length };
  } finally {
    releaseOfferLock(lock);
  }
}

/**
 * Take back every offer for this pull request, in every thread. A newly posted
 * review is the latest word on the pull request: what an earlier review of it
 * earned must not stay approvable when the new one found a blocker or could
 * not be confirmed, and when the new one earns an offer it saves its own.
 * An offer with an approve already in flight, or one whose lock is held, is
 * left: the approve step pins the commit and asks the policy again itself.
 * Returns how many offers lost the pull request.
 */
export function withdrawApprovalOffers(pr: { owner: string; repo: string; number: number }): number {
  const dir = offerDir();
  let withdrawn = 0;
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".json"))) {
    const p = path.join(dir, name);
    const lock = acquireOfferLock(p);
    if (!lock) continue;
    try {
      if (liveReservationNames(p).length > 0) continue;
      const offer = JSON.parse(fs.readFileSync(p, "utf8")) as ApprovalOffer;
      const refs = offer.refs.filter((r) => !(r.owner === pr.owner && r.repo === pr.repo && r.number === pr.number));
      if (refs.length === offer.refs.length) continue;
      if (refs.length === 0) fs.rmSync(p, { force: true });
      else writeOfferAtomic(p, { ...offer, refs });
      withdrawn += 1;
    } catch {
      // An offer file that cannot be read offers nothing; the sweep removes it.
    } finally {
      releaseOfferLock(lock);
    }
  }
  return withdrawn;
}

/**
 * Read a thread's live offer WITHOUT touching it — the read-only counterpart to
 * reserve, used to decide what a message should say ("reply `approve`")
 * rather than to act. A reserved offer (an approve already in flight) is not
 * available and reads as absent, so nothing invites a second reply to it.
 */
export function peekApprovalOffer(channelId: string, threadTs: string): ApprovalOfferRef[] | undefined {
  try {
    const offer = JSON.parse(fs.readFileSync(offerPath(channelId, threadTs), "utf8")) as ApprovalOffer;
    if (offer.channelId !== channelId || offer.threadTs !== threadTs) return undefined;
    if (Date.parse(offer.expiresAt) <= Date.now()) return undefined;
    return offer.refs;
  } catch {
    return undefined;
  }
}

export function reserveApprovalOffer(channelId: string, threadTs: string): ApprovalReservation | undefined {
  const p = offerPath(channelId, threadTs);
  const lock = acquireOfferLock(p);
  if (!lock) return undefined;
  // `v2.` marks a reservation written by a build that renames to `.posting`
  // before the POST; recovery relies on it to tell "never sent" from "unknown".
  const id = `${RESERVATION_V2}${Date.now()}.${process.pid}.${Math.random().toString(16).slice(2)}`;
  const reservedPath = `${p}.reserved.${id}`;
  try {
    fs.renameSync(p, reservedPath);
    const offer = JSON.parse(fs.readFileSync(reservedPath, "utf8")) as ApprovalOffer;
    if (offer.channelId !== channelId || offer.threadTs !== threadTs || Date.parse(offer.expiresAt) <= Date.now()) {
      fs.renameSync(reservedPath, `${reservedPath}.invalidated`);
      return undefined;
    }
    return { id, channelId, threadTs, refs: offer.refs, expiresAt: offer.expiresAt, reservedPath };
  } catch {
    return undefined;
  } finally {
    releaseOfferLock(lock);
  }
}

export function releaseApprovalReservation(reservation: ApprovalReservation): void {
  const target = offerPath(reservation.channelId, reservation.threadTs);
  const lock = acquireOfferLock(target);
  if (!lock) return;
  try {
  if (Date.parse(reservation.expiresAt) <= Date.now()) {
    try { fs.renameSync(reservation.reservedPath, `${reservation.reservedPath}.expired`); } catch { /* already terminal */ }
    return;
  }
  const available = target;
  if (fs.existsSync(available)) {
    try { fs.renameSync(reservation.reservedPath, `${reservation.reservedPath}.invalidated`); } catch { /* already terminal */ }
    return;
  }
  try { fs.renameSync(reservation.reservedPath, available); } catch { /* already terminal */ }
  } finally {
    releaseOfferLock(lock);
  }
}

const RESERVATION_V2 = "v2.";

/**
 * Durably record that the approve POST is about to be sent. Call it right
 * before the POST and use the returned reservation from then on. If the
 * process dies afterwards, the file name alone tells recovery that GitHub may
 * already hold the approval.
 */
export function markApprovalPosting(reservation: ApprovalReservation): ApprovalReservation {
  const postingPath = `${reservation.reservedPath}.posting`;
  fs.renameSync(reservation.reservedPath, postingPath);
  return { ...reservation, reservedPath: postingPath };
}

/**
 * Settle reservations a previous process left behind. Run at startup only,
 * before any approve can be in flight in this process.
 *
 * A v2 reservation still at the bare stage never reached the POST, so its
 * offer goes back to being available (or is closed if it expired meanwhile).
 * One marked `.posting`, or a bare one from an older build that had no such
 * marker, may have reached GitHub: it goes to reconciliation, where the next
 * `approve` checks the review ledger instead of sending a second approval.
 *
 * Returns how many reservations were settled.
 */
export function recoverApprovalReservations(now = Date.now()): number {
  const dir = offerDir();
  let settled = 0;
  for (const name of fs.readdirSync(dir)) {
    const marker = name.indexOf(".json.reserved.");
    if (marker < 0 || FINISHED_RESERVATION.test(name) || name.endsWith(".pending-reconcile")) continue;
    const file = path.join(dir, name);
    const id = name.slice(marker + ".json.reserved.".length);
    try {
      if (id.endsWith(".posting") || !id.startsWith(RESERVATION_V2)) {
        fs.renameSync(file, `${file}.pending-reconcile`);
        settled++;
        continue;
      }
      const available = path.join(dir, name.slice(0, marker + ".json".length));
      const offer = JSON.parse(fs.readFileSync(file, "utf8")) as ApprovalOffer;
      if (Date.parse(offer.expiresAt) <= now) fs.renameSync(file, `${file}.expired`);
      else if (fs.existsSync(available)) fs.renameSync(file, `${file}.invalidated`);
      else fs.renameSync(file, available);
      settled++;
    } catch { /* unreadable or already moved: leave it for operator inspection */ }
  }
  return settled;
}

export function consumeApprovalReservation(reservation: ApprovalReservation): void {
  fs.renameSync(reservation.reservedPath, `${reservation.reservedPath}.consumed`);
}

export function markApprovalPendingReconcile(reservation: ApprovalReservation): void {
  fs.renameSync(reservation.reservedPath, `${reservation.reservedPath}.pending-reconcile`);
}

export function listPendingApprovalReconciliations(channelId: string, threadTs: string): ApprovalReservation[] {
  const prefix = `${path.basename(offerPath(channelId, threadTs))}.reserved.`;
  const out: ApprovalReservation[] = [];
  for (const name of fs.readdirSync(offerDir())) {
    if (!name.startsWith(prefix) || !name.endsWith(".pending-reconcile")) continue;
    const pendingPath = path.join(offerDir(), name);
    try {
      const offer = JSON.parse(fs.readFileSync(pendingPath, "utf8")) as ApprovalOffer;
      if (offer.channelId === channelId && offer.threadTs === threadTs)
        out.push({ id: name, channelId, threadTs, refs: offer.refs, expiresAt: offer.expiresAt, reservedPath: pendingPath });
    } catch { /* leave malformed evidence for operator inspection */ }
  }
  return out;
}

/**
 * When this reservation was made, read from its file name. The approve POST,
 * if any, was sent within moments of it. Undefined when the name carries no
 * timestamp, which callers must treat as "too recent to judge".
 */
export function approvalReservedAt(reservation: ApprovalReservation): number | undefined {
  const stamp = /\.reserved\.(?:v2\.)?(\d{13})\./.exec(path.basename(reservation.reservedPath))?.[1];
  return stamp ? Number(stamp) : undefined;
}

export function resolveApprovalReconciliation(reservation: ApprovalReservation, outcome: "consumed" | "absent"): void {
  if (outcome === "consumed") {
    fs.renameSync(reservation.reservedPath, `${reservation.reservedPath}.consumed`);
    return;
  }
  const available = offerPath(reservation.channelId, reservation.threadTs);
  if (Date.parse(reservation.expiresAt) <= Date.now() || fs.existsSync(available)) {
    fs.renameSync(reservation.reservedPath, `${reservation.reservedPath}.invalidated`);
    return;
  }
  fs.renameSync(reservation.reservedPath, available);
}

export function sweepApprovalOffers(now = Date.now(), terminalRetentionMs = 30 * 24 * 60 * 60_000): number {
  const dir = offerDir();
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    const p = path.join(dir, name);
    try {
      const st = fs.statSync(p);
      if (/\.(consumed|invalidated|expired)$/.test(name) && now - st.mtimeMs > terminalRetentionMs) {
        fs.rmSync(p, { force: true });
        removed++;
      } else if (name.endsWith(".json")) {
        const offer = JSON.parse(fs.readFileSync(p, "utf8")) as ApprovalOffer;
        if (Date.parse(offer.expiresAt) <= now) {
          fs.renameSync(p, `${p}.expired`);
          removed++;
        }
      }
    } catch { /* concurrent transition */ }
  }
  return removed;
}
