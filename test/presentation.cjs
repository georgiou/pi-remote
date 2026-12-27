// Real standalone HTTP/SSE and the same pi-supplied lexer as the extension.
// Synthetic branch only, no terminal, provider, session files or model calls.
const { createJiti } = require('jiti');
const assert = require('node:assert/strict');
const { join } = require('node:path');

module.exports = async function checkPresentation(browser) {
  const jiti = createJiti(__filename);
  const { RemoteServer } = await jiti.import('../extensions/server.ts');
  const { markdown } = await jiti.import('../extensions/presentation.ts');
  const code = '  console.log("<script>");';
  const text = [
    '## Review', '', '3. Check **nested _formatting_**', '   - [x] ~~old~~', '   - [ ] next', '',
    '| File | Lines | Status |', '|:--|--:|:--:|', '| `src/index.ts` | 12 | **OK** |', '',
    '[docs](https://example.test/) [bad](javascript:alert) [other](//example.test/) ![test](https://example.test/x)', '',
    '<img src=x onerror=alert(1)>', '', '```js', code, '```',
  ].join('\n');
  const patch = '--- src/index.ts\n+++ src/index.ts\n@@ -1,1 +1,2 @@\n-old\n+new\n+<svg onload=alert(1)>\n';
  const usage = { input: 200, output: 40, cacheRead: 60, cacheWrite: 20, reasoning: 21, cost: { total: 0.025, totalFromProvider: true } };
  const entries = [];
  const append = entry => entries.push({ ...entry, id: String(entries.length), parentId: entries.at(-1)?.id ?? null });
  const message = m => append({ type: 'message', message: m });
  message({ role: 'assistant', content: [
    { type: 'toolCall', name: 'write', id: 'w', arguments: { path: 'notes.md' } },
    { type: 'toolCall', name: 'edit', id: 'e', arguments: { path: 'src/index.ts' } },
  ], usage });
  message({ role: 'toolResult', toolName: 'write', toolCallId: 'w', isError: false });
  message({ role: 'toolResult', toolName: 'edit', toolCallId: 'e', isError: false, details: { patch } });
  append({ type: 'usage', usage: { input: 1, cost: { total: 0.01 } } });
  for (let i = 0; i < 100; i++) message({ role: 'user', content: `Message ${i}` });
  append({ type: 'custom_message', display: true, customType: 'test', content: '> **Ready**' });
  message({ role: 'assistant', content: text });
  const bridge = {
    markdown, theme: () => ({ appearance: 'light', accent: '#712ca3', text: 'url(https://example.test/bad)' }),
    pi: { getCommands: () => [], getSessionName: () => 'Review changes' },
    ctx: { cwd: '/work', isIdle: () => true, getContextUsage: () => ({ tokens: 120, contextWindow: 800, percent: 15 }),
      sessionManager: { getLeafEntry: () => entries.at(-1), getEntry: id => entries[+id], getBranch: () => entries,
        getSessionId: () => 'test', getSessionFile: () => undefined } },
  };
  const server = new RemoteServer(bridge, { bind: '127.0.0.1', port: 45617 });
  const { port, token } = await server.start();
  const origin = `http://127.0.0.1:${port}`;
  const page = await browser.newPage({ viewport: { width: 1220, height: 780 }, colorScheme: 'dark' });
  const errors = [], requests = [];
  page.setDefaultTimeout(4000);
  page.on('pageerror', err => errors.push(err.message));
  page.on('dialog', d => { errors.push(d.message()); void d.dismiss(); });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin || url.pathname === '/x' || route.request().method() !== 'GET') {
      errors.push(url.pathname);
      return route.abort();
    }
    requests.push(url.pathname);
    return route.continue();
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async text => { window.copied = text; } } });
  });
  const snap = async name => { if (process.env.PIR_SCREENSHOTS) await page.screenshot({ path: join(process.env.PIR_SCREENSHOTS, name + '.png') }); };
  const fit = async () => assert(await page.evaluate(() => document.body.scrollWidth <= innerWidth &&
    ['transcript', 'report', 'report-body'].every(id => {
      const el = document.getElementById(id);
      return el.scrollWidth <= el.clientWidth + 1;
    })), 'only code, table and diff interiors may scroll horizontally');
  const copy = async (name, expected) => {
    await page.getByRole('button', { name, exact: true }).click();
    assert.equal(await page.evaluate(() => window.copied), expected);
  };
  try {
    await page.goto(`${origin}/?t=${token}`);
    await page.waitForSelector('.assistant table');
    assert(await page.isVisible('#btn-older'));
    assert.equal(await page.locator('.custom blockquote strong').innerText(), 'Ready');
    assert.equal(await page.locator('ol').getAttribute('start'), '3');
    assert.equal(await page.locator('ol strong em').innerText(), 'formatting');
    assert.equal(await page.locator('ol ul del').innerText(), 'old');
    assert.equal(await page.locator('li input:disabled').count(), 2);
    assert.equal(await page.locator('li input:checked').count(), 1);
    assert.equal(await page.locator('td').nth(1).evaluate(el => getComputedStyle(el).textAlign), 'right');
    assert.equal(await page.locator('.assistant a').count(), 1);
    assert.equal(await page.locator('.assistant a').getAttribute('rel'), 'noopener noreferrer');
    assert.equal(await page.locator('pre.code').getAttribute('data-lang'), 'js');
    assert.equal(await page.locator('#transcript img, #transcript script').count(), 0);
    await copy('Copy response', text);
    await copy('Copy code', code);
    assert(!requests.some(p => ['/api/changes', '/api/stats', '/api/state'].includes(p)));
    const theme = async value => {
      await page.click('#more summary');
      await page.selectOption('#theme', value);
      await page.keyboard.press('Escape');
    };
    const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--accent').trim());
    await theme('light');
    assert(await page.isVisible('html.light'));
    await theme('system');
    assert(!await page.isVisible('html.light'));
    await theme('pi');
    assert.equal(await accent(), '#712ca3');
    assert.equal(await page.evaluate(() => document.documentElement.style.getPropertyValue('--text')), '');
    await page.reload();
    await page.waitForSelector('.assistant table');
    assert.equal(await accent(), '#712ca3', 'saved theme re-applies to new snapshots');
    server.forward({ type: 'theme', theme: { appearance: 'dark', accent: '#afaaff' } });
    await page.waitForSelector('html:not(.light)');
    assert.equal(await accent(), '#afaaff');
    await theme('light');
    await page.fill('#input', 'unchanged draft');
    server.forward({ type: 'agent', phase: 'start' });
    server.forward({ type: 'waiting', waiting: true });
    await page.waitForSelector('#working.waiting:visible');
    assert.equal(await page.locator('#working').innerText(), 'Waiting for input');
    for (const [label, width, height] of [['desktop', 1220, 780], ['mobile', 320, 640]]) {
      await page.setViewportSize({ width, height });
      await page.locator('#transcript').evaluate(el => { el.scrollTop = el.scrollHeight; });
      await fit();
      await snap(label + '-markdown');
      await page.click('#more summary');
      await page.click('#btn-changes');
      await page.locator('#report summary').first().click();
      await page.waitForSelector('#report pre');
      assert.equal(await page.locator('#report summary').count(), 2, 'includes changes older than the current page');
      assert.equal(await page.locator('#report pre .added').count(), 2);
      assert.equal(await page.locator('#report pre .removed').count(), 1);
      assert.equal(await page.locator('#report svg').count(), 0);
      await copy('Copy patch', patch);
      await fit();
      await snap(label + '-changes');
      await page.keyboard.press('Escape');
      await page.click('#context-usage');
      await page.waitForSelector('#report dl');
      assert.equal(await page.locator('#report dd.total').first().innerText(), '321');
      assert.equal(await page.locator('#report dd.total').last().innerText(), '$0.035');
      await fit();
      await snap(label + '-stats');
      await page.click('#report-refresh');
      await page.waitForSelector('#report dl');
      await page.keyboard.press('Escape');
      assert.equal(await page.inputValue('#input'), 'unchanged draft');
      assert(await page.isVisible('#working.waiting'));
    }
    server.forward({ type: 'waiting', waiting: false });
    server.forward({ type: 'agent', phase: 'settled', outcome: 'aborted', busy: false });
    await page.waitForSelector('#working.aborted:visible');
    for (const [content, parts] of [['safe label', [['a', ['safe label'], 'javascript:alert(1)']]], ['fallback', [['script', ['alert(1)']]]]]) {
      server.forward({ type: 'message_end', message: { role: 'assistant', content, markdown: parts } });
      await page.getByText(content, { exact: true }).waitFor();
    }
    assert.equal(await page.locator('#transcript script, #transcript [href^="javascript:"]').count(), 0);
    await page.click('#more summary');
    await page.click('#btn-stats');
    await page.waitForSelector('#report dl');
    server.refresh('tree');
    await page.waitForSelector('#report', { state: 'hidden' });
    assert.equal(await page.locator('#report-body').textContent(), '');
    assert.deepEqual(errors, []);
    console.log('ok — real Markdown projection, safe DOM, terminal status, themes, changes and usage at desktop and mobile widths');
  } finally { await page.close(); await server.stop(); }
};
