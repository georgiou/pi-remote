// Optional browser test: NODE_PATH=<directory containing playwright> node test/sidebar.cjs
// Real UI with synthetic hub summaries and streams; never talks to pi or a model.
const { chromium } = require('playwright');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const html = readFileSync(join(__dirname, '../web/index.html'), 'utf8').replace('<body>', '<body data-hub>');
const sessions = ['Improve dashboard', 'Review authentication', 'Fix mobile navigation', 'Deploy preview', ''].map((name, i) => ({
  id: `00000000-0000-4000-8000-00000000000${i}`, name, cwd: '/work/' + ['pi-remote', 'pi-remote', 'website', 'infrastructure', 'website'][i],
  busy: i === 2, outcome: i === 3 ? 'error' : undefined,
  activity: Date.now() - i * 100000,
}));

async function test() {
  const browser = await chromium.launch();
  try {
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
    const checkFilters = async () => {
      const rows = () => page.locator('#transcript > :visible').evaluateAll(els =>
        els.map(el => [el.innerText.trim(), getComputedStyle(el).borderTopWidth]));
      const saved = [['Check the layout.', '0px'], ['Checking.', '1px']];
      await page.locator('.thinking summary:visible').first().click();
      await page.click('.tool summary');
      await page.click('#more summary');
      await toggleFilter('Hide tools');
      assert(!await page.isVisible('.tool'));
      assert.equal(await page.locator('.thinking:visible').count(), 3);
      assert((await rows()).every(([, border]) => border === '0px'));
      await snap('hide-tools');
      await toggleFilter('Hide thinking');
      await page.keyboard.press('Escape');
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
    await page.selectOption('#nav-filter', 'attention');
    assert.equal(await page.locator('.agent').count(), 1);
    await page.selectOption('#nav-filter', 'all');
    await page.click('#pin-' + sessions[1].id);
    assert.match(await page.locator('#sessions summary').first().innerText(), /Pinned/);
    await snap('dashboard');
    await open(0);
    assert(!await page.isVisible('#fleet'));
    await showExtensions();
    await snap('extensions');
    await page.fill('#input', 'private draft');
    await checkFilterScroll();
    assert.equal(await page.inputValue('#input'), 'private draft');
    await page.evaluate(() => { document.getElementById('transcript').scrollTop = 210; });
    await snap('sidebar');
    await open(1);
    assert(!await page.isVisible('#fleet'));
    assert.equal(await page.locator('.custom').count(), 0);
    assert(!await page.isVisible('#context-usage'), 'do not carry the previous session’s reading across routes');
    assert.equal(await page.inputValue('#input'), '');
    await page.fill('#input', 'another draft');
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
    await page.click('#nav-toggle');
    await page.click('#nav-home');
    assert.equal(await page.evaluate(() => window.streams.size), 0);
    assert.deepEqual(errors, []);
    console.log('ok — dashboard, filters, pins, one stream, navigation, drafts, scroll, mobile drawer and transcript filters');
  } finally { await browser.close(); }
}
test().catch(err => { console.error(err); process.exitCode = 1; });
