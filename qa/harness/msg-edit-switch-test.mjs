// 「编辑框串会话」修复验证（onSwitch/onNewChat/onDeleteSession 清编辑态）：
//  W1. A 进入编辑态改字 → 历史层切到 B：B 无编辑框、消息正常显示；切回 A：编辑态已退出
//  W2. A 进入编辑态改字 → 历史层删除当前会话 A（确认弹层）→ 面板落到 B：无编辑框、无 edit-confirm-overlay
//  W3. B 进入编辑态 → 「新对话」无编辑框；新对话里发送首问后消息正常显示（不被串成上一会话的草稿编辑框）
//  W4. 回归保护（不切会话的原编辑流程）由既有 msg-edit-test.mjs S1–S5 覆盖，本套件不含
// 反向验证：PS_DIST=dist-baseline 时 W1/W2/W3 必须失败（基线切/删/建不清编辑态）。
// 用例顺序即数据前提：W2 删除时剩余会话仅 B（有同下标消息），删除后面板才能落到 B、暴露串框。
import { launchEdge, getExtId, openExtPage, writeSessionRecord, makeRecorder, shot } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('msg-edit-switch');
const ctx = await launchEdge();

// ---------- mock LLM：回复=回显最后一条用户消息（W1–W3 不发送消息，仅保证配置指向有效端点） ----------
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
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `回答[${lastUser}]` } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 轮询等待条件成立（超时返回 false） */
const waitUntil = async (fn, timeoutMs = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    if (await fn()) return true;
    await sleep(200);
  }
  return false;
};

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  // 播种口径与 msg-edit-test 相同：清会话、mock 模型档案、关 perTab（新标签直接显示全局 active 会话）
  await ctrl.evaluate(async ({ p }) => {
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
      'ps.settings': { ...s, autoExpand: false, sessionPerTab: false, llmBaseUrl: `http://127.0.0.1:${p}`, llmApiKey: 'k', llmModel: 'm' },
      'ps.ui': { ...ui, floatingVisible: false, editNoConfirm: false },
    });
  }, { p: port });

  // 两个会话各 2 条用户消息（同下标结构，串会话 bug 的复现前提）
  const stamp = { title: '测试页', url: 'https://example.com/', text: '页面正文内容', mode: 'page', chars: 6 };
  const U = (content, i) => ({ role: 'user', content, ts: 1700000000000 + i * 60000, stamp });
  const A = (content, i) => ({ role: 'assistant', content, ts: 1700000000000 + i * 60000 + 30000 });
  const seed = (id, title, tag) => ({
    id, title, createdAt: Date.now() - 3600e3, updatedAt: Date.now() - 1800e3,
    messages: [U(`${tag}第一问`, 0), A(`回答[${tag}第一问]`, 1), U(`${tag}第二问`, 2), A(`回答[${tag}第二问]`, 3)],
  });
  await writeSessionRecord(ctrl, seed('swseed-a', '会话甲', '甲'));
  await writeSessionRecord(ctrl, seed('swseed-b', '会话乙', '乙'));
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.activeSessionId': 'swseed-a' });
  });

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await waitUntil(async () => (await p.locator('.question-wrap .question').count()) === 2);
  const firstQ = await p.locator('.question-wrap .question').first().textContent();
  if (!(firstQ ?? '').includes('甲第一问')) throw new Error(`种子会话甲未显示：首条="${firstQ}"`);

  /** 进入第 idx 条用户消息的编辑态并把编辑框改成 text。
   *  串框形态（基线）：目标位置可能已被残留编辑态占成编辑框——先取消再重进，保证按钮可点。 */
  const startEdit = async (idx, text) => {
    if (await p.getByTestId('msg-edit-box').count()) {
      await p.getByTestId('msg-edit-cancel').click();
      await sleep(200);
    }
    await p.getByTestId(`btn-edit-user-${idx}`).hover();
    await p.getByTestId(`btn-edit-user-${idx}`).click();
    await p.getByTestId('msg-edit-box').waitFor({ timeout: 3000 });
    await p.getByTestId('msg-edit-input').fill(text);
  };
  /** 经历史层切到指定会话 */
  const switchViaHistory = async (sid) => {
    await p.getByTestId('btn-history').click();
    const item = p.locator(`[data-testid="history-item"][data-sid="${sid}"]`);
    await item.waitFor({ timeout: 3000 });
    await item.click();
  };
  /** 短超时取首个匹配元素文本（元素可能被串框形态挤掉，30s 默认等待会拖垮套件） */
  const firstText = async (sel) =>
    await p.locator(sel).first().textContent({ timeout: 1500 }).catch(() => '');
  /** 等目标会话消息渲染完成（首条问题含 tag 前缀） */
  const waitSessionShown = (tag) =>
    waitUntil(async () => {
      const t = await firstText('.question-wrap .question');
      return (t ?? '').includes(`${tag}第一问`);
    });

  // ---------- W1. 切到 B：无编辑框、消息正常；切回 A：编辑态已退出 ----------
  await startEdit(0, '甲第一问（改）');
  await switchViaHistory('swseed-b');
  const bShown = await waitSessionShown('乙');
  await sleep(300); // 留出潜在「编辑框串会话」的渲染时机
  const editInB = await p.getByTestId('msg-edit-box').count();
  const bQuestions = await p.locator('.question-wrap .question').allTextContents();
  const bNormal = bQuestions.length === 2 && bQuestions[0].includes('乙第一问') && !bQuestions[0].includes('（改）');
  await shot(p, 'msg-edit-switch-01-session-b.png');
  rec.record('W1a-switch-to-b-no-edit-box', bShown && editInB === 0 && bNormal,
    `bShown=${bShown} editInB=${editInB} questions=${JSON.stringify(bQuestions)}`);

  await switchViaHistory('swseed-a');
  const aShown = await waitSessionShown('甲');
  const editBackInA = await p.getByTestId('msg-edit-box').count();
  const aFirst = await p.locator('.question-wrap .question').first().textContent();
  await shot(p, 'msg-edit-switch-02-back-a.png');
  rec.record('W1b-back-to-a-edit-exited', aShown && editBackInA === 0 && (aFirst ?? '').includes('甲第一问') && !(aFirst ?? '').includes('（改）'),
    `aShown=${aShown} editInA=${editBackInA} first="${(aFirst ?? '').slice(0, 20)}"`);

  // ---------- W2. 编辑态中删除当前会话 A（历史层删除 + 确认弹层）→ 面板落到 B：无编辑框、无编辑确认弹层 ----------
  await startEdit(0, '甲第一问（删除前改）');
  await p.getByTestId('btn-history').click();
  const delBtn = p.locator('[data-testid="history-item"][data-sid="swseed-a"] .history-del');
  await delBtn.waitFor({ timeout: 3000 });
  await delBtn.click();
  await p.getByTestId('ask-confirm-overlay').waitFor({ timeout: 3000 });
  await p.getByTestId('ask-confirm-ok').click();
  const deleted = await waitUntil(async () =>
    (await p.getByTestId('ask-confirm-overlay').count()) === 0
    && (await ctrl.evaluate(async () => !(await chrome.storage.local.get('ps.sessions'))['ps.sessions']?.includes('swseed-a'))));
  // 关历史层（点 B 项走 onSwitch → setLayer(null)；此刻 active 已被删除重指为 B，不算切换、两侧口径一致）
  const itemB = p.locator('[data-testid="history-item"][data-sid="swseed-b"]');
  await itemB.waitFor({ timeout: 3000 });
  await itemB.click();
  const bShownAfterDel = await waitSessionShown('乙');
  await sleep(300);
  const editAfterDel = await p.getByTestId('msg-edit-box').count();
  const editOverlayAfterDel = await p.getByTestId('edit-confirm-overlay').count();
  const delQuestions = await p.locator('.question-wrap .question').allTextContents();
  await shot(p, 'msg-edit-switch-03-delete-current.png');
  rec.record('W2-delete-current-session-clears-edit', deleted && bShownAfterDel && editAfterDel === 0 && editOverlayAfterDel === 0,
    `deleted=${deleted} bShown=${bShownAfterDel} editBox=${editAfterDel} editOverlay=${editOverlayAfterDel} questions=${JSON.stringify(delQuestions)}`);

  // ---------- W3. 编辑态中点「新对话」：新对话无编辑框；发送首问后消息正常显示（编辑按钮下标=消息数组下标，B 第一问为 0） ----------
  await startEdit(0, '乙第一问（改）');
  await p.getByTestId('btn-new-chat').click();
  await waitUntil(async () => (await p.locator('.question-wrap .question').count()) === 0);
  await sleep(300);
  const editInNew = await p.getByTestId('msg-edit-box').count();
  // 继续提问：新建会话的首问（下标 0）不得被残留编辑态串成编辑框（修复后 editingMsg 已清）
  await p.locator('[data-testid=ps-composer]').fill('新对话首问');
  await p.getByTestId('btn-send').click();
  const answered = await waitUntil(async () => {
    const t = await firstText('article.answer .answer-content');
    return (t ?? '').includes('回答[新对话首问');
  }, 12000);
  const editInNewQ = await p.getByTestId('msg-edit-box').count();
  const newFirst = await firstText('.question-wrap .question');
  await shot(p, 'msg-edit-switch-04-new-chat.png');
  rec.record('W3-new-chat-and-first-question-no-edit-box', editInNew === 0 && answered && editInNewQ === 0 && (newFirst ?? '').includes('新对话首问'),
    `editOnEmpty=${editInNew} answered=${answered} editAfterSend=${editInNewQ} first="${(newFirst ?? '').slice(0, 20)}"`);

  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
