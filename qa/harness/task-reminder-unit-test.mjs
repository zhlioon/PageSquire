// 面板后台任务提醒判定的单元回归（逐任务已读表口径）：「未读的转写卡片」（ready 且卡片未在
// 对话里读到）计入提醒并逐张清除；打开任务层不再整体清除（面板不再消费 ps.taskAckAt）；
// done/cancelled 不提醒，运行中/失败照旧；R2 露出阈值、R7 升级迁移与 R11 防死提醒判定。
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
  isTaskCardUnread,
  isNoteCardReadEnough,
  migrateTaskCardSeen,
  findUnsurfaceableReadyIds,
  RUNNING_STAGES,
} = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const task = (status, updatedAt = 1000, extra = {}) => ({ id: `t-${status}`, status, updatedAt, bvid: '', ...extra });
const ctx = (seen = {}, unsurfaceable) => ({ seen, ...(unsurfaceable ? { unsurfaceable } : {}) });
const checks = [
  ['ready 且未读到 → 计入（未读转写卡片）', () => {
    assert.equal(isTaskReminderItem(task('ready', 99999), ctx({})), true);
  }],
  ['ready 且已读到 → 不计入（R3：逐任务落盘清除）', () => {
    assert.equal(isTaskReminderItem(task('ready', 1000), ctx({ 't-ready': 5000 })), false);
  }],
  ['R8 首帧防误报：已读表未读回（null）→ ready 不计入', () => {
    assert.equal(isTaskCardUnread(task('ready'), null), false);
    assert.equal(isTaskReminderItem(task('ready', 99999), ctx(null)), false);
    assert.equal(taskReminderCount([task('ready')], ctx(null)), 0);
  }],
  ['R4 逐张记录：已读只清自己，其它未读卡片继续提醒', () => {
    const a = { ...task('ready'), id: 't-a' };
    const b = { ...task('ready'), id: 't-b' };
    assert.equal(taskReminderCount([a, b], ctx({ 't-a': 1 })), 1);
    assert.equal(taskReminderCount([a, b], ctx({ 't-a': 1, 't-b': 2 })), 0);
  }],
  ['done → 不计入（存入笔记后不再提醒，与已读表无关）', () => {
    assert.equal(isTaskReminderItem(task('done', 99999), ctx({})), false);
  }],
  ['cancelled → 不计入', () => {
    assert.equal(isTaskReminderItem(task('cancelled', 99999), ctx({})), false);
  }],
  ['运行中各阶段 → 照旧计入（即便已有已读条目也计入）', () => {
    for (const status of ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest']) {
      assert.equal(isTaskReminderItem(task(status, 1000), ctx({ [`t-${status}`]: 99999 })), true, status);
    }
    assert.deepEqual(RUNNING_STAGES.slice().sort(), ['fetching', 'queued', 'tagging', 'transcribing', 'waiting-rest', 'writing']);
  }],
  ['failed → 照旧计入（不受已读表影响）', () => {
    assert.equal(isTaskReminderItem(task('failed', 1000), ctx({ 't-failed': 99999 })), true);
  }],
  ['计数 = 运行中 + 失败 + 未读转写卡片之和', () => {
    const tasks = [
      { ...task('ready', 2000), id: 'r1' }, // 未读卡片，计入
      { ...task('ready', 1000), id: 'r2' }, // 已读到，不计
      task('done', 2000), // 存入笔记，不计
      task('cancelled', 2000), // 不计
      task('queued', 1000), // 运行中，计入
      task('transcribing', 1000), // 运行中，计入
      task('failed', 1000), // 失败，计入
    ];
    assert.equal(taskReminderCount(tasks, ctx({ r2: 5000 })), 4);
    assert.equal(taskReminderCount([], ctx({})), 0);
    assert.equal(taskReminderCount(tasks, ctx(null)), 3); // R8：未读回时只剩运行中+失败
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
  ['R11：非 ready 状态不进排除集', () => {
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
  ['R7 升级迁移：键已存在 → 原样透传不再迁移', () => {
    const existing = { 't-x': 1 };
    assert.deepEqual(migrateTaskCardSeen([task('ready', 100)], 99999, existing), { record: existing, migrated: false });
  }],
  ['R7 升级迁移：旧口径已清除的 ready（updatedAt ≤ ackAt）记为已读，未清除的保持未读', () => {
    const acked = { ...task('ready', 1000), id: 't-acked' };
    const fresh = { ...task('ready', 2000), id: 't-fresh' };
    const doneT = { ...task('done', 500), id: 't-done' };
    const failedT = { ...task('failed', 500), id: 't-failed' };
    const { record, migrated } = migrateTaskCardSeen([acked, fresh, doneT, failedT], 1000, undefined);
    assert.equal(migrated, true);
    assert.deepEqual(record, { 't-acked': 1000 }); // 只补 ready 且 ≤ 界的
    // 迁移后按新口径判定：已清除的不亮，未清除的亮
    assert.equal(isTaskReminderItem(acked, ctx(record)), false);
    assert.equal(isTaskReminderItem(fresh, ctx(record)), true);
  }],
  ['R7 升级迁移：taskAckAt 未设置按 0（updatedAt ≤ 0 视为已清除）', () => {
    const old = { ...task('ready', 0), id: 't-old0' };
    const newer = { ...task('ready', 1), id: 't-new1' };
    const { record } = migrateTaskCardSeen([old, newer], undefined, undefined);
    assert.deepEqual(record, { 't-old0': 0 });
    assert.equal(isTaskReminderItem(old, ctx(record)), false);
    assert.equal(isTaskReminderItem(newer, ctx(record)), true);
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
