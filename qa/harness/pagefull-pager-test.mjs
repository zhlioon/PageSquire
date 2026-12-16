// 「已读取原文」分段浏览（路C 第四笔）真机验收：真实构建 + 无头 Edge。
//  1) 1000 条评论快照 → 一页 200 条共 5 页、页码正确、上一页首页不可用、下一页末页不可用、
//     翻页后内容区回到顶部、复制全文得到全部 1000 条（= formatFeedbackRecords 全量）；
//  2) 80 条快照 → 无翻页控件，正文与 formatFeedbackRecords 逐字相同；
//  3) 字幕独立键（ps.sub.<id>）→ 参考资料字幕行与「查看全文」照常可用；
//  4) 切换会话后材料不串（材料随会话装载，旧会话的快照/字幕不出现在新会话）。
// 用法：PS_DIST=.scratch/dist-check PS_QA_PROFILE=.scratch/qa-profile-pagefull node qa/harness/pagefull-pager-test.mjs
import {
  launchEdge, getExtId, openExtPage, writeSessionRecord,
  makeRecorder, shot,
} from './lib.mjs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';

const rec = makeRecorder('pagefull-pager');
const require2 = createRequire(path.join(import.meta.dirname, '../../package.json'));
const { build } = require2('esbuild');
const root = path.resolve(import.meta.dirname, '..');
// 期望串与产品同一格式化函数计算（formatFeedbackRecord/Records 确定性输出）
const expectBundle = await build({
  stdin: { contents: `export { formatFeedbackRecord, formatFeedbackRecords } from '../src/shared/video-feedback';`, resolveDir: root, loader: 'ts' },
  bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022',
});
const { formatFeedbackRecords } = await import(`data:text/javascript;base64,${Buffer.from(expectBundle.outputFiles[0].text).toString('base64')}`);

// 本地测试页（同 session-per-url-test 的 127.0.0.1 路由方式，不依赖外网）
const mock = http.createServer(() => {});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const PORT = mock.address().port;
const PAGE_URL = `http://127.0.0.1:${PORT}/qa.html`;

const ctx = await launchEdge();
await ctx.route(`http://127.0.0.1:${PORT}/qa.html`, (route) =>
  route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>QA分段浏览</title><h1>QA分段浏览</h1><p>正文占位</p>' }));

const norm = (s) => String(s ?? '').replace(/\r\n/g, '\n');
const makeRecord = (i, tag) => ({ id: `c${i}`, text: `${tag}${i}`, author: '昵称', likes: i, replyCount: 0 });
const makeSnapshot = (over) => ({
  key: 'comments:9:mixed', kind: 'comments', title: '快照', url: 'https://www.bilibili.com/video/BVpager',
  bvid: 'BVpager', aid: 9, cid: 9, page: 1, fetchedAt: Date.now() - 60e3,
  requestedCount: 100, readCount: 0, scannedCount: 0, matchedCount: 0,
  sampled: false, truncated: false, complete: true, coverage: '覆盖', warnings: [],
  records: [], ...over,
});
const bigSnapshot = makeSnapshot({
  key: 'comments:77:mixed', title: '千条评论视频', coverage: '千条覆盖说明', warnings: ['千条警示'],
  readCount: 1000, scannedCount: 1000, matchedCount: 1000,
  records: Array.from({ length: 1000 }, (_, i) => makeRecord(i, '原文')),
});
const smallSnapshot = makeSnapshot({
  key: 'comments:88:mixed', title: '八十条评论视频', coverage: '八十条覆盖说明', warnings: [],
  readCount: 80, scannedCount: 80, matchedCount: 80,
  records: Array.from({ length: 80 }, (_, i) => makeRecord(i, '小原文')),
});
const subSource = {
  url: 'https://www.bilibili.com/video/BVsubtest', bvid: 'BVsubtest', cid: 1, page: 1,
  title: '分段浏览字幕视频', lang: '中文（自动生成）',
  text: '[00:00] 字幕行1\n[00:05] 字幕行2\n[00:10] 字幕行3', lines: 3, chars: 45, truncated: false, fetchedAt: Date.now() - 30e3,
};

async function seedStorage(ctrl, activeId) {
  await ctrl.evaluate(async (id) => {
    const all = await chrome.storage.local.get(null);
    const rm = Object.keys(all).filter((k) => k.startsWith('ps.s.') || k.startsWith('ps.t.') || k.startsWith('ps.sub.') || k.startsWith('ps.fb.') || k.startsWith('ps.d.'));
    rm.push('ps.sessions', 'ps.tasks', 'ps.activeSessionId');
    await chrome.storage.local.remove(rm);
    const settings = (await chrome.storage.local.get('ps.settings'))['ps.settings'] ?? {};
    await chrome.storage.local.set({
      // 旧语义（perTab 关）：面板跟随全局 activeSessionId，切会话用例靠它
      'ps.settings': { ...settings, sessionPerTab: false, autoExpand: false },
      'ps.ui': { floatingVisible: false },
      'ps.activeSessionId': id,
    });
  }, activeId);
  await writeSessionRecord(ctrl, { id: 'pf-big', title: '千条快照会话', createdAt: Date.now() - 300e3, updatedAt: Date.now() - 30e3, messages: [] });
  await writeSessionRecord(ctrl, { id: 'pf-small', title: '八十条快照会话', createdAt: Date.now() - 200e3, updatedAt: Date.now() - 20e3, messages: [] });
  await writeSessionRecord(ctrl, { id: 'pf-sub', title: '字幕会话', createdAt: Date.now() - 100e3, updatedAt: Date.now() - 10e3, messages: [] });
  // 材料隔离用例：A 有字幕＋快照＋一组问答（用户消息不带 stamp，引用按钮只可能因字幕成立）；
  // B 只有同名结构的问答、没有任何材料——切到 B 绝不能显示 A 的条目
  await writeSessionRecord(ctrl, {
    id: 'pf-mat-a', title: '材料A会话', createdAt: Date.now() - 90e3, updatedAt: Date.now() - 9e3,
    messages: [
      { role: 'user', content: 'A的问题', ts: 1000 },
      { role: 'assistant', content: 'A会话的回答', ts: 1001, mid: 'pf-mat-a-m1' },
    ],
  });
  await writeSessionRecord(ctrl, {
    id: 'pf-mat-b', title: '材料B会话', createdAt: Date.now() - 80e3, updatedAt: Date.now() - 8e3,
    messages: [
      { role: 'user', content: 'B的问题', ts: 2000 },
      { role: 'assistant', content: 'B会话的回答', ts: 2001, mid: 'pf-mat-b-m1' },
    ],
  });
  // 材料按路C 独立键播种（不经会话记录内联字段，验证主读取路径）；ps.fb.<id> 存快照数组
  await ctrl.evaluate(async ({ big, small, sub, subId, matSub, matFb }) => {
    await chrome.storage.local.set({
      'ps.fb.pf-big': [big],
      'ps.fb.pf-small': [small],
      ['ps.sub.' + subId]: sub,
      'ps.sub.pf-mat-a': matSub,
      'ps.fb.pf-mat-a': matFb,
    });
  }, {
    big: bigSnapshot, small: smallSnapshot, sub: subSource, subId: 'pf-sub',
    matSub: subSource,
    matFb: [makeSnapshot({
      key: 'comments:55:mixed', title: '隔离快照视频', coverage: '隔离覆盖说明', warnings: [],
      readCount: 1, scannedCount: 1, matchedCount: 1,
      records: [makeRecord(0, '隔离原文')],
    })],
  });
}

/** 开新页 → 展开浮窗 → 打开参考资料抽屉 */
async function openSourcesDrawer(ctrl, activeId) {
  await seedStorage(ctrl, activeId);
  const p = await ctx.newPage();
  await p.goto(PAGE_URL, { waitUntil: 'load' });
  await p.waitForTimeout(1500);
  await p.getByTestId('ps-ball').click();
  await p.getByTestId('ps-panel').waitFor({ timeout: 5000 });
  await p.waitForTimeout(800); // 等材料装载
  await p.getByTestId('btn-plus').click();
  await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
  await p.getByTestId('btn-sources').click();
  await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 3000 });
  await p.waitForTimeout(500);
  return p;
}

const textContent = (p, testid) =>
  p.evaluate((t) => document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelector(`[data-testid=${t}]`)?.textContent ?? '', testid);

try {
  const ctrl = await openExtPage(ctx, await getExtId(ctx), 'options.html');
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: `http://127.0.0.1:${PORT}` });

  // ============ 1. 1000 条快照：5 页分页 ============
  {
    const p = await openSourcesDrawer(ctrl, 'pf-big');
    const items = await p.locator('[data-testid=source-item]').allTextContents();
    rec.record('big-sources-show-feedback', items.length === 1 && items[0].includes('千条评论视频') && items[0].includes('视频评论'),
      `items=${JSON.stringify(items.map((t) => t.slice(0, 40)))}`);
    await p.getByTestId('btn-open-pagefull').click();
    await p.getByTestId('ps-pagefull-layer').waitFor({ timeout: 3000 });
    await p.waitForTimeout(300);

    const page1 = await textContent(p, 'pagefull-text');
    const countOf = (s, tag) => (s.match(new RegExp(`${tag}\\d+`, 'g')) ?? []).length;
    rec.record('big-page1-200-records', countOf(page1, '原文') === 200 && page1.includes('原文0') && page1.includes('原文199') && !page1.includes('原文200'),
      `page1 原文条数=${countOf(page1, '原文')} 含原文199=${page1.includes('原文199')} 含原文200=${page1.includes('原文200')}`);
    const indicator = await textContent(p, 'pagefull-page-indicator');
    rec.record('big-indicator-page1', indicator === '第 1 / 5 页', `indicator=${indicator}`);
    const prevDisabled1 = await p.getByTestId('btn-pagefull-prev').isDisabled();
    const nextDisabled1 = await p.getByTestId('btn-pagefull-next').isDisabled();
    rec.record('big-first-page-prev-disabled', prevDisabled1 === true && nextDisabled1 === false, `prev=${prevDisabled1} next=${nextDisabled1}`);
    await shot(p, 'pagefull-pager-01-page1.png');

    // 翻页后滚动回顶部
    await p.locator('[data-testid="ps-pagefull-layer"] .layer-content').evaluate((el) => { el.scrollTop = 3000; });
    await p.getByTestId('btn-pagefull-next').click();
    await p.waitForTimeout(400);
    const scrollTop = await p.locator('[data-testid="ps-pagefull-layer"] .layer-content').evaluate((el) => el.scrollTop);
    const indicator2 = await textContent(p, 'pagefull-page-indicator');
    rec.record('big-page2-scroll-top', scrollTop < 50 && indicator2 === '第 2 / 5 页' && countOf(await textContent(p, 'pagefull-text'), '原文') === 200,
      `scrollTop=${scrollTop} indicator=${indicator2}`);

    // 翻到末页：下一页不可用
    await p.getByTestId('btn-pagefull-next').click();
    await p.getByTestId('btn-pagefull-next').click();
    await p.getByTestId('btn-pagefull-next').click();
    await p.waitForTimeout(400);
    const lastIndicator = await textContent(p, 'pagefull-page-indicator');
    const nextDisabledLast = await p.getByTestId('btn-pagefull-next').isDisabled();
    const lastPage = await textContent(p, 'pagefull-text');
    rec.record('big-last-page-next-disabled',
      lastIndicator === '第 5 / 5 页' && nextDisabledLast === true && lastPage.includes('原文999') && !lastPage.includes('原文799'),
      `indicator=${lastIndicator} next=${nextDisabledLast} 含原文999=${lastPage.includes('原文999')} 含原文799=${lastPage.includes('原文799')}`);
    await shot(p, 'pagefull-pager-02-lastpage.png');

    // 复制全文 = 全部 1000 条（说明＋全部记录）
    await p.getByTestId('btn-copy-pagefull').click();
    let clip = '';
    for (let i = 0; i < 20 && !clip; i++) {
      await p.waitForTimeout(250);
      clip = await p.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    }
    const expectedFull = formatFeedbackRecords(bigSnapshot);
    rec.record('big-copy-all-1000', norm(clip) === norm(expectedFull),
      `clipLen=${clip.length} expectedLen=${expectedFull.length} equal=${norm(clip) === norm(expectedFull)}`);

    // Esc：pagefull 返回参考资料（layer 逐层规则沿用）
    await p.keyboard.press('Escape');
    await p.waitForTimeout(600);
    const layerGone = await p.evaluate(() => (document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelectorAll('[data-testid=ps-pagefull-layer]')?.length ?? 0) === 0);
    const sourcesBack = await p.evaluate(() => (document.getElementById('__pagesquire_host__')?.shadowRoot?.querySelectorAll('[data-testid=ps-sources-drawer]')?.length ?? 0) === 1);
    rec.record('big-escape-back-to-sources', layerGone && sourcesBack, `layerGone=${layerGone} sourcesBack=${sourcesBack}`);

    // ============ 4a. 同面板切会话（perTab 关 → 跟全局 activeSessionId）：材料不串 ============
    await p.locator('[data-testid="ps-sources-drawer"] .layer-top .icon-button').first().click(); // 关抽屉
    await p.waitForTimeout(300);
    await ctrl.evaluate(async (id) => { await chrome.storage.local.set({ 'ps.activeSessionId': id }); }, 'pf-small');
    await p.waitForTimeout(1000); // 全局 active 变化 → refreshSessions(true) → 切会话 → 材料重载
    await p.getByTestId('btn-plus').click();
    await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
    await p.getByTestId('btn-sources').click();
    await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 3000 });
    await p.waitForTimeout(400);
    const itemsAfterSwitch = await p.locator('[data-testid=source-item]').allTextContents();
    rec.record('switch-session-materials-not-crossed',
      itemsAfterSwitch.length === 1 && itemsAfterSwitch[0].includes('八十条评论视频') && !itemsAfterSwitch.some((t) => t.includes('千条评论视频')),
      `items=${JSON.stringify(itemsAfterSwitch.map((t) => t.slice(0, 40)))}`);
    await p.close();
  }

  // ============ 2. 80 条快照：无翻页控件，正文逐字 ============
  {
    const p = await openSourcesDrawer(ctrl, 'pf-small');
    await p.getByTestId('btn-open-pagefull').click();
    await p.getByTestId('ps-pagefull-layer').waitFor({ timeout: 3000 });
    await p.waitForTimeout(300);
    const hasPager = await p.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      return ['btn-pagefull-prev', 'btn-pagefull-next', 'pagefull-page-indicator']
        .map((t) => root?.querySelectorAll(`[data-testid=${t}]`).length ?? 0);
    });
    rec.record('small-no-pager-controls', hasPager.every((n) => n === 0), `controls=${JSON.stringify(hasPager)}`);
    const smallText = await textContent(p, 'pagefull-text');
    const expectedSmall = formatFeedbackRecords(smallSnapshot);
    rec.record('small-text-identical', norm(smallText) === norm(expectedSmall),
      `equal=${norm(smallText) === norm(expectedSmall)} len=${smallText.length}/${expectedSmall.length}`);
    // 复制全文同样是全部 80 条
    await p.getByTestId('btn-copy-pagefull').click();
    let clip = '';
    for (let i = 0; i < 20 && !clip; i++) {
      await p.waitForTimeout(250);
      clip = await p.evaluate(() => navigator.clipboard.readText()).catch(() => '');
    }
    rec.record('small-copy-all-80', norm(clip) === norm(expectedSmall), `equal=${norm(clip) === norm(expectedSmall)}`);
    await shot(p, 'pagefull-pager-03-small.png');
    await p.close();
  }

  // ============ 3. 字幕独立键：参考资料字幕行与查看全文照常可用 ============
  {
    const p = await openSourcesDrawer(ctrl, 'pf-sub');
    const items = await p.locator('[data-testid=source-item]').allTextContents();
    rec.record('sub-sources-show-subtitle',
      items.length === 1 && items[0].includes('视频字幕 · 已引入（中文（自动生成））') && items[0].includes('分段浏览字幕视频'),
      `items=${JSON.stringify(items.map((t) => t.slice(0, 60)))}`);
    await p.getByTestId('btn-open-subtitle').click();
    await p.getByTestId('subtitle-preview').waitFor({ timeout: 3000 });
    const subText = await textContent(p, 'subtitle-lines');
    rec.record('sub-fulltext-opens', subText.includes('字幕行1') && subText.includes('字幕行3'), `head=${subText.slice(0, 60)}`);
    await shot(p, 'pagefull-pager-04-subtitle.png');
    await p.close();
  }
  // ============ 5. 材料按会话 id 隔离：A 有字幕＋快照、B 没有 → 切到 B 不显示 A 的条目，切回恢复 ============
  {
    const p = await openSourcesDrawer(ctrl, 'pf-mat-a');
    let items = await p.locator('[data-testid=source-item]').allTextContents();
    let openSub = await p.getByTestId('btn-open-subtitle').count();
    rec.record('mat-a-drawer-has-own-entries',
      items.length === 2 && items.some((t) => t.includes('分段浏览字幕视频')) && items.some((t) => t.includes('隔离快照视频'))
        && openSub === 1,
      `items=${JSON.stringify(items.map((t) => t.slice(0, 30)))} openSub=${openSub}`);
    await p.locator('[data-testid="ps-sources-drawer"] .layer-top .icon-button').first().click();
    await p.waitForTimeout(300);
    let cite = await p.getByTestId('btn-citation').count();
    rec.record('mat-a-citation-from-subtitle', cite === 1, `A 主对话 btn-citation=${cite}（用户消息无 stamp，按钮只因字幕成立）`);

    // 切到 B：抽屉零条目、无 btn-open-subtitle；主对话无 btn-citation
    await ctrl.evaluate(async (id) => { await chrome.storage.local.set({ 'ps.activeSessionId': id }); }, 'pf-mat-b');
    await p.waitForTimeout(1000); // 装载完成（旧会话迟到的结果不得覆盖 B）
    await p.getByTestId('btn-plus').click();
    await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
    await p.getByTestId('btn-sources').click();
    await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 3000 });
    await p.waitForTimeout(400);
    items = await p.locator('[data-testid=source-item]').allTextContents();
    openSub = await p.getByTestId('btn-open-subtitle').count();
    rec.record('mat-b-drawer-no-a-entries',
      items.length === 0 && !items.some((t) => t.includes('分段浏览字幕视频') || t.includes('隔离快照视频')) && openSub === 0,
      `items=${JSON.stringify(items.map((t) => t.slice(0, 30)))} openSub=${openSub}`);
    await p.locator('[data-testid="ps-sources-drawer"] .layer-top .icon-button').first().click();
    await p.waitForTimeout(300);
    cite = await p.getByTestId('btn-citation').count();
    rec.record('mat-b-no-citation', cite === 0, `B 主对话 btn-citation=${cite}（B 没有任何材料）`);

    // 切回 A：条目与按钮恢复
    await ctrl.evaluate(async (id) => { await chrome.storage.local.set({ 'ps.activeSessionId': id }); }, 'pf-mat-a');
    await p.waitForTimeout(1000);
    await p.getByTestId('btn-plus').click();
    await p.getByTestId('plus-pop').waitFor({ timeout: 3000 });
    await p.getByTestId('btn-sources').click();
    await p.getByTestId('ps-sources-drawer').waitFor({ timeout: 3000 });
    await p.waitForTimeout(400);
    items = await p.locator('[data-testid=source-item]').allTextContents();
    openSub = await p.getByTestId('btn-open-subtitle').count();
    const backOk = items.length === 2 && items.some((t) => t.includes('分段浏览字幕视频')) && items.some((t) => t.includes('隔离快照视频')) && openSub === 1;
    await p.locator('[data-testid="ps-sources-drawer"] .layer-top .icon-button').first().click();
    await p.waitForTimeout(300);
    cite = await p.getByTestId('btn-citation').count();
    rec.record('mat-a-restored-after-switch-back', backOk && cite === 1,
      `items=${items.length} openSub=${openSub} btn-citation=${cite}`);
    await shot(p, 'pagefull-pager-05-materials-isolation.png');
    await p.close();
  }

} catch (e) {
  rec.record('SUITE-ERROR', false, String(e).slice(0, 300));
} finally {
  await ctx.close();
  mock.close();
}
process.exit(rec.finish() ? 0 : 1);
