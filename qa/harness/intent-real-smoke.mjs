// 真实端点冒烟：glm-5.3-flash「流式 + tools」兼容性（Phase 1a 模型通道的关键未验项）
// 场景：mock B 站假页 + 真实 coding 端点；输入不命中快速通道正则的模糊说法，
// 期望模型经流式 tool_calls 选择 convert_video_to_note → SW 执行 → 任务入队 + 回执落会话。
// key 从 qa/harness/.env（PS_LLM_KEY）读取，绝不硬编码。运行：node intent-real-smoke.mjs
import { launchEdge, getExtId, openExtPage, makeRecorder, readTasksMap, clearTaskStorage, readLlmApiKey, readLlmModel } from './lib.mjs';

const rec = makeRecorder('intent-real-smoke');
const ctx = await launchEdge();
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // 真实端点设置（coding 端点 + .env key）
  await ctrl.evaluate(async ({ key, model }) => {
    const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      'ps.ui': { floatingVisible: false },
      'ps.settings': {
        ...cur,
        autoExpand: false,
        llmBaseUrl: 'https://open.bigmodel.cn/api/coding/paas/v4',
        llmApiKey: key,
        llmModel: model,
      },
    });
  }, { key: readLlmApiKey(), model: readLlmModel() });
  await clearTaskStorage(ctrl);

  // mock B 站观看页（URL 满足 parseBiliUrl，内容本地兜底，无真实网络依赖）
  const VIDEO_URL = 'https://www.bilibili.com/video/BV1REALSMOKE01';
  await ctx.route(VIDEO_URL + '**', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: '<html><head><title>真实冒烟视频-流式工具调用</title></head><body><video></video></body></html>',
    }),
  );
  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto(VIDEO_URL, { waitUntil: 'load' });
  await p.waitForTimeout(1500);

  // 展开浮窗，输入模糊说法（「做成笔记」不命中 /转(成|为)?笔记/ 快速通道）
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.locator('[data-testid=ps-composer]').fill('帮我把当前视频做成笔记可以吗，谢谢');
  await p.keyboard.press('Enter');

  // 模型通道判定需要真实往返（思考型 3~30s），轮询任务入队
  let task = null;
  for (let i = 0; i < 40 && !task; i++) {
    await p.waitForTimeout(1000);
    const map = await readTasksMap(ctrl);
    task = Object.values(map).find((t) => t.kind === 'bili' || t.kind === undefined) ?? null;
  }
  rec.record('S1-tool-executed-task-enqueued', !!task, task ? `taskId=${task.id} title=${task.title}` : '30s 内无任务入队');

  // 回执消息落会话（最终 assistant 消息含「已开始转写」或失败说明）
  await p.waitForTimeout(2000);
  const bubbles = await p.locator('article.answer .answer-content').allTextContents();
  const last = (bubbles[bubbles.length - 1] ?? '').trim();
  rec.record('S2-receipt-in-session', /转写|任务|笔记/.test(last), `last="${last.slice(0, 60)}"`);

  // 轨迹卡片出现（入队 step）
  const card = await p.getByTestId('task-card').count();
  rec.record('S3-task-card-present', card > 0, `cards=${card}`);

  await clearTaskStorage(ctrl);
  await p.close();
  await ctrl.close();
} finally {
  await ctx.close();
}
process.exit(rec.finish() ? 0 : 1);
