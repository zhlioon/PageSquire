// 面板后台任务提醒判定的单元回归（D 规则口径）：提醒项 = 「没看过」的 ready（转写结果）
// 与 failed（失败），运行中一律不算；「看过」= ps.taskCardSeen 有条目（进入后台任务批量
// 落盘 / 对话里读到笔记卡片逐张落盘）；重排队清条目由存储层覆盖。R2 露出阈值、D4 升级
// 迁移纯函数与 R11 防死提醒判定。
// 在内存中编译真实 TS 模块，不写构建文件或既有 QA 产物。
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const bundle = await build({
  entryPoints: [path.join(root, 'src/content/task-reminder.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  logLevel: 'silent',
});
const {
  isTaskReminderItem,
  taskReminderCount,
  isTaskUnseen,
  isTaskCardUnread,
  isNoteCardReadEnough,
  taskSeenMigrationIds,
  findUnsurfaceableReadyIds,
  RUNNING_STAGES,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const task = (status, updatedAt = 1000, extra = {}) => ({ id: `t-${status}`, status, updatedAt, bvid: '', ...extra });
const ctx = (seen = {}, unsurfaceable) => ({ seen, ...(unsurfaceable ? { unsurfaceable } : {}) });
const checks = [
  ['D1 ready 且没看过 → 计入（没看过的转写结果）', () => {
    assert.equal(isTaskReminderItem(task('ready', 99999), ctx({})), true);
    assert.equal(isTaskUnseen(task('ready', 99999), ctx({})), true);
  }],
  ['D1 ready 且已看表有条目 → 不计入（看过即消）', () => {
    assert.equal(isTaskReminderItem(task('ready', 1000), ctx({ 't-ready': 5000 })), false);
    assert.equal(isTaskUnseen(task('ready', 1000), { 't-ready': 5000 }), false);
  }],
  ['D1 failed 且没看过 → 计入；已有条目 → 不计入（新规则：失败与已看表相关）', () => {
    assert.equal(isTaskReminderItem(task('failed', 1000), ctx({})), true);
    assert.equal(isTaskReminderItem(task('failed', 1000), ctx({ 't-failed': 99999 })), false);
    assert.equal(isTaskUnseen(task('failed', 1000), { 't-failed': 99999 }), false);
  }],
  ['D1 运行中各阶段 → 一律不计入（即便没看过）', () => {
    for (const status of ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest']) {
      assert.equal(isTaskReminderItem(task(status, 1000), ctx({})), false, status);
      assert.equal(isTaskUnseen(task(status, 1000), ctx({})), false, status);
    }
    assert.deepEqual(RUNNING_STAGES.slice().sort(), ['fetching', 'queued', 'tagging', 'transcribing', 'waiting-rest', 'writing']);
  }],
  ['D1 done → 不计入（存入笔记后不再提醒，与已看表无关）', () => {
    assert.equal(isTaskReminderItem(task('done', 99999), ctx({})), false);
    assert.equal(isTaskUnseen(task('done', 99999), ctx({})), false);
  }],
  ['D1 cancelled → 不计入', () => {
    assert.equal(isTaskReminderItem(task('cancelled', 99999), ctx({})), false);
    assert.equal(isTaskUnseen(task('cancelled', 99999), ctx({})), false);
  }],
  ['R8 首帧防误报：已看表未读回（null）→ 一律不计入', () => {
    assert.equal(isTaskCardUnread(task('ready'), null), false);
    assert.equal(isTaskUnseen(task('ready'), null), false);
    assert.equal(isTaskUnseen(task('failed'), null), false);
    assert.equal(isTaskReminderItem(task('ready', 99999), ctx(null)), false);
    assert.equal(taskReminderCount([task('ready'), task('failed')], ctx(null)), 0);
  }],
  ['逐条记录：已看只清自己，其它没看过的继续提醒', () => {
    const a = { ...task('ready'), id: 't-a' };
    const b = { ...task('ready'), id: 't-b' };
    const f = { ...task('failed'), id: 't-f' };
    assert.equal(taskReminderCount([a, b, f], ctx({ 't-a': 1 })), 2);
    assert.equal(taskReminderCount([a, b, f], ctx({ 't-a': 1, 't-b': 2, 't-f': 3 })), 0);
  }],
  ['D1 计数 = 没看过的 ready + failed 之和（运行中/done/cancelled 不计）', () => {
    const tasks = [
      { ...task('ready', 2000), id: 'r1' }, // 没看过，计入
      { ...task('ready', 1000), id: 'r2' }, // 已看，不计
      task('done', 2000), // 存入笔记，不计
      task('cancelled', 2000), // 不计
      task('queued', 1000), // 运行中，不计
      task('transcribing', 1000), // 运行中，不计
      task('failed', 1000), // 没看过的失败，计入
      { ...task('failed', 500), id: 'f2' }, // 已看过的失败，不计
    ];
    assert.equal(taskReminderCount(tasks, ctx({ r2: 5000, f2: 400 })), 2);
    assert.equal(taskReminderCount([], ctx({})), 0);
    assert.equal(taskReminderCount(tasks, ctx(null)), 0); // R8：未读回时全按没有未看项
  }],
  ['R11：永远无法出现卡片的 ready 任务不计入（防死提醒）', () => {
    const stuck = { ...task('ready'), id: 't-stuck', noteBody: '   ' };
    const ok = { ...task('ready'), id: 't-ok', noteBody: '正文' }; // ensureCard 可补卡 → 不算死提醒
    assert.deepEqual(findUnsurfaceableReadyIds([stuck, ok], [{ messages: [] }]), new Set(['t-stuck']));
    assert.equal(isTaskReminderItem(stuck, ctx({}, new Set(['t-stuck']))), false);
    assert.equal(isTaskReminderItem(ok, ctx({}, new Set(['t-stuck']))), true);
  }],
  ['R11：任何会话里有卡片、或 noteBody 可补卡 → 不算死提醒', () => {
    const withCard = { ...task('ready'), id: 't-card', noteBody: undefined };
    const withBody = { ...task('ready'), id: 't-body', noteBody: '正文' };
    const sessions = [{ messages: [{ role: 'assistant', content: '', ts: 0, note: { taskId: 't-card' } }] }];
    assert.deepEqual(findUnsurfaceableReadyIds([withCard, withBody], sessions), new Set());
  }],
  ['R11：非 ready 状态不进排除集（failed 提醒由进入后台任务清除，无死提醒）', () => {
    const failed = { ...task('failed'), id: 't-f', noteBody: undefined };
    assert.deepEqual(findUnsurfaceableReadyIds([failed], [{ messages: [] }]), new Set());
  }],
  ['R2 阈值：露出 ≥ min(卡高/2, 阅读区高/2) 算读到，只露一两像素不算', () => {
    assert.equal(isNoteCardReadEnough(150, 300, 800), true); // 恰好卡高一半
    assert.equal(isNoteCardReadEnough(149.9, 300, 800), false); // 差一点
    assert.equal(isNoteCardReadEnough(2, 300, 800), false); // 一两像素
    assert.equal(isNoteCardReadEnough(400, 1000, 800), true); // 巨卡按阅读区一半放宽
    assert.equal(isNoteCardReadEnough(399, 1000, 800), false);
    assert.equal(isNoteCardReadEnough(0, 300, 800), false); // 完全不可见
    assert.equal(isNoteCardReadEnough(150, 0, 800), false); // 几何异常不判读
    assert.equal(isNoteCardReadEnough(150, 300, 0), false);
  }],
  ['D4 迁移：全部 ready 与 failed 都进迁移清单（含 review 之外的终态边界）', () => {
    const ids = taskSeenMigrationIds([
      { ...task('ready'), id: 'a' },
      { ...task('failed'), id: 'b' },
      { ...task('done'), id: 'c' },
      { ...task('cancelled'), id: 'd' },
      { ...task('queued'), id: 'e' },
      { ...task('transcribing'), id: 'f' },
    ]);
    assert.deepEqual(ids.sort(), ['a', 'b']);
  }],
  ['D4 迁移：空任务表 → 空清单（只写版本标记）', () => {
    assert.deepEqual(taskSeenMigrationIds([]), []);
  }],
];

let failures = 0;
for (const [name, check] of checks) {
  try {
    check();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}\n${error.message}`);
  }
}
console.log(`${checks.length - failures}/${checks.length} 通过`);
if (failures) process.exitCode = 1;
