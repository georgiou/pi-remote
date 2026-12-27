// Browser test: install Chromium once with `npx playwright install chromium`, then `make test-browser`.
// Real UI with synthetic standalone and hub streams; never talks to pi or a model.
const { chromium } = require('playwright');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const standalone = readFileSync(join(__dirname, '../web/index.html'), 'utf8');
const html = standalone.replace('<body>', '<body data-hub>');
const sessions = ['Improve dashboard', 'Review authentication', 'Fix mobile navigation', 'Deploy preview', ''].map((name, i) => ({
  id: `00000000-0000-4000-8000-00000000000${i}`, name, cwd: '/work/' + ['pi-remote', 'pi-remote', 'website', 'infrastructure', 'website'][i],
  busy: i === 2, waiting: i === 4, outcome: i === 3 ? 'error' : i === 1 ? 'aborted' : i === 0 ? 'done' : undefined,
  activity: Date.now() - i * 100000,
}));

async function checkTokenStorage(browser) {
  const page = await browser.newPage({ viewport: { width: 375, height: 740 } });
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  page.setDefaultTimeout(4000);
  await page.route('**/*', route => route.fulfill({ contentType: 'text/html', body: standalone }));
  await page.addInitScript(() => {
    const mode = new URLSearchParams(location.search).get('storage');
    if (mode === 'blocked') Object.defineProperty(window, 'sessionStorage', { get() { throw new DOMException('Blocked', 'SecurityError'); } });
    if (mode === 'full') Storage.prototype.setItem = () => { throw new DOMException('Full', 'QuotaExceededError'); };
    window.EventSource = class extends EventTarget {
      constructor(url) {
        super();
        window.streamToken = new URL(url, location.href).searchParams.get('t');
        queueMicrotask(() => this.dispatchEvent(new MessageEvent('hello', { data: '{"entries":[]}' })));
      }
      close() {}
    };
  });
  for (const mode of ['blocked', 'full', 'normal']) {
    const clean = `http://localhost:4173/?storage=${mode}&name=phone#chat`;
    await page.goto(clean.replace('?', '?t=test%2Btoken&'));
    assert.equal(page.url(), clean, 'remove the token without losing other URL components');
    assert.equal(await page.evaluate(() => window.streamToken), 'test+token');
    await page.reload();
    if (mode === 'normal') assert.equal(await page.evaluate(() => window.streamToken), 'test+token');
    else {
      await page.fill('#token-input', 'manual-token');
      await page.click('#token-go');
      assert.equal(await page.evaluate(() => window.streamToken), 'manual-token');
      assert.equal(await page.inputValue('#token-input'), '');
      assert(!await page.isVisible('#overlay'));
    }
    await page.waitForSelector('#input:enabled');
    assert.equal(await page.evaluate(() => localStorage.length), 0);
  }
  assert.deepEqual(errors, []);
  await page.close();
  console.log('ok — standalone token handling with blocked, full and available session storage');
}

async function test() {
  const browser = await chromium.launch();
  try {
    await checkTokenStorage(browser);
    await require('./presentation.cjs')(browser);
    const page = await browser.newPage({ viewport: { width: 1220, height: 780 } });
    page.setDefaultTimeout(4000);
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.route('http://localhost:4173/**', route => {
      const path = new URL(route.request().url()).pathname;
      if (path === '/api/sessions') return route.fulfill({ json: { sessions } });
      if (path.includes('/api/')) { errors.push(path); return route.abort(); }
      return route.fulfill({ contentType: 'text/html', body: html });
    });
    await page.addInitScript(rows => {
      Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
      window.streams = new Set();
      window.EventSource = class extends EventTarget {
        constructor(url) {
          super();
          const s = rows.find(row => url.startsWith(`/s/${row.id}/api/stream`));
          if (!s || window.streams.size) throw Error('unexpected or concurrent stream');
          window.streams.add(this);
          const snapshot = {
            ...s, sessionId: 'same-session-id', sessionName: s.name, viewId: s.id, clients: [null], model: 'demo/test',
            entries: Array.from({length: 60}, (_, i) => ({kind: 'message', id: String(i), message: {
              role: i % 3 === 0 ? 'user' : 'assistant', content: `${s.name}: message ${i}`,
            }})),
          };
          if (s === rows[2]) {
            const thinking = { type: 'thinking', thinking: 'Planning.' };
            snapshot.entries = [
              { role: 'assistant', content: [thinking] },
              { role: 'user', content: 'Check the layout.' },
              { role: 'assistant', content: [thinking, { type: 'text', text: 'Checking.' }] },
              { role: 'assistant', content: [thinking, { type: 'toolCall', id: 'x', name: 'read', arguments: { path: 'web/index.html' } }] },
            ].map((message, i) => ({ kind: 'message', id: String(i), message }));
          }
          setTimeout(() => this.dispatchEvent(new MessageEvent('hello', { data: JSON.stringify(snapshot) })), 20);
        }
        close() { window.streams.delete(this); }
      };
    }, sessions);
    const snap = async name => { if (process.env.PIR_SCREENSHOTS) await page.screenshot({ path: join(process.env.PIR_SCREENSHOTS, name + '.png') }); };
    const send = data => page.evaluate(msg => [...window.streams][0].dispatchEvent(new MessageEvent('msg', { data: JSON.stringify(msg) })), data);
    const showExtensions = async () => {
      await page.locator('#transcript').evaluate(el => { el.scrollTop = el.scrollHeight; });
      await send({ type: 'agent', phase: 'start' });
      await send({ type: 'usage', usage: { tokens: 25000, contextWindow: 100000, percent: 25 } });
      assert.match(await page.locator('#context-usage').innerText(), /Context 25\.0%/);
      assert(await page.isVisible('#context-usage'));
      await send({ type: 'message_end', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'Checking the layout.' },
        { type: 'text', text: 'First paragraph.\n\nSecond paragraph.' },
        { type: 'toolCall', id: 'a', name: 'read', arguments: { path: 'web/index.html' } },
        { type: 'toolCall', id: 'b', name: 'bash', arguments: { command: 'git diff' } },
      ] } });
      const lines = await page.locator('.assistant:has(.thinking:not([hidden])) :is(summary, p), .tool summary').evaluateAll(els => els.map(el => {
        const { x, y, height } = el.getBoundingClientRect();
        return { x, center: y + height / 2, lineHeight: getComputedStyle(el).lineHeight };
      }));
      assert.equal(lines.length, 5);
      const spacing = lines[2].center - lines[1].center;
      for (const [i, line] of lines.entries()) {
        assert.equal(line.x, lines[1].x, 'disclosure markers align with paragraphs');
        assert.equal(line.lineHeight, lines[1].lineHeight);
        assert.equal(line.center, lines[0].center + i * spacing, 'thinking and tools use paragraph spacing');
      }
      await send({ type: 'custom', entries: [{ kind: 'custom', id: 'ci', customType: 'build-report',
        content: '**Checks passed.** All 24 tests passed on `main`. <img src=x>' }] });
      await send({ type: 'subagents', fleet: { totalActive: 2, entries: [
        { agent: 'scout', activity: 'Inspecting authentication · read', model: 'demo/test', tokens: 5310 },
        { agent: 'worker', activity: 'Updating <script> · edit', model: 'demo/test', tokens: 1200 },
      ] } });
      assert.equal(await page.locator('.custom .label').innerText(), 'build-report');
      assert.equal(await page.locator('.custom strong').innerText(), 'Checks passed.');
      assert.equal(await page.locator('.custom img, #fleet script').count(), 0);
      assert.match(await page.locator('#fleet-count').innerText(), /2 active subagents/);
      await page.click('#fleet summary');
      assert.match(await page.locator('#fleet-rows').innerText(), /Updating <script>/);
      await page.waitForFunction(() => document.querySelector('.custom').getBoundingClientRect().bottom <= document.querySelector('#composer').getBoundingClientRect().top);
      assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth));
    };
    const toggleFilter = name => page.locator('#more-actions').getByText(name, { exact: true }).click();
    const checkFilterScroll = async () => {
      const line = page.locator('[data-entry="25"] .text');
      await line.evaluate(el => el.scrollIntoView({ block: 'start' }));
      const { y } = await line.boundingBox();
      await page.click('#more summary');
      for (const filter of ['Hide thinking', 'Hide tools', 'Hide thinking', 'Hide tools']) {
        await toggleFilter(filter);
        assert.equal((await line.boundingBox()).y, y, 'keep the same text in view across filter changes');
      }
      await page.keyboard.press('Escape');
      assert(!await page.isVisible('#more-actions'));
    };
    const checkLatestAndCopy = async () => {
      const latest = page.locator('#btn-latest');
      await latest.waitFor({ state: 'visible' });
      await page.click('#more summary');
      await toggleFilter('Hide thinking');
      await toggleFilter('Hide tools');
      await page.keyboard.press('Escape');
      assert(await page.isVisible('#working'));
      const scroll = () => page.locator('#transcript').evaluate(el => el.scrollTop);
      const top = await scroll();
      await send({ type: 'usage', usage: { tokens: 26000, contextWindow: 100000, percent: 26 } });
      await send({ type: 'tool_start', toolCallId: 't', toolName: 'read', args: { path: 'hidden' } });
      await send({ type: 'message_start', message: { role: 'assistant', content: [] } });
      await send({ type: 'message_delta', event: { type: 'thinking_delta', delta: 'hidden thoughts' } });
      assert.equal(await latest.innerText(), '↓', 'metadata and hidden output do not light up the jump button');
      await send({ type: 'message_delta', event: { type: 'text_delta', delta: 'Partial answer' } });
      await page.waitForSelector('#btn-latest.unread');
      assert.equal(await scroll(), top);
      await snap('new-output');
      await latest.click();
      assert(!await latest.isVisible());
      const code = '  const html = "<img src=x>";\n  console.log(html);';
      const markdown = '**Done**\n\n```js\n' + code + '\n```';
      await send({ type: 'message_end', message: { role: 'assistant', content: [
        { type: 'thinking', thinking: 'hidden thoughts' }, { type: 'text', text: markdown },
      ] } });
      assert(await page.locator('#transcript').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop < 2));
      const answer = page.locator('.assistant').last();
      assert.equal(await answer.locator('img').count(), 0);
      await answer.locator('code').hover();
      await snap('copy');
      await answer.getByRole('button', { name: 'Copy response' }).click();
      assert.equal(await page.evaluate(() => window.copied), markdown);
      const copyCode = answer.getByRole('button', { name: 'Copy code' });
      await copyCode.click();
      assert.equal(await page.evaluate(() => window.copied), code);
      await page.evaluate(() => { navigator.clipboard.writeText = undefined; document.execCommand = () => false; });
      await copyCode.click();
      assert.equal(await page.locator('#copy-text').evaluate(el => el.value.slice(el.selectionStart, el.selectionEnd)), code);
      await page.keyboard.press('Escape');
      assert(!await page.isVisible('#copy-dialog'));
      await send({ type: 'agent', phase: 'settled', busy: false });
      assert(!await page.isVisible('#working'));
      await page.click('#more summary');
      await toggleFilter('Hide thinking');
      await toggleFilter('Hide tools');
      await page.keyboard.press('Escape');
    };
    const checkFilters = async () => {
      const rows = () => page.locator('#transcript > :visible').evaluateAll(els =>
        els.map(el => [el.innerText.trim(), getComputedStyle(el).borderTopWidth]));
      const saved = [['Check the layout.', '0px'], ['Checking.', '1px']];
      await page.locator('.thinking summary:visible').first().click();
      await page.click('.tool summary');
      await page.click('#more summary');
      await toggleFilter('Hide tools');
      assert(!await page.isVisible('.tool'));
      assert(!await page.isVisible('#working'));
      assert.equal(await page.locator('.thinking:visible').count(), 3);
      assert((await rows()).every(([, border]) => border === '0px'));
      await snap('hide-tools');
      await toggleFilter('Hide thinking');
      await page.keyboard.press('Escape');
      assert(await page.isVisible('#working'));
      assert.deepEqual(await rows(), saved, 'no leading divider, tool rows or thinking-only gaps');
      await send({ type: 'message_end', message: { role: 'toolResult', toolName: 'read', toolCallId: 'x', content: 'File contents' } });
      await send({ type: 'message_start', message: { role: 'assistant', content: [] } });
      await send({ type: 'message_delta', event: { type: 'thinking_delta', delta: 'Reviewing.' } });
      await send({ type: 'message_delta', event: { type: 'text_delta', delta: '\n' } });
      await page.evaluate(() => new Promise(requestAnimationFrame));
      assert.deepEqual(await rows(), saved, 'no empty streaming cursor or separator');
      await send({ type: 'message_delta', event: { type: 'text_delta', delta: 'Looks good.' } });
      await page.waitForSelector('.streaming-cursor:visible');
      assert.deepEqual(await rows(), [...saved, ['Looks good.', '1px']]);
      await snap('text-only');
      await page.click('#more summary');
      await toggleFilter('Hide tools');
      assert.match(await page.locator('.tool[open]:visible .result').innerText(), /File contents/);
      assert.equal(await page.locator('.thinking:visible').count(), 0);
      assert.equal(await page.locator('.assistant:visible').count(), 2, 'no empty thinking-only rows');
      assert((await rows()).every(([, border]) => border === '0px'));
      await snap('hide-thinking');
      await toggleFilter('Hide thinking');
      assert.equal(await page.locator('.thinking:visible').count(), 4);
      assert.equal(await page.locator('.thinking[open] pre').innerText(), 'Planning.');

      // Older installations used a single setting. Each filter can override it separately.
      await page.evaluate(() => {
        localStorage.removeItem('pir-hide-thinking');
        localStorage.removeItem('pir-hide-tools');
        localStorage.setItem('pir-text-only', '1');
      });
      await page.reload();
      await page.waitForSelector('.msg.user');
      assert(await page.isChecked('#hide-thinking') && await page.isChecked('#hide-tools'));
      assert.deepEqual(await rows(), saved, 'restore the previous text-only preference');
      await page.click('#more summary');
      await toggleFilter('Hide thinking');
      await page.reload();
      await page.waitForSelector('.thinking:visible');
      assert(!await page.isChecked('#hide-thinking') && await page.isChecked('#hide-tools'));
      assert(!await page.isVisible('.tool'));
    };
    const link = i => '#agent-' + sessions[i].id;
    const draft = i => page.isVisible(link(i) + ' .draft');
    const open = async i => {
      await page.click(link(i));
      await page.waitForFunction(name => document.getElementById('meta').textContent === name && !document.getElementById('input').disabled, sessions[i].name);
    };
    await page.goto('http://localhost:4173/');
    await page.waitForSelector(link(0));
    assert.equal(await page.locator('#sessions details').count(), 3);
    assert.equal(await page.evaluate(() => window.streams.size), 0);
    await page.fill('#nav-search', 'mobile');
    assert.equal(await page.locator('.agent').count(), 1);
    await page.fill('#nav-search', '');
    assert.match(await page.locator(link(1)).innerText(), /Aborted/);
    assert.match(await page.locator(link(0)).innerText(), /Finished/);
    await page.selectOption('#nav-filter', 'waiting');
    assert.equal(await page.locator('.agent').count(), 1);
    assert.match(await page.locator(link(4)).innerText(), /Waiting for input/);
    await page.selectOption('#nav-filter', 'attention');
    assert.equal(await page.locator('.agent').count(), 2);
    await page.selectOption('#nav-filter', 'all');
    await page.click('#pin-' + sessions[1].id);
    assert.match(await page.locator('#sessions summary').first().innerText(), /Pinned/);
    await snap('dashboard');
    await page.selectOption('#nav-filter', 'attention');
    await page.keyboard.press('Control+k');
    await page.fill('#switch-search', 'not found');
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.streams.size), 0);
    await page.fill('#switch-search', 'pi-remote');
    assert.equal(await page.locator('#switch-options button').count(), 2, 'switcher ignores sidebar filters');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.locator('#switch-options [aria-selected=true] strong').innerText(), sessions[1].name);
    await page.keyboard.press('ArrowUp');
    await snap('switcher');
    await page.keyboard.press('Enter');
    await page.waitForSelector('#input:enabled');
    assert.equal(await page.locator('#meta').innerText(), sessions[0].name);
    assert.equal(await page.inputValue('#nav-filter'), 'attention');
    await page.selectOption('#nav-filter', 'all');
    assert(!await page.isVisible('#fleet'));
    await showExtensions();
    await snap('extensions');
    await page.fill('#input', 'private draft');
    assert(await draft(0) && !await draft(1));
    await page.keyboard.press('Meta+k');
    assert(await page.isVisible('#switcher'));
    await page.keyboard.press('Escape'); // must not abort the busy agent
    assert(!await page.isVisible('#switcher'));
    await checkFilterScroll();
    await checkLatestAndCopy();
    assert.equal(await page.inputValue('#input'), 'private draft');
    await page.evaluate(() => { document.getElementById('transcript').scrollTop = 210; });
    await snap('sidebar');
    await page.keyboard.press('Control+k');
    await page.fill('#switch-search', sessions[1].id);
    await page.keyboard.press('Enter');
    await page.waitForFunction(name => document.getElementById('meta').textContent === name, sessions[1].name);
    assert(await draft(0) && !await draft(1), 'draft flags are route-scoped even for identical session IDs');
    assert(!await page.isVisible('#btn-latest'));
    assert(!await page.isVisible('#fleet'));
    assert.equal(await page.locator('.custom').count(), 0);
    assert(!await page.isVisible('#context-usage'), 'do not carry the previous session’s reading across routes');
    assert.equal(await page.inputValue('#input'), '');
    await page.fill('#input', 'another draft');
    assert(await draft(1));
    await page.fill('#input', '');
    assert(!await draft(1));
    await page.fill('#input', 'another draft');
    assert(!await page.evaluate(() => JSON.stringify(localStorage).includes('draft')));
    await page.goBack();
    await page.waitForFunction(() => document.getElementById('input').value === 'private draft');
    assert.equal(await page.locator('#transcript').evaluate(el => el.scrollTop), 210);
    await page.click('#nav-toggle');
    assert(!await page.isVisible('#dashboard'));
    await page.click('#nav-toggle');
    await page.setViewportSize({ width: 360, height: 720 });
    await page.locator('#dashboard').waitFor({ state: 'hidden' }); // matchMedia fires asynchronously
    await page.click('#nav-toggle');
    await snap('drawer');
    assert(await page.locator('#workspace').evaluate(el => el.inert));
    await page.keyboard.press('Escape');
    assert(!await page.isVisible('#dashboard'));
    await page.click('#nav-toggle');
    await open(1);
    assert.equal(await page.inputValue('#input'), 'another draft');
    assert(!await page.isVisible('#dashboard'));
    await snap('mobile');
    await showExtensions();
    await snap('mobile-extensions');
    await send({ type: 'subagents', fleet: null });
    assert(!await page.isVisible('#fleet'));
    assert.equal(await page.inputValue('#input'), 'another draft');
    await page.click('#nav-toggle');
    await open(2);
    await checkFilters();

    // Simulate a slow acknowledgement after switching agents. Only its draft clears.
    const endpoint = `http://localhost:4173/s/${sessions[2].id}/api/message`;
    const pending = Promise.withResolvers();
    await page.route(endpoint, async route => {
      await pending.promise;
      await route.fulfill({ json: { ok: true } });
    });
    const sent = page.waitForRequest(endpoint);
    await page.fill('#input', 'pending steer');
    await page.click('#btn-send');
    await sent;
    await page.click('#nav-toggle');
    await open(1);
    await page.fill('#input', 'different route');
    await page.click('#nav-toggle');
    assert(await draft(2) && await draft(1));
    pending.resolve();
    await page.locator(link(2) + ' .draft').waitFor({ state: 'hidden' });
    assert(await draft(1));
    assert.equal(await page.inputValue('#input'), 'different route');
    await page.click('#nav-home');
    assert.equal(await page.evaluate(() => window.streams.size), 0);
    assert.deepEqual(errors, []);
    console.log('ok — dashboard, keyboard switching, drafts, one stream, scroll, jump to latest, copy, mobile drawer and transcript filters');
  } finally { await browser.close(); }
}
test().catch(err => { console.error(err); process.exitCode = 1; });
