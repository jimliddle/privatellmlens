const { test, expect } = require('@playwright/test');
const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');

async function routeApp(context, chatHandler) {
  await context.addInitScript(() => {
    for (const name of ['autoTitle', 'autoSummarise', 'learnMemories', 'autoFactCheck', 'suggestedFollowUps']) localStorage.setItem(name, 'false');
    localStorage.setItem('defaultModel', 'test-chat');
  });
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    const json = data => route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify(data) });
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,OPTIONS' } });
    if (url.pathname === '/api/tags') return json({ models: [{ name: 'qwen3-embedding:0.6b', capabilities: ['embedding'] }, { name: 'test-chat', capabilities: ['completion', 'vision'] }] });
    if (url.pathname === '/api/show') return json({ capabilities: ['completion', 'vision'] });
    if (url.pathname === '/v1/models') return json({ data: [{ id: 'qwen3-4b-gpu' }] });
    if (url.pathname === '/api/chat' || url.pathname === '/v1/chat/completions') {
      const body = request.postDataJSON();
      if (chatHandler) return chatHandler(route, body, url);
      if (body.tools) return json({ message: { content: '', tool_calls: [{ function: { name: 'calculate', arguments: { expression: '2+2' } } }] } });
      if (!body.stream) return json({ message: { content: 'The answer is 4.' }, choices: [{ message: { content: 'The answer is 4.' } }] });
      const text = 'A synthetic answer with preserved local functionality.';
      const output = url.pathname === '/api/chat' ? JSON.stringify({ message: { content: text } }) + '\n' + JSON.stringify({ done: true }) + '\n' : 'data: ' + JSON.stringify({ choices: [{ delta: { content: text } }] }) + '\n\ndata: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] }) + '\n\ndata: [DONE]\n\n';
      return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: url.pathname === '/api/chat' ? 'application/x-ndjson' : 'text/event-stream', body: output });
    }
    if (url.hostname === '127.0.0.1' && url.port === '18767') return route.continue();
    const pdfPath = url.pathname.split('pdfjs-dist@6.4.299/')[1];
    if (pdfPath) {
      const file = path.resolve(root, 'node_modules/pdfjs-dist', pdfPath);
      if (file.startsWith(path.join(root, 'node_modules/pdfjs-dist') + path.sep) && fs.existsSync(file)) return route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: file.endsWith('.mjs') ? 'text/javascript' : 'application/octet-stream', path: file });
    }
    // Unrelated fonts, icons and model downloads are not needed for these functional tests.
    return route.abort();
  });
}

async function openApp(page) {
  await page.goto('/');
  await expect.poll(() => page.locator('#modelSelection').inputValue()).toBe('test-chat');
  await expect(page.locator('#threadsList')).toContainText('General');
}

test('phone and desktop controls remain visible and dialogs have keyboard focus', async ({ page, context }) => {
  await routeApp(context); await openApp(page);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({ width, height: 844 });
    const bounds = await page.locator('#settingsButton').boundingBox();
    expect(bounds.x).toBeGreaterThanOrEqual(0);
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.locator('#settingsButton').click();
    const dialog = page.getByRole('dialog', { name: 'Settings', exact: true });
    await expect(dialog).toBeVisible();
    await expect(page.getByLabel('Theme', { exact: true })).toBeVisible();
    await expect(page.getByLabel('Auto-title Threads', { exact: true })).toBeVisible();
    await page.locator('#settingsFooter button').last().focus();
    await page.keyboard.press('Tab');
    expect(await dialog.evaluate(element => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    await expect(page.locator('#settingsButton')).toBeFocused();
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await page.locator('#headerMoreButton').click();
  await expect(page.locator('#headerSecondaryActions')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.locator('#headerSecondaryActions')).not.toBeVisible();
  await page.screenshot({ path: 'test-results/phone-layout.png' });
});

test('Ollama chat, local tools and llama.cpp streaming still work', async ({ page, context }) => {
  await routeApp(context); await openApp(page);
  await page.locator('#userInput').fill('Hello'); await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('preserved local functionality');
  await page.locator('#localToolsCheckbox').check();
  await page.locator('#userInput').fill('Calculate 2+2'); await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('The answer is 4');
  await page.locator('#modelSelection').selectOption('__llamacpp__:qwen3-4b-gpu');
  await page.locator('#userInput').fill('Hello from llama.cpp'); await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('preserved local functionality');
  await expect(page.locator('#sendButton')).toBeEnabled();
});

test('attachment names cannot create markup or execute handlers', async ({ page, context }) => {
  await routeApp(context); await openApp(page);
  await page.locator('#fileInput').setInputFiles({ name: '<img src=x onerror=window.__injected=1>.txt', mimeType: 'text/plain', buffer: Buffer.from('Synthetic document') });
  await expect(page.locator('#attachmentPreview')).toContainText('<img src=x onerror=window.__injected=1>.txt');
  await expect(page.locator('#attachmentPreview img')).toHaveCount(0);
  expect(await page.evaluate(() => window.__injected)).toBeUndefined();
});

test('PDF import keeps text, page citations and the source passage viewer', async ({ page, context }) => {
  await routeApp(context); await openApp(page);
  await page.evaluate(() => localStorage.setItem('longWaitMinutes', '0'));
  await page.locator('#chatContextSelection').selectOption('32768');
  await page.locator('#fileInput').setInputFiles(path.join(root, '.test-assets/tracemonkey.pdf'));
  await page.locator('#userInput').fill('Summarise the paper'); await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('preserved local functionality', { timeout: 20000 });
  const data = await page.evaluate(async () => {
    const documents = await getThreadDocuments();
    const messages = await getThreadMessages(currentThreadId);
    return { pages: [...new Set(documents[0].chunks.map(chunk => chunk.page))], fullText: documents[0].fullText, citations: messages.at(-1).citations };
  });
  expect(data.pages).toHaveLength(14);
  expect(data.fullText).toContain('Trace-based Just-in-Time');
  expect(data.citations.some(citation => citation.location === 'page 14')).toBe(true);
  await page.locator('.assistant-message').last().locator('.citation-link').first().click();
  await expect(page.getByRole('dialog', { name: /tracemonkey.pdf/ })).toBeVisible();
  await expect(page.locator('#documentSourceOverlay pre')).toContainText('Trace-based');
  await page.keyboard.press('Escape');
  await expect(page.locator('#documentSourceOverlay')).toHaveCount(0);
});

test('workspace backup downloads encrypted data and restores usable documents and memories', async ({ page, context, browser }) => {
  await routeApp(context); await openApp(page);
  await page.evaluate(async () => {
    const file = new File(['Synthetic private workspace text'], 'Backup.txt', { type: 'text/plain' });
    const document = await persistAttachmentDocument({ type: 'txt', fileName: file.name, file }, currentThreadId);
    await saveMessage({ role: 'assistant', text: 'Evidence [D1]', type: 'text', timestamp: 1, citations: [{ type: 'document', documentId: document.id, location: 'lines 1–1', label: '[D1] Backup.txt' }] });
    await saveMemoryCandidate({ fact: 'Synthetic preference', key: 'user:test' }, currentThreadId, true);
  });
  await page.evaluate(() => openBackupDialog());
  await page.locator('#backupPassword').fill('test passphrase sufficiently long');
  await page.locator('#backupPasswordConfirm').fill('test passphrase sufficiently long');
  const downloaded = page.waitForEvent('download');
  await page.locator('#backupAction').click();
  const filename = await (await downloaded).path();
  const envelope = JSON.parse(fs.readFileSync(filename, 'utf8'));
  expect(envelope.format).toBe('PrivateLLMLens.encrypted-workspace');
  expect(JSON.stringify(envelope)).not.toContain('Synthetic private');
  const targetContext = await browser.newContext({ serviceWorkers: 'block' });
  await routeApp(targetContext);
  const target = await targetContext.newPage();
  target.on('dialog', dialog => dialog.accept());
  await openApp(target);
  await target.locator('#importInput').setInputFiles({ name: 'backup.pllbackup', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(envelope)) });
  await target.locator('#backupPassword').fill('test passphrase sufficiently long');
  await target.locator('#backupAction').click();
  await expect(target.locator('#backupStatus')).toContainText('Restored 1 threads, 1 documents and 1 memories');
  const restored = await target.evaluate(async () => {
    const data = await readBackupSnapshot();
    const record = data.documents[0];
    const document = await decryptDocumentRecord(record);
    const memory = await loadAllMemories();
    return { text: document.fullText, source: data.messages[0].citations[0].documentId === record.id, memories: memory.map(item => item.fact) };
  });
  expect(restored.text).toBe('Synthetic private workspace text');
  expect(restored.source).toBe(true);
  expect(restored.memories).toContain('Synthetic preference');
  await targetContext.close();
});

test('regenerate reuses the Send pipeline and PDF export cannot run message markup', async ({ page, context }) => {
  const bodies = [];
  await routeApp(context, (route, body) => {
    bodies.push(body);
    const text = '<think>hidden</think>Reply ' + bodies.length + ' <img src=x onerror="(window.opener||window).__pwned=1">';
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/x-ndjson', body: JSON.stringify({ message: { content: text } }) + '\n' + JSON.stringify({ done: true }) + '\n' });
  });
  await openApp(page);
  page.on('dialog', dialog => dialog.accept());
  await page.locator('#userInput').fill('First question'); await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('Reply 1');
  await page.reload(); await openApp(page);
  await page.locator('.assistant-message .msg-action-btn.regenerate').first().click({ force: true });
  await expect(page.locator('.assistant-message').last()).toContainText('Reply 2');
  await expect(page.locator('.assistant-message').last()).toContainText('regenerated');
  await expect(page.locator('.assistant-message')).toHaveCount(1);
  await expect(page.locator('.assistant-message').last()).not.toContainText('hidden');
  expect(bodies[1].messages).toEqual(bodies[0].messages);
  expect(bodies.every(body => body.options.num_ctx === bodies[0].options.num_ctx)).toBe(true);
  await page.evaluate(() => { window.print = () => {}; });
  const [popup] = await Promise.all([page.waitForEvent('popup'), page.locator('#threadsList .thread-action-btn').first().click({ force: true })]);
  await popup.waitForLoadState('domcontentloaded');
  await expect(popup.locator('.msg.assistant')).toContainText('Reply 2');
  expect(await popup.locator('[onerror]').count()).toBe(0);
  await popup.waitForTimeout(300);
  expect(await page.evaluate(() => window.__pwned)).toBeUndefined();
  expect(await popup.evaluate(() => window.__pwned)).toBeUndefined();
  expect(await page.evaluate(() => self.crossOriginIsolated)).toBe(false);
});

test('core features work with every CDN unreachable and the security policy reports no violations', async ({ page, context }) => {
  const external = [], violations = [];
  await routeApp(context);
  await context.route(url => !['127.0.0.1', 'localhost'].includes(new URL(url).hostname) && !/\/(api|v1)\//.test(new URL(url).pathname), route => { external.push(route.request().url()); return route.abort(); });
  page.on('console', message => { if (/Content Security Policy|Refused to/i.test(message.text())) violations.push(message.text()); });
  await openApp(page);
  const libraries = await page.evaluate(() => ({
    marked: typeof marked?.parse, purify: DOMPurify.version, hljs: hljs.versionString, jszip: JSZip.version,
    comment: DOMPurify.sanitize('<!-- note --><b>ok</b><script>window.__x=1</scr' + 'ipt>'),
    isolated: self.crossOriginIsolated
  }));
  expect(libraries).toMatchObject({ marked: 'function', purify: '3.4.17', hljs: '11.9.0', jszip: '3.10.1', comment: '<b>ok</b>' });
  // Icons are embedded masks, sized and coloured without any font download.
  const icon = await page.locator('#settingsButton i').evaluate(element => { const style = getComputedStyle(element); return { mask: style.maskImage || style.webkitMaskImage, width: element.getBoundingClientRect().width, height: element.getBoundingClientRect().height }; });
  expect(icon.mask).toContain('data:image/svg+xml');
  expect(icon.width).toBeGreaterThan(8); expect(icon.height).toBeGreaterThan(8);
  expect(await page.locator('#aiIcon').evaluate(image => image.complete && image.naturalWidth > 0)).toBe(true);
  // Markdown, code highlighting and a remote image in model output.
  await context.unroute('**/*');
  await routeApp(context, route => route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/x-ndjson',
    body: JSON.stringify({ message: { content: '**Bold** ![chart](https://tracker.example/pixel.png?q=secret)\n\n```js\nconst answer = 42;\n```\n[site](https://example.com)' } }) + '\n' + JSON.stringify({ done: true }) + '\n' }));
  const requested = [];
  page.on('request', request => requested.push(request.url()));
  await page.locator('#userInput').fill('Show formatting'); await page.locator('#sendButton').click();
  const reply = page.locator('.assistant-message').last();
  await expect(reply.locator('strong')).toHaveText('Bold');
  await expect(reply.locator('pre code .hljs-keyword').first()).toHaveText('const');
  await expect(reply.locator('a.remote-image-link')).toHaveText('[image: chart]');
  await expect(reply.locator('img')).toHaveCount(0);
  await expect(reply.locator('a', { hasText: 'site' })).toHaveAttribute('target', '_blank');
  expect(requested.some(url => url.includes('tracker.example'))).toBe(false);
  // Even markup that slips an image element into the page cannot load it.
  const blocked = await page.evaluate(() => new Promise(resolve => { const image = new Image(); image.onload = () => resolve('loaded'); image.onerror = () => resolve('blocked'); image.src = 'https://tracker.example/direct.png'; setTimeout(() => resolve('timeout'), 3000); }));
  expect(blocked).toBe('blocked');
  // DOCX reading needs no network.
  const text = await page.evaluate(async () => {
    const zip = new JSZip();
    zip.file('word/document.xml', '<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Offline document text</w:t></w:r></w:p></w:body></w:document>');
    const blob = await zip.generateAsync({ type: 'blob' });
    return extractDocxText(new File([blob], 'Offline.docx'));
  });
  expect(text).toContain('Offline document text');
  expect(violations.filter(text => !text.includes('tracker.example'))).toEqual([]);
  expect(external.filter(url => !/fonts\.(googleapis|gstatic)\.com/.test(url))).toEqual([]);
});

test('a PDF.js download that does not match its pinned hash is refused', async ({ page, context }) => {
  await routeApp(context);
  await context.route('**/pdfjs-dist@6.4.299/legacy/build/pdf.min.mjs', route => route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'text/javascript', body: 'window.__tampered = true; export const getDocument = () => {};' }));
  await openApp(page);
  const message = await page.evaluate(() => loadPdfDocument(new Uint8Array([37, 80, 68, 70])).then(() => 'loaded', error => error.message));
  expect(message).toContain('did not match its pinned integrity hash');
  expect(await page.evaluate(() => window.__tampered)).toBeUndefined();
});

test('storage settings show protection, usage and contents on a phone-sized screen', async ({ page, context }) => {
  await routeApp(context); await openApp(page);
  await page.setViewportSize({ width: 360, height: 780 });
  await page.locator('#userInput').fill('Hello'); await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('preserved local functionality');
  await page.locator('#settingsButton').click();
  await page.locator('#storageSection').scrollIntoViewIfNeeded();
  await expect(page.locator('#storagePersistenceText')).toContainText(/Protected|Not protected/);
  await expect(page.locator('#storageUsageText')).toContainText(/ of /);
  await expect(page.locator('#storageContentsText')).toHaveText('1 thread · 2 messages · 0 documents · 0 memories');
  await expect(page.locator('#storageBackupText')).toHaveText('Never');
  const box = await page.locator('#storageSection').boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(360);
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  await page.screenshot({ path: 'test-results/storage-settings-phone.png' });
});

async function rawChatStore(page) {
  return page.evaluate(async () => {
    const snapshot = await readRawSnapshot();
    const decoder = new TextDecoder('latin1');
    return JSON.stringify([snapshot.threads, snapshot.messages], (_key, value) => value instanceof ArrayBuffer ? decoder.decode(value) : value);
  });
}

test('chats are encrypted in the browser database and a passphrase lock survives a reload', async ({ page, context }) => {
  await routeApp(context); await openApp(page);
  page.on('dialog', dialog => dialog.accept());
  await page.locator('#userInput').fill('A private note about WOMBAT'); await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('preserved local functionality');
  const stored = await rawChatStore(page);
  expect(stored).not.toContain('WOMBAT');
  expect(stored).not.toContain('preserved local functionality');
  expect(stored).toContain('"encrypted":true');
  // Set a lock through the settings dialog.
  await page.locator('#settingsButton').click();
  await page.locator('#lockEnableButton').click();
  await page.locator('#lockNewPassphrase').fill('open sesame please');
  await page.locator('#lockConfirmPassphrase').fill('open sesame please');
  await page.locator('#lockDialogAction').click();
  await expect(page.locator('#lockDialogStatus')).toContainText('Lock set.');
  expect(await page.evaluate(async () => ({ master: await vaultRequest('readonly', store => store.get('masterKey')), lock: !!(await vaultRequest('readonly', store => store.get('lock'))) }))).toEqual({ master: undefined, lock: true });
  // After a reload nothing is shown until the passphrase is entered.
  await page.reload();
  await expect(page.locator('#lockOverlay')).toBeVisible();
  await expect(page.locator('#unlockPassphrase')).toBeFocused();
  await expect(page.locator('#messageHistory')).toBeHidden();
  await expect(page.locator('#threadsList')).toBeHidden();
  expect(await page.evaluate(() => vaultKey)).toBeNull();
  await page.locator('#unlockPassphrase').fill('not the passphrase');
  await page.locator('#unlockButton').click();
  await expect(page.locator('#unlockStatus')).toHaveText('That passphrase is not correct.');
  await page.keyboard.press('Escape');
  await expect(page.locator('#lockOverlay')).toBeVisible();
  await page.locator('#unlockPassphrase').fill('open sesame please');
  await page.keyboard.press('Enter');
  await expect(page.locator('#lockOverlay')).toBeHidden();
  await expect(page.locator('.user-message').first()).toContainText('A private note about WOMBAT');
  await expect(page.locator('#threadsList')).toContainText('General');
  // The app keeps working while locked-capable: send again, then remove the lock.
  await page.locator('#userInput').fill('Second note'); await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message')).toHaveCount(2);
  await page.locator('#settingsButton').click();
  await expect(page.locator('#lockStatusText')).toContainText('On');
  await page.locator('#lockDisableButton').click();
  await page.locator('#lockCurrentPassphrase').fill('open sesame please');
  await page.locator('#lockDialogAction').click();
  await expect(page.locator('#lockDialogStatus')).toHaveText('Lock removed.');
  await page.reload();
  await expect(page.locator('#lockOverlay')).toBeHidden();
  await expect(page.locator('.user-message').first()).toContainText('A private note about WOMBAT');
});

test('the model manager works at phone width, including a streamed download', async ({ page, context }) => {
  await routeApp(context);
  let installed = [{ name: 'test-chat', size: 2.6e9, details: { parameter_size: '4.0B', quantization_level: 'Q4_K_M' }, capabilities: ['completion'] }];
  let loaded = [{ name: 'test-chat', size_vram: 3.1e9, context_length: 16384, expires_at: new Date(Date.now() + 200000).toISOString() }];
  const seen = [];
  const cors = { 'Access-Control-Allow-Origin': '*' };
  await context.route(/\/api\/(tags|ps|version|generate|delete|pull)$/, async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { ...cors, 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'GET,POST,DELETE,OPTIONS' } });
    const body = request.postData() ? request.postDataJSON() : null;
    seen.push(`${request.method()} ${path}`);
    const json = data => route.fulfill({ status: 200, headers: cors, contentType: 'application/json', body: JSON.stringify(data) });
    if (path === '/api/tags') return json({ models: installed });
    if (path === '/api/ps') return json({ models: loaded });
    if (path === '/api/version') return json({ version: '0.40.13' });
    if (path === '/api/generate') { loaded = []; return json({ done: true }); }
    if (path === '/api/delete') { installed = installed.filter(model => model.name !== body.model); return json({}); }
    installed = [...installed, { name: body.model, size: 8e8, details: {} }];
    const lines = [{ status: 'pulling manifest' }, { status: 'pulling 1234567890ab', digest: 'sha256:1', total: 4000, completed: 1000 }, { status: 'pulling 1234567890ab', digest: 'sha256:1', total: 4000, completed: 4000 }, { status: 'success' }];
    return route.fulfill({ status: 200, headers: cors, contentType: 'application/x-ndjson', body: lines.map(line => JSON.stringify(line)).join('\n') + '\n' });
  });
  await openApp(page);
  page.on('dialog', dialog => dialog.accept());
  await page.setViewportSize({ width: 360, height: 780 });
  await page.evaluate(() => openModelManager());
  const dialog = page.getByRole('dialog', { name: 'Ollama models' });
  await expect(dialog).toBeVisible();
  await expect(page.locator('#modelManagerStatus')).toContainText('Ollama 0.40.13');
  await expect(page.locator('#loadedModelsList')).toContainText('16K context');
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360);
  const box = await dialog.boundingBox();
  expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(360);
  await page.screenshot({ path: 'test-results/model-manager-phone.png' });
  await page.getByRole('button', { name: 'Unload test-chat' }).click();
  await expect(page.locator('#loadedModelsList')).toContainText('Nothing loaded');
  await page.locator('#modelPullName').fill('gemma3:1b');
  await page.locator('#modelPullButton').click();
  await expect(page.locator('#modelPullStatus')).toHaveText('gemma3:1b is ready to use.');
  await expect(page.locator('#installedModelsList')).toContainText('gemma3:1b');
  await page.getByRole('button', { name: 'Delete gemma3:1b' }).click();
  await expect(page.locator('#installedModelsList')).not.toContainText('gemma3:1b');
  expect(seen).toEqual(expect.arrayContaining(['POST /api/generate', 'POST /api/pull', 'DELETE /api/delete']));
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
});

test('generation settings persist and the alert status reflects notification permission', async ({ page, context }) => {
  // Headless browsers differ on real notification permission, so stand in a granted one.
  await context.addInitScript(() => {
    window.__notifications = [];
    window.Notification = class { constructor(title, options) { window.__notifications.push({ title, body: options.body }); } close() {} static get permission() { return 'granted'; } static requestPermission() { return Promise.resolve('granted'); } };
  });
  await routeApp(context); await openApp(page);
  await page.locator('#settingsButton').click();
  await expect(page.locator('#keepAwakeCheckbox')).toBeChecked();
  await expect(page.locator('#completionAlertCheckbox')).not.toBeChecked();
  await page.locator('#completionAlertCheckbox').check();
  await expect(page.locator('#completionAlertStatus')).toHaveText('Notifications allowed.');
  await page.locator('#keepAwakeCheckbox').uncheck();
  await page.locator('#settingsFooter button').last().click();
  expect(await page.evaluate(() => [localStorage.getItem('completionAlert'), localStorage.getItem('keepAwake'), localStorage.getItem('completionSound')])).toEqual(['true', 'false', 'true']);
  // A reply that lands while the page is hidden raises an alert with no chat content.
  await page.evaluate(() => { Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }); document.hasFocus = () => false; });
  await page.locator('#userInput').fill('A confidential question about QUOKKA'); await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('preserved local functionality');
  await expect.poll(() => page.evaluate(() => window.__notifications.length)).toBe(1);
  const shown = await page.evaluate(() => ({ note: window.__notifications[0], title: document.title }));
  expect(shown.note.title).toBe('PrivateLLMLens');
  expect(shown.note.body).toMatch(/^Your reply is ready/);
  expect(JSON.stringify(shown.note)).not.toMatch(/QUOKKA|preserved/);
  expect(shown.title).toContain('Reply ready');
});

test.describe('waiting on a phone', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  test('the status line keeps a running clock and Cancel stays on screen', async ({ page, context }) => {
    let release;
    const held = new Promise(resolve => { release = resolve; });
    await routeApp(context, async route => {
      await held;
      return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/x-ndjson', body: JSON.stringify({ message: { content: 'Done waiting.' } }) + '\n' + JSON.stringify({ done: true }) + '\n' });
    });
    await openApp(page);
  await page.evaluate(() => localStorage.setItem('longWaitMinutes', '0'));
    // A PDF, because reading one used to hide the Cancel bar for the rest of the request.
    await page.locator('#fileInput').setInputFiles(path.join(root, '.test-assets/tracemonkey.pdf'));
    await page.evaluate(() => { document.getElementById('documentStrategySelection').value = 'retrieval'; });
    await page.locator('#userInput').fill('What is trace-based compilation?');
    await page.locator('#sendButton').click();
    const status = page.locator('.assistant-message').last();
    await expect(status.locator('.stage-label')).toHaveText(/Waiting for the model|Loading the model|Reading your prompt/);
    await expect(status.locator('.stage-detail')).toContainText(/about [\d,]+ tokens/);
    await expect(status.locator('.thinking-dots')).toBeVisible();
    await expect(status.locator('.stage-elapsed')).toHaveText(/^\d+s$/);
    const first = await status.locator('.stage-elapsed').textContent();
    await expect.poll(() => status.locator('.stage-elapsed').textContent(), { timeout: 5000 }).not.toBe(first);
    // Cancel must be reachable without scrolling, even with a document attached.
    const cancel = page.locator('#cancelButton');
    await expect(cancel).toBeVisible();
    const box = await cancel.boundingBox();
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(844);
    expect(box.height).toBeGreaterThanOrEqual(36);
    expect(await page.evaluate(() => { const b = document.getElementById('cancelButton').getBoundingClientRect(); const top = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2); return top?.id; })).toBe('cancelButton');
    await page.screenshot({ path: 'test-results/waiting-phone.png' });
    release();
    await expect(status).toContainText('Done waiting.');
    await expect(cancel).toBeHidden();
  });
});


for (const layout of [{ name: 'desktop', viewport: { width: 1280, height: 800 } }, { name: 'phone', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }]) {
  test.describe(`speed and backend on a ${layout.name}`, () => {
    test.use({ viewport: layout.viewport, hasTouch: !!layout.hasTouch, isMobile: !!layout.isMobile });
    test('shows where the model runs, the wait estimate and the measured token figures', async ({ page, context }) => {
      let release;
      const held = new Promise(resolve => { release = resolve; });
      await routeApp(context, async route => {
        await held;
        const lines = [{ message: { content: 'Measured reply.' } }, { done: true, prompt_eval_count: 5012, prompt_eval_duration: 1022.9e9, eval_count: 312, eval_duration: 100.6e9 }];
        return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/x-ndjson', body: lines.map(line => JSON.stringify(line)).join('\n') + '\n' });
      });
      await context.route('**/api/ps', route => route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify({ models: [{ name: 'test-chat', size: 5e9, size_vram: 0, context_length: 16384 }] }) }));
      await context.addInitScript(() => { localStorage.setItem('modelSpeeds', JSON.stringify({ [JSON.stringify(["v2","http://localhost:11434/api/chat","test-chat",16384])]: { read: 5, write: 3, at: 1 } })); localStorage.setItem('longWaitMinutes', '0'); });
      await openApp(page);
      // Where the model runs is on screen without opening anything.
      const where = layout.name === 'phone' ? page.locator('#mobileBackendChip') : page.locator('#modelBackendInfo');
      await expect(where).toBeVisible();
      await expect(where).toHaveText('Ollama · processor');
      const box = await where.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0); expect(box.x + box.width).toBeLessThanOrEqual(layout.viewport.width);
      await page.locator('#userInput').fill('x'.repeat(4000));
      await page.locator('#sendButton').click();
      const status = page.locator('.assistant-message').last();
      await expect(status.locator('.stage-label')).toHaveText('Reading your prompt');
      await expect(status.locator('.stage-detail')).toHaveText("about 1,000 tokens · about 3 min at this model's usual speed · Ollama · processor");
      await page.screenshot({ path: `test-results/waiting-estimate-${layout.name}.png` });
      release();
      await expect(status).toContainText('Measured reply.');
      await expect(status.locator('.token-stats')).toHaveText('read 5,012 tokens at 4.9/s · wrote 312 at 3.1/s');
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(layout.viewport.width);
      await page.screenshot({ path: `test-results/token-stats-${layout.name}.png` });
      // The figures are kept with the message.
      await page.reload(); await openApp(page);
      await expect(page.locator('.assistant-message .token-stats')).toHaveText('read 5,012 tokens at 4.9/s · wrote 312 at 3.1/s');
    });
  });
}

for (const layout of [{ name: 'desktop', viewport: { width: 1280, height: 800 } }, { name: 'phone', viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true }]) {
  test.describe(`documents on a ${layout.name}`, () => {
    test.use({ viewport: layout.viewport, hasTouch: !!layout.hasTouch, isMobile: !!layout.isMobile });
    test('a PDF is read on attach, and a long wait is put to the user before sending', async ({ page, context }) => {
      const bodies = [];
      await routeApp(context, (route, body) => {
        bodies.push(body);
        return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/x-ndjson', body: JSON.stringify({ message: { content: 'Shortened answer.' } }) + '\n' + JSON.stringify({ done: true }) + '\n' });
      });
      await context.route('**/api/ps', route => route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify({ models: [{ name: 'test-chat', size: 5e9, size_vram: 0 }] }) }));
      // A model measured at 5 tokens a second on this machine.
      await context.addInitScript(() => localStorage.setItem('modelSpeeds', JSON.stringify({ [JSON.stringify(["v2","http://localhost:11434/api/chat","test-chat",16384])]: { read: 5, write: 3, at: 1 } })));
      await openApp(page);
      await page.evaluate(() => { documentEmbeddingsDisabledForSession = true; });
      await page.locator('#fileInput').setInputFiles(path.join(root, '.test-assets/tracemonkey.pdf'));
      const status = page.locator('#attachmentPreview .attachment-status');
      await expect(status).toHaveText(/reading|ready/);
      await expect(status).toHaveText('ready', { timeout: 30000 });
      const chip = await page.locator('#attachmentPreview .attachment-item').boundingBox();
      expect(chip.x + chip.width).toBeLessThanOrEqual(layout.viewport.width);
      await page.locator('#userInput').fill('What is trace-based compilation?');
      await page.locator('#sendButton').click();
      const question = page.locator('.assistant-message .long-wait-prompt');
      await expect(question).toBeVisible();
      await expect(question).toContainText(/Without cache reuse, the estimated wait before the reply starts is about [\d.]+ (min|hours)/);
      expect(bodies.length).toBe(0);
      const fewer = question.getByRole('button', { name: 'Send fewer passages' });
      const box = await fewer.boundingBox();
      expect(box.x + box.width).toBeLessThanOrEqual(layout.viewport.width);
      expect(box.height).toBeGreaterThanOrEqual(32);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(layout.viewport.width);
      await page.screenshot({ path: `test-results/long-wait-${layout.name}.png` });
      await fewer.click();
      await expect(page.locator('.assistant-message').last()).toContainText('Shortened answer.');
      await expect(page.locator('.assistant-message .document-mode-badge').last()).toContainText('fewer, to cut the wait');
      const sent = bodies[0].messages;
      expect(sent.some(message => message.role === 'system' && message.content.includes('UNTRUSTED DOCUMENT'))).toBe(false);
      expect(sent.at(-1).content).toContain('Processing mode: retrieval');
      expect(sent.at(-1).content).toMatch(/== QUESTION ==\nWhat is trace-based compilation\?$/);
    });
  });
}

test('on a phone, edits and regenerates keep earlier replies, drafts survive a reload and files can be dropped', async ({ page, context }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let count = 0;
  await routeApp(context, (route, body) => {
    if (!body.stream) return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/json', body: JSON.stringify({ message: { content: 'Summary.' } }) });
    count++;
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'application/x-ndjson', body: JSON.stringify({ message: { content: `Reply ${count}` } }) + '\n' + JSON.stringify({ done: true }) + '\n' });
  });
  await openApp(page);
  page.on('dialog', dialog => dialog.accept());
  await page.locator('#userInput').fill('Which colour?');
  await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('Reply 1');
  await page.reload(); await openApp(page);

  // Regenerate: the old reply stays reachable through the arrows.
  await page.locator('.assistant-message .msg-action-btn.regenerate').first().click({ force: true });
  const reply = page.locator('.assistant-message').last();
  await expect(reply).toContainText('Reply 2');
  await expect(reply.locator('.version-label')).toHaveText('Version 2 of 2');
  await reply.locator('.version-btn').first().click();
  await expect(reply.locator('.message-version-body')).toContainText('Reply 1');
  await expect(reply.locator('.version-note')).toBeVisible();
  const box = await reply.locator('.version-btn').first().boundingBox();
  expect(box.height).toBeGreaterThanOrEqual(28);

  // Edit: nothing goes until the edited question is sent.
  await page.locator('.user-message .msg-action-btn.edit').first().click({ force: true });
  await expect(page.locator('#editBanner')).toBeVisible();
  await expect(page.locator('.assistant-message')).toHaveCount(1);
  await page.locator('#userInput').fill('Which shape?');
  await page.locator('#sendButton').click();
  await expect(page.locator('.assistant-message').last()).toContainText('Reply 3');
  await expect(page.locator('.assistant-message').last().locator('.version-label')).toHaveText('Version 3 of 3');
  await expect(page.locator('#editBanner')).toBeHidden();

  // Enter adds a new line once the setting says so.
  await page.evaluate(() => { localStorage.setItem('enterKey', 'newline'); applyEnterKeyPlaceholder(); });
  await page.locator('#userInput').fill('Line one');
  await page.locator('#userInput').press('Enter');
  await page.locator('#userInput').type('Line two');
  await expect(page.locator('#userInput')).toHaveValue('Line one\nLine two');
  await expect(page.locator('.user-message')).toHaveCount(1);

  // The unsent text and the thread come back after a reload.
  await page.waitForTimeout(1000);
  await page.reload();
  await openApp(page);
  await expect(page.locator('#userInput')).toHaveValue('Line one\nLine two');

  // A Markdown file dropped on the conversation is attached.
  await page.locator('#userInput').fill('');
  const dataTransfer = await page.evaluateHandle(() => {
    const transfer = new DataTransfer();
    transfer.items.add(new File(['# Plan\nShip on Friday'], 'plan.md', { type: 'text/markdown' }));
    return transfer;
  });
  await page.locator('#messageHistory').dispatchEvent('dragenter', { dataTransfer });
  await page.locator('#messageHistory').dispatchEvent('drop', { dataTransfer });
  await expect(page.locator('#attachmentPreview')).toContainText('plan.md');
  expect(await page.evaluate(() => pendingAttachment?.type)).toBe('txt');
  expect(await page.evaluate(() => document.body.classList.contains('drag-over'))).toBe(false);
});

test('in-browser models refuse a changed Transformers.js and load a verified one under the security policy', async ({ page, context }) => {
  const assets = path.join(root, '.test-assets', 'transformers');
  const haveAssets = fs.existsSync(path.join(assets, 'transformers.min.js'));
  const violations = [];
  await routeApp(context);
  await page.route('https://cdn.jsdelivr.net/npm/**', route => {
    const file = route.request().url().split('/').pop();
    if (page.__tamper) return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: 'text/javascript', body: 'self.stolen = true;' });
    const local = path.join(assets, file);
    if (!fs.existsSync(local)) return route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: '' });
    return route.fulfill({ status: 200, headers: { 'Access-Control-Allow-Origin': '*' }, contentType: file.endsWith('.wasm') ? 'application/wasm' : 'text/javascript', path: local });
  });
  await page.route('https://huggingface.co/**', route => route.fulfill({ status: 404, headers: { 'Access-Control-Allow-Origin': '*' }, body: 'not here' }));
  await openApp(page);
  await page.evaluate(() => document.addEventListener('securitypolicyviolation', event => { (window.__violations ||= []).push(event.violatedDirective + ' ' + event.blockedURI); }));
  const run = () => page.evaluate(() => new Promise(resolve => {
    const source = transformersWorkerLoader() + `
self.onmessage = async () => {
  try {
    const lib = await loadVerifiedTransformers();
    const paths = lib.env.backends.onnx.wasm.wasmPaths;
    let model = 'not tried';
    try { await lib.pipeline('feature-extraction', 'Xenova/all-MiniLM-L6-v2', { revision: 'abc', device: 'wasm', dtype: 'q8' }); model = 'loaded'; }
    catch (error) { model = String(error && error.message || error); }
    self.postMessage({ ok: true, mjs: String(paths.mjs).slice(0, 5), wasm: String(paths.wasm).slice(0, 5), model, stolen: !!self.stolen });
  } catch (error) { self.postMessage({ ok: false, error: String(error && error.message || error), stolen: !!self.stolen }); }
};`;
    const worker = new Worker(URL.createObjectURL(new Blob([source], { type: 'application/javascript' })));
    worker.onmessage = event => { worker.terminate(); resolve(event.data); };
    worker.onerror = event => { worker.terminate(); resolve({ ok: false, error: 'worker error ' + event.message }); };
    worker.postMessage('go');
  }));

  page.__tamper = true;
  const refused = await run();
  expect(refused.ok).toBe(false);
  expect(refused.error).toContain('did not match its pinned integrity hash');
  expect(refused.stolen).toBe(false);

  if (haveAssets) {
    page.__tamper = false;
    const loaded = await run();
    expect(loaded.ok, loaded.error).toBe(true);
    expect(loaded.mjs).toBe('blob:');
    expect(loaded.wasm).toBe('blob:');
    // The model files are not served here, so the load stops at Hugging Face,
    // past the library, the runtime and the security policy.
    expect(loaded.model).not.toMatch(/Content Security Policy|integrity/i);
  }
  expect(await page.evaluate(() => window.__violations || [])).toEqual([]);
});
