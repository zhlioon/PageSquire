// 面板后台任务提醒判定的单元回归：转写完成（ready）纳入「新完成」提醒，ack 时间界
// 决定 ready 是否计入，done/cancelled 不再提醒，运行中/失败照旧计入。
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
const { isTaskReminderItem, taskReminderCount, RUNNING_STAGES } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`
);

const task = (status, updatedAt = 1000) => ({ id: `t-${status}`, status, updatedAt, bvid: '' });
const checks = [
  ['ready 且晚于 ackAt → 计入', () => {
    assert.equal(isTaskReminderItem(task('ready', 2000), 1000), true);
  }],
  ['ready 但不晚于 ackAt → 不计入', () => {
    assert.equal(isTaskReminderItem(task('ready', 1000), 1000), false);
    assert.equal(isTaskReminderItem(task('ready', 500), 1000), false);
  }],
  ['ready 且 ackAt 未设置（按 0）→ 计入', () => {
    assert.equal(isTaskReminderItem(task('ready', 1), 0), true);
  }],
  ['首帧防误报：ackAt 为 +∞ 时 ready → 不计入', () => {
    assert.equal(isTaskReminderItem(task('ready', 2000), Number.POSITIVE_INFINITY), false);
  }],
  ['done → 不计入（存入笔记后不再提醒）', () => {
    assert.equal(isTaskReminderItem(task('done', 99999), 1000), false);
  }],
  ['cancelled → 不计入', () => {
    assert.equal(isTaskReminderItem(task('cancelled', 99999), 1000), false);
  }],
  ['运行中各阶段 → 照旧计入', () => {
    for (const status of ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest']) {
      assert.equal(isTaskReminderItem(task(status, 1000), 1000), true, status);
    }
    assert.deepEqual(RUNNING_STAGES.slice().sort(), ['fetching', 'queued', 'tagging', 'transcribing', 'waiting-rest', 'writing']);
  }],
  ['failed → 照旧计入（不受 ack 影响）', () => {
    assert.equal(isTaskReminderItem(task('failed', 1000), 99999), true);
  }],
  ['计数 = 运行中 + 失败 + 新完成之和', () => {
    const tasks = [
      task('ready', 2000), // 新完成，计入
      task('ready', 1000), // 已 ack，不计
      task('done', 2000), // 存入笔记，不计
      task('cancelled', 2000), // 不计
      task('queued', 1000), // 运行中，计入
      task('transcribing', 1000), // 运行中，计入
      task('failed', 1000), // 失败，计入
    ];
    assert.equal(taskReminderCount(tasks, 1000), 4);
    assert.equal(taskReminderCount([], Number.POSITIVE_INFINITY), 0);
    assert.equal(taskReminderCount(tasks, Number.POSITIVE_INFINITY), 3);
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
