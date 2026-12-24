// Exercises the production main/preload/renderer bundles with local fixtures only.
const { app, BrowserWindow, nativeImage, safeStorage } = require('electron');
// The explicit fixture key must work without consulting the real OS keychain.
safeStorage.isEncryptionAvailable = () => { throw new Error('fixture unexpectedly accessed the OS keychain'); };
const fs = require('node:fs');
const fsPromises = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');

// Match the production filesystem's real paths (macOS aliases /var to /private/var).
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pmk-desktop-smoke-')));
const output = path.resolve(__dirname, '../out');
fs.mkdirSync(path.join(root, 'userdata'));
app.setPath('userData', path.join(root, 'userdata'));
process.chdir(root);
process.env.HOME = root;
process.env.USERPROFILE = root;
for (const key of Object.keys(process.env)) {
  if (/TOKEN|SECRET|API_KEY/i.test(key)) delete process.env[key];
}
delete process.env.ELECTRON_RENDERER_URL;
process.env.PMK_PROVIDER = 'anthropic-api';
process.env.ANTHROPIC_API_KEY = 'smoke-fixture';
const file = path.join(root, 'fixture.md');
fs.writeFileSync(file, '# Fixture\n');
fs.writeFileSync(path.join(root, 'secondary.md'), '# Second fixture\n');
const slowFile = path.join(root, 'slow.md');
fs.writeFileSync(slowFile, '# Slow fixture\n');
const realWriteFile = fsPromises.writeFile;
const realReadFile = fsPromises.readFile;
let holdNextWrite = false, releaseWrite = null;
let holdReadPath = null, releaseRead = null, delayedRead = null;
// Delay real filesystem operations only in this isolated test process, so the
// production IPC and React state transitions exercise deterministic races.
fsPromises.writeFile = async (...args) => {
  if (holdNextWrite && String(args[0]) === file) {
    holdNextWrite = false;
    await new Promise(resolve => { releaseWrite = resolve; });
  }
  return realWriteFile(...args);
};
fsPromises.readFile = (...args) => {
  if (String(args[0]) !== holdReadPath) return realReadFile(...args);
  holdReadPath = null;
  delayedRead = new Promise(resolve => { releaseRead = resolve; }).then(() => realReadFile(...args));
  return delayedRead;
};
const timer = setTimeout(() => finish(new Error('desktop smoke timed out')), 90_000);
let done = false;
let failNextStream = false;
let slowNextSuccess = false;
let showThinkingNext = false;
const RESPONSE = '可以，我們先從目標與使用者開始。\n\n## 先釐清三件事\n\n- **想解決的問題**：現在的流程，哪個地方最花時間？\n- **實際的使用者**：誰會使用這個功能，又在什麼情境下使用？\n- **成功的標準**：完成之後，什麼改變能說明它有效？\n\n釐清之後，我們就能把需求拆成小步驟，再一起決定優先順序。\n\n你可以先告訴我，這次最想改善的是哪一段流程？';
const server = http.createServer((req, res) => {
  req.resume();
  res.writeHead(200, { 'content-type': 'text/event-stream' });
  const events = [
    ['message_start', { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', content: [], model: 'fixture', stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 } } }],
    ['content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }],
    ['content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: RESPONSE } }],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    ['message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } }],
    ['message_stop', { type: 'message_stop' }],
  ];
  if (failNextStream) {
    failNextStream = false;
    slowNextSuccess = true;
    setTimeout(() => {
      for (const [event, data] of events.slice(0, 3)) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      res.write(`event: error\ndata: ${JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'fixture stream interruption' } })}\n\n`);
      res.end();
    }, 650);
    return;
  }
  if (showThinkingNext) {
    showThinkingNext = false;
    setTimeout(() => {
      for (const [event, data] of events.slice(0, 3)) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      setTimeout(() => {
        for (const [event, data] of events.slice(3)) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
        res.end();
      }, 650);
    }, 650);
    return;
  }
  if (slowNextSuccess) {
    slowNextSuccess = false;
    for (const [event, data] of events.slice(0, 3)) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    setTimeout(() => {
      for (const [event, data] of events.slice(3)) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      res.end();
    }, 650);
    return;
  }
  for (const [event, data] of events) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  res.end();
});

function finish(error) {
  if (done) return;
  done = true;
  releaseWrite?.(); releaseRead?.();
  fsPromises.writeFile = realWriteFile;
  fsPromises.readFile = realReadFile;
  clearTimeout(timer);
  if (error) console.error(error);
  else console.log('PASS: transparent OneAD assets, five animated characters, production renderer, file read/save recovery, streaming/retry, and foreign-document isolation');
  server.close();
  for (const win of BrowserWindow.getAllWindows()) win.destroy();
  fs.rmSync(root, { recursive: true, force: true });
  app.exit(error ? 1 : 0);
}

// Runs in the isolated renderer. Hold File.text() so navigation and file
// selection can finish before an older read resolves or rejects.
async function checkBackupImport() {
  const frame = () => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const input = () => document.querySelector('.import-button input');
  const tab = async label => {
    [...document.querySelectorAll('.settings-nav button')].find(b => b.textContent.includes(label)).click();
    await frame();
  };
  const backup = localStorage.getItem('pmk.desktop.chat.v1');
  const original = window.confirm;
  let prompts = 0;
  let accept = false;
  window.confirm = () => { prompts++; return accept; };
  function choose(file) {
    const files = new DataTransfer();
    files.items.add(file);
    input().files = files.files;
    input().dispatchEvent(new Event('change', { bubbles: true }));
  }
  function select() {
    const file = new File([backup], 'backup.json', { type: 'application/json' });
    let resolve, reject;
    const pending = new Promise((ok, fail) => { resolve = ok; reject = fail; });
    file.text = () => pending;
    choose(file);
    return { resolve, reject };
  }
  try {
    document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true }));
    await frame();
    await tab('資料與儲存');
    const closed = select();
    document.querySelector('.settings-heading .icon-button').click();
    await frame();
    closed.resolve(backup);
    await frame();
    if (prompts) throw new Error('closed settings still prompted for import');

    document.dispatchEvent(new KeyboardEvent('keydown', { key: ',', ctrlKey: true }));
    await frame();
    await tab('資料與儲存');
    const switched = select();
    await tab('一般');
    await tab('資料與儲存');
    switched.resolve(backup);
    await frame();
    if (prompts) throw new Error('returning to the tab revived a cancelled read');

    const older = select();
    const failing = select();
    const latest = select();
    latest.resolve(JSON.stringify({ ...JSON.parse(backup), name: 'Declined fixture' }));
    await frame();
    older.resolve(backup);
    failing.reject(new Error('stale read'));
    await frame();
    if (prompts !== 1 || document.querySelector('.settings-dialog [role="alert"]')) {
      throw new Error('a superseded import showed a prompt or error');
    }
    if (localStorage.getItem('pmk.desktop.chat.v1') !== backup) throw new Error('declined import changed chat data');
    select().resolve('{');
    await frame();
    if (!document.querySelector('.settings-dialog [role="alert"]')) throw new Error('invalid backup was not reported');
    await tab('模型連線');
    if (document.querySelector('.settings-dialog [role="alert"]')) throw new Error('backup error leaked to connection settings');
    await tab('資料與儲存');
    const oversized = new File([], 'large.json');
    Object.defineProperty(oversized, 'size', { value: 20 * 1024 * 1024 + 1 });
    choose(oversized);
    await frame();
    if (!document.querySelector('.settings-dialog [role="alert"]')?.textContent.includes('20 MB')) {
      throw new Error('oversized backup was not rejected');
    }
    accept = true;
    const payload = JSON.stringify({ ...JSON.parse(backup), name: 'Import fixture' });
    choose(new File([payload], 'backup.json', { type: 'application/json' }));
    for (let i = 0; i < 60 && document.querySelector('.settings-dialog'); i++) await frame();
    if (prompts !== 2 || document.querySelector('.settings-dialog')) throw new Error('valid retry did not complete');
  } finally {
    window.confirm = original;
  }
}

let mainWindowSeen = false;
app.on('browser-window-created', (_event, win) => {
  if (mainWindowSeen) return;
  mainWindowSeen = true;
  win.webContents.setBackgroundThrottling(false);
  win.webContents.on('did-finish-load', () => console.log('STEP: renderer loaded'));
  win.webContents.once('did-finish-load', async () => {
    try {
      const assetDir = path.join(output, 'renderer/assets');
      const characters = fs.readdirSync(assetDir).filter((name) => /^(archie|ben|cora|duck|echo)-(neutral|joy|sadness|anger|surprise|fear)-[\w-]+\.png$/.test(name));
      assert.equal(characters.length, 30, 'five characters with six face expressions must ship');
      for (const name of characters) {
        const asset = nativeImage.createFromPath(path.join(assetDir, name));
        assert.deepEqual(asset.getSize(), { width: 128, height: 128 });
        const bitmap = asset.toBitmap();
        let transparent = false, opaque = false;
        for (let i = 3; i < bitmap.length; i += 4) { transparent ||= bitmap[i] === 0; opaque ||= bitmap[i] === 255; }
        assert.ok(transparent && opaque, `${name} must contain real transparent and opaque pixels`);
      }
      console.log('STEP: validated 30 face expression PNG assets');
      // What the window showed when a wait gave up: without it a timeout says
      // which condition never held and nothing about what happened instead.
      const observed = () => win.webContents.executeJavaScript(`JSON.stringify({
        editor: document.querySelector('.monaco-editor .view-lines')?.innerText.slice(0, 300) ?? null,
        pane: document.querySelector('aside:last-of-type')?.textContent.slice(0, 300) ?? null,
        focus: document.activeElement ? document.activeElement.tagName + '.' + String(document.activeElement.className).slice(0, 60) : null,
      })`).catch((error) => `unavailable (${error.message})`);
      const waitFor = async (expression) => {
        for (let attempt = 0; attempt < 120; attempt++) {
          if (await win.webContents.executeJavaScript(expression)) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error(`UI condition timed out: ${expression}\nobserved: ${await observed()}`);
      };
      const waitForGate = async (kind) => {
        for (let attempt = 0; attempt < 120; attempt++) {
          if (kind === 'write' ? releaseWrite : releaseRead) return;
          await new Promise(resolve => setTimeout(resolve, 25));
        }
        throw new Error(`filesystem ${kind} gate did not start`);
      };
      const capture = async (name) => {
        if (!process.env.PMK_SMOKE_ARTIFACT_DIR) return;
        console.log(`STEP: capture ${name}`);
        fs.mkdirSync(process.env.PMK_SMOKE_ARTIFACT_DIR, { recursive: true });
        win.webContents.invalidate();
        await win.webContents.executeJavaScript('new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        await new Promise((resolve) => setTimeout(resolve, 100));
        fs.writeFileSync(path.join(process.env.PMK_SMOKE_ARTIFACT_DIR, `${name}.png`), (await win.capturePage()).toPNG());
      };
      const avatarFrame = async () => {
        const bounds = await win.webContents.executeJavaScript(`(() => { const canvas=document.querySelector('.chat-list-item[aria-current="true"] canvas');canvas.scrollIntoView({block:'nearest'});const rect=canvas.getBoundingClientRect();return {x:Math.floor(rect.x),y:Math.floor(rect.y),width:Math.ceil(rect.width),height:Math.ceil(rect.height)}; })()`);
        await win.webContents.executeJavaScript(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
        return (await win.capturePage(bounds)).toPNG().toString('base64');
      };
      const result = await win.webContents.executeJavaScript(`(async () => {
        if (window.pmk?.ping() !== 'pong') throw new Error('preload bridge missing');
        const workspace = await window.pmk.fs.listWorkspace();
        const file = workspace.entries.find((entry) => entry.name === 'fixture.md').path;
        await window.pmk.fs.writeFile(file, '# Saved through IPC');
        const text = await window.pmk.fs.readFile(file);
        let tokens = '';
        const answer = await window.pmk.llm.chat('fixture', [{role:'user',content:'hello'}], (chunk) => { tokens += chunk; });
        return { text, answer, tokens };
      })()`);
      assert.deepEqual(result, { text: '# Saved through IPC', answer: RESPONSE, tokens: RESPONSE });
      assert.equal(fs.readFileSync(file, 'utf8'), result.text);
      win.webContents.closeDevTools();
      win.show();
      win.setAlwaysOnTop(true);
      win.focus();
      await waitFor(`!!document.querySelector('[data-testid="new-bot"]')`);
      await waitFor(`document.querySelectorAll('.chat-list-item [data-character]').length === 5 && [...document.querySelectorAll('.chat-list-item [data-character]')].every((image) => image.tagName === 'CANVAS' ? image.dataset.ready === 'true' : image.complete && image.naturalWidth > 0)`);
      const names = await win.webContents.executeJavaScript(`[...document.querySelectorAll('.chat-list-item strong')].map((element) => element.textContent)`);
      assert.deepEqual([...names].sort(), ['Archie 阿奇', 'Ben 本', 'Cora 柯拉', 'Duck 杜克', 'Echo 艾可'].sort());
      const idle = await win.webContents.executeJavaScript(`(() => {
        const image = document.querySelector('.chat-empty .character-avatar');
        return { canvas: image.tagName === 'CANVAS', expression: image.dataset.expression, background: getComputedStyle(image).backgroundColor,
          animation: getComputedStyle(image).animationName, reduced: matchMedia('(prefers-reduced-motion: reduce)').matches };
      })()`);
      assert.equal(idle.expression, 'neutral');
      assert.equal(idle.background, 'rgba(0, 0, 0, 0)');
      assert.equal(idle.animation, 'none');
      assert.equal(idle.canvas, !idle.reduced, 'Duck uses its animated face unless reduced motion is requested');
      await capture('chat-home');
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="new-bot"]').click()`);
      await waitFor(`!!document.querySelector('[data-testid="bot-name"]')`);
      assert.equal(await win.webContents.executeJavaScript(`document.querySelectorAll('.character-picker button').length`), 5);
      await waitFor(`(() => { const preview = document.querySelector('.avatar-preview [data-character]'); return preview && (preview.tagName==='CANVAS' ? preview.dataset.ready==='true' : ${idle.reduced} && preview.complete && preview.naturalWidth > 0); })()`);
      await capture('new-bot');
      await win.webContents.executeJavaScript(`document.querySelector('.character-picker button[aria-label="Cora 柯拉"]').click()`);
      await waitFor(`document.querySelector('.avatar-preview [data-character]')?.dataset.character === 'cora' && document.querySelector('[data-testid="bot-name"]').value === 'Cora 柯拉'`);
      assert.equal(await win.webContents.executeJavaScript(`document.querySelectorAll('.expression-picker').length`), 0, 'Bot creation must not expose expression choices');
      for (const [id, label] of [['archie','Archie 阿奇'],['ben','Ben 本'],['cora','Cora 柯拉'],['duck','Duck 杜克'],['echo','Echo 艾可']]) {
        await win.webContents.executeJavaScript(`document.querySelector('.character-picker button[aria-label="${label}"]').click()`);
        await waitFor(`(() => { const preview=document.querySelector('.avatar-preview [data-character]');return preview?.dataset.character==='${id}' && (preview.tagName==='CANVAS'?preview.dataset.ready==='true':${idle.reduced} && preview.complete); })()`);
      }
      await win.webContents.executeJavaScript(`document.querySelector('.character-picker button[aria-label="Cora 柯拉"]').click()`);
      await waitFor(`document.querySelector('.avatar-preview [data-character]')?.dataset.character==='cora'`);
      await capture('character-selection');
      await win.webContents.executeJavaScript(`const input = document.querySelector('[data-testid="bot-name"]'); input.focus(); input.select();`);
      await win.webContents.insertText('設計顧問');
      await waitFor(`!document.querySelector('[data-testid="save-bot"]').disabled`);
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="save-bot"]').click()`);
      await waitFor(`document.querySelector('.conversation-pill')?.textContent.includes('設計顧問')`);
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="bot-menu"]').click()`);
      await waitFor(`!!document.querySelector('.bot-menu')`);
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.bot-menu button')].find((button) => button.textContent.includes('釘選')).click()`);
      await waitFor(`[...document.querySelectorAll('.pinned-bot')].some((button) => button.textContent.includes('設計顧問'))`);
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="chat-input"]').focus()`);
      await win.webContents.insertText('幫我整理這次需求的下一步。');
      await waitFor(`!document.querySelector('[data-testid="send-message"]').disabled`);
      failNextStream = true;
      console.log('STEP: interrupted stream and retry');
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="send-message"]').click()`);
      await waitFor(`document.querySelector('.conversation-pill [data-character]')?.dataset.motion === (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'none' : 'thinking')`);
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('.conversation-pill [data-character]').dataset.expression`), 'neutral');
      await waitFor(`!!document.querySelector('.chat-error') && !document.querySelector('.send-button .spinner')`);
      await waitFor(`JSON.parse(localStorage.getItem('pmk.desktop.chat.v1') || '{}').bots?.find((bot) => bot.name === '設計顧問')?.messages.length === 1`);
      await win.webContents.executeJavaScript(`document.querySelector('.chat-error button').click()`);
      await waitFor(`document.querySelector('.conversation-pill [data-character]')?.dataset.motion === (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'none' : 'replying')`);
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('.conversation-pill [data-character]').dataset.expression`), idle.reduced ? 'neutral' : 'joy');
      await waitFor(`document.querySelector('.message.assistant')?.textContent.includes('可以，我們先從目標')`);
      await waitFor(`JSON.parse(localStorage.getItem('pmk.desktop.chat.v1') || '{}').bots?.find((bot) => bot.name === '設計顧問')?.messages.length === 2`);
      assert.equal(await win.webContents.executeJavaScript(`JSON.parse(localStorage.getItem('pmk.desktop.chat.v1')).bots.find((bot) => bot.name === '設計顧問').character`), 'cora');
      assert.equal(await win.webContents.executeJavaScript(`JSON.parse(localStorage.getItem('pmk.desktop.chat.v1')).bots.filter((bot) => bot.name !== '設計顧問').every((bot) => !bot.messages.length)`), true);
      await capture('chat-conversation');
      // Escape can arrive as soon as the dialog mounts, before the next animation frame.
      const searchFocused = await win.webContents.executeJavaScript(`new Promise(resolve => {
        const trigger = document.querySelector('[data-testid="open-search"]');
        trigger.focus();
        const observer = new MutationObserver(() => {
          const input = document.querySelector('[data-testid="search-input"]');
          if (!input) return;
          observer.disconnect();
          resolve(document.activeElement === input);
        });
        observer.observe(document.body, { childList: true, subtree: true });
        trigger.click();
      })`);
      assert.equal(searchFocused, true, 'search owns keyboard focus at mount');
      await capture('search');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await waitFor(`!document.querySelector('[role="dialog"]')`);
      assert.equal(await win.webContents.executeJavaScript(`document.activeElement?.dataset.testid`), 'open-search');
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="profile-menu"]').click()`);
      await waitFor(`!!document.querySelector('.profile-menu')`);
      await capture('profile-menu');
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.profile-menu button')].find((button) => button.textContent.includes('設定')).click()`);
      await waitFor(`!!document.querySelector('select[aria-label="主題"]')`);
      await waitFor(`document.activeElement?.closest('.settings-dialog') !== null`);
      await win.webContents.executeJavaScript(`document.querySelector('button[aria-label="角色表情"]').click()`);
      await waitFor(`document.querySelector('.chat-shell').dataset.characterMotion === 'disabled'`);
      await win.webContents.executeJavaScript(`document.querySelector('button[aria-label="角色表情"]').click()`);
      await waitFor(`document.querySelector('.chat-shell').dataset.characterMotion === 'enabled'`);
      await capture('settings');
      await win.webContents.executeJavaScript(`(() => { const select = document.querySelector('select[aria-label="主題"]'); select.value = 'light'; select.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      await waitFor(`document.querySelector('.chat-shell').dataset.theme === 'light'`);
      await capture('settings-light');
      await win.webContents.executeJavaScript(`(() => { const select = document.querySelector('select[aria-label="主題"]'); select.value = 'dark'; select.dispatchEvent(new Event('change', {bubbles:true})); })()`);
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await waitFor(`!document.querySelector('[role="dialog"]')`);
      await waitFor(`JSON.parse(localStorage.getItem('pmk.desktop.chat.v1')).preferences.theme === 'dark'`);
      console.log('STEP: cancelled and superseded backup reads cannot replace chat data');
      await win.webContents.executeJavaScript(`(${checkBackupImport.toString()})()`);
      await waitFor(`JSON.parse(localStorage.getItem('pmk.desktop.chat.v1')).name === 'Import fixture'`);
      console.log('STEP: live Duck animation follows request outcomes');
      await win.webContents.executeJavaScript(`document.querySelector('.chat-list-item[data-bot-id="assistant"]').click()`);
      if (!idle.reduced) {
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.ready === 'true'`);
        await win.webContents.executeJavaScript(`document.querySelector('[data-testid="chat-input"]').focus()`);
        await win.webContents.insertText('測試 Duck 的思考、回覆與完成動作。');
        await waitFor(`!document.querySelector('[data-testid="send-message"]').disabled`);
        failNextStream = true;
        await win.webContents.executeJavaScript(`document.querySelector('[data-testid="send-message"]').click()`);
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.motion === 'thinking'`);
        await waitFor(`!!document.querySelector('.chat-error') && document.querySelector('.conversation-pill canvas')?.dataset.motion === 'idle'`);
        assert.equal(await win.webContents.executeJavaScript(`document.querySelector('.conversation-pill canvas').dataset.motion`), 'idle', 'failed requests must not trigger completion wink');
        await win.webContents.executeJavaScript(`document.querySelector('.chat-error button').click()`);
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.motion === 'replying'`);
        const firstCanvasFrame = await avatarFrame();
        await win.webContents.executeJavaScript(`new Promise(resolve => { let frames=0; const next=()=>++frames===4?resolve():requestAnimationFrame(next);requestAnimationFrame(next); })`);
        assert.notEqual(await avatarFrame(), firstCanvasFrame, 'the live response moves facial layers continuously');
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.motion === 'done'`);
        await new Promise(resolve => setTimeout(resolve, 250));
        await capture('duck-completion');
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.motion === 'idle'`);
        await waitFor(`JSON.parse(localStorage.getItem('pmk.desktop.chat.v1')).bots.find(bot=>bot.id==='assistant').messages.length===2`);
        await win.webContents.executeJavaScript(`document.querySelector('[data-testid="profile-menu"]').click()`);
        await waitFor(`!!document.querySelector('.profile-menu')`);
        await win.webContents.executeJavaScript(`[...document.querySelectorAll('.profile-menu button')].find(button=>button.textContent.includes('設定')).click()`);
        await waitFor(`!!document.querySelector('button[aria-label="角色表情"]')`);
        await win.webContents.executeJavaScript(`document.querySelector('button[aria-label="角色表情"]').click()`);
        await win.webContents.executeJavaScript(`document.querySelector('.settings-heading .icon-button').click()`);
        await waitFor(`!document.querySelector('[role="dialog"]') && document.querySelectorAll('canvas[data-character]').length===0`);
        assert.equal(await win.webContents.executeJavaScript(`document.querySelector('.chat-shell').dataset.characterMotion`), 'disabled');
        await win.webContents.executeJavaScript(`document.querySelector('[data-testid="profile-menu"]').click()`);
        await waitFor(`!!document.querySelector('.profile-menu')`);
        await win.webContents.executeJavaScript(`[...document.querySelectorAll('.profile-menu button')].find(button=>button.textContent.includes('設定')).click()`);
        await waitFor(`!!document.querySelector('button[aria-label="角色表情"]')`);
        await win.webContents.executeJavaScript(`document.querySelector('button[aria-label="角色表情"]').click()`);
        await win.webContents.executeJavaScript(`document.querySelector('.settings-heading .icon-button').click()`);
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.ready==='true'`);
      }
      if (!idle.reduced) for (const [id, botId] of [['archie','planner'],['ben','analyst'],['cora','engineer'],['echo','writer']]) {
        console.log('STEP: live animation for ' + id);
        await win.webContents.executeJavaScript(`document.querySelector('.chat-list-item[data-bot-id="${botId}"]').click()`);
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.character==='${id}' && document.querySelector('.conversation-pill canvas').dataset.ready==='true'`);
        await win.webContents.executeJavaScript(`document.querySelector('[data-testid="chat-input"]').focus()`);
        await win.webContents.insertText('確認這位角色的自動表情。');
        await waitFor(`!document.querySelector('[data-testid="send-message"]').disabled`);
        showThinkingNext = true;
        await win.webContents.executeJavaScript(`document.querySelector('[data-testid="send-message"]').click()`);
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.motion==='thinking'`);
        await new Promise(resolve=>setTimeout(resolve,300));
        await capture(id+'-thinking');
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.motion==='replying'`);
        const first = await avatarFrame();
        await win.webContents.executeJavaScript(`new Promise(resolve=>{let count=0;const next=()=>++count===4?resolve():requestAnimationFrame(next);requestAnimationFrame(next)})`);
        assert.notEqual(await avatarFrame(),first,id+' continuously animates its facial layers');
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.motion==='done'`);
        await new Promise(resolve=>setTimeout(resolve,250));
        await capture(id+'-done');
        await waitFor(`document.querySelector('.conversation-pill canvas')?.dataset.motion==='idle'`);
      }
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.chat-list-item')].find(button=>button.textContent.includes('設計顧問')).click()`);
      await waitFor(`matchMedia('(prefers-reduced-motion: reduce)').matches ? document.querySelectorAll('canvas[data-character]').length===0 : document.querySelector('.conversation-pill canvas')?.dataset.character==='cora' && document.querySelector('.conversation-pill canvas').dataset.ready==='true'`);
      const reloaded = new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
      console.log('STEP: reload persistence');
      win.webContents.reload();
      await reloaded;
      await waitFor(`document.querySelector('.conversation-pill')?.textContent.includes('設計顧問') && document.querySelector('.message.assistant')?.textContent.includes('可以，我們先從目標')`);
      console.log('STEP: open document workspace');
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="open-workspace"]').click()`);
      assert.equal(await win.webContents.executeJavaScript(`document.querySelectorAll('canvas[data-character]').length`), 0);
      app.focus({ steal: true });
      win.show();
      win.focus();
      win.webContents.focus();
      // Open a file after the editor mounted with no path, then use the real
      // keyboard command. This catches commands retaining the first render.
      await win.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 100; i++) {
          const button = [...document.querySelectorAll('button')].find((el) => el.textContent.includes('fixture.md'));
          if (button) { button.click(); break; }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        for (let i = 0; i < 100; i++) {
          const input = document.querySelector('.monaco-editor .native-edit-context, .monaco-editor textarea.inputarea');
          if (input && document.querySelector('header')?.textContent.includes('fixture.md')) {
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            input.focus(); return;
          }
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('editor did not open the fixture');
      })()`);
      await waitFor(`document.hasFocus() && document.activeElement?.closest('.monaco-editor') !== null`);
      const modifier = process.platform === 'darwin' ? 'meta' : 'control';
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: [modifier] });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: [modifier] });
      for (const keyCode of '# Saved with shortcut') {
        win.webContents.sendInputEvent({ type: 'char', keyCode });
      }
      await win.webContents.executeJavaScript(`(async () => {
        for (let i = 0; i < 100; i++) {
          const save = [...document.querySelectorAll('button')].find((button) => button.textContent.includes('Save ('));
          if (save && !save.disabled) return;
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        throw new Error('keyboard edit did not update editor state: ' + document.activeElement?.outerHTML);
      })()`);
      console.log('STEP: failed save preserves the editor and allows retry');
      const savedBackup = file + '.saved';
      fs.renameSync(file, savedBackup);
      fs.mkdirSync(file);
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="workspace-save"]').click()`);
      await waitFor(`document.querySelector('[data-testid="workspace-save-error"]')?.textContent.includes('儲存失敗') && !document.querySelector('[data-testid="workspace-save"]').disabled`);
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('header').textContent.includes('unsaved')`), true);
      assert.equal(fs.readFileSync(savedBackup, 'utf8'), '# Saved through IPC');
      await capture('workspace-save-error');
      fs.rmdirSync(file);
      fs.renameSync(savedBackup, file);
      await win.webContents.executeJavaScript(`document.querySelector('.monaco-editor .native-edit-context, .monaco-editor textarea.inputarea').focus()`);
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'S', modifiers: [modifier] });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'S', modifiers: [modifier] });
      for (let attempt = 0; attempt < 100 && fs.readFileSync(file, 'utf8') !== '# Saved with shortcut'; attempt++) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.equal(fs.readFileSync(file, 'utf8'), '# Saved with shortcut');
      await waitFor(`!document.querySelector('[data-testid="workspace-save-error"]') && document.querySelector('[data-testid="workspace-save"]').disabled && !document.querySelector('header').textContent.includes('unsaved')`);
      console.log('STEP: pending save cannot discard an edit undone to the old baseline');
      const replaceEditor = async (text) => {
        await win.webContents.executeJavaScript(`document.querySelector('.monaco-editor .native-edit-context, .monaco-editor textarea.inputarea').focus()`);
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: [modifier] });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: [modifier] });
        for (const keyCode of text) win.webContents.sendInputEvent({ type: 'char', keyCode });
        await win.webContents.executeJavaScript(`new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))`);
      };
      await replaceEditor('# Pending write snapshot');
      await waitFor(`!document.querySelector('[data-testid="workspace-save"]').disabled`);
      holdNextWrite = true;
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="workspace-save"]').click()`);
      await waitFor(`document.querySelector('[data-testid="workspace-save"]').textContent.includes('儲存中')`);
      await waitForGate('write');
      assert.ok(releaseWrite, 'the real write is held by the test gate');
      await replaceEditor('# Saved with shortcut');
      await waitFor(`!document.querySelector('header').textContent.includes('unsaved')`);
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('[data-testid="workspace-back"]').disabled && [...document.querySelectorAll('aside button')].find(button=>button.textContent.includes('secondary.md')).disabled`), true);
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="workspace-back"]').click()`);
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('header').textContent.includes('fixture.md')`), true);
      releaseWrite(); releaseWrite = null;
      await waitFor(`!document.querySelector('[data-testid="workspace-save"]').disabled && document.querySelector('header').textContent.includes('unsaved')`);
      assert.equal(fs.readFileSync(file, 'utf8'), '# Pending write snapshot');
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="workspace-save"]').click()`);
      await waitFor(`document.querySelector('[data-testid="workspace-save"]').disabled && !document.querySelector('header').textContent.includes('unsaved')`);
      assert.equal(fs.readFileSync(file, 'utf8'), '# Saved with shortcut');
      const openSearch = async () => {
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: [modifier] });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: [modifier] });
        await waitFor(`!!document.querySelector('[data-testid="search-input"]') && [...document.querySelectorAll('.search-result')].some(button=>button.textContent.includes('slow.md'))`);
      };
      console.log('STEP: reopening a saving document waits for the written snapshot');
      await replaceEditor('# Reopened snapshot');
      await waitFor(`document.querySelector('.prose h1')?.textContent === 'Reopened snapshot'`);
      await waitFor(`!document.querySelector('[data-testid="workspace-save"]').disabled`);
      holdNextWrite = true;
      await win.webContents.executeJavaScript(`document.querySelector('[data-testid="workspace-save"]').click()`);
      await waitForGate('write');
      await openSearch();
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.search-result')].find(button=>button.textContent.includes('fixture.md')).click()`);
      await win.webContents.executeJavaScript(`new Promise(resolve=>setTimeout(resolve,150))`);
      releaseWrite(); releaseWrite = null;
      await waitFor(`!document.querySelector('[role="dialog"]') && !document.querySelector('header').textContent.includes('unsaved')`);
      assert.equal(fs.readFileSync(file, 'utf8'), '# Reopened snapshot');
      await waitFor(`document.querySelector('.prose h1')?.textContent === 'Reopened snapshot'`);
      console.log('STEP: failed file read keeps the current document and can recover');
      const secondaryFile = path.join(root, 'secondary.md');
      fs.renameSync(secondaryFile, secondaryFile + '.saved');
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('aside button')].find(button => button.textContent.includes('secondary.md')).click()`);
      await waitFor(`document.querySelector('[data-testid="workspace-file-error"]')?.textContent.includes('無法開啟文件')`);
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('header').textContent.includes('fixture.md')`), true);
      fs.renameSync(secondaryFile + '.saved', secondaryFile);
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('aside button')].find(button => button.textContent.includes('fixture.md')).click()`);
      await waitFor(`!document.querySelector('[data-testid="workspace-file-error"]')`);
      console.log('STEP: search switches the open workspace document');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'K', modifiers: [modifier] });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'K', modifiers: [modifier] });
      await waitFor(`!!document.querySelector('[data-testid="search-input"]')`);
      await waitFor(`[...document.querySelectorAll('.search-result')].some((button) => button.textContent.includes('secondary.md'))`);
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.search-result')].find((button) => button.textContent.includes('secondary.md')).click()`);
      await waitFor(`document.querySelector('header')?.textContent.includes('secondary.md')`);
      const releaseHeldRead = async () => {
        assert.ok(releaseRead);
        releaseRead(); releaseRead = null;
        await delayedRead;
        await win.webContents.executeJavaScript(`new Promise(resolve=>setTimeout(()=>requestAnimationFrame(()=>requestAnimationFrame(resolve)),100))`);
      };
      console.log('STEP: out-of-order search reads preserve the last selection');
      await openSearch();
      holdReadPath = slowFile;
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.search-result')].find(button=>button.textContent.includes('slow.md')).click()`);
      await waitForGate('read');
      assert.ok(releaseRead);
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.search-result')].find(button=>button.textContent.includes('fixture.md')).click()`);
      await waitFor(`!document.querySelector('[role="dialog"]') && document.querySelector('header').textContent.includes('fixture.md')`);
      await releaseHeldRead();
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('header').textContent.includes('fixture.md')`), true);
      console.log('STEP: search supersedes an older file-tree read');
      holdReadPath = slowFile;
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('aside button')].find(button=>button.textContent.includes('slow.md')).click()`);
      await waitForGate('read');
      assert.ok(releaseRead);
      await openSearch();
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.search-result')].find(button=>button.textContent.includes('secondary.md')).click()`);
      await waitFor(`!document.querySelector('[role="dialog"]') && document.querySelector('header').textContent.includes('secondary.md')`);
      await releaseHeldRead();
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('header').textContent.includes('secondary.md')`), true);
      console.log('STEP: closing search cancels its pending file selection');
      await openSearch();
      holdReadPath = slowFile;
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('.search-result')].find(button=>button.textContent.includes('slow.md')).click()`);
      await waitForGate('read');
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' });
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' });
      await waitFor(`!document.querySelector('[role="dialog"]')`);
      await releaseHeldRead();
      assert.equal(await win.webContents.executeJavaScript(`document.querySelector('header').textContent.includes('secondary.md')`), true);
      console.log('STEP: Mermaid preview recovers from invalid syntax without switching modes');
      const editGraph = async (id) => {
        await win.webContents.executeJavaScript(`document.querySelector('.monaco-editor .native-edit-context, .monaco-editor textarea.inputarea').focus()`);
        win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'A', modifiers: [modifier] });
        win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'A', modifiers: [modifier] });
        // insertText does not travel with the key events: it can reach the
        // editor before select-all has, and is then added to the document
        // instead of replacing it (3 of 72 CI runs). Type only once the
        // editor shows the selection.
        await waitFor(`document.querySelector('.monaco-editor .selected-text') !== null`);
        await win.webContents.insertText('---\ndoc_id: ' + id + '\n---\n');
      };
      await editGraph('broken"]]]');
      await win.webContents.executeJavaScript(`[...document.querySelectorAll('button')].find(b=>b.textContent==='graph').click()`);
      await waitFor(`document.querySelector('aside:last-of-type').textContent.includes('mermaid error:')`);
      await editGraph('RECOVERED');
      await waitFor(`document.querySelector('aside:last-of-type svg')?.textContent.includes('RECOVERED')`);
      const foreign = new BrowserWindow({ show: false, webPreferences: {
        sandbox: true, contextIsolation: true, nodeIntegration: false,
        preload: path.join(output, 'preload/index.js'),
        additionalArguments: [`--pmk-renderer-url=${encodeURIComponent(pathToFileURL(path.join(output, 'renderer/index.html')).href)}`],
      } });
      await foreign.loadURL('data:text/html,<p>foreign document</p>');
      assert.equal(await foreign.webContents.executeJavaScript('typeof window.pmk'), 'undefined');
      finish();
    } catch (error) { finish(error); }
  });
  win.webContents.on('did-fail-load', (_event, code, description) => finish(new Error(`${code}: ${description}`)));
});

server.listen(0, '127.0.0.1', () => {
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  require(path.join(output, 'main/index.js'));
});
