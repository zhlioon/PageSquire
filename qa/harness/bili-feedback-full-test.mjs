// 弹幕「一次读全」定向回归。所有网络响应均来自本测试的确定性夹具，不联网、不读取用户数据。
// 覆盖：68 段长视频分批顺序读全（每段恰好请求一次、只有全部尝试完才 complete）、
// -352 限流立即停批且之后零请求（可断点续读）、单段其他失败重试一次后记失败继续、
// 失败分段续读补读/断网中断不推进断点、单批请求上限（24）、单批时间预算、
// 原文留存上限（丢最早原文、统计与计数保留）、超时兜底返回进度、外部取消传播；
// 以及不带 full 的现有请求序列与基线一致。
// 运行：node qa/harness/bili-feedback-full-test.mjs
//   PS_SRC_ROOT=<源码根目录>  指定要打包的源码根目录（默认本 worktree 根目录），
//                             用于对改动前基线的反向验证：基线没有读全模块，读全用例逐条
//                             以「基线没有读全能力」记 FAIL；「不带 full 行为不变」用例照常
//                             打包真实 readBiliFeedback 并应当通过。
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';

const root = path.resolve(import.meta.dirname, '../..');
const srcRoot = process.env.PS_SRC_ROOT ? path.resolve(process.env.PS_SRC_ROOT) : root;
const require = createRequire(path.join(import.meta.dirname, '../../package.json'));
const { build } = require('esbuild');
const scratch = path.join(root, '.scratch');
await fs.mkdir(scratch, { recursive: true });
const temporary = await fs.mkdtemp(path.join(scratch, 'bili-feedback-full-'));
const originalFetch = globalThis.fetch;
let passed = 0;
let failed = 0;

async function check(name, run) {
  try {
    await run();
    passed++;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed++;
    console.log(`FAIL ${name}`);
    console.log(`  -> ${error.message ?? error}`);
  }
}

// 读全入口可能不存在（基线）：缺失时逐条以明确原因记 FAIL，普通入口照常打包。
let readBiliFeedbackFull = null;
let readBiliFeedback = null;
{
  const importFrom = (contents) => build({
    stdin: { contents, resolveDir: srcRoot, loader: 'ts' },
    bundle: true, write: false, platform: 'browser', format: 'esm', target: 'es2022', logLevel: 'silent',
  }).then((result) => import(`data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString('base64')}`));
  try {
    const mod = await importFrom(`
import { readBiliFeedbackFull } from './src/lib/bili-feedback-full';
import { readBiliFeedback } from './src/lib/bili-feedback';
export { readBiliFeedbackFull, readBiliFeedback };
`);
    readBiliFeedbackFull = mod.readBiliFeedbackFull;
    readBiliFeedback = mod.readBiliFeedback;
  } catch {
    const mod = await importFrom(`
import { readBiliFeedback } from './src/lib/bili-feedback';
export { readBiliFeedback };
`);
    readBiliFeedback = mod.readBiliFeedback;
  }
}
const requireFull = () => {
  if (!readBiliFeedbackFull) throw new Error('基线没有读全能力：readBiliFeedbackFull 导出不存在');
  return readBiliFeedbackFull;
};

const json = (data) => new Response(JSON.stringify({ code: 0, data }), { headers: { 'content-type': 'application/json' } });
const limited = () => new Response(JSON.stringify({ code: -352, message: '请求被限流', data: null }), { headers: { 'content-type': 'application/json' } });
const serverError = () => new Response('server error', { status: 500 });
const networkDown = () => { throw new TypeError('Failed to fetch'); }

function integer(value) {
  let n = BigInt(value);
  const bytes = [];
  do {
    let byte = Number(n & 127n);
    n >>= 7n;
    if (n) byte |= 128;
    bytes.push(byte);
  } while (n);
  return bytes;
}
const numberField = (field, value) => [...integer(field * 8), ...integer(value)];
const textField = (field, text) => {
  const bytes = [...new TextEncoder().encode(text)];
  return [...integer(field * 8 + 2), ...integer(bytes.length), ...bytes];
};
function dm(id, position, text) {
  const bytes = [...numberField(1, id), ...numberField(2, Math.round(position * 1000)), ...numberField(3, 1),
    ...numberField(4, 25), ...numberField(5, 0xff0000), ...textField(6, 'anonymous-hash'),
    ...textField(7, text), ...numberField(8, 1700000000)];
  return [10, ...integer(bytes.length), ...bytes];
}
const packet = (rows) => new Response(new Uint8Array(rows.flat()));

const video = { aid: 100, bvid: 'BV1TEST', title: '读全测试视频', pages: [{ page: 1, cid: 200, duration: 900 }] };
const base = { ref: { bvid: 'BV1TEST', page: 1 }, url: 'https://www.bilibili.com/video/BV1TEST', title: '读全测试视频' };
const fullRequest = { ...base, kind: 'danmaku', full: true };

let calls = [];
let segCalls = [];
let route = () => { throw new Error('Unconfigured route'); };
globalThis.fetch = async (input, options = {}) => {
  options.signal?.throwIfAborted();
  const url = new URL(String(input));
  calls.push(url);
  if (url.pathname.endsWith('/nav')) return json({ wbi_img: { img_url: 'https://example.com/abcdefghijklmnopqrstuvwxyzABCDEF.png', sub_url: 'https://example.com/GHIJKLMNOPQRSTUVWXYZ0123456789ab.png' } });
  if (url.pathname.endsWith('/view')) return json(video);
  if (url.pathname.endsWith('seg.so')) {
    segCalls.push(url.searchParams.get('segment_index'));
    return route(url, options);
  }
  throw new Error(`unexpected fetch: ${url.href}`);
};

const reset = (duration) => {
  calls = [];
  segCalls = [];
  video.pages[0].duration = duration;
};

/** 测试时钟：wait 直接推进假时钟；夹具可用 advanceMicros 推进以触发时间预算。 */
function timings({ batchTimeBudgetMs, advancePerFetch = 0 } = {}) {
  let clock = 0;
  return {
    requestGapMs: 0,
    throttleRetryWaitMs: 0,
    ...(batchTimeBudgetMs !== undefined ? { batchTimeBudgetMs } : {}),
    now: () => clock,
    wait: async (ms) => { clock += ms; },
    advancePerFetch,
    bump: (ms) => { clock += ms; },
    clock: () => clock,
  };
}

const segText = (segment) => `分段 ${segment} 原文`;
const healthyRoute = async (url) => {
  const segment = Number(url.searchParams.get('segment_index'));
  return packet([dm(segment, (segment - 1) * 360 + 10, segText(segment))]);
};

try {
  await check('68段长视频分三批顺序读全：每次24段、每段恰好一次、读完全部才complete', async () => {
    reset(68 * 360);
    video.stat = { reply: 10, danmaku: 999999 };
    route = healthyRoute;
    const timings1 = timings();
    const { snapshot: first } = await requireFull()(fullRequest, undefined, undefined, { timings: timings1 });
    assert.deepEqual(segCalls, Array.from({ length: 24 }, (_, i) => String(i + 1)), '第一批按顺序请求1..24段');
    assert.equal(first.complete, false);
    assert.equal(first.key, 'danmaku-full:200');
    assert.equal(first.sampled, false);
    assert.equal(first.range.from, 0);
    assert.deepEqual([first.full.totalUnits, first.full.nextUnit, first.full.doneUnits.at(-1)], [68, 25, 24]);
    assert.deepEqual([first.full.failedUnits.length, first.full.blockedUnits.length, first.full.batches, first.full.readCount], [0, 0, 1, 24]);
    assert.equal(first.readCount, 24);
    assert.equal(first.latestBatchIds.length, 24);
    assert(first.coverage.includes('本分P共 68 个 6 分钟分段'));
    assert(first.coverage.includes('已按顺序读完 24/68 段'));
    assert(first.coverage.includes('尚未读取第 25–68 段'));
    assert(first.coverage.includes('该视频共 999999 条弹幕'));
    assert(first.coverage.includes('不保证等于站点统计的总数'));
    assert(first.coverage.includes('本次读到第 1–24 段'));
    assert(!first.truncated === false);

    const { snapshot: second } = await requireFull()({ ...fullRequest, append: true }, first, undefined, { timings: timings() });
    assert.deepEqual(segCalls.slice(24), Array.from({ length: 24 }, (_, i) => String(i + 25)));
    assert.equal(second.complete, false);
    assert.deepEqual([second.full.nextUnit, second.full.doneUnits.length, second.full.readCount], [49, 48, 48]);

    const { snapshot: final } = await requireFull()({ ...fullRequest, append: true }, second, undefined, { timings: timings() });
    assert.deepEqual(segCalls.slice(48), Array.from({ length: 20 }, (_, i) => String(i + 49)));
    assert.equal(final.complete, true);
    assert.equal(final.full.nextUnit, 69);
    assert.deepEqual(final.full.doneUnits.length, 68);
    assert.equal(segCalls.length, 68, '全程每段恰好请求一次');
    assert.deepEqual([...new Set(segCalls)].length, 68, '无重复分段');
    assert.equal(final.readCount, 68);
    assert(final.coverage.includes('全量读取完成'));
    assert(final.coverage.includes('已按顺序读完 68/68 段'));
    assert(final.coverage.includes('已覆盖 0:00–408:00'));
    assert.equal(final.timeBins.reduce((sum, bin) => sum + bin.count, 0), 68);
    assert.equal(final.warnings.length, 0);
    assert.equal(final.latestBatchIds.length, 20, '最后一批只带本批新记录');
    assert(final.records.some((record) => record.text === segText(68)));
    assert(!final.coverage.includes('startSec') && !final.coverage.includes('endSec'));
    assert(!final.coverage.includes('append') && !final.coverage.includes('latestBatch'));
    assert(!final.warnings.join('\n').includes('startSec'));
    delete video.stat;
  });

  await check('单批请求上限：30段视频第一批停在24段，append读余下6段', async () => {
    reset(30 * 360);
    route = healthyRoute;
    const { snapshot: first } = await requireFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.equal(segCalls.length, 24);
    assert.equal(first.full.nextUnit, 25);
    assert.equal(first.complete, false);
    const { snapshot: final } = await requireFull()({ ...fullRequest, append: true }, first, undefined, { timings: timings() });
    assert.equal(segCalls.length, 30);
    assert.equal(final.complete, true);
    assert.deepEqual(segCalls.slice(24), ['25', '26', '27', '28', '29', '30']);
  });

  await check('限流：第5段两次-352后立即停批、之后零请求、标记被限流，续读从断点读完', async () => {
    reset(8 * 360);
    let seg5Attempts = 0;
    route = async (url) => {
      const segment = Number(url.searchParams.get('segment_index'));
      if (segment === 5) {
        seg5Attempts++;
        return limited();
      }
      return packet([dm(segment, (segment - 1) * 360 + 10, segText(segment))]);
    };
    const { snapshot: first } = await requireFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.equal(seg5Attempts, 2, '第5段等待后重试一次');
    assert.deepEqual(segCalls, ['1', '2', '3', '4', '5', '5'], '重试仍被拒后立即停批，之后零请求');
    assert.equal(first.complete, false);
    assert.deepEqual(first.full.blockedUnits, [5]);
    assert.deepEqual(first.full.doneUnits, [1, 2, 3, 4]);
    assert.equal(first.full.nextUnit, 5);
    assert.equal(first.full.throttled, true);
    assert(first.coverage.includes('被限流未读分段：第 5 段'));
    assert(first.coverage.includes('被限流中断'));
    assert(first.warnings.some((text) => text.includes('B站暂时限制读取未读完')));
    assert(!first.warnings.join('\n').includes('未读完：'));

    route = healthyRoute;
    const { snapshot: resumed } = await requireFull()({ ...fullRequest, append: true }, first, undefined, { timings: timings() });
    assert.deepEqual(segCalls.slice(6), ['5', '6', '7', '8'], '从断点第5段继续，不重复已读段');
    assert.equal(resumed.complete, true);
    assert.deepEqual(resumed.full.blockedUnits, [], '恢复后清空被限流标记');
    assert.equal(resumed.full.throttled, false);
    assert.deepEqual(resumed.full.doneUnits, [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.equal(segCalls.filter((n) => n === '5').length, 3, '第5段共3次请求：两次限流+断点续读');
    assert(resumed.coverage.includes('全量读取完成'));
    assert.equal(resumed.readCount, 8);
  });

  await check('其他失败：单段两次失败记入失败分段并继续；续读补读一轮，仍失败则到末尾收尾', async () => {
    reset(8 * 360);
    route = async (url) => {
      const segment = Number(url.searchParams.get('segment_index'));
      if (segment === 3) return serverError();
      return packet([dm(segment, (segment - 1) * 360 + 10, segText(segment))]);
    };
    const { snapshot: first } = await requireFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.deepEqual(segCalls, ['1', '2', '3', '3', '4', '5', '6', '7', '8'], '失败段重试一次后继续读后面分段');
    assert.equal(first.complete, false, '有未补读的失败分段时不宣告完成');
    assert.equal(first.truncated, true, '有缺口时目录行如实标注');
    assert.deepEqual(first.full.failedUnits.map((item) => [item.unit, item.retried]), [[3, false]]);
    assert.deepEqual(first.full.doneUnits, [1, 2, 4, 5, 6, 7, 8]);
    assert.equal(first.readCount, 7);
    assert(first.coverage.includes('全量读取进行中'));
    assert(first.coverage.includes('失败分段：第 3 段'));

    const { snapshot: retried } = await requireFull()({ ...fullRequest, append: true }, first, undefined, { timings: timings() });
    assert.deepEqual(segCalls.slice(9), ['3', '3'], '续读只补读失败分段，不再重复已读段');
    assert.equal(retried.complete, true, '补读一轮仍失败后按「已尝试完全部分段」收尾');
    assert.equal(retried.full.failedUnits[0].retried, true);
    assert(retried.coverage.includes('全量读取已到末尾'));
    assert(retried.coverage.includes('另有 1 段读取失败（第 3 段）'));
    assert(retried.coverage.includes('第 3 段已重试仍失败'));
    assert(retried.warnings[0].includes('续读补读后仍失败'));
    assert.equal(retried.truncated, true);

    const { snapshot: again } = await requireFull()({ ...fullRequest, append: true }, retried, undefined, { timings: timings() });
    assert.equal(segCalls.length, 11, '已重试仍失败的分段不再重复请求');
    assert.equal(again.complete, true);
    assert.equal(again.readCount, 7);
  });

  await check('补读成功：续读把上次失败的分段读回来并清空失败标记', async () => {
    reset(8 * 360);
    let failSeg3 = true;
    route = async (url) => {
      const segment = Number(url.searchParams.get('segment_index'));
      if (segment === 3 && failSeg3) return serverError();
      return packet([dm(segment, (segment - 1) * 360 + 10, segText(segment))]);
    };
    const { snapshot: first } = await requireFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.deepEqual(first.full.failedUnits.map((item) => item.unit), [3]);
    failSeg3 = false;
    const { snapshot: recovered } = await requireFull()({ ...fullRequest, append: true }, first, undefined, { timings: timings() });
    assert.deepEqual(segCalls.slice(9), ['3'], '续读只请求失败分段');
    assert.equal(recovered.complete, true);
    assert.deepEqual(recovered.full.failedUnits, [], '补读成功后清空失败标记');
    assert.deepEqual([...recovered.full.doneUnits].sort((a, b) => a - b), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert(recovered.coverage.includes('全量读取完成'));
    assert.equal(recovered.warnings.length, 0);
    assert.equal(recovered.readCount, 8);
  });

  await check('整批服务器应答500：按分段失败推进断点，补读一轮仍失败后收尾', async () => {
    reset(8 * 360);
    route = async () => serverError();
    const { snapshot: first } = await requireFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.deepEqual(segCalls, ['1', '1', '2', '2', '3', '3', '4', '4', '5', '5', '6', '6', '7', '7', '8', '8'],
      '每段两次尝试后继续（服务器有应答，不算网络中断）');
    assert.equal(first.complete, false);
    assert.equal(first.full.interrupted, false, '拿到了服务器应答，不算中断');
    assert.equal(first.full.nextUnit, 9, '断点照常推进');
    assert.equal(first.full.failedUnits.length, 8);
    assert(first.coverage.includes('另有 8 段读取失败'));

    const { snapshot: retried } = await requireFull()({ ...fullRequest, append: true }, first, undefined, { timings: timings() });
    assert.deepEqual(segCalls.slice(16), ['1', '1', '2', '2', '3', '3', '4', '4', '5', '5', '6', '6', '7', '7', '8', '8'],
      '续读补读全部失败分段');
    assert.equal(retried.complete, true, '补读一轮仍失败（服务器应答）后到末尾收尾');
    assert(retried.full.failedUnits.every((item) => item.retried && !item.noResponse), '补读机会已消耗');
    assert(retried.coverage.includes('全量读取已到末尾'));
    assert(retried.coverage.includes('另有 8 段读取失败'));
    assert.equal(retried.readCount, 0);
  });

  await check('持续断网（fetch 抛 TypeError 无应答）：连续3次续读断点不动、补读机会不消耗，恢复后读全', async () => {
    reset(68 * 360);
    let down = true;
    route = async (url) => {
      if (down) return networkDown();
      return healthyRoute(url);
    };
    let previous;
    for (let turn = 0; turn < 4; turn++) {
      const request = turn === 0 ? fullRequest : { ...fullRequest, append: true };
      const { snapshot } = await requireFull()(request, previous, undefined, { timings: timings() });
      assert.equal(snapshot.complete, false, '第 ' + (turn + 1) + ' 次调用不应宣告完成');
      assert.equal(snapshot.full.interrupted, true, '第 ' + (turn + 1) + ' 次调用应判定中断');
      assert.equal(snapshot.full.nextUnit, 1, '第 ' + (turn + 1) + ' 次调用断点不动');
      assert.equal(snapshot.readCount, 0);
      assert(snapshot.full.failedUnits.every((item) => item.noResponse && !item.retried), '第 ' + (turn + 1) + ' 次调用后补读机会不消耗');
      assert(!snapshot.coverage.includes('失败分段') && !snapshot.coverage.includes('读取失败'),
        '第 ' + (turn + 1) + ' 次调用整批断网，coverage 不把断网分段写成「失败」');
      assert(!snapshot.coverage.includes('本次读到'), '整批零读入时不写「本次读到」');
      assert(snapshot.coverage.includes('全量读取中断'));
      previous = snapshot;
    }
    assert.equal(segCalls.length, 96, '4 次调用各 24 次请求（12 段 × 2 次）');
    assert.deepEqual([...new Set(segCalls)].map(Number).sort((a, b) => a - b),
      Array.from({ length: 12 }, (_, i) => i + 1), '只反复尝试第 1–12 段，绝不越过断点');

    down = false;
    let final = previous;
    let recoveryTurns = 0;
    while (!final.complete && recoveryTurns < 4) {
      const { snapshot } = await requireFull()({ ...fullRequest, append: true }, final, undefined, { timings: timings() });
      final = snapshot;
      recoveryTurns++;
    }
    assert.equal(final.complete, true, '恢复后继续读完全部 68 段');
    assert.deepEqual(final.full.failedUnits, [], '恢复后读全且无失败分段');
    assert.deepEqual([...final.full.doneUnits].sort((a, b) => a - b), Array.from({ length: 68 }, (_, i) => i + 1));
    assert.equal(final.readCount, 68);
    assert(final.coverage.includes('全量读取完成'));
    assert.equal(segCalls.length, 96 + 68, '恢复后补读 12 段并顺序读余下 56 段（跨 3 批）');
    assert.equal(recoveryTurns, 3, '第一批补读+读 13–24，再两批读完 25–68');
  });

  await check('中途断网：第 25 段起断开，断点停在 25 不推进，恢复后补读并读全', async () => {
    reset(30 * 360);
    let down = false;
    route = async (url) => {
      const segment = Number(url.searchParams.get('segment_index'));
      if (down && segment >= 25) return networkDown();
      return healthyRoute(url);
    };
    const { snapshot: first } = await requireFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.equal(first.complete, false);
    assert.equal(first.full.nextUnit, 25);

    down = true;
    const { snapshot: broken } = await requireFull()({ ...fullRequest, append: true }, first, undefined, { timings: timings() });
    assert.deepEqual(segCalls.slice(24), ['25', '25', '26', '26', '27', '27', '28', '28', '29', '29', '30', '30'],
      '断网批只含剩余的第 25–30 段，每段两次尝试后整批中断');
    assert.equal(broken.complete, false);
    assert.equal(broken.full.interrupted, true);
    assert.equal(broken.full.nextUnit, 25, '断点不前进，第 25–36 段不会被标成永久失败');
    assert(broken.full.failedUnits.every((item) => item.noResponse && !item.retried));
    assert.equal(broken.readCount, 24);
    assert(!broken.coverage.includes('失败分段') && !broken.coverage.includes('另有 6 段读取失败'),
      '途中断网：coverage 不把断网分段写成「失败」');
    assert(broken.coverage.includes('全量读取中断'), '本批没有读成功任何分段，按中断口径');
    assert(!broken.coverage.includes('本次读到'), '中断批次不写「本次读到」');
    assert(broken.warnings.every((text) => !text.includes('未读完：')), '中断批次 warnings 不列失败清单');

    down = false;
    const { snapshot: recovered } = await requireFull()({ ...fullRequest, append: true }, broken, undefined, { timings: timings() });
    assert.equal(recovered.complete, true);
    assert.deepEqual(recovered.full.failedUnits, [], '恢复后无失败分段');
    assert.deepEqual([...recovered.full.doneUnits].sort((a, b) => a - b), Array.from({ length: 30 }, (_, i) => i + 1));
    assert.equal(recovered.readCount, 30);
  });

  await check('单批时间预算：按注入时钟到点即停，进度与本次范围入快照', async () => {
    reset(40 * 360);
    const timing = timings({ batchTimeBudgetMs: 5000, advancePerFetch: 1200 });
    route = async (url) => {
      timing.bump(timing.advancePerFetch);
      return healthyRoute(url);
    };
    const { snapshot } = await requireFull()(fullRequest, undefined, undefined, { timings: timing });
    assert.equal(segCalls.length, 5, '时间预算内只读完5段');
    assert.equal(snapshot.complete, false);
    assert.equal(snapshot.full.nextUnit, 6);
    assert.deepEqual(snapshot.full.lastBatch, { from: 1, to: 5, throttled: false });
    assert(snapshot.coverage.includes('本次读到第 1–5 段'));
    assert(snapshot.coverage.includes('尚未读取第 6–40 段'));
  });

  await check('途中断网（前3段成功、第4段起断网）：「本次读到」只到第3段、不列失败清单、不催促立刻继续', async () => {
    reset(6 * 360);
    let down = true;
    route = async (url) => {
      const segment = Number(url.searchParams.get('segment_index'));
      if (down && segment >= 4) return networkDown();
      return healthyRoute(url);
    };
    const { snapshot: first } = await requireFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.deepEqual(first.full.doneUnits, [1, 2, 3]);
    assert.equal(first.complete, false);
    assert(!first.coverage.includes('失败分段') && !first.coverage.includes('读取失败'),
      '请求发不出去的分段不写成「失败」');
    assert(first.coverage.includes('本次读到第 1–3 段'), '「本次读到」只统计读成功的分段');
    assert(first.coverage.includes('第 4–6 段这次没读到（可能是网络问题），继续读取时会先补读'));
    assert(!first.coverage.includes('这些分段没有读到的原文存在缺口'), '没拿到应答的缺口不按「读取失败」口径写');

    down = false;
    const { snapshot: recovered } = await requireFull()({ ...fullRequest, append: true }, first, undefined, { timings: timings() });
    assert.equal(recovered.complete, true);
    assert.deepEqual(recovered.full.failedUnits, []);
    assert.equal(recovered.readCount, 6);
    assert(recovered.coverage.includes('全量读取完成'));
  });

  await check('原文留存保险丝：超出后丢最早原文，累计读取数与时间分布保留且coverage说明', async () => {
    reset(360);
    // 路 C 后单批留存降级为保险丝（50000 条），造 51000 条触发丢弃 1000 条最早原文
    const total = 51_000;
    route = async () => packet(Array.from({ length: total }, (_, i) => dm(i + 1, i * 0.1, `第${i + 1}条原文`)));
    const { snapshot } = await requireFull()(fullRequest, undefined, undefined, { timings: timings() });
    assert.equal(snapshot.complete, true);
    assert.equal(snapshot.readCount, total, '累计读取数不随原文丢弃减少');
    assert.equal(snapshot.records.length, 50_000, '保留末尾50000条原文');
    assert.equal(snapshot.records[0].id, '1001', '丢弃的是最早分段的原文');
    assert.equal(snapshot.scannedCount, total);
    assert.equal(snapshot.timeBins.reduce((sum, bin) => sum + bin.count, 0), total, '时间分布统计保留');
    assert(snapshot.warnings.some((text) => text.includes('最早的 1000 条原文已丢弃')));
    assert(snapshot.coverage.includes('原文留存已达上限'));
    assert.equal(snapshot.truncated, true);
    const { snapshot: resume } = await requireFull()({ ...fullRequest, append: true }, snapshot, undefined, { timings: timings() });
    assert.equal(resume.complete, true, '已读完再append不重复请求且保持完成');
    assert.equal(segCalls.length, 1, '全部读完后续读不再发分段请求');
    assert.equal(resume.readCount, total);
  });

  await check('外层定时器兜底：单批超时不抛错，返回已取得进度并说明', async () => {
    reset(40 * 360);
    route = async (url, options = {}) => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      options.signal?.throwIfAborted();
      return healthyRoute(url);
    };
    const { snapshot } = await requireFull()(fullRequest, undefined, undefined, { timings: timings(), timerMs: 80 });
    assert.equal(snapshot.complete, false);
    assert(snapshot.warnings.some((text) => text.includes('单批时间上限')));
    assert(snapshot.coverage.includes('本次读取达到单批时间上限'));
    assert(snapshot.full.nextUnit === 1 || snapshot.full.doneUnits.length === 0, '超时批次不误记已读分段');
  });

  await check('外部取消信号阻止读全', async () => {
    reset(8 * 360);
    const controller = new AbortController();
    controller.abort(new Error('测试停止'));
    await assert.rejects(
      requireFull()(fullRequest, undefined, controller.signal, { timings: timings() }),
      /测试停止/,
    );
  });

  await check('不带full的现有行为不变：整片均匀抽样与窗口读取的请求序列同基线', async () => {
    reset(20 * 360);
    route = healthyRoute;
    const sampled = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'all' });
    assert.equal(segCalls.length, 12, '整片读取仍均匀抽样12段');
    assert.deepEqual(segCalls, ['1', '2', '4', '6', '7', '9', '11', '13', '14', '16', '18', '20']);
    assert.equal(sampled.key.startsWith('danmaku:200:all:0:'), true);
    assert.equal(sampled.sampled, true);
    assert(sampled.coverage.includes('均匀扫描了其中 12 个'));
    assert(!sampled.coverage.includes('全量读取'));
    assert.equal(sampled.full, undefined);

    segCalls = [];
    const explicitFalse = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'all', full: false });
    assert.deepEqual(segCalls, ['1', '2', '4', '6', '7', '9', '11', '13', '14', '16', '18', '20'], 'full=false 与基线序列一致');
    assert.equal(explicitFalse.full, undefined);

    segCalls = [];
    const windowed = await readBiliFeedback({ ...base, kind: 'danmaku', scope: 'window', position: 350 });
    assert.deepEqual(segCalls, ['1', '2']);
    assert.equal(windowed.records.length, 1, '窗口筛选行为与基线一致');
    assert.equal(windowed.complete, true);
    assert.equal(windowed.records[0].position, 370);
  });

  console.log(`SUMMARY ${passed}/${passed + failed} passed`);
  if (failed) process.exitCode = 1;
} finally {
  globalThis.fetch = originalFetch;
  const resolved = await fs.realpath(temporary);
  if (path.dirname(resolved).toLowerCase() !== (await fs.realpath(scratch)).toLowerCase() || !path.basename(resolved).startsWith('bili-feedback-full-')) throw new Error('Unexpected temporary directory');
  await fs.rm(resolved, { recursive: true, force: true });
}
