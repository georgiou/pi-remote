// Optional browser test: NODE_PATH=<directory containing playwright> node test/sidebar.cjs
// Real UI with synthetic hub summaries and streams; never talks to pi or a model.
const { chromium } = require('playwright');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const assert = require('node:assert/strict');
const html = readFileSync(join(__dirname, '../web/index.html'), 'utf8').replace('<body>', '<body data-hub>');
const sessions = ['Improve dashboard', 'Review authentication', 'Fix mobile navigation', 'Deploy preview', ''].map((name, i) => ({
  id: `00000000-0000-4000-8000-00000000000${i}`, name, cwd: '/work/' + ['pi-remote', 'pi-remote', 'website', 'infrastructure', 'website'][i],
  branch: ['sidebar', 'main', 'mobile', 'deploy', 'main'][i], busy: i === 2, outcome: i === 3 ? 'error' : undefined,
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
          setTimeout(() => this.dispatchEvent(new MessageEvent('hello', { data: JSON.stringify(snapshot) })), 20);
        }
        close() { window.streams.delete(this); }
      };
    }, sessions);
    const snap = async name => { if (process.env.PIR_SCREENSHOTS) await page.screenshot({ path: join(process.env.PIR_SCREENSHOTS, name + '.png') }); };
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
    await page.fill('#input', 'private draft');
    await page.evaluate(() => { document.getElementById('transcript').scrollTop = 210; });
    await snap('sidebar');
    await open(1);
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
    await page.click('#nav-toggle');
    await page.click('#nav-home');
    assert.equal(await page.evaluate(() => window.streams.size), 0);
    assert.deepEqual(errors, []);
    console.log('ok — dashboard, filters, pins, one stream, navigation, drafts, scroll and mobile drawer');
  } finally { await browser.close(); }
}
test().catch(err => { console.error(err); process.exitCode = 1; });
