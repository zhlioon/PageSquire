// 消息区阅读位置记忆（U5b）验证：记住上次关闭（收缩）对话框时内容的浏览位置。
// 场景：
//  S4. 无记录 + 有历史消息 → 默认定位到底部（最新回复）【先跑：本页首次打开即此态】
//  S1. 滚到中部 → 收起 → 重开：恢复到中部（±2px），镜像含 scroll 快照
//  S2. 在底部收起 → 重开：贴底
//  S3. 展开态 F5：滚动停顿后防抖落镜像，刷新后恢复到刷新前位置
//  S5. 切换会话：不误恢复旧会话位置，落到新会话底部
import { launchEdge, getExtId, openExtPage, writeSessionRecord, makeRecorder, shot } from './lib.mjs';

const rec = makeRecorder('scroll-memory');
const ctx = await launchEdge(); // 视口 1280×900

const mkSession = (id, n) => ({
  id,
  title: `滚动测试 ${n} 条`,
  createdAt: Date.now() - 7200e3,
  updatedAt: Date.now(),
  messages: Array.from({ length: n }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `第${i + 1}条：` + '页面问答内容测试。'.repeat(30),
    ts: Date.now() - (n - i) * 60e3,
  })),
});

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  // 种两个长会话 + 重置会话存储与 UI 状态（autoExpand 关，避免污染）
  await ctrl.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
  });
  await writeSessionRecord(ctrl, mkSession('scrolltest-a', 30));
  await writeSessionRecord(ctrl, mkSession('scrolltest-b', 14));
  // S1 依赖旧「跨标签页会话延续」语义（新标签页接续种子 active 会话 scrolltest-a 才有可滚内容）——
  // 会话绑定标签页默认开（c601c12）会让新标签页空白 → 显式关闭维持原语义
  const sptKeep = process.env.PS_SPT_KEEP === '1';
  await ctrl.evaluate(async (sptKeep) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.activeSessionId': 'scrolltest-a',
      'ps.settings': { ...cur, autoExpand: false, sessionPerTab: sptKeep ? true : false },
    });
  }, sptKeep);

  const msgs = (page) => page.getByTestId('ps-messages');
  const getTop = (page) => msgs(page).evaluate((el) => Math.round(el.scrollTop));
  const getMax = (page) => msgs(page).evaluate((el) => Math.round(el.scrollHeight - el.clientHeight));
  const setTop = async (page, v) => {
    await msgs(page).evaluate((el, x) => {
      el.scrollTop = x; // A3：.messages 带 scroll-behavior:smooth，赋值启动平滑动画
    }, v);
    await page.waitForTimeout(500); // 滚动事件异步派发（动画可能仍在途——S1/S2 保留此原始时序）
  };
  /** 等平滑动画落定（top 稳定 2 帧且等于目标或钳制值） */
  const waitSettle = async (page, want, timeoutMs = 4000) => {
    const t0 = Date.now();
    let prev = -1;
    while (Date.now() - t0 < timeoutMs) {
      const cur = await getTop(page);
      if (cur === prev && Math.abs(cur - want) <= 2) return cur;
      prev = cur;
      await page.waitForTimeout(150);
    }
    return await getTop(page);
  };
  const openPanel = async (page) => {
    await page.getByTestId('ps-ball').click();
    await page.getByTestId('ps-panel').waitFor({ timeout: 5000 });
    await page.waitForTimeout(400); // 等 restore effect + 异步读回稳定
    // A3：恢复/贴底滚动带平滑动画——等位置落定后再量（业务断言=最终位置，不变）
    await waitSettle(page, await getMax(page));
  };

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);

  // ---------- S4. 无记录 → 默认贴底（用户确认的新默认行为） ----------
  await openPanel(p);
  const maxA = await getMax(p);
  const s4 = await getTop(p);
  rec.record('S4-no-record-defaults-bottom', maxA > 500 && Math.abs(s4 - maxA) <= 2,
    `max=${maxA} top=${s4}`);

  // ---------- S1. 滚到中部 → 收起 → 重开恢复 ----------
  await setTop(p, 300);
  await p.getByTestId('btn-collapse').click();
  await p.waitForTimeout(300);
  const mirror1 = await p.evaluate(() => sessionStorage.getItem('__pagesquire_ui__'));
  await openPanel(p);
  const s1 = await getTop(p);
  rec.record('S1-mid-position-restored', Math.abs(s1 - 300) <= 2, `expect 300 got ${s1}`);
  rec.record('S1b-mirror-has-scroll',
    !!mirror1 && mirror1.includes('"scroll"') && mirror1.includes('scrolltest-a'),
    `mirror=${mirror1}`);

  // S1c（A3 对照）：等平滑动画落定后再收起 → 重开应恢复 300（隔离 D1 在途场景，效果本身应工作）
  await setTop(p, 300);
  await waitSettle(p, 300);
  await p.getByTestId('btn-collapse').click();
  await p.waitForTimeout(300);
  await openPanel(p);
  const s1c = await getTop(p);
  rec.record('S1c-settled-position-restored', Math.abs(s1c - 300) <= 2, `expect 300 got ${s1c}`);

  // ---------- S2. 在底部收起 → 重开贴底 ----------
  await setTop(p, maxA);
  await waitSettle(p, maxA); // 动画落定后再收起（隔离 D1 的在途场景）
  await p.getByTestId('btn-collapse').click();
  await p.waitForTimeout(300);
  await openPanel(p);
  const maxA2 = await getMax(p);
  const s2 = await getTop(p);
  rec.record('S2-bottom-kept', Math.abs(s2 - maxA2) <= 2, `top=${s2} max=${maxA2}`);

  // ---------- S3. 展开态 F5：恢复刷新前位置 ----------
  await setTop(p, 200);
  await waitSettle(p, 200); // A3 smooth：先落定，防抖 400ms 落镜像（动画在途时镜像不更新）
  await p.waitForTimeout(600);
  await p.bringToFront();
  await p.reload({ waitUntil: 'load' });
  await p.waitForTimeout(1500);
  const s3 = await getTop(p);
  rec.record('S3-refresh-restored', Math.abs(s3 - 200) <= 2, `expect 200 got ${s3}`);
  await shot(p, 'scroll-memory-01-restored.png');

  // ---------- S5. 切换会话：不误恢复，落新会话底部 ----------
  // A3：历史入口 = 顶栏标题按钮 btn-history → history layer；选中会话自动回主界面
  await p.getByTestId('btn-history').click();
  await p.getByTestId('ps-history-layer').waitFor({ timeout: 3000 });
  // 历史列表按 updatedAt 倒序，不能用位置选择；按标题定位会话 B
  await p.locator('[data-testid="ps-history-layer"] [data-testid="history-item"]', { hasText: '滚动测试 14 条' }).click();
  await p.waitForTimeout(500);
  const maxB = await getMax(p);
  const s5 = await waitSettle(p, maxB);
  rec.record('S5-switch-session-bottom', maxB > 200 && Math.abs(s5 - maxB) <= 2,
    `top=${s5} max=${maxB}`);
  await shot(p, 'scroll-memory-02-switched.png');

  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
