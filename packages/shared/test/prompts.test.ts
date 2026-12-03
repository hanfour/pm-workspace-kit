/**
 * Shape-based snapshot tests for the prompt constants in @pmk/shared.
 *
 * These prompts are load-bearing for every gateway turn — a typo in
 * an audience prompt directly changes how the bot talks to humans.
 * The package was previously test-free, so a regression in
 * PROMPT_GATEWAY_DM_BIZ would have shipped silently.
 *
 * We intentionally do NOT pin exact text. Prompt engineering is a
 * living surface; freezing the bytes makes routine wording changes
 * fight the test suite. Instead the assertions check structural
 * invariants:
 *
 *   - non-empty + reasonable length (catches accidentally-cleared
 *     constants or truncations)
 *   - includes the BASE_RULES preamble (proves it wasn't dropped
 *     when adding new prompt content)
 *   - audience-specific marker phrases (catches cross-wired tiers
 *     where e.g. PROMPT_GATEWAY_DM_PM was accidentally pointed at
 *     the tech body)
 *   - pickGatewayPrompt round-trips every AudienceKey to the
 *     correct constant
 *   - PROMPTS map covers every VerbPromptKey
 */

import { describe, it } from "node:test";
import * as assert from "node:assert/strict";
import {
  AUDIENCE_KEYS,
  BASE_RULES,
  DEFAULT_CONFIG,
  PROMPTS,
  PROMPT_APPLY,
  PROMPT_ASK,
  PROMPT_CASE,
  PROMPT_DEBUG,
  PROMPT_DISCUSS,
  PROMPT_DRAFT_PRD,
  PROMPT_GATEWAY_DM,
  PROMPT_GATEWAY_DM_BIZ,
  PROMPT_GATEWAY_DM_EXEC,
  PROMPT_GATEWAY_DM_PM,
  PROMPT_GATEWAY_DM_SALES,
  PROMPT_GATEWAY_DM_TECH,
  PROMPT_INGEST,
  PROMPT_PROPOSE,
  PROMPT_TDD,
  pickGatewayPrompt,
} from "../src/index";

const MIN_PROMPT_BYTES = 200;

describe("BASE_RULES", () => {
  it("is a non-empty string establishing the no-tools / language rules", () => {
    assert.equal(typeof BASE_RULES, "string");
    assert.ok(BASE_RULES.length >= MIN_PROMPT_BYTES);
    // Must clamp the model to prose-only (no tool / agent claims).
    assert.match(BASE_RULES, /No\s*tools|NO tools|no tool/i);
    // Must clamp language behaviour (繁中 vs English mirror).
    assert.match(BASE_RULES, /繁體中文|Traditional Chinese|Chinese/);
  });
});

describe("audience prompts", () => {
  const audiencePrompts: Array<[string, string]> = [
    ["tech", PROMPT_GATEWAY_DM_TECH],
    ["pm", PROMPT_GATEWAY_DM_PM],
    ["biz", PROMPT_GATEWAY_DM_BIZ],
    ["sales", PROMPT_GATEWAY_DM_SALES],
    ["exec", PROMPT_GATEWAY_DM_EXEC],
  ];

  for (const [name, prompt] of audiencePrompts) {
    it(`PROMPT_GATEWAY_DM_${name.toUpperCase()} is non-empty and embeds BASE_RULES`, () => {
      assert.equal(typeof prompt, "string");
      assert.ok(
        prompt.length >= MIN_PROMPT_BYTES,
        `length=${prompt.length} suspiciously small`,
      );
      assert.ok(
        prompt.startsWith(BASE_RULES),
        "audience prompt must start with BASE_RULES so the no-tools clamp applies",
      );
    });
  }

  for (const [name, prompt] of audiencePrompts) {
    it(`${name} preserves UI targets, checks entity lifecycle and keeps query evidence separate`, () => {
      assert.match(prompt, /exact URL \(including hash route\)/);
      assert.match(prompt, /first verify the lifecycle/);
      assert.match(prompt, /Never import filters, cardinality or status rules/);
      assert.match(prompt, /explicitly correct that earlier claim/);
      assert.match(prompt, /every predicate AND any extra inclusion/);
      assert.match(prompt, /Removing one verified mismatch does not guarantee/);
    });
  }

  it("tech prompt mentions PKB / file paths (engineering tier markers)", () => {
    assert.match(PROMPT_GATEWAY_DM_TECH, /PKB|file path|module|api|API/);
  });

  it("pm prompt has the PM cheat-sheet + bans formulas in question-back-to-user form", () => {
    assert.match(PROMPT_GATEWAY_DM_PM, /senior PM helping another PM/);
    assert.match(PROMPT_GATEWAY_DM_PM, /No formulas|No SQL|No code blocks/);
  });

  it("biz prompt mentions business / 業務 framing", () => {
    assert.match(PROMPT_GATEWAY_DM_BIZ, /business|商業|業務|意義/);
  });

  it("exec prompt prioritises 結論 / 影響 / 建議行動 framing", () => {
    assert.match(PROMPT_GATEWAY_DM_EXEC, /結論/);
    assert.match(PROMPT_GATEWAY_DM_EXEC, /影響/);
    assert.match(PROMPT_GATEWAY_DM_EXEC, /建議行動/);
  });

  it("sales prompt leads with 結論/結果 and stays ultra-compressed (業務 tier)", () => {
    assert.match(PROMPT_GATEWAY_DM_SALES, /業務/);
    // Must open with answer-first rule
    assert.match(PROMPT_GATEWAY_DM_SALES, /第一句就給結論/);
    // Must reference the anti-bleed / tier-dictates-style guardrail
    assert.match(PROMPT_GATEWAY_DM_SALES, /tier 決定語氣/);
  });

  it("PROMPT_GATEWAY_DM is the tech alias (back-compat for v0.7 callers)", () => {
    assert.equal(PROMPT_GATEWAY_DM, PROMPT_GATEWAY_DM_TECH);
  });

  it("pickGatewayPrompt round-trips every AudienceKey to the right constant", () => {
    assert.equal(pickGatewayPrompt("tech"), PROMPT_GATEWAY_DM_TECH);
    assert.equal(pickGatewayPrompt("pm"), PROMPT_GATEWAY_DM_PM);
    assert.equal(pickGatewayPrompt("biz"), PROMPT_GATEWAY_DM_BIZ);
    assert.equal(pickGatewayPrompt("sales"), PROMPT_GATEWAY_DM_SALES);
    assert.equal(pickGatewayPrompt("exec"), PROMPT_GATEWAY_DM_EXEC);
    // Unknown / undefined falls back to tech (safest default).
    assert.equal(pickGatewayPrompt(undefined), PROMPT_GATEWAY_DM_TECH);
  });

  it("AUDIENCE_KEYS includes 'sales'", () => {
    assert.ok(
      (AUDIENCE_KEYS as readonly string[]).includes("sales"),
      "AUDIENCE_KEYS must contain 'sales'",
    );
  });

  it("AUDIENCE_KEYS lists exactly the 5 keys pickGatewayPrompt knows", () => {
    assert.deepEqual([...AUDIENCE_KEYS], ["tech", "pm", "biz", "sales", "exec"]);
  });

  it("audience prompts have distinct bodies (cross-wire regression)", () => {
    const bodies = new Set([
      PROMPT_GATEWAY_DM_TECH,
      PROMPT_GATEWAY_DM_PM,
      PROMPT_GATEWAY_DM_BIZ,
      PROMPT_GATEWAY_DM_SALES,
      PROMPT_GATEWAY_DM_EXEC,
    ]);
    assert.equal(bodies.size, 5, "all five audience prompts must be distinct");
  });

  // v0.15.0 — `pickGatewayPrompt` gains an optional `extras` arg so
  // operators can append workspace-specific translation rows to the
  // BIZ / PM cheat-sheets without forking the shared package.
  describe("pickGatewayPrompt(audience, extras)", () => {
    it("with no extras, returns the base const unchanged (v0.7+ back-compat)", () => {
      assert.equal(pickGatewayPrompt("biz", undefined), PROMPT_GATEWAY_DM_BIZ);
      assert.equal(pickGatewayPrompt("biz", {}), PROMPT_GATEWAY_DM_BIZ);
      assert.equal(
        pickGatewayPrompt("biz", { biz: [] }),
        PROMPT_GATEWAY_DM_BIZ,
      );
      assert.equal(pickGatewayPrompt("pm", { pm: [] }), PROMPT_GATEWAY_DM_PM);
    });

    it("biz extras append a Plain-Chinese translation table after the base", () => {
      const result = pickGatewayPrompt("biz", {
        biz: [
          { techForm: "SKU", targetForm: "商品編號 / 商品變體" },
          { techForm: "tenant", targetForm: "客戶 / 訂閱戶" },
        ],
      });
      assert.ok(result.startsWith(PROMPT_GATEWAY_DM_BIZ), "preserves base prompt prefix");
      assert.match(result, /Workspace-specific terms/);
      assert.match(result, /Plain-Chinese form \(USE this\)/);
      assert.match(result, /`SKU` \| 商品編號 \/ 商品變體/);
      assert.match(result, /`tenant` \| 客戶 \/ 訂閱戶/);
    });

    it("pm extras append a PM-question-framing table with PM-specific header", () => {
      const result = pickGatewayPrompt("pm", {
        pm: [
          {
            techForm: "What's the SKU stock-threshold for low-stock alerts?",
            targetForm: "存貨多少件以下要觸發補貨提醒？",
          },
        ],
      });
      assert.ok(result.startsWith(PROMPT_GATEWAY_DM_PM));
      assert.match(result, /Workspace-specific examples/);
      assert.match(result, /PM form \(ask this way\)/);
      assert.match(result, /存貨多少件以下/);
    });

    it("tech and exec tiers ignore extras (no translation tables in those prompts)", () => {
      const extras = {
        biz: [{ techForm: "SKU", targetForm: "商品編號" }],
        pm: [{ techForm: "tenant", targetForm: "客戶" }],
      };
      assert.equal(pickGatewayPrompt("tech", extras), PROMPT_GATEWAY_DM_TECH);
      assert.equal(pickGatewayPrompt("exec", extras), PROMPT_GATEWAY_DM_EXEC);
      // Unknown tier falls back to tech, also ignoring extras.
      assert.equal(pickGatewayPrompt(undefined, extras), PROMPT_GATEWAY_DM_TECH);
    });

    it("extras for the wrong tier slot are ignored (only the matching tier is appended)", () => {
      // Asking for biz but only supplying pm extras → biz output is unchanged.
      const result = pickGatewayPrompt("biz", {
        pm: [{ techForm: "tenant", targetForm: "客戶" }],
      });
      assert.equal(result, PROMPT_GATEWAY_DM_BIZ);
    });
  });
});

describe("verb prompts (PROMPTS map)", () => {
  const expectedKeys = [
    "propose",
    "draft-prd",
    "ingest",
    "discuss",
    "ask",
    "tdd",
    "apply",
    "debug",
    "case",
  ];

  for (const key of expectedKeys) {
    it(`PROMPTS[${key}] is non-empty and starts with BASE_RULES`, () => {
      const p = (PROMPTS as Record<string, string>)[key];
      assert.equal(typeof p, "string", `PROMPTS[${key}] missing`);
      assert.ok(p.length >= MIN_PROMPT_BYTES);
      assert.ok(
        p.startsWith(BASE_RULES),
        `verb prompt ${key} must embed BASE_RULES`,
      );
    });
  }

  it("PROMPTS map matches the individual exported constants", () => {
    assert.equal(PROMPTS.propose, PROMPT_PROPOSE);
    assert.equal(PROMPTS["draft-prd"], PROMPT_DRAFT_PRD);
    assert.equal(PROMPTS.ingest, PROMPT_INGEST);
    assert.equal(PROMPTS.discuss, PROMPT_DISCUSS);
    assert.equal(PROMPTS.ask, PROMPT_ASK);
    assert.equal(PROMPTS.tdd, PROMPT_TDD);
    assert.equal(PROMPTS.apply, PROMPT_APPLY);
    assert.equal(PROMPTS.debug, PROMPT_DEBUG);
    assert.equal(PROMPTS.case, PROMPT_CASE);
  });
});

describe("DEFAULT_CONFIG", () => {
  it("has expected shape with sane defaults", () => {
    assert.ok(DEFAULT_CONFIG && typeof DEFAULT_CONFIG === "object");
    const keys = Object.keys(DEFAULT_CONFIG);
    assert.ok(keys.length > 0, "DEFAULT_CONFIG must define at least one field");
  });
});
