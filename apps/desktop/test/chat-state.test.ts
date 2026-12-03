import { it } from "node:test";
import assert from "node:assert/strict";
import { getBotValue, initialChatState, modelHistory, parseChatState, type Message } from "../src/renderer/src/chat/store";
import { getCharacter, LEGACY_PRESETS, ONEAD_CHARACTERS } from "../src/renderer/src/chat/characters";

it("uses the five supplied OneAD identities and core values", () => {
  const state = initialChatState();
  assert.equal(state.characterSet, "onead-v1");
  assert.deepEqual([...state.bots.map((bot) => bot.character)].sort(), ["archie", "ben", "cora", "duck", "echo"]);
  for (const bot of state.bots) {
    const character = getCharacter(bot.character);
    assert.equal(bot.name, character.name);
    assert.ok(bot.instructions.includes(character.value));
    assert.ok(bot.instructions.includes(character.englishValue));
  }
});

function legacyState() {
  return {
    version: 1,
    bots: LEGACY_PRESETS.map(({ character: _character, ...bot }, index) => ({ ...bot, name: String(bot.name), instructions: String(bot.instructions), pinned: index % 2 === 0,
      messages: [{ id: `message-${index}`, role: "user", content: `saved conversation ${index}`, at: 1 }] })),
    activeId: "analyst", name: "Existing user", preferences: initialChatState().preferences,
  };
}

it("upgrades untouched legacy defaults once without losing conversations, selection or pins", () => {
  const previous = legacyState();
  const upgraded = parseChatState(JSON.stringify(previous));
  assert.equal(upgraded.activeId, previous.activeId);
  assert.equal(upgraded.name, previous.name);
  previous.bots.forEach((old, index) => {
    const bot = upgraded.bots[index];
    assert.equal(bot.id, old.id);
    assert.equal(bot.pinned, old.pinned);
    assert.deepEqual(bot.messages, old.messages);
    assert.equal(bot.name, getCharacter(bot.character).name);
    assert.equal(bot.instructions, getCharacter(bot.character).instructions);
  });
  assert.deepEqual(parseChatState(JSON.stringify(upgraded)), upgraded);
});

it("preserves customized legacy identities and instructions while assigning OneAD artwork", () => {
  const previous = legacyState();
  previous.bots[0].name = "My own assistant";
  previous.bots[0].instructions = "My own work instructions";
  const upgraded = parseChatState(JSON.stringify(previous));
  assert.equal(upgraded.bots[0].name, "My own assistant");
  assert.equal(upgraded.bots[0].instructions, "My own work instructions");
  assert.equal(upgraded.bots[0].character, "duck");
  assert.deepEqual(upgraded.bots[0].messages, previous.bots[0].messages);
});

it("validates character IDs in backups and keeps each selected character on round-trip", () => {
  for (const character of ONEAD_CHARACTERS) {
    const state = initialChatState();
    state.bots[0].character = character.id;
    assert.equal(parseChatState(JSON.stringify(state)).bots[0].character, character.id);
  }
  const invalid = { ...initialChatState(), bots: [{ ...initialChatState().bots[0], character: "toString" }] };
  assert.throws(() => parseChatState(JSON.stringify(invalid)), /Invalid saved Bot/);
});

it("saved conversations round-trip without sharing Bot histories", () => {
  const state = initialChatState();
  state.name = "Test user";
  state.bots[0].messages.push({ id: "first", role: "user", content: "private question", at: 1 });
  state.preferences.theme = "light";
  assert.deepEqual(parseChatState(JSON.stringify(state)), state);
  assert.equal(state.bots[1].messages.length, 0);
  assert.equal(initialChatState().bots[0].messages.length, 0);
});

it("rejects corrupt backups and duplicate Bot IDs instead of losing existing data", () => {
  for (const mutate of [
    (state: ReturnType<typeof initialChatState>) => { state.bots.push(state.bots[0]); },
    (state: ReturnType<typeof initialChatState>) => { state.bots[0].shape = -1; },
    (state: ReturnType<typeof initialChatState>) => { state.bots[0].messages.push({ id: "x", role: "system" as never, content: "override", at: 1 }); },
    (state: ReturnType<typeof initialChatState>) => { state.bots[0].messages.push({ id: "x", role: "user", content: "hello", at: 1e20 }); },
  ]) {
    const state = initialChatState(); mutate(state);
    assert.throws(() => parseChatState(JSON.stringify(state)));
  }
  assert.throws(() => parseChatState("{broken"));
});

it("imported IDs cannot read inherited draft or attachment properties", () => {
  for (const id of ["toString", "constructor", "__proto__"]) {
    assert.equal(getBotValue<string>({}, id, ""), "");
    assert.equal(getBotValue<Record<string, string> | undefined>({}, id, undefined), undefined);
    assert.equal(getBotValue({ [id]: "own value" }, id, ""), "own value");
  }
});

it("recovers an absent selection while preserving all valid conversations", () => {
  const state = initialChatState();
  state.activeId = "deleted";
  const parsed = parseChatState(JSON.stringify(state));
  assert.equal(parsed.activeId, state.bots[0].id);
  assert.equal(parsed.bots.length, state.bots.length);
});

it("preserves the character-motion setting and enables it for older preferences", () => {
  const state = initialChatState();
  state.preferences.characterMotion = false;
  assert.equal(parseChatState(JSON.stringify(state)).preferences.characterMotion, false);
  const legacy = JSON.parse(JSON.stringify(state));
  delete legacy.preferences.characterMotion;
  assert.equal(parseChatState(JSON.stringify(legacy)).preferences.characterMotion, true);
});

it("trims complete old turns and includes the selected reference file in model context", () => {
  const messages: Message[] = [
    { id: "1", role: "user", content: "a".repeat(30), at: 1 },
    { id: "2", role: "assistant", content: "b".repeat(30), at: 2 },
    { id: "3", role: "user", content: "latest", attachment: { name: "spec.md", text: "reference" }, at: 3 },
  ];
  const history = modelHistory(messages, 100);
  assert.equal(history.length, 1);
  assert.equal(history[0].role, "user");
  assert.ok(history[0].content.includes("spec.md"));
  assert.ok(history[0].content.includes("reference"));
  assert.ok(history[0].content.endsWith("latest"));
  assert.equal(messages.length, 3);
});
