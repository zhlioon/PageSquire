// 0.4.1 独立端到端验收。所有外部依赖在本进程内模拟，使用一次性 Edge 配置。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { chromium } from 'playwright-core';

const root = path.resolve(import.meta.dirname, '../..');
const scratch = path.join(root, '.scratch');
const dist = path.resolve(root, process.env.PS_DIST ?? 'dist-migration'); // 与 lib.mjs / 构建默认同口径
const smoke = process.argv.includes('--smoke');
const expectedVersion = process.env.PS_EXPECT_VERSION ?? (smoke ? '0.4.0' : '0.4.4');
const results = [];
const requests = [];
const vault = new Map();
const vaultWrites = [];
const quotes = [
  '缓存默认保留 24 小时，超过期限后重新拉取数据。',
  '出现失败时会自动重试两次，然后交给人工确认。',
  '逐条记录每次操作，可以让后续审核获得确切依据。'
];
const longTag = '研发流程'.repeat(13);
const generatedTags = ['研究', '主题/设计', longTag, '双"引号', '反\\斜杠'];
const baseUrl = new URL('http://127.0.0.1');
const key = 'independent-qa-local-only';
const T = (locator, id) => locator.getByTestId(id);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, description, timeout = 6500) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const value = await predicate();
    if (value) return value;
    await delay(60);
  }
  throw new Error('等待超时：' + description);
}

async function check(name, action) {
  try {
    const detail = await action();
    results.push({ name, pass: true, detail });
    console.log('PASS ' + name + (detail === undefined ? '' : ' ' + JSON.stringify(detail)));
    return true;
  } catch (error) {
    results.push({ name, pass: false, error: String(error.stack ?? error) });
    console.error('FAIL ' + name + '\n' + String(error.stack ?? error));
    return false;
  }
}

function streamResponse(res, content, tool) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  function event(delta, finish_reason = null) {
    res.write('data: ' + JSON.stringify({ choices: [{ delta, finish_reason }] }) + '\n\n');
  }
  if (tool) {
    event({ tool_calls: [{ index: 0, id: 'qa-note-tool', type: 'function', function: tool }] });
  } else {
    event({ content });
  }
  event({}, tool ? 'tool_calls' : 'stop');
  res.end('data: [DONE]\n\n');
}

const server = http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, baseUrl);
  const reply = (status, text = '') => {
    res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end(text);
  };
  if (pathname.startsWith('/vault/')) {
    const file = decodeURIComponent(pathname.slice('/vault/'.length));
    if (req.headers.authorization !== 'Bearer ' + key) return reply(401);
    if (req.method === 'PUT') {
      if (req.headers['if-none-match'] === '*' && vault.has(file)) return reply(412);
      let body = '';
      req.setEncoding('utf8');
      for await (const data of req) body += data;
      vault.set(file, body);
      vaultWrites.push({ file, body });
      return reply(204);
    }
    if (req.method === 'GET' || req.method === 'HEAD') {
      return reply(vault.has(file) ? 200 : 404, vault.get(file));
    }
    return reply(405);
  }
  if (pathname.endsWith('/chat/completions')) {
    if (req.headers.authorization !== 'Bearer ' + key) return reply(401);
    let raw = '';
    req.setEncoding('utf8');
    for await (const data of req) raw += data;
    const body = JSON.parse(raw);
    const user = body.messages.findLast(message => message.role === 'user')?.content ?? '';
    requests.push({ body, user });
    if (body.messages.at(-1)?.role === 'tool') {
      return streamResponse(res, '已生成验收笔记。');
    }
    if (user.includes('Q-BASE')) return streamResponse(res, quotes.join('\n\n'));
    if (user.includes('Q-NETWORK-FAIL')) return reply(400, 'Independent QA forced model error');
    if (user.includes('N-FIRST') || user.includes('N-SECOND')) {
      const first = user.includes('N-FIRST');
      return streamResponse(res, '', {
        name: 'present_note_draft',
        arguments: JSON.stringify({
          title: first ? '有标签笔记' : '无标签笔记',
          body: first ? '有标签笔记独有的验收正文。' : '无标签笔记独有的验收正文。',
          tags: first ? [' #研究 ', ...generatedTags] : []
        })
      });
    }
    return streamResponse(res, '已完成这次验收追问。');
  }
  if (pathname.startsWith('/qa/')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    return res.end('<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>独立验收</title><main><h1>独立端到端验收</h1><p>本地隔离的验收页面正文。</p></main></html>');
  }
  return reply(pathname === '/' ? 200 : 404, 'Independent QA');
});

let context;
let control;
let evidence;
let profile;
const read = key => control.evaluate(async key => (await chrome.storage.local.get(key))[key], key);
const set = values => control.evaluate(values => chrome.storage.local.set(values), values);

async function openPanel(tab) {
  const panel = T(tab, 'ps-panel');
  const ball = T(tab, 'ps-ball');
  await panel.or(ball).first().waitFor();
  if (await panel.isVisible()) return;
  await ball.click();
  await panel.waitFor();
}

async function openPage(name) {
  const tab = await context.newPage();
  await tab.goto(new URL('/qa/' + name, baseUrl).href);
  await openPanel(tab);
  return tab;
}

async function send(tab, text) {
  const before = requests.length;
  if (text !== undefined) await T(tab, 'ps-composer').fill(text);
  await T(tab, 'btn-send').click();
  await waitFor(() => requests.length > before, '模型收到聊天请求');
  await T(tab, 'btn-send').waitFor({ timeout: 12000 });
  return requests.slice(before);
}

async function selectQuote(tab, text) {
  const paragraph = T(tab, 'quote-source').locator('p').filter({ hasText: text });
  await paragraph.scrollIntoViewIfNeeded();
  const { start, end } = await paragraph.evaluate((element, text) => {
    const node = [...element.childNodes].find(node => node.nodeType === Node.TEXT_NODE && node.data.includes(text));
    if (!node) throw new Error('验收原文未渲染为单个文本节点');
    const startIndex = node.data.indexOf(text);
    const range = document.createRange();
    range.setStart(node, startIndex);
    range.setEnd(node, startIndex + text.length);
    const rects = [...range.getClientRects()].filter(rect => rect.width > 0);
    const first = rects[0];
    const last = rects.at(-1);
    return {
      start: { x: first.left + 0.4, y: first.top + first.height / 2 },
      end: { x: last.right - 0.4, y: last.top + last.height / 2 }
    };
  }, text);
  await tab.mouse.move(start.x, start.y);
  await tab.mouse.down();
  await tab.mouse.move(end.x, end.y, { steps: 8 });
  await tab.mouse.up();
  const quoteAction = T(tab, 'btn-quote-followup');
  await quoteAction.waitFor();
  return quoteAction;
}

function cardTitle(tab, title) {
  return T(tab, 'note-card').filter({ has: tab.locator('.note-card-title').getByText(title, { exact: true }) });
}

function previewTags(card) {
  return T(card, 'note-meta-tags').locator('.tag').allTextContents();
}

function frontmatterTags(body) {
  const match = body.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  assert.ok(match, '写入文件缺失 Frontmatter');
  const lines = match[1].split(/\r?\n/);
  const header = lines.findIndex(line => line === 'tags:');
  if (header === -1) return [];
  const tags = [];
  for (const line of lines.slice(header + 1)) {
    const value = /^  - (.+)$/.exec(line);
    if (!value) break;
    // 产品序列化会输出可无损读回的双引号标量，本夹具含双引号及反斜杠。
    tags.push(JSON.parse(value[1]));
  }
  return tags;
}

async function saveCard(card) {
  const before = vaultWrites.length;
  await T(card, 'note-save').click();
  await waitFor(() => vaultWrites.length > before, '模拟笔记库收到写入');
  await waitFor(() => T(card, 'note-save').isDisabled(), '卡片标为已存入');
  assert.equal(vaultWrites.length, before + 1, '一次点击只写一篇笔记');
  const saved = vaultWrites.at(-1);
  const all = await fetch(new URL('/vault/' + saved.file.split('/').map(encodeURIComponent).join('/'), baseUrl), {
    headers: { Authorization: 'Bearer ' + key }
  });
  assert.equal(all.status, 200);
  assert.equal(await all.text(), saved.body, '从同一路径读回后内容一致');
  return saved;
}

async function verifyQuotes(tab) {
  const composer = T(tab, 'ps-composer');
  const composerQuotes = T(tab, 'composer-quotes');
  const summary = T(composerQuotes, 'quote-summary');
  const popover = T(tab, 'quote-popover');
  const rows = T(popover, 'composer-quote-row');
  const rowFor = text => rows.filter({ hasText: text.slice(0, 7) });
  const shared = 'Q-QUOTED 两段结论如何一起理解？';
  const firstQuestion = '缓存的期限能按资源类型配置吗？';
  const thirdQuestion = '审核需要包括操作人的记录吗？';

  await check('QK 浮动引用按钮的焦点可以连续 Tab 到其他控件', async () => {
    const focused = () => tab.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__').shadowRoot;
      const node = root.activeElement;
      if (!node) return null;
      return node.getAttribute('data-testid') || node.getAttribute('aria-label') || node.getAttribute('title') || node.tagName;
    });
    const action = await selectQuote(tab, quotes[0]);
    await action.focus();
    assert.equal(await focused(), 'btn-quote-followup');
    await tab.keyboard.press('Tab');
    await action.waitFor({ state: 'hidden' });
    const next = await focused();
    assert.ok(next && next !== 'btn-quote-followup', '第一次 Tab 应到达下一控件');
    await tab.keyboard.press('Tab');
    const later = await focused();
    assert.ok(later && later !== next && later !== 'btn-quote-followup', '第二次 Tab 不应回到旧选区按钮');
    assert.equal(await action.count(), 0);
    return { next, later };
  });

  const attached = await check('Q1 真实鼠标划选 → 原文旁弹出追问浮层，底部显示引用标识并保留已输入草稿', async () => {
    await composer.fill(shared);
    const count = requests.length;
    const action = await selectQuote(tab, quotes[0]);
    await tab.screenshot({ path: path.join(evidence, 'quote-selection-action.png') });
    await action.click();
    const editor = T(tab, 'quote-editor');
    await editor.waitFor();
    await T(editor, 'quote-question').fill(firstQuestion);
    await editor.getByRole('button', { name: '完成' }).click();
    await editor.waitFor({ state: 'hidden' });
    await summary.waitFor();
    assert.equal((await summary.textContent()).trim(), '1 处引用');
    assert.equal(await composer.inputValue(), shared);
    assert.equal(requests.length, count, '加入引用不读取模型');
    const bounds = await composerQuotes.boundingBox();
    const input = await composer.boundingBox();
    assert.ok(bounds.y + bounds.height <= input.y + 1, '引用标识应处于输入框上方');
    return { draftPreserved: true, position: 'above-composer' };
  });
  if (!attached) return;

  const allAdded = await check('Q2 连续引用三段，底部收成一个标识，浮层查看全部、编辑与移除', async () => {
    await (await selectQuote(tab, quotes[1])).click();
    const editor = T(tab, 'quote-editor');
    await editor.waitFor();
    await editor.getByRole('button', { name: '完成' }).click();
    await editor.waitFor({ state: 'hidden' });

    await (await selectQuote(tab, quotes[2])).click();
    await editor.waitFor();
    await T(editor, 'quote-question').fill(thirdQuestion);
    await editor.getByRole('button', { name: '完成' }).click();
    await editor.waitFor({ state: 'hidden' });

    assert.equal((await summary.textContent()).trim(), '3 处引用');
    await summary.focus();
    await popover.waitFor();
    assert.equal(await rows.count(), 3);
    assert.deepEqual(await popover.locator('blockquote').allTextContents(), quotes);
    await T(rowFor(quotes[1]), 'btn-quote-remove').press('Enter');
    await waitFor(async () => (await rows.count()) === 2, '第二段引用已移除');
    assert.equal(await rowFor(quotes[1]).count(), 0);
    assert.equal((await summary.textContent()).trim(), '2 处引用');
    await tab.keyboard.press('Escape');
    await popover.waitFor({ state: 'hidden' });
    assert.equal(await composer.inputValue(), shared);
    return { selected: 3, remaining: 2, keyboardOperable: true };
  });
  if (!allAdded) return;

  await check('Q3 390px 窗口正常展示，并在刷新后恢复逐段问题和草稿', async () => {
    await tab.setViewportSize({ width: 390, height: 844 });
    const panel = T(tab, 'ps-panel');
    await waitFor(async () => {
      const bounds = await panel.boundingBox();
      return bounds && bounds.x >= 0 && bounds.x + bounds.width <= 391;
    }, '视口调整后的浮窗边界未收进 390px', 1700);
    assert.ok(await panel.evaluate(node => node.scrollWidth - node.clientWidth <= 1));
    await summary.hover();
    await popover.waitFor();
    const pBox = await panel.boundingBox();
    const popBox = await popover.boundingBox();
    assert.ok(popBox.x >= pBox.x - 1 && popBox.x + popBox.width <= pBox.x + pBox.width + 1, '390px 窗口下浮层不应超出面板');
    await tab.screenshot({ path: path.join(evidence, 'narrow-quote-composer.png') });
    await delay(400);
    await tab.reload();
    await openPanel(tab);
    await summary.waitFor();
    assert.equal((await summary.textContent()).trim(), '2 处引用');
    assert.equal(await composer.inputValue(), shared);
    await summary.hover();
    await popover.waitFor();
    assert.equal(await rows.count(), 2);
    assert.ok(await rowFor(quotes[0]).getByText(firstQuestion, { exact: true }).isVisible());
    assert.ok(await rowFor(quotes[2]).getByText(thirdQuestion, { exact: true }).isVisible());
    return { viewport: 390, draftRestored: true };
  });

  const sent = await check('Q4 一次发送保留总问题和逐段对应关系，已发送气泡单行摘要悬浮查看', async () => {
    const captured = await send(tab);
    assert.equal(captured.length, 1);
    const user = captured[0].user;
    assert.ok(user.includes(shared), '通用问题未送达模型');
    const first = user.indexOf(quotes[0]);
    const firstAsk = user.indexOf(firstQuestion);
    const third = user.indexOf(quotes[2]);
    const thirdAsk = user.indexOf(thirdQuestion);
    assert.ok(first >= 0 && firstAsk > first && third > firstAsk && thirdAsk > third, '两段问题与原文未按序对应');
    assert.ok(!user.includes(quotes[1]), '已移除段落仍包含在本轮用户消息中');
    const history = T(tab, 'sent-quotes');
    await history.waitFor();
    const bubble = history.locator('..');
    const beforeH = (await bubble.boundingBox()).height;
    const sumBtn = T(history, 'quote-summary');
    assert.ok((await sumBtn.textContent()).includes('引用 2 处 ·'));
    await sumBtn.hover();
    await popover.waitFor();
    const afterH = (await bubble.boundingBox()).height;
    assert.ok(Math.abs(afterH - beforeH) <= 1, '悬浮查看引用详情不应撑高已发送气泡');
    assert.ok(await popover.getByText(quotes[0], { exact: true }).isVisible());
    assert.ok(await popover.getByText(quotes[2], { exact: true }).isVisible());
    assert.ok(await popover.getByText(firstQuestion, { exact: true }).isVisible());
    assert.equal(await composerQuotes.count(), 0);
    await tab.keyboard.press('Escape');
    await popover.waitFor({ state: 'hidden' });
    return { outgoingRequests: 1, historicalQuotes: 2 };
  });
  if (!sent) return;

  await check('Q5 单段具体问题可在总输入为空时发送，气泡正文直接展示问题并保留重试上下文', async () => {
    await (await selectQuote(tab, quotes[0])).click();
    const editor = T(tab, 'quote-editor');
    await editor.waitFor();
    await T(editor, 'quote-question').fill('Q-NETWORK-FAIL 这段摘录能重试吗？');
    await editor.getByRole('button', { name: '完成' }).click();
    await editor.waitFor({ state: 'hidden' });
    assert.equal(await composer.inputValue(), '');
    const captured = await send(tab);
    assert.ok(captured[0].user.includes(quotes[0]));
    await T(tab, 'answer-error').waitFor();
    const latestBubble = tab.locator('.question-wrap .question').last();
    assert.ok((await latestBubble.locator('.question-body').textContent()).includes('Q-NETWORK-FAIL 这段摘录能重试吗？'));
    const sid = await read('ps.activeSessionId');
    const session = await read('ps.s.' + sid);
    const latestUser = session.messages.findLast(message => message.role === 'user');
    assert.equal(latestUser.quotes?.[0]?.text, quotes[0]);
    assert.equal(latestUser.quotes?.[0]?.question, 'Q-NETWORK-FAIL 这段摘录能重试吗？');
    return { errorVisible: true, retryContextPersisted: true };
  });
}

async function verifyNotes(tab) {
  const first = cardTitle(tab, '有标签笔记');
  const second = cardTitle(tab, '无标签笔记');
  const generated = await check('N1 模拟模型生成标签，预览与编辑表单逐项一致', async () => {
    await send(tab, 'N-FIRST 请生成带标签的验收笔记');
    await first.waitFor();
    assert.deepEqual(await previewTags(first), generatedTags);
    await T(first, 'note-edit').click();
    const edit = T(T(tab, 'note-edit-form'), 'note-edit-tags');
    assert.equal(await edit.inputValue(), generatedTags.join(', '));
    await T(T(tab, 'note-edit-form'), 'note-edit-cancel').click();
    await first.waitFor();
    return { count: generatedTags.length, longTagLength: longTag.length };
  });
  if (!generated) return;

  const saved = await check('N2 同会话两张卡片只写点击项，长标签及 YAML 特殊字符不变', async () => {
    await send(tab, 'N-SECOND 请另生成一张明确无标签的验收笔记');
    await second.waitFor();
    assert.deepEqual(await previewTags(second), []);
    const firstTags = await previewTags(first);
    const written = await saveCard(first);
    assert.ok(written.file.endsWith('有标签笔记.md'));
    assert.ok(written.body.includes('有标签笔记独有的验收正文。'));
    assert.ok(!written.body.includes('无标签笔记独有的验收正文。'));
    assert.deepEqual(frontmatterTags(written.body), firstTags);
    assert.equal(await T(second, 'note-save').isEnabled(), true);
    return { path: written.file, tags: firstTags };
  });
  if (!saved) return;

  await check('N3 手动清空已存卡片的标签，下次实际写入不补回且保留旧文件', async () => {
    const original = vaultWrites.at(-1);
    await T(first, 'note-edit').click();
    const editor = T(tab, 'note-edit-form');
    await T(editor, 'note-edit-tags').fill('');
    await T(editor, 'note-edit-save').click();
    await first.waitFor();
    assert.deepEqual(await previewTags(first), []);
    const cleared = await saveCard(first);
    assert.notEqual(cleared.file, original.file);
    assert.deepEqual(frontmatterTags(cleared.body), []);
    assert.deepEqual(frontmatterTags(vault.get(original.file)), generatedTags);
    return { newPath: cleared.file, originalPreserved: true };
  });

  await check('N4 旧卡片缺消息 ID，重新加载后准确保存自身标签', async () => {
    const sid = await read('ps.activeSessionId');
    const session = await read('ps.s.' + sid);
    const now = Date.now();
    session.messages.push({
      role: 'assistant', content: '', ts: now - 10,
      note: { title: '旧无ID卡片', body: '准确检查这张旧卡片的正文。', tags: ['旧卡片标签'], status: 'draft' }
    }, {
      role: 'assistant', mid: 'qa-newer-decoy', content: '', ts: now,
      note: { title: '默认候选卡片', body: '放错文件时将出现此正文。', tags: ['别的标签'], status: 'draft', editedAt: now }
    });
    await set({ ['ps.s.' + sid]: session });
    await tab.reload();
    await openPanel(tab);
    const legacy = cardTitle(tab, '旧无ID卡片');
    const decoy = cardTitle(tab, '默认候选卡片');
    await legacy.waitFor();
    assert.deepEqual(await previewTags(legacy), ['旧卡片标签']);
    const saved = await saveCard(legacy);
    assert.ok(saved.file.endsWith('旧无ID卡片.md'));
    assert.deepEqual(frontmatterTags(saved.body), ['旧卡片标签']);
    assert.ok(saved.body.includes('准确检查这张旧卡片的正文。'));
    assert.equal(await T(decoy, 'note-save').isEnabled(), true);
    const restored = await read('ps.s.' + sid);
    assert.ok(restored.messages.find(message => message.note?.title === '旧无ID卡片')?.mid);
    return { savedOldCard: true, migratedId: true };
  });
}

async function run() {
  const located = path.relative(root, dist);
  assert.ok(located.startsWith('dist-') || located.startsWith('.scratch' + path.sep), '构建目录须为项目专用目录');
  const buildHashes = Object.fromEntries(await Promise.all(['manifest.json', 'content.js', 'background.js'].map(async file => [
    file, createHash('sha256').update(await fs.readFile(path.join(dist, file))).digest('hex')
  ])));
  console.log('BUILD ' + JSON.stringify({ output: located, sha256: buildHashes }));
  await fs.mkdir(scratch, { recursive: true });
  evidence = await fs.mkdtemp(path.join(scratch, 'qa041-evidence-'));
  await fs.writeFile(path.join(evidence, 'build-hashes.json'), JSON.stringify(buildHashes, null, 2));
  profile = await fs.mkdtemp(path.join(scratch, 'qa041-profile-'));
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  baseUrl.port = String(server.address().port);
  context = await chromium.launchPersistentContext(profile, {
    channel: 'msedge',
    headless: true,
    timeout: 20000,
    viewport: { width: 1280, height: 900 },
    ignoreDefaultArgs: ['--disable-extensions'],
    args: ['--disable-extensions-except=' + dist, '--load-extension=' + dist, '--no-first-run', '--no-default-browser-check']
  });
  const worker = context.serviceWorkers().find(worker => worker.url().endsWith('/background.js'))
    ?? await context.waitForEvent('serviceworker');
  control = await context.newPage();
  await control.goto('chrome-extension://' + new URL(worker.url()).host + '/options.html');
  await set({
    'ps.settings': { autoExpand: false, sessionPerTab: true, restPort: Number(baseUrl.port), restApiKey: key, noteDir: 'QA-041/', taskNotifications: false },
    'ps.modelProfiles.local': [{
      id: 'qa041', name: '独立验收模型', provider: '自定义', protocol: 'chat-completions',
      baseUrl: new URL('/v1', baseUrl).href, apiKey: key, model: 'qa041'
    }],
    'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: 'qa041' },
    'ps.ui': { floatingVisible: false }
  });
  const versionOk = await check('V1 Edge 实际加载的清单版本', async () => {
    const version = await control.evaluate(() => chrome.runtime.getManifest().version);
    assert.equal(version, expectedVersion);
    return { version, browser: context.browser()?.version() };
  });
  if (!versionOk) return;

  const quoteTab = await openPage('quote');
  const base = await check('Q0 普通无引用消息仍经模型并渲染 Markdown 回答', async () => {
    const captured = await send(quoteTab, 'Q-BASE 给出三段没有引号的内容');
    assert.equal(captured.length, 1);
    assert.equal(captured[0].user.split('\n')[0], 'Q-BASE 给出三段没有引号的内容');
    assert.ok(!captured[0].user.includes('【选段'), '无引用消息不应出现选段内容');
    for (const quote of quotes) await quoteTab.getByText(quote, { exact: true }).waitFor();
    return { renderedParagraphs: quotes.length };
  });
  if (base && !smoke) await verifyQuotes(quoteTab);
  const noteTab = await openPage('note');
  if (!smoke) {
    await verifyNotes(noteTab);
    return;
  }
  await check('预检 浏览器生成笔记并写入独立库', async () => {
    await send(noteTab, 'N-SECOND 生成一张无标签验收笔记');
    const second = cardTitle(noteTab, '无标签笔记');
    await second.waitFor();
    assert.deepEqual(frontmatterTags((await saveCard(second)).body), []);
  });
}

try {
  await run();
} catch (error) {
  results.push({ name: '基础环境或流程', pass: false, error: String(error.stack ?? error) });
  console.error(error);
} finally {
  await context?.close();
  if (server.listening) await new Promise(resolve => server.close(resolve));
  if (profile) {
    const resolved = await fs.realpath(profile);
    const parent = await fs.realpath(scratch);
    assert.equal(path.dirname(resolved).toLowerCase(), parent.toLowerCase());
    assert.ok(path.basename(resolved).startsWith('qa041-profile-'));
    await fs.rm(resolved, { recursive: true, maxRetries: 5, retryDelay: 300 });
  }
  if (evidence) {
    await fs.writeFile(path.join(evidence, 'results.json'), JSON.stringify(results, null, 2));
    console.log('EVIDENCE ' + evidence);
  }
}
console.log('RESULT ' + results.filter(result => result.pass).length + '/' + results.length);
process.exitCode = results.length > 0 && results.every(result => result.pass) ? 0 : 1;
