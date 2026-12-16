// C5 聊天引入 B 站字幕验证：
//  S1. 种子字幕源会话 → 引用面板显示字幕条目（语言/条数/始终进入上下文；mock 字幕小 → 不截断，上限逻辑不变）
//  S2. mock LLM 全链路：面板提问 → SW 组装的 system 提示含字幕资料目录条目（0.5.0 起：
//      字幕改为「目录 + import_subtitle 工具按需读取」，原文不再注入 system；末行时间在目录
//      覆盖范围内 = 小字幕全量在册）
//  S3. 真实 B 站视频对话指令「把这个视频的字幕引入进来」→ 模型通道 import_subtitle 工具 →
//      会话落盘 subtitleSource + 空会话自动改名（网络依赖；1e E5 后工具结果回喂模型续答）
//  S4. 仅含字幕的空会话不被「新对话」清理（守卫 messages=0 && !subtitleSource）
//  1d：引入字幕唯一入口=模型通道工具（正则快速通道已删）；S0 bar-separator 断言随 session-bar 删除而移除
import { launchEdge, getExtId, openExtPage, writeSessionRecord, makeRecorder, shot, seedLlmProfile } from './lib.mjs';
import http from 'node:http';

const rec = makeRecorder('subtitle-chat');
const ctx = await launchEdge();

// ---------- 本地 mock LLM（OpenAI 兼容 SSE；127.0.0.1 在 host_permissions 内） ----------
// 模式：chat=普通文字回复；toolcall-sub=E5 两幕剧（首轮 import_subtitle toolcall，回喂轮文字回复）
let mockMode = 'chat';
const captured = [];
const mock = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    let parsed = null;
    try {
      parsed = JSON.parse(body);
      captured.push(parsed);
    } catch { /* ignore */ }
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const chunk = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
    if (mockMode === 'toolcall-sub') {
      // E5 工具回喂：请求含 role:'tool'（SW 回喂的工具结果）→ 文字回复；否则 → import_subtitle 调用
      const hasToolMsg = (parsed?.messages ?? []).some((m) => m.role === 'tool');
      if (hasToolMsg) {
        chunk({ choices: [{ delta: { content: '已阅读字幕：' } }] });
        chunk({ choices: [{ delta: { content: '第3分钟提到了Coucou。' } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
      } else {
        chunk({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_sub', type: 'function', function: { name: 'import_subtitle', arguments: '' } }] } }] });
        chunk({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{}' } }] } }] });
        chunk({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] });
      }
    } else {
      chunk({ choices: [{ delta: { content: '已阅读字幕：' } }] });
      chunk({ choices: [{ delta: { content: '第3分钟提到了Coucou。' } }] });
      chunk({ choices: [{ delta: {}, finish_reason: 'stop' }] });
    }
    res.write('data: [DONE]\n\n');
    res.end();
  });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const mockPort = mock.address().port;

// 种子字幕文本：40 行合法 [MM:SS] 时间戳（每 5 秒一行，末行 195s=3:15），含可断言的专有名词。
// （原种子用 `[00:195]` 形态的伪时间戳：真实 B 站字幕为 [MM:SS]，且 0.5.0 起资料目录条目的
// 时间范围/条数按 cue 解析计算，伪时间戳会被解析丢行——夹具修正为真实形态）
const SUB_TEXT = Array.from({ length: 40 }, (_, i) => {
  const t = i * 5;
  return `[${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}] 字幕第${i + 1}行：讲解 Coucou 工具的用法`;
}).join('\n');
const SUB_URL = 'https://www.bilibili.com/video/BV1GJ411x7h7';

try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');
  // 验证开关：PS_SPT_KEEP=1 时保持新默认（perTab 开），观察旧语义用例的失败形态；缺省=显式关（维持旧语义）
  const sptKeep = process.env.PS_SPT_KEEP === '1';
  const orig = await ctrl.evaluate(async ({ port, sptKeep }) => {
    const cur = (await chrome.storage.local.get(['ps.settings', 'ps.ui'])) ?? {};
    const s = cur['ps.settings'] ?? {};
    // 清会话 + 归一化 UI 状态 + 指向 mock LLM
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.'));
    rm.push('ps.sessions', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    await chrome.storage.local.set({
      'ps.settings': {
        ...s,
        autoExpand: false,
        // 会话绑定标签页默认开（c601c12）会使新标签页空白（不接续种子 active 会话），
        // S1/S2/S4 依赖旧「跨标签页会话延续」语义 → 显式关闭维持原语义
        sessionPerTab: sptKeep ? true : false,
        llmBaseUrl: `http://127.0.0.1:${port}`,
        llmApiKey: 'mock-key',
        llmModel: 'mock-model',
      },
      'ps.ui': { floatingVisible: false },
    });
    return { llmBaseUrl: s.llmBaseUrl, llmApiKey: s.llmApiKey, llmModel: s.llmModel };
  }, { port: mockPort, sptKeep });

  // 多模型改造适配：生效 LLM 配置由 active 档案派生（见 lib.seedLlmProfile），旧式 ps.settings 播种会被清 key
  await seedLlmProfile(ctrl, { baseUrl: `http://127.0.0.1:${mockPort}`, apiKey: 'mock-key', model: 'mock-model' });
  const restoreSettings = () =>
    ctrl.evaluate(async (o) => {
      const cur = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
      await chrome.storage.local.set({
        'ps.settings': { ...cur, llmBaseUrl: o.llmBaseUrl, llmApiKey: o.llmApiKey, llmModel: o.llmModel },
      });
    }, orig);

  const seedSub = {
    url: SUB_URL,
    bvid: 'BV1GJ411x7h7',
    title: '测试视频',
    lang: '中文（自动生成）',
    text: SUB_TEXT,
    lines: 40,
    chars: SUB_TEXT.length,
    truncated: false,
    fetchedAt: Date.now(),
  };
  await writeSessionRecord(ctrl, {
    id: 'subchat-seed',
    title: '字幕会话测试',
    createdAt: Date.now() - 3600e3,
    updatedAt: Date.now() - 60e3,
    messages: [],
    subtitleSource: seedSub,
  });
  await writeSessionRecord(ctrl, {
    id: 'subchat-only',
    title: '仅字幕无消息',
    createdAt: Date.now() - 3500e3,
    updatedAt: Date.now() - 50e3,
    messages: [],
    subtitleSource: { ...seedSub, title: '仅字幕会话' },
  });
  await ctrl.evaluate(async () => {
    await chrome.storage.local.set({ 'ps.activeSessionId': 'subchat-seed' });
  });

  const p = await ctx.newPage();
  await p.bringToFront();
  await p.goto('https://example.com/', { waitUntil: 'load' });
  await p.waitForTimeout(1200);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(500);

  // ---------- S1. 引用面板显示字幕条目（1b：入口在「＋」弹出层内）。
  // E6 上限提到 96k：mock 字幕小 → 不触发截断（条目无「已截断」标记），截断逻辑不变 ----------
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-sources').click();
  await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 3000 });
  const srcTexts = await p.locator('[data-testid=source-item]').allTextContents();
  const ok1 = srcTexts.some((t) => t.includes('测试视频（视频字幕）') && t.includes('40 条') && t.includes('进入上下文'));
  const notTruncated = srcTexts.some((t) => t.includes('40 条') && !t.includes('已截断'));
  rec.record('S1-drawer-shows-subtitle', ok1 && notTruncated,
    `items=${JSON.stringify(srcTexts)} notTruncated=${notTruncated}`);
  const headCount = await p.locator('[data-testid="ps-sources-drawer"] .layer-caption').textContent();
  rec.record('S1b-count-included', !!headCount && headCount.includes('1/1'), `head=${headCount}`);
  await shot(p, 'subtitle-chat-01-drawer.png');
  // 返回按钮关抽屉（比 Escape 稳：不依赖焦点路径）
  await p.locator('[data-testid="ps-sources-drawer"] .layer-top .icon-button').first().click();
  await p.waitForTimeout(200);

  // ---------- S2. mock LLM 全链路：system 含字幕资料目录条目、不再注入字幕原文 ----------
  // 0.5.0（fe36a5a）载体适配：字幕进入模型上下文改为「system 资料目录条目 + import_subtitle
  // 工具按需读取」，system 不再有【引用N｜…（视频字幕）】块。目录条目 = subtitleSourceCatalog
  // 格式「标题（bvid / P1）已缓存 N 条字幕，字幕时间 0:00–…」。保护的用户行为不变：
  // 字幕在会话资料中在册（目录含标题/bvid/条数）、覆盖范围含末行（小字幕全量，无截断标记）。
  await p.locator('[data-testid=ps-composer]').fill('视频第三分钟讲了什么？');
  await p.getByTestId('btn-send').click();
  await p.waitForTimeout(2500); // SW → mock → SSE 回流
  const lastReq = captured[captured.length - 1];
  const sys = lastReq?.messages?.[0];
  const sysText = sys?.content ?? '';
  const hasCatalogEntry = sysText.includes('测试视频（BV1GJ411x7h7 / P1）已缓存') && sysText.includes('【资料目录】');
  const noRawSubtitle = !sysText.includes('[00:00] 字幕第1行'); // 反向：原文不再注入 system
  const lastLineCovered = sysText.includes('3:15'); // 末行 195s=3:15 在目录时间范围内（全量在册）
  const countInCatalog = sysText.includes('已缓存 40 条字幕'); // cue 全解析 → 目录条数与 lines 一致
  const noTruncatedMark = !sysText.includes('旧缓存只有部分原文'); // 种子 truncated=false → 无截断标记
  rec.record('S2-system-has-subtitle-catalog', hasCatalogEntry && noRawSubtitle && lastLineCovered && countInCatalog && noTruncatedMark,
    `systemHead=${sysText.slice(0, 120)}… hasCatalog=${hasCatalogEntry} noRaw=${noRawSubtitle} lastLineCovered=${lastLineCovered} count40=${countInCatalog} noTruncated=${noTruncatedMark}`);
  const lastUser = lastReq?.messages?.[lastReq.messages.length - 1];
  rec.record('S2b-user-question-passed', lastUser?.content?.includes('视频第三分钟讲了什么'),
    `user=${lastUser?.content}`);
  const reply = await p.locator('article.answer .answer-content').last().textContent();
  rec.record('S2c-reply-rendered', !!reply && reply.includes('Coucou'), `reply=${reply?.slice(0, 60)}`);

  // ---------- S4. 仅字幕空会话不被「新对话」清理 ----------
  await p.getByTestId('btn-new-chat').click();
  await p.waitForTimeout(600);
  // 路 C：字幕在独立键 ps.sub.<会话id>（会话记录仍在即视为未被清理；旧内联回落一并检查）
  const alive = await ctrl.evaluate(async () => {
    const s = (await chrome.storage.local.get('ps.s.subchat-only'))['ps.s.subchat-only'];
    const sub = (await chrome.storage.local.get('ps.sub.subchat-only'))['ps.sub.subchat-only'];
    return !!s && (!!sub || !!s?.subtitleSource);
  });
  rec.record('S4-subtitle-only-session-kept', alive, '新对话后 ps.s.subchat-only 仍在');
  await p.close();

  // ---------- S3. 真实 B 站视频：对话指令引入字幕（网络依赖；失败如实记录） ----------
  try {
    // S2 发过消息 → 面板开着 → floatingVisible=true 遗留，新标签页会自动展开面板（无球可点）；先归一化
    await ctrl.evaluate(async () => {
      await chrome.storage.local.set({ 'ps.ui': { floatingVisible: false } });
    });
    const p3 = await ctx.newPage();
    await p3.bringToFront();
    await p3.goto('https://www.bilibili.com/video/BV1GJ411x7h7', { waitUntil: 'load', timeout: 45000 });
    await p3.waitForTimeout(1500);
    await p3.getByTestId('ps-ball').click();
    await p3.getByTestId('ps-panel').waitFor({ timeout: 5000 });
    await p3.waitForTimeout(500);
    const input3 = p3.locator('[data-testid=ps-composer]');
    const inputThere = await input3.count();
    if (!inputThere) {
      rec.record('S3-real-pull', false, '输入框未出现（面板未展开）');
    } else {
      // 记录引入前的活动会话（S4 新建的空会话，标题=Example Domain 页面命名）——用于断言自动改名
      const beforePull = await ctrl.evaluate(async () => {
        const id = (await chrome.storage.local.get('ps.activeSessionId'))['ps.activeSessionId'];
        const s = id ? (await chrome.storage.local.get('ps.s.' + id))['ps.s.' + id] : null;
        return { id: id ?? '', title: s?.title ?? '' };
      });
      // 1d：唯一入口=模型通道 import_subtitle 工具（mock 返回 tool_calls 触发；真实抓取依赖网络/登录态）
      mockMode = 'toolcall-sub';
      const askT0 = Date.now();
      await input3.fill('把这个视频的字幕引入进来');
      await p3.keyboard.press('Enter');
      // 轮询会话落盘（网络往返，最长 25s）。以 askT0 为界——排除种子会话自带的 subtitleSource
      let stored = null;
      for (let i = 0; i < 50 && !stored; i++) {
        await p3.waitForTimeout(500);
        // 路 C：字幕在独立键 ps.sub.<会话id>（旧内联字段作为未搬家旧数据的回落一并检查）
        stored = await ctrl.evaluate(async ({ url, t0 }) => {
          const all = await chrome.storage.local.get(null);
          for (const k of Object.keys(all)) {
            if (!k.startsWith('ps.sub.')) continue;
            const sub = all[k];
            if (sub?.url?.includes(url) && sub.fetchedAt > t0 && sub.lines > 0) return sub;
          }
          for (const k of Object.keys(all)) {
            if (!k.startsWith('ps.s.')) continue;
            const sub = all[k]?.subtitleSource;
            if (sub?.url?.includes(url) && sub.fetchedAt > t0 && sub.lines > 0) return sub;
          }
          return null;
        }, { url: 'BV1GJ411x7h7', t0: askT0 });
      }
      mockMode = 'chat';
      const receipt = stored
        ? await p3.locator('article.answer .answer-content').last().textContent().catch(() => '')
        : '';
      rec.record('S3-real-pull', !!stored,
        `subtitle=${stored ? `${stored.lines}条/${stored.lang}` : '未落盘'} receipt=${receipt?.slice(0, 30) ?? ''}`);
      if (stored) await shot(p3, 'subtitle-chat-02-real-pulled.png');
      // 空会话自动改名（歧义修复，模型工具路径）：会话尚无带正文的 assistant 消息 → 标题从
      // Example Domain 命名变为视频标题（SW 在引入后 renameSession，回执前完成；仍留轮询容差）
      let afterTitle = '';
      for (let i = 0; i < 10; i++) {
        afterTitle = await ctrl.evaluate(async (id) => {
          const s = (await chrome.storage.local.get('ps.s.' + id))['ps.s.' + id];
          return s?.title ?? '';
        }, beforePull.id);
        if (afterTitle !== beforePull.title) break;
        await p3.waitForTimeout(500);
      }
      rec.record('S3b-empty-session-renamed',
        afterTitle !== beforePull.title && !afterTitle.includes('Example'),
        `before=${beforePull.title} after=${afterTitle}`);
    }
    await p3.close();
  } catch (e) {
    rec.record('S3-real-pull', false, `SKIP/ERR: ${String(e).slice(0, 120)}`);
  }

  await restoreSettings();
  await ctrl.close();
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
