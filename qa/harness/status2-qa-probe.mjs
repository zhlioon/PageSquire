// 独立 QA 探针：status2（状态文字收敛 / 面板宽度随视口收拢）
// P-A 正文下方搜索状态行（四态③对搜索同样成立）：
//   mock Responses 单轮：文字 delta → 延迟 → web_search_call added（50ms 轮询捕捉 stream-search-status
//   出现在正文下方、正文非空、占位已卸下、无 stream-cursor、头部/输入区无状态文字）→ web_search_call done
//   （50ms 轮询捕捉状态行移除、正文保留、stream-cursor 恢复）→ 继续文字 delta + annotation + completed
//   → 终答完整且含可展开引用来源。
// P-B 面板宽度随视口收拢不落盘 + 窄视口来源区 rect 实测 + 窄窗口手动拖拽落盘：
//   1280 视口先通过拖拽设显式偏好宽（~500px）并验证存储与镜像写入 → 视口缩到 390×844 → 面板宽 ≤374、
//   data-width 同步、展开长来源验 rect 不溢出、ps.ui.panelWidth 与镜像 w 仍保持原偏好不变 → 视口恢复 1280
//   → 面板宽自动回到偏好值 → 窄窗口下手动拖拽调宽 → 拖拽结果如实落盘（存储+镜像同步更新），恢复 1280 保持新偏好。
//   附：边缘探查（偏好 > 374 且 390 视口轻拖向右 10px 时的响应行为，记录观测值）。
// P-B5 拖拽起点=当前显示宽度（effW）：窄窗口收拢态下轻拖 10px 立即生效（无死区）、落盘为实际宽度、
//   恢复 1280 后保持新偏好（修复前：起点=偏好值，收拢态轻拖不动、松手却把收拢值落盘）。
// 运行：PS_DIST=dist-qa-status2 PS_QA_PROFILE=C:/Project/PageSquire/qa/tmp/edge-profile node qa/harness/status2-qa-probe.mjs
import http from 'node:http';
import {
  launchEdge,
  getExtId,
  openExtPage,
  makeRecorder,
  clearSessionStorage,
} from './lib.mjs';

const rec = makeRecorder('status2-qa-probe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SOURCE_URL = 'https://example.org/status2-qa-source/' + 'long-segment-'.repeat(24);
const LONG_TITLE = '独立QA探针官方来源' + '超长标题用于检验窄视口换行'.repeat(12);
const PART1 = '先给出初步说明，下面我联网核实最新信息。';
const PART2 = '\n\n核实结论：搜索结果已确认该条目生效。';

const searchItemDone = {
  type: 'web_search_call',
  id: 'ws-probe-1',
  status: 'completed',
  action: {
    type: 'search',
    queries: ['status2 probe query'],
    sources: [{ type: 'url', url: SOURCE_URL, title: LONG_TITLE, snippet: '独立探针摘要' }],
  },
  results: [{ url: SOURCE_URL, title: LONG_TITLE, snippet: '独立探针摘要' }],
};
const citation = {
  type: 'url_citation',
  url: SOURCE_URL,
  title: LONG_TITLE,
  start_index: 0,
  end_index: 6,
};
const msgDone = {
  type: 'message',
  id: 'msg-probe-1',
  status: 'completed',
  role: 'assistant',
  content: [{ type: 'output_text', text: PART1 + PART2, annotations: [citation] }],
};

// 受控延迟：给前端 DOM 留出明确、可复现的观测窗口
const streams = new Set();
const requests = [];
const writeEvent = (res, payload) => {
  if (!res.destroyed) res.write(`data: ${JSON.stringify(payload)}\n\n`);
};

const mock = http.createServer((req, res) => {
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(
      '<!doctype html><html><head><title>Status2 QA Probe</title></head><body><main><h1>Status2 QA Probe Page</h1><p>用于验证正文下方搜索状态行与面板宽度收拢。</p></main></body></html>',
    );
    return;
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', async () => {
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      res.writeHead(400);
      res.end();
      return;
    }
    requests.push(parsed);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    streams.add(res);
    res.on('close', () => streams.delete(res));

    writeEvent(res, { type: 'response.created', response: { id: 'resp-probe-1', status: 'in_progress' } });
    // 1. 先吐正文片段（进入四态④：有正文无状态）
    writeEvent(res, { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: PART1 });
    await sleep(450);
    if (res.destroyed) return;

    // 2. 发起 web_search_call（进入四态③：有正文 + 正文下方 stream-search-status，无打字光标）
    writeEvent(res, {
      type: 'response.output_item.added',
      output_index: 1,
      item: { type: 'web_search_call', id: 'ws-probe-1', status: 'in_progress', action: { type: 'search', queries: ['status2 probe query'] } },
    });
    writeEvent(res, { type: 'response.web_search_call.searching', output_index: 1, item_id: 'ws-probe-1' });
    await sleep(1600);
    if (res.destroyed) return;

    // 3. 搜索结束（回到四态④：状态行移除、正文保留、打字光标恢复）
    writeEvent(res, { type: 'response.output_item.done', output_index: 1, item: searchItemDone });
    writeEvent(res, { type: 'response.web_search_call.completed', output_index: 1, item_id: 'ws-probe-1' });
    await sleep(900);
    if (res.destroyed) return;

    // 4. 续写正文并附引用结束
    writeEvent(res, { type: 'response.output_text.delta', output_index: 2, content_index: 0, delta: PART2 });
    writeEvent(res, { type: 'response.output_text.annotation.added', output_index: 2, content_index: 0, annotation: citation });
    writeEvent(res, { type: 'response.output_item.done', output_index: 2, item: msgDone });
    writeEvent(res, { type: 'response.completed', response: { id: 'resp-probe-1', status: 'completed', output: [searchItemDone, msgDone] } });
    res.end();
  });
});

await new Promise((r) => mock.listen(0, '127.0.0.1', r));
const port = mock.address().port;

const ctx = await launchEdge({ width: 1280, height: 900 });
try {
  const extId = await getExtId(ctx);
  const ctrl = await openExtPage(ctx, extId, 'options.html');

  // 快照存储，结束还原
  const snap = await ctrl.evaluate(async () => {
    const keys = ['ps.settings', 'ps.modelProfiles.local', 'ps.modelProfiles.meta', 'ps.ui', 'ps.activeSessionId'];
    return await chrome.storage.local.get(keys);
  });
  const restore = () =>
    ctrl.evaluate(async (saved) => {
      const keys = ['ps.settings', 'ps.modelProfiles.local', 'ps.modelProfiles.meta', 'ps.ui', 'ps.activeSessionId'];
      const set = {};
      const rm = [];
      for (const k of keys) {
        if (saved[k] !== undefined) set[k] = saved[k];
        else rm.push(k);
      }
      if (rm.length) await chrome.storage.local.remove(rm);
      if (Object.keys(set).length) await chrome.storage.local.set(set);
    }, snap);

  try {
    await clearSessionStorage(ctrl);
    await ctrl.evaluate(async (baseUrl) => {
      const pid = 'qa-status2-probe';
      await chrome.storage.local.set({
        'ps.settings': { autoExpand: false, sessionPerTab: false, previewBeforeWrite: true },
        'ps.ui': { floatingVisible: false },
        'ps.modelProfiles.local': [
          { id: pid, name: 'QA Status2 Probe', provider: '自定义', protocol: 'responses', baseUrl, apiKey: 'fake-key', model: 'probe-model' },
        ],
        'ps.modelProfiles.meta': { initialized: true, sync: false, activeId: pid },
      });
    }, `http://127.0.0.1:${port}`);

    const page = await ctx.newPage();
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`http://127.0.0.1:${port}/page`);
    await page.getByTestId('ps-ball').click({ timeout: 15000 });
    await page.getByTestId('ps-panel').waitFor({ timeout: 10000 });
    await sleep(400);

    // =========================================================================
    // P-A: 正文下方搜索状态行（四态③ -> 四态④ -> 终答含引用）
    // =========================================================================
    const readStreamSnap = () =>
      page.evaluate(() => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const stream = root?.querySelector('[data-testid=stream-answer]');
        const content = stream?.querySelector('.answer-content');
        const bodyDiv = content?.querySelector(':scope > div');
        const searchRow = stream?.querySelector('[data-testid=stream-search-status]');
        const placeholder = stream?.querySelector('[data-testid=stream-placeholder]');
        const headGen = stream?.querySelector('.answer-head .generating');
        const composerStatus = root?.querySelector('[data-testid=composer-status]');
        const modelEntry = root?.querySelector('[data-testid=btn-model-entry]');
        const searchBelowBody =
          !!(bodyDiv && searchRow && (bodyDiv.compareDocumentPosition(searchRow) & Node.DOCUMENT_POSITION_FOLLOWING));
        const bodyRect = bodyDiv?.getBoundingClientRect();
        const searchRect = searchRow?.getBoundingClientRect();
        return {
          streaming: !!stream,
          bodyText: bodyDiv?.textContent?.trim() ?? '',
          placeholderText: placeholder?.textContent?.trim() ?? null,
          searchStatusText: searchRow?.textContent?.trim() ?? null,
          searchBelowBody,
          searchVisualBelow: !!(bodyRect && searchRect && searchRect.top >= bodyRect.bottom - 1),
          hasCursorClass: content?.classList.contains('stream-cursor') ?? false,
          headGenText: headGen?.textContent?.trim() ?? '',
          composerStatusGone: !composerStatus,
          modelEntryPresent: !!modelEntry,
        };
      });

    await page.getByTestId('ps-composer').fill('请联网核实并给出结论');
    await page.getByTestId('btn-send').click();

    // 50ms 轮询：捕捉正文下方搜索状态行（四态③）
    let duringSearchSnap = null;
    const tStart = Date.now();
    while (Date.now() - tStart < 10000) {
      const s = await readStreamSnap();
      if (s.streaming && s.searchStatusText) {
        duringSearchSnap = { ...s, elapsedMs: Date.now() - tStart };
        break;
      }
      await sleep(50);
    }

    const paDuringOk =
      !!duringSearchSnap &&
      duringSearchSnap.bodyText.includes('先给出初步说明') &&
      duringSearchSnap.placeholderText === null &&
      duringSearchSnap.searchStatusText === '正在搜索…' &&
      duringSearchSnap.searchBelowBody &&
      duringSearchSnap.searchVisualBelow &&
      duringSearchSnap.hasCursorClass === false &&
      duringSearchSnap.headGenText === '' &&
      duringSearchSnap.composerStatusGone &&
      duringSearchSnap.modelEntryPresent;
    rec.record('P-A1-search-status-below-body', paDuringOk, JSON.stringify(duringSearchSnap));

    // 50ms 轮询：捕捉 response.output_item.done 后状态行移除、正文保留、光标恢复（四态④）
    let afterSearchDoneSnap = null;
    const tDoneWait = Date.now();
    while (Date.now() - tDoneWait < 8000) {
      const s = await readStreamSnap();
      if (s.streaming && s.searchStatusText === null && s.bodyText.includes('先给出初步说明')) {
        afterSearchDoneSnap = { ...s, elapsedMs: Date.now() - tDoneWait };
        break;
      }
      if (!s.streaming) break;
      await sleep(50);
    }

    const paRemovedOk =
      !!afterSearchDoneSnap &&
      afterSearchDoneSnap.searchStatusText === null &&
      afterSearchDoneSnap.placeholderText === null &&
      afterSearchDoneSnap.bodyText.includes('先给出初步说明') &&
      afterSearchDoneSnap.hasCursorClass === true;
    rec.record('P-A2-search-status-removed-body-kept', paRemovedOk, JSON.stringify(afterSearchDoneSnap));

    // 等待终答完成并核查正文 + 引用来源
    await page.getByTestId('answer-search-sources').last().waitFor({ state: 'attached', timeout: 10000 });
    await sleep(300);
    const finalCheck = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const streamingLeft = !!root?.querySelector('[data-testid=stream-answer]');
      const answers = [...(root?.querySelectorAll('article.answer') ?? [])];
      const last = answers.at(-1);
      const text = last?.querySelector('.answer-content')?.textContent?.trim() ?? '';
      const sourcesEl = last?.querySelector('[data-testid=answer-search-sources]');
      const linkHref = sourcesEl?.querySelector('[data-testid=search-source-link]')?.getAttribute('href') ?? '';
      return { streamingLeft, text, hasSources: !!sourcesEl, linkHref };
    });
    const paFinalOk =
      !finalCheck.streamingLeft &&
      finalCheck.text.includes('先给出初步说明') &&
      finalCheck.text.includes('核实结论') &&
      finalCheck.hasSources &&
      finalCheck.linkHref === SOURCE_URL;
    rec.record('P-A3-final-answer-with-citations', paFinalOk, JSON.stringify(finalCheck));

    // =========================================================================
    // P-B: 面板宽度收拢不落盘 + 窄视口来源区 rect + 窄窗口拖拽落盘
    // =========================================================================
    const readWidthState = async () => {
      const dom = await page.evaluate(() => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const panel = root?.querySelector('[data-testid=ps-panel]');
        const rect = panel?.getBoundingClientRect();
        let mirror = null;
        try {
          mirror = JSON.parse(sessionStorage.getItem('__pagesquire_ui__') || 'null');
        } catch { /* ignore */ }
        return {
          innerWidth: window.innerWidth,
          rectW: rect ? Math.round(rect.width * 10) / 10 : null,
          rectLeft: rect ? Math.round(rect.left * 10) / 10 : null,
          rectRight: rect ? Math.round(rect.right * 10) / 10 : null,
          dataWidth: panel?.getAttribute('data-width') ?? null,
          mirrorW: mirror?.w ?? null,
        };
      });
      const storageW = await ctrl.evaluate(async () => {
        const g = await chrome.storage.local.get('ps.ui');
        return g['ps.ui']?.panelWidth ?? null;
      });
      return { ...dom, storageW };
    };

    const dragResizeBy = async (dx) => {
      const handle = await page.evaluate(() => {
        const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
        const el = root?.querySelector('[data-testid=btn-resize]');
        const r = el?.getBoundingClientRect();
        return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null;
      });
      if (!handle) throw new Error('btn-resize not found');
      await page.mouse.move(handle.x, handle.y);
      await page.mouse.down();
      const steps = 10;
      for (let i = 1; i <= steps; i++) {
        await page.mouse.move(handle.x + (dx * i) / steps, handle.y);
        await sleep(20);
      }
      await page.mouse.up();
      await sleep(450);
    };

    // B1: 1280 视口先通过拖拽设置显式偏好宽度（向左拖 70px：430 → ~500）
    await dragResizeBy(-70);
    const b1 = await readWidthState();
    const prefW = b1.storageW;
    const b1Ok =
      typeof prefW === 'number' &&
      prefW >= 480 &&
      prefW <= 520 &&
      Math.abs(b1.rectW - prefW) <= 1 &&
      Number(b1.dataWidth) === prefW &&
      b1.mirrorW === prefW;
    rec.record('P-B1-wide-drag-sets-preference', b1Ok, JSON.stringify(b1));

    // B2: 视口缩到 390×844 → 面板收拢 ≤374、data-width 同步、存储与镜像保持 prefW 不变
    await page.setViewportSize({ width: 390, height: 844 });
    await sleep(500);
    const b2 = await readWidthState();

    // 同步量取 390px 窄视口下展开长来源时的面板宽与来源区 rect（印证 #3 窄视口用例）
    const sourcesLoc = page.getByTestId('answer-search-sources').last();
    await sourcesLoc.locator('summary').click();
    await sleep(200);
    const narrowSourcesRect = await page.evaluate(() => {
      const root = document.getElementById('__pagesquire_host__')?.shadowRoot;
      const panel = root?.querySelector('[data-testid=ps-panel]');
      const src = [...(root?.querySelectorAll('[data-testid=answer-search-sources]') ?? [])].at(-1);
      const pr = panel?.getBoundingClientRect();
      const sr = src?.getBoundingClientRect();
      return {
        panel: pr ? { left: Math.round(pr.left * 10) / 10, right: Math.round(pr.right * 10) / 10, width: Math.round(pr.width * 10) / 10 } : null,
        sources: sr
          ? {
              left: Math.round(sr.left * 10) / 10,
              right: Math.round(sr.right * 10) / 10,
              width: Math.round(sr.width * 10) / 10,
              scrollWidth: src.scrollWidth,
              clientWidth: src.clientWidth,
            }
          : null,
      };
    });

    const b2Ok =
      b2.rectW <= 374 &&
      Number(b2.dataWidth) === Math.round(b2.rectW) &&
      Number(b2.dataWidth) <= 374 &&
      b2.storageW === prefW &&
      b2.mirrorW === prefW &&
      narrowSourcesRect.sources.left >= 0 &&
      narrowSourcesRect.sources.right <= 390 &&
      narrowSourcesRect.sources.scrollWidth <= narrowSourcesRect.sources.clientWidth + 2;
    rec.record('P-B2-narrow-390-clamps-without-persisting', b2Ok, JSON.stringify({ widthState: b2, narrowSourcesRect }));

    // B3: 视口恢复 1280×900 → 面板自动回到 prefW
    await page.setViewportSize({ width: 1280, height: 900 });
    await sleep(500);
    const b3 = await readWidthState();
    const b3Ok =
      Math.abs(b3.rectW - prefW) <= 1 &&
      Number(b3.dataWidth) === prefW &&
      b3.storageW === prefW &&
      b3.mirrorW === prefW;
    rec.record('P-B3-restore-1280-recovers-preference', b3Ok, JSON.stringify(b3));

    // B4: 窄窗口（440×844，有效上限 424）下手动拖拽调宽 → 拖拽结果如实落盘
    // 先把偏好在 1280 下设为 365（< 424），缩到 440 窄窗口后向左拖 35px 调宽至 ~400，验证如实落盘并在恢复 1280 后保持新偏好
    await page.setViewportSize({ width: 440, height: 844 });
    await sleep(400);
    // 先从当前收拢态（424，偏好 500）记录一次“窄窗口下向右拖缩小到 365” + “窄窗口下向左拖调宽到 ~400”
    // 注：在 440 视口下，由于 onResizePointerDown 以 orig=panelWRef.current(500) 为起点，先探测向右拖 10px（观察是否存在死区）
    await dragResizeBy(10);
    const b4EdgeProbe = await readWidthState();

    // 再向右拖 60px（从刚落盘的 424 缩到 ~364），然后向左拖 36px（在 440 窄窗口下显式调宽到 ~400）
    await dragResizeBy(60);
    const b4Shrunk = await readWidthState();
    await dragResizeBy(-36);
    const b4Widened = await readWidthState();

    // 恢复 1280 视口，验证面板保持刚在窄窗口拖拽落盘的新偏好（~400），不再跳回 500
    await page.setViewportSize({ width: 1280, height: 900 });
    await sleep(450);
    const b4AfterRestore = await readWidthState();

    const b4Ok =
      b4Widened.rectW > b4Shrunk.rectW + 20 &&
      b4Widened.storageW === Math.round(b4Widened.rectW) &&
      b4Widened.mirrorW === Math.round(b4Widened.rectW) &&
      Number(b4Widened.dataWidth) === Math.round(b4Widened.rectW) &&
      Math.abs(b4AfterRestore.rectW - b4Widened.storageW) <= 1 &&
      b4AfterRestore.storageW === b4Widened.storageW;
    rec.record(
      'P-B4-narrow-manual-drag-persists',
      b4Ok,
      JSON.stringify({ edgeProbeRight10: b4EdgeProbe, shrunk: b4Shrunk, widened: b4Widened, afterRestore1280: b4AfterRestore }),
    );
    // B5: 拖拽起点用当前显示宽度（effW）——窄窗口收拢态下轻拖也立即响应、无死区；
    //   松手后把实际显示宽度落盘（用户显式选择）。修复前：起点=偏好值(500)，收拢态(374)下
    //   向右轻拖 10px 时 clamp(500-10,360,374)=374 完全不动（死区），松手却把 374 落盘。
    //   场景：偏好 ~500、视口 440（显示收拢 ~424）→ 向右轻拖 10px → 显示应从 ~424 缩到 ~414，
    //   且与存储/镜像一致；再恢复 1280 → 保持该新偏好（不跳回 500）。
    await page.setViewportSize({ width: 440, height: 844 });
    await sleep(450);
    const b5Before = await readWidthState();
    await dragResizeBy(10);
    const b5After = await readWidthState();
    await page.setViewportSize({ width: 1280, height: 900 });
    await sleep(450);
    const b5Restore = await readWidthState();
    const b5Ok =
      Math.abs(b5Before.rectW - (Math.min(b5Before.storageW, 440 - 16))) <= 1 &&
      Math.abs(b5After.rectW - b5Before.rectW) >= 5 && // 轻拖 10px 即生效（≥5px 容差），无死区
      b5After.rectW < b5Before.rectW && // 向右拖=变窄
      b5After.storageW === Math.round(b5After.rectW) &&
      b5After.mirrorW === b5After.storageW &&
      Math.abs(b5Restore.rectW - b5After.storageW) <= 1 &&
      b5Restore.storageW === b5After.storageW;
    rec.record(
      'P-B5-drag-origin-is-effective-width',
      b5Ok,
      JSON.stringify({ before440: b5Before, afterDrag10: b5After, restore1280: b5Restore }),
    );
  } finally {
    await restore();
    await clearSessionStorage(ctrl);
  }
  } finally {
    for (const res of streams) res.destroy();
    await ctx.close();
    await new Promise((r) => mock.close(r));
  }

const ok = rec.finish();
process.exit(ok ? 0 : 1);
