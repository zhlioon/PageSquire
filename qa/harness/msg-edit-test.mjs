// 用户消息复制 + 原位编辑重生成（方案b）验证：
//  S1. 用户消息带 复制/编辑 按钮；复制出"已复制"提示
//  S2. 编辑中间轮：确认弹层（丢弃条数+已归档提醒）→ 确认 → 后续消息被丢弃、按改后问题重生成
//  S3. "不再提醒"勾选后落 ps.ui.editNoConfirm；再次编辑不再弹确认
//  S4. 流式生成中编辑入口隐藏（复制仍在）；停止语义正常
//  S5. 编辑重生成流式中关页 → SW 续答落盘 → 页B自动出现按改后问题的回复（与方案C兼容）
import { launchEdge, getExtId, openExtPage, writeSessionRecord, makeRecorder, shot } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('msg-edit');
const ctx = await launchEdge();

// ---------- mock LLM：回复=回显最后一条用户消息（含编辑后文本，断言精确） ----------
let mode = { kind: 'finish', after: 300 };
const mock = http.createServer((req, res) => {
  let bodyStr = '';
  req.on('data', (c) => (bodyStr += c));
  req.on('end', () => {
    let lastUser = '';
    try {
      const body = JSON.parse(bodyStr);
      for (let i = body.messages.length - 1; i >= 0; i--) {
        if (body.messages[i].role === 'user') { lastUser = body.messages[i].content; break; }
      }
    } catch { /* ignore */ }
    const reply = `回答[${lastUser}]`;
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: reply } }] })}\n\n`);
    if (mode.kind === 'finish') {
      setTimeout(() => {
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }, mode.after);
    }
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitText = async (page, sel, text, timeoutMs = 12000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const n = await page.locator(sel, { hasText: text }).count().catch(() => 0);
    if (n > 0) return true;
    await sleep(250);
  }
  return false;
};

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  // 套件依赖旧「跨标签页会话延续」语义（新标签页 pA/p6 直接显示种子 active 会话消息）——
  // 会话绑定标签页默认开（c601c12）会让新标签页空白待接续 → 显式关闭；PS_SPT_KEEP=1 可复现失败形态
  const sptKeep = process.env.PS_SPT_KEEP === '1';
  await ctrl.evaluate(async ({ p, sptKeep }) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const s = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    const ui = (await chrome.storage.local.get('ps.ui'))['ps.ui'] ?? {};
    const pid = 'qa-suite-mock';
    await chrome.storage.local.set({
      'ps.modelProfiles.local': [
        { id: pid, name: 'QA套件mock', provider: '自定义', protocol: 'chat-completions', baseUrl: `http://127.0.0.1:${p}`, apiKey: 'k', model: 'm' },
      ],
      'ps.modelProfiles.meta': { sync: false, initialized: true, activeId: pid },
      'ps.settings': { ...s, autoExpand: false, sessionPerTab: sptKeep ? true : false, llmBaseUrl: `http://127.0.0.1:${p}`, llmApiKey: 'k', llmModel: 'm' },
      'ps.ui': { ...ui, floatingVisible: false, editNoConfirm: false },
    });
  }, { p: port, sptKeep });

  const stamp = { title: '测试页', url: 'https://example.com/', text: '页面正文内容', mode: 'page', chars: 6 };
  const U = (content, i) => ({ role: 'user', content, ts: 1700000000000 + i * 60000, stamp });
  const A = (content, i, extra = {}) => ({ role: 'assistant', content, ts: 1700000000000 + i * 60000 + 30000, ...extra });
  await writeSessionRecord(ctrl, {
    id: 'msgedit-seed',
    title: '编辑测试会话',
    createdAt: Date.now() - 3600e3,
    updatedAt: Date.now(),
    messages: [
      U('第一问', 0), A('回答[第一问]', 1),
      U('第二问', 2), A('回答[第二问]', 3),
      U('第三问', 4), A('回答[第三问]', 5, { archived: { taskId: 't_archived' } }),
    ],
  });
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.activeSessionId': 'msgedit-seed' });
  });

  const pA = await ctx.newPage();
  await pA.bringToFront();
  await pA.goto('https://example.com/', { waitUntil: 'load' });
  await pA.waitForTimeout(1200);
  await pA.getByTestId('ps-ball').click();
  await pA.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await pA.waitForTimeout(400);

  // ---------- S1. 按钮存在 + 复制（D8：操作行 hover 显隐——点击前先悬停对应消息） ----------
  const editBtns = await pA.locator('[data-testid^="btn-edit-user-"]').count();
  const copyBtns = await pA.locator('[data-testid^="btn-copy-user-"]').count();
  rec.record('S1-actions-present', editBtns === 3 && copyBtns === 3,
    `editBtns=${editBtns} copyBtns=${copyBtns}`);
  await pA.getByTestId('btn-copy-user-0').hover();
  await pA.getByTestId('btn-copy-user-0').click();
  const toastOk = await waitText(pA, '.toast', '复制', 3000);
  rec.record('S1b-copy-toast', toastOk, '复制提示出现');

  // ---------- S2. 编辑中间轮：确认弹层 → 丢弃重生成 ----------
  await pA.getByTestId('btn-edit-user-2').hover();
  await pA.getByTestId('btn-edit-user-2').click();
  await pA.getByTestId('msg-edit-box').waitFor({ timeout: 3000 });
  await pA.getByTestId('msg-edit-input').fill('第二问（改）');
  await pA.getByTestId('msg-edit-save').click();
  const conf = pA.getByTestId('edit-confirm');
  await conf.waitFor({ timeout: 3000 });
  const confText = await conf.textContent();
  rec.record('S2a-confirm-shows-counts',
    confText.includes('3') && confText.includes('已归档') && confText.includes('1'),
    `text=${confText}`);
  await pA.getByTestId('edit-confirm-ok').click();
  const regen = await waitText(pA, 'article.answer .answer-content', '第二问（改）');
  const gone = (await pA.locator('.question-wrap .question', { hasText: '第三问' }).count()) === 0;
  const users = await pA.locator('.question-wrap .question').count();
  rec.record('S2b-regenerated-and-truncated', regen && gone && users === 2,
    `regen=${regen} thirdGone=${gone} userBubbles=${users}`);

  // ---------- S3. 不再提醒 ----------
  await pA.getByTestId('btn-edit-user-0').hover();
  await pA.getByTestId('btn-edit-user-0').click();
  await pA.getByTestId('msg-edit-input').fill('第一问（改）');
  await pA.getByTestId('msg-edit-save').click();
  await pA.getByTestId('edit-confirm').waitFor({ timeout: 3000 });
  await pA.getByTestId('edit-confirm-noask').check();
  await pA.getByTestId('edit-confirm-ok').click();
  const r1 = await waitText(pA, 'article.answer .answer-content', '第一问（改）');
  const flag = await ctrl.evaluate(async () => (await chrome.storage.local.get('ps.ui'))['ps.ui']?.editNoConfirm === true);
  rec.record('S3a-noask-persisted', r1 && flag, `regen=${r1} editNoConfirm=${flag}`);
  // 再次编辑：不再弹确认，直接重生成
  await pA.getByTestId('btn-edit-user-0').hover();
  await pA.getByTestId('btn-edit-user-0').click();
  await pA.getByTestId('msg-edit-input').fill('第一问（再改）');
  await pA.getByTestId('msg-edit-save').click();
  await sleep(1200);
  const confAgain = await pA.getByTestId('edit-confirm').count();
  const r2 = await waitText(pA, 'article.answer .answer-content', '第一问（再改）');
  rec.record('S3b-no-confirm-second-time', confAgain === 0 && r2, `confirm=${confAgain} regen=${r2}`);

  // ---------- S4. 流式中禁编辑 ----------
  mode = { kind: 'hang' };
  await pA.locator('[data-testid=ps-composer]').fill('流式禁编辑测试');
  await pA.getByTestId('btn-send').click();
  await pA.getByTestId('btn-stop').waitFor({ timeout: 5000 });
  const editDuring = await pA.locator('[data-testid^="btn-edit-user-"]').count();
  const copyDuring = await pA.locator('[data-testid^="btn-copy-user-"]').count();
  rec.record('S4-edit-hidden-while-streaming', editDuring === 0 && copyDuring >= 1,
    `edit=${editDuring} copy=${copyDuring}`);
  await pA.getByTestId('btn-stop').click();
  const stopped = await pA.getByTestId('badge-incomplete-stopped').count();
  rec.record('S4b-stop-works', stopped === 1, `badge=${stopped}`);
  mode = { kind: 'finish', after: 2500 };

  // ---------- S5. 编辑重生成流式中关页 → 续答（与方案C兼容） ----------
  // 当前列表：[u第一问（再改）, a, u流式禁编辑测试, a(stopped)]；编辑最后一条用户消息（其后仅 1 条，noAsk 直通）
  await pA.getByTestId('btn-edit-user-2').hover();
  await pA.getByTestId('btn-edit-user-2').click();
  await pA.getByTestId('msg-edit-input').fill('流式禁编辑测试（改）');
  await pA.getByTestId('msg-edit-save').click();
  await sleep(800); // 重生成流式中（mock 2.5s 后收尾）
  await pA.close();
  const pB = await ctx.newPage();
  await pB.bringToFront();
  await pB.goto('https://example.org/', { waitUntil: 'load', timeout: 45000 });
  await pB.waitForTimeout(800);
  // 新标签默认收起（autoExpand=false 不再继承 floatingVisible），点球展开查看后台续答结果
  if ((await pB.getByTestId('ps-panel').count()) !== 1) {
    await pB.getByTestId('ps-ball').waitFor({ timeout: 8000 });
    await pB.getByTestId('ps-ball').click();
    await pB.getByTestId('ps-panel').waitFor({ timeout: 8000 });
  }
  const recovered = await waitText(pB, 'article.answer .answer-content', '流式禁编辑测试（改）', 15000);
  rec.record('S5-edit-regen-survives-tabclose', recovered,
    recovered ? '页B自动出现按改后问题的完整回复' : '未恢复');

  await pB.close();

  // ---------- S6. 编辑框键盘：Enter=确认重生成、Shift+Enter=换行（与底部输入框同逻辑） ----------
  const p6 = await ctx.newPage();
  await p6.bringToFront();
  await p6.goto('https://example.com/', { waitUntil: 'load', timeout: 45000 });
  await p6.waitForTimeout(1000);
  // 新标签无 sessionStorage 镜像，可能按全局态自动展开面板（球隐藏）——先等面板，兜底点球
  if ((await p6.getByTestId('ps-panel').count()) !== 1) {
    await p6.getByTestId('ps-ball').click();
    await p6.getByTestId('ps-panel').waitFor({ timeout: 6000 });
  }
  await p6.getByTestId('btn-new-chat').click(); // 干净会话，保证消息索引从 0 起
  await p6.waitForTimeout(500);
  mode = { kind: 'finish', after: 200 };
  await p6.locator('[data-testid=ps-composer]').fill('键盘测试问');
  await p6.getByTestId('btn-send').click();
  // 注意：发给模型的用户消息带「（本条提问时页面：引用N）」指针后缀，mock 回显后 ] 不紧跟——用前缀匹配
  const baseOk = await waitText(p6, 'article.answer .answer-content', '回答[键盘测试问', 10000);
  // Enter 提交：编辑首条用户消息 → 改文 → 按 Enter → 直接重生成（editNoConfirm 已在 S3 落库）
  await p6.getByTestId('btn-edit-user-0').hover();
  await p6.getByTestId('btn-edit-user-0').click();
  await p6.getByTestId('msg-edit-input').fill('键盘测试问（Enter改）');
  await p6.getByTestId('msg-edit-input').press('Enter');
  const enterOk = await waitText(p6, 'article.answer .answer-content', '回答[键盘测试问（Enter改）', 10000);
  const editClosed = (await p6.getByTestId('msg-edit-box').count()) === 0;
  // Shift+Enter 换行：再进编辑 → 输入 → Shift+Enter → 编辑框仍在且内容含换行（未提交）
  await p6.getByTestId('btn-edit-user-0').hover();
  await p6.getByTestId('btn-edit-user-0').click();
  await p6.getByTestId('msg-edit-input').fill('键盘测试问（Shift行');
  await p6.getByTestId('msg-edit-input').press('Shift+Enter');
  await p6.waitForTimeout(400);
  const stillEditing = (await p6.getByTestId('msg-edit-box').count()) === 1;
  const hasNewline = await p6
    .getByTestId('msg-edit-input')
    .evaluate((el) => (el.value ?? '').includes('\n'))
    .catch(() => false);
  // 收尾：Enter 提交离开编辑态
  await p6.getByTestId('msg-edit-input').press('Enter');
  await waitText(p6, 'article.answer .answer-content', '键盘测试问（Shift行', 10000).catch(() => undefined);
  rec.record('S6-edit-keyboard', baseOk && enterOk && editClosed && stillEditing && hasNewline,
    `base=${baseOk} enter=${enterOk} editClosed=${editClosed} shiftStillEditing=${stillEditing} newline=${hasNewline}`);
  await shot(p6, 'msg-edit-06-keyboard.png');
  await shot(p6, 'msg-edit-06-keyboard.png');
  await p6.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
