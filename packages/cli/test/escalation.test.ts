import { describe, it, beforeEach, afterEach } from "node:test";
import * as assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { WebClient } from "@slack/web-api";
import { EscalationCoordinator, isEscalationAbsorbed } from "../src/gateway/slack/escalation";
import {
  claimThreadEscalation,
  finishEscalationClaim,
  loadThreadEscalation,
  expireThreadEscalation,
  loadExpiredEscalation,
  recoverEscalationClaims,
  returnEscalationClaim,
  saveThreadEscalation,
  sweepClosedEscalations,
} from "../src/gateway/session-store";
import { loadAtoms } from "../src/gateway/knowledge";
import { readGatewayEvents } from "../src/gateway/events";
import {
  GATEWAY_CONFIG_VERSION,
  type GatewayConfig,
} from "../src/gateway/config";
import type { LlmProvider } from "../src/llm";

// Never point HOME back at the operator's home. Test files run in separate
// processes, so restoring buys nothing — and it opens a window that has
// already caused an outage: a cancelled test's abandoned continuation resumes
// AFTER afterEach, sees the real HOME, and writes to the live ~/.pmk. On
// 2026-08-04 that overwrote the gateway config with test fixtures and took
// the bot down. ORIG_HOME is a throwaway directory, never the real one.
const ORIG_HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-safe-home-"));
process.env.HOME = ORIG_HOME;

const ATOM_JSON = JSON.stringify({
  question: "where is the campaign budget enforced?",
  summary: "Budget is enforced in CampaignGuard before each spend write.",
  tags: ["budget", "campaign"],
});

/** LLM fake: extractor prompt → atom JSON; anything else → prose. */
function fakeLlm(): LlmProvider {
  return {
    name: "anthropic-api",
    displayName: "fake",
    chat: async (systemPrompt: string) =>
      systemPrompt.includes("knowledge-base curator")
        ? ATOM_JSON
        : "synthesised answer for the asker",
  };
}

/** Web fake recording every postMessage; returns an incrementing ts. */
function fakeWeb(posts: Array<{ text?: string }>): WebClient {
  let n = 0;
  return {
    chat: {
      postMessage: async (args: { text?: string }) => {
        posts.push(args);
        n += 1;
        return { ok: true, ts: `1700000000.${String(n).padStart(6, "0")}` };
      },
      update: async () => ({ ok: true }),
    },
  } as unknown as WebClient;
}

function makeConfig(): GatewayConfig {
  return {
    version: GATEWAY_CONFIG_VERSION,
    admins: [],
    blocklist: [],
    audience: { default: "biz", users: {}, channels: {} },
    escalation: { default: [], repos: {} },
    slack: { appToken: "xapp-test", botToken: "xoxb-test", botUserId: "UBOT" },
  };
}

function makeCoordinator(posts: Array<{ text?: string }>): EscalationCoordinator {
  return new EscalationCoordinator({
    web: fakeWeb(posts),
    config: makeConfig(),
    onLog: () => undefined,
    llm: fakeLlm(),
  });
}

describe("claimThreadEscalation (atomic claim)", () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-esc-"));
    process.env.HOME = tmpHome;
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    process.env.HOME = ORIG_HOME;
  });

  const seed = (threadTs: string, question = "q", pendingSince = 1) =>
    saveThreadEscalation({
      channelId: "C1",
      threadTs,
      question,
      pendingSince,
      mentionedUserIds: ["U-it"],
      askerUserId: "U-asker",
    });
  const claimingFiles = () => {
    const dir = path.join(tmpHome, ".pmk", "gateway", "slack", "escalations");
    return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith(".claiming")) : [];
  };
  const notAbsorbed = () => false;

  it("first claim wins, second gets undefined, and the marker is no longer pending", () => {
    seed("ts-1");
    const first = claimThreadEscalation("C1", "ts-1");
    assert.ok(first);
    assert.deepEqual(first?.marker.mentionedUserIds, ["U-it"]);
    // Second claim of the same marker finds nothing (rename already won).
    assert.equal(claimThreadEscalation("C1", "ts-1"), undefined);
    assert.equal(loadThreadEscalation("C1", "ts-1"), undefined);
  });

  it("claiming a non-existent marker returns undefined", () => {
    assert.equal(claimThreadEscalation("C-nope", "ts-x"), undefined);
  });

  it("finishing a claim leaves nothing behind", () => {
    seed("ts-1");
    finishEscalationClaim(claimThreadEscalation("C1", "ts-1")!);
    assert.deepEqual(claimingFiles(), []);
    assert.equal(recoverEscalationClaims(notAbsorbed), 0);
    assert.equal(loadThreadEscalation("C1", "ts-1"), undefined);
  });

  it("returning a claim makes the escalation pending again", () => {
    seed("ts-1");
    returnEscalationClaim(claimThreadEscalation("C1", "ts-1")!);
    assert.equal(loadThreadEscalation("C1", "ts-1")?.question, "q");
    assert.deepEqual(claimingFiles(), []);
  });

  it("a claim cut off by the process dying is pending again after the next start's recovery", () => {
    seed("ts-1");
    claimThreadEscalation("C1", "ts-1"); // the process is killed during extraction
    assert.equal(recoverEscalationClaims(notAbsorbed), 1);
    assert.equal(loadThreadEscalation("C1", "ts-1")?.question, "q");
    assert.deepEqual(claimingFiles(), []);
  });

  it("recovery keeps a newer escalation raised in the same thread", () => {
    seed("ts-1", "older");
    claimThreadEscalation("C1", "ts-1");
    seed("ts-1", "newer", 2);
    assert.equal(recoverEscalationClaims(notAbsorbed), 0);
    assert.equal(loadThreadEscalation("C1", "ts-1")?.question, "newer");
    assert.deepEqual(claimingFiles(), []);
  });

  it("two claims in one thread are separate: finishing one leaves the other to recover", () => {
    seed("ts-1", "first", 1);
    const a = claimThreadEscalation("C1", "ts-1")!;
    seed("ts-1", "second", 2);
    const b = claimThreadEscalation("C1", "ts-1")!;
    assert.equal(claimingFiles().length, 2);
    finishEscalationClaim(a);
    // The process is killed while the second reply is being extracted.
    assert.equal(recoverEscalationClaims(notAbsorbed), 1);
    assert.equal(loadThreadEscalation("C1", "ts-1")?.question, "second");
    assert.deepEqual(claimingFiles(), []);
    assert.ok(b);
  });

  it("several leftover claims in one thread: the newest becomes pending, the rest are dropped", () => {
    seed("ts-1", "first", 1);
    claimThreadEscalation("C1", "ts-1");
    seed("ts-1", "second", 2);
    claimThreadEscalation("C1", "ts-1");
    assert.equal(recoverEscalationClaims(notAbsorbed), 1);
    assert.equal(loadThreadEscalation("C1", "ts-1")?.question, "second");
    assert.deepEqual(claimingFiles(), []);
  });

  it("a claim whose reply was already saved is dropped, not made pending again", () => {
    seed("ts-1");
    claimThreadEscalation("C1", "ts-1"); // killed after the atom was saved
    assert.equal(recoverEscalationClaims((esc) => esc.question === "q"), 0);
    assert.equal(loadThreadEscalation("C1", "ts-1"), undefined);
    assert.deepEqual(claimingFiles(), []);
  });
});

describe("EscalationCoordinator.maybeAbsorbReply", () => {
  let tmpHome: string;
  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-esc-"));
    process.env.HOME = tmpHome;
  });
  afterEach(() => {
    fs.rmSync(tmpHome, { recursive: true, force: true });
    process.env.HOME = ORIG_HOME;
  });

  it("absorbs a tagged contributor's reply: atom saved, event, asker synthesis", async () => {
    saveThreadEscalation({
      channelId: "C-eng",
      threadTs: "ts-abs",
      question: "where is the campaign budget enforced?",
      scope: "erp",
      pendingSince: 1,
      mentionedUserIds: ["U-it"],
      askerUserId: "U-asker",
    });
    const posts: Array<{ text?: string }> = [];
    const coord = makeCoordinator(posts);

    const absorbed = await coord.maybeAbsorbReply({
      channelId: "C-eng",
      threadTs: "ts-abs",
      contributorUserId: "U-it",
      answerText: "It's enforced in CampaignGuard.",
    });

    assert.equal(absorbed, true);
    const atoms = loadAtoms({ promote: false });
    assert.equal(atoms.length, 1, "exactly one atom absorbed");
    assert.equal(atoms[0].status, "pending");
    assert.equal(atoms[0].answer, "It's enforced in CampaignGuard.");
    // escalate.absorbed audit event recorded.
    const events = readGatewayEvents();
    assert.ok(events.some((e) => e.type === "escalate.absorbed"));
    // The original asker got a synthesised follow-up.
    assert.ok(
      posts.some((p) => p.text?.includes("<@U-asker>")),
      "asker is tagged in a synthesis follow-up",
    );
    // Marker consumed.
    assert.equal(loadThreadEscalation("C-eng", "ts-abs"), undefined);
  });

  it("ignores a reply from a non-tagged teammate (marker preserved)", async () => {
    saveThreadEscalation({
      channelId: "C-eng",
      threadTs: "ts-keep",
      question: "q",
      pendingSince: 1,
      mentionedUserIds: ["U-it"],
      askerUserId: "U-asker",
    });
    const posts: Array<{ text?: string }> = [];
    const coord = makeCoordinator(posts);

    const absorbed = await coord.maybeAbsorbReply({
      channelId: "C-eng",
      threadTs: "ts-keep",
      contributorUserId: "U-random",
      answerText: "drive-by comment",
    });

    assert.equal(absorbed, false);
    assert.equal(loadAtoms({ promote: false }).length, 0);
    // Marker still pending — the real IT contact can still answer later.
    assert.ok(loadThreadEscalation("C-eng", "ts-keep"));
  });

  it("two tagged replies to one thread absorb exactly once (no duplicate atom)", async () => {
    saveThreadEscalation({
      channelId: "C-eng",
      threadTs: "ts-race",
      question: "where is the campaign budget enforced?",
      scope: "erp",
      pendingSince: 1,
      mentionedUserIds: ["U-it1", "U-it2"],
      askerUserId: "U-asker",
    });
    const posts: Array<{ text?: string }> = [];
    const coord = makeCoordinator(posts);

    const [a, b] = await Promise.all([
      coord.maybeAbsorbReply({
        channelId: "C-eng",
        threadTs: "ts-race",
        contributorUserId: "U-it1",
        answerText: "answer one",
      }),
      coord.maybeAbsorbReply({
        channelId: "C-eng",
        threadTs: "ts-race",
        contributorUserId: "U-it2",
        answerText: "answer two",
      }),
    ]);

    // Both report "handled" (one absorbed, one saw the claim already
    // taken) — neither should fall through to a normal LLM turn.
    assert.ok(a || b);
    // The atomic claim guarantees a single absorb regardless of ordering.
    assert.equal(
      loadAtoms({ promote: false }).length,
      1,
      "the marker is claimed once → exactly one atom",
    );
    assert.equal(loadThreadEscalation("C-eng", "ts-race"), undefined);
  });
});

describe("EscalationCoordinator.maybeAbsorbReply failure keeps the escalation retryable", () => {
  beforeEach(() => {
    process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-esc-"));
  });

  const seed = (threadTs: string) =>
    saveThreadEscalation({
      channelId: "C-eng",
      threadTs,
      question: "where is the campaign budget enforced?",
      pendingSince: 1,
      mentionedUserIds: ["U-it"],
      askerUserId: "U-asker",
    });

  const coordinatorWith = (posts: Array<{ text?: string }>, chat: LlmProvider["chat"]) =>
    new EscalationCoordinator({
      web: fakeWeb(posts),
      config: makeConfig(),
      onLog: () => undefined,
      llm: { name: "anthropic-api", displayName: "fake", chat },
    });

  const reply = (coord: EscalationCoordinator, threadTs: string) =>
    coord.maybeAbsorbReply({
      channelId: "C-eng",
      threadTs,
      contributorUserId: "U-it",
      answerText: "It's enforced in CampaignGuard.",
    });

  it("extractor throws: marker restored, contributor told, a second reply is absorbed", async () => {
    seed("ts-throw");
    const posts: Array<{ text?: string }> = [];
    let fail = true;
    const coord = coordinatorWith(posts, async (systemPrompt: string) => {
      if (fail) throw new Error("provider overloaded");
      return systemPrompt.includes("knowledge-base curator") ? ATOM_JSON : "synthesised";
    });

    assert.equal(await reply(coord, "ts-throw"), true);
    assert.equal(loadAtoms({ promote: false }).length, 0);
    assert.ok(loadThreadEscalation("C-eng", "ts-throw"), "marker is back so the reply can be retried");
    assert.ok(posts.some((p) => /再回覆一次/.test(p.text ?? "")), "contributor is told to reply again");

    fail = false;
    assert.equal(await reply(coord, "ts-throw"), true);
    assert.equal(loadAtoms({ promote: false }).length, 1);
    assert.equal(loadThreadEscalation("C-eng", "ts-throw"), undefined);
    assert.equal(recoverEscalationClaims(() => false), 0, "an absorbed reply leaves no claim for the next start to undo");
  });

  it("killed after the atom was saved: the next start drops the claim instead of reopening it", async () => {
    seed("ts-saved");
    const coord = coordinatorWith([], fakeLlm().chat);
    assert.equal(await reply(coord, "ts-saved"), true);
    assert.equal(loadAtoms({ promote: false }).length, 1);
    // The same escalation claimed again and the process killed before the
    // claim was finished: what a kill between saveAtom and finish leaves.
    seed("ts-saved");
    claimThreadEscalation("C-eng", "ts-saved");
    assert.equal(recoverEscalationClaims(isEscalationAbsorbed), 0);
    assert.equal(loadThreadEscalation("C-eng", "ts-saved"), undefined, "an answered escalation stays answered");
  });

  it("absorbing the same escalation twice replaces its atom instead of adding a second", async () => {
    seed("ts-twice");
    const coord = coordinatorWith([], fakeLlm().chat);
    await reply(coord, "ts-twice");
    seed("ts-twice");
    await reply(coord, "ts-twice");
    assert.equal(loadAtoms({ promote: false }).length, 1);
  });

  it("extractor returns nothing usable: marker restored and contributor told", async () => {
    seed("ts-empty");
    const posts: Array<{ text?: string }> = [];
    const coord = coordinatorWith(posts, async () => "not json at all");

    assert.equal(await reply(coord, "ts-empty"), true);
    assert.equal(loadAtoms({ promote: false }).length, 0);
    assert.ok(loadThreadEscalation("C-eng", "ts-empty"));
    assert.ok(posts.some((p) => /再回覆一次/.test(p.text ?? "")));
  });
});

describe("EscalationCoordinator.sweepStale (reminder, expiry, late replies)", () => {
  const DAY = 86_400_000;
  const NOW = Date.UTC(2026, 11, 4, 2, 0, 0);
  beforeEach(() => {
    process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-esc-sweep-"));
  });
  const seed = (threadTs: string, ageDays: number, extra: Record<string, unknown> = {}) =>
    saveThreadEscalation({
      channelId: "C-eng", threadTs, question: "where is the budget enforced?",
      pendingSince: NOW - ageDays * DAY, mentionedUserIds: ["U-it"], askerUserId: "U-asker", ...extra,
    });
  const events = (type: string) => readGatewayEvents().filter((e) => e.type === type);

  it("reminds the tagged people once, on day 3, in the thread", async () => {
    seed("ts-r", 3.2);
    const posts: Array<{ text?: string; thread_ts?: string }> = [];
    const coord = makeCoordinator(posts);
    await coord.sweepStale(NOW);
    await coord.sweepStale(NOW + DAY);
    const reminders = posts.filter((p) => /提醒/.test(p.text ?? ""));
    assert.equal(reminders.length, 1, "one reminder, never a second");
    assert.match(reminders[0]?.text ?? "", /<@U-it>/);
    assert.equal(reminders[0]?.thread_ts, "ts-r");
    assert.ok(loadThreadEscalation("C-eng", "ts-r"), "still pending after a reminder");
    assert.equal(events("escalate.reminded").length, 1);
  });

  it("a reply claimed while the sweep is posting another reminder is not brought back", async () => {
    seed("ts-a", 3.2);
    seed("ts-b", 3.2);
    let claimedOther = false;
    const web = {
      chat: {
        postMessage: async (args: { thread_ts?: string }) => {
          if (!claimedOther) {
            claimedOther = true;
            // A tagged person answers the other thread while this post is in flight.
            const other = args.thread_ts === "ts-a" ? "ts-b" : "ts-a";
            const claim = claimThreadEscalation("C-eng", other);
            assert.ok(claim);
            finishEscalationClaim(claim);
          }
          return { ok: true, ts: "1.1" };
        },
      },
    } as unknown as WebClient;
    const coord = new EscalationCoordinator({ web, config: makeConfig(), onLog: () => undefined, llm: fakeLlm() });
    await coord.sweepStale(NOW);
    const stillPending = ["ts-a", "ts-b"].filter((ts) => loadThreadEscalation("C-eng", ts));
    assert.equal(stillPending.length, 1, "the answered escalation must stay answered");
    assert.equal(events("escalate.reminded").length, 1);
  });

  it("does nothing before day 3", async () => {
    seed("ts-young", 2.5);
    const posts: Array<{ text?: string }> = [];
    await makeCoordinator(posts).sweepStale(NOW);
    assert.equal(posts.length, 0);
  });

  it("closes on day 14 and tells the asker, without tagging the people who did not answer", async () => {
    seed("ts-x", 14.1, { remindedAt: NOW - 10 * DAY });
    const posts: Array<{ text?: string; thread_ts?: string }> = [];
    await makeCoordinator(posts).sweepStale(NOW);
    assert.equal(loadThreadEscalation("C-eng", "ts-x"), undefined);
    assert.equal(posts.length, 1);
    assert.match(posts[0]?.text ?? "", /<@U-asker>/);
    assert.match(posts[0]?.text ?? "", /14 天/);
    assert.doesNotMatch(posts[0]?.text ?? "", /<@U-it>/);
    const expired = events("escalate.expired");
    assert.equal(expired.length, 1);
    assert.equal((expired[0] as { silent?: boolean }).silent, false);
  });

  it("closes long-overdue ones silently: a notice months later would only confuse", async () => {
    seed("ts-old", 40);
    const posts: Array<{ text?: string }> = [];
    await makeCoordinator(posts).sweepStale(NOW);
    assert.equal(loadThreadEscalation("C-eng", "ts-old"), undefined);
    assert.equal(posts.length, 0);
    assert.equal((events("escalate.expired")[0] as { silent?: boolean }).silent, true);
  });

  it("a tagged person's first reply after closing gets the notice and is not absorbed", async () => {
    seed("ts-late", 20);
    const posts: Array<{ text?: string }> = [];
    const coord = makeCoordinator(posts);
    await coord.sweepStale(NOW);
    assert.equal(await coord.maybeAbsorbReply({
      channelId: "C-eng", threadTs: "ts-late", contributorUserId: "U-it", answerText: "It's in CampaignGuard.",
    }), true, "the notice is the whole answer to the late reply");
    assert.equal(loadAtoms({ promote: false }).length, 0, "a late answer is not saved as knowledge");
    assert.equal(posts.filter((p) => /已結案/.test(p.text ?? "")).length, 1);
  });

  // true tells the caller "handled, skip the normal conversation". Returning it
  // for every later message left the tagged person unanswered in that thread
  // for good: no notice (already sent) and no conversation either.
  it("after the notice, the tagged person's messages in that thread are ordinary again", async () => {
    seed("ts-late", 20);
    const posts: Array<{ text?: string }> = [];
    const coord = makeCoordinator(posts);
    await coord.sweepStale(NOW);
    const message = (answerText: string) => coord.maybeAbsorbReply({
      channelId: "C-eng", threadTs: "ts-late", contributorUserId: "U-it", answerText,
    });
    await message("It's in CampaignGuard.");
    assert.equal(await message("by the way, where is the rate limit set?"), false);
    assert.equal(await message("anyone?"), false);
    assert.equal(posts.filter((p) => /已結案/.test(p.text ?? "")).length, 1, "the notice is not repeated");
    assert.equal(loadAtoms({ promote: false }).length, 0, "still not saved as knowledge");
  });

  it("someone else replying in a closed thread is an ordinary message", async () => {
    seed("ts-other", 20);
    const coord = makeCoordinator([]);
    await coord.sweepStale(NOW);
    assert.equal(await coord.maybeAbsorbReply({
      channelId: "C-eng", threadTs: "ts-other", contributorUserId: "U-someone", answerText: "hi",
    }), false);
  });
});

describe("sweepClosedEscalations (startup)", () => {
  const DAY = 86_400_000;
  let home: string;
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), "pmk-esc-closed-"));
    process.env.HOME = home;
  });
  const recordFile = (threadTs: string) =>
    path.join(home, ".pmk", "gateway", "slack", "escalations", `C1__${threadTs}.json.expired`);
  const writeRecord = (threadTs: string, extra: Record<string, unknown>) => {
    fs.mkdirSync(path.dirname(recordFile(threadTs)), { recursive: true });
    fs.writeFileSync(recordFile(threadTs), JSON.stringify({
      channelId: "C1", threadTs, question: "q", pendingSince: 1, mentionedUserIds: ["U-it"], ...extra,
    }));
  };
  const ageFile = (file: string, at: number) => fs.utimesSync(file, new Date(at), new Date(at));

  it("removes records closed more than 90 days ago and keeps the rest", () => {
    const now = Date.now();
    writeRecord("old", { closedAt: now - 91 * DAY });
    writeRecord("recent", { closedAt: now - 89 * DAY });
    saveThreadEscalation({ channelId: "C1", threadTs: "open", question: "q", pendingSince: now - 200 * DAY, mentionedUserIds: [] });
    assert.equal(sweepClosedEscalations(now), 1);
    assert.equal(loadExpiredEscalation("C1", "old"), undefined);
    assert.ok(loadExpiredEscalation("C1", "recent"));
    assert.ok(loadThreadEscalation("C1", "open"), "a pending escalation is never swept here");
  });

  it("goes by closedAt, not by the file's mtime", () => {
    const now = Date.now();
    writeRecord("t", { closedAt: now - DAY });
    ageFile(recordFile("t"), now - 400 * DAY);
    assert.equal(sweepClosedEscalations(now), 0);
    assert.ok(loadExpiredEscalation("C1", "t"));
  });

  it("closing stores closedAt, so a question asked long ago is still kept 90 days from its close", () => {
    const now = Date.now();
    saveThreadEscalation({ channelId: "C1", threadTs: "t", question: "q", pendingSince: now - 400 * DAY, mentionedUserIds: [] });
    const closed = expireThreadEscalation("C1", "t");
    assert.ok(closed?.closedAt !== undefined && closed.closedAt >= now);
    assert.equal(sweepClosedEscalations(now + 89 * DAY), 0);
    assert.equal(sweepClosedEscalations(now + 91 * DAY), 1);
  });

  // Records closed before closedAt existed carry the question's mtime; going
  // by that could delete one closed yesterday on the first start after upgrade.
  it("a record without closedAt is kept and counted from the first start that sees it", () => {
    const now = Date.now();
    writeRecord("legacy", {});
    ageFile(recordFile("legacy"), now - 400 * DAY);
    assert.equal(sweepClosedEscalations(now), 0);
    assert.equal(loadExpiredEscalation("C1", "legacy")?.closedAt, now);
    assert.equal(sweepClosedEscalations(now + 91 * DAY), 1);
  });
});
