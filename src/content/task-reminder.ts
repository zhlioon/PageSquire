// 面板后台任务提醒判定（纯函数，Node 可直接导入）：只做判定，不触碰浏览器全局、
// 组件状态与镜像存储。「更多」按钮状态点与「后台任务」计数共用同一判定，App.tsx 不重复写条件。
import type { Task, TaskStatus } from '../shared/types';

/** 任务运行态集合（R4：运行中任务不在对话流渲染卡片；launcher 呼吸态、面板「更多」状态点/计数与任务层分区共用） */
export const RUNNING_STAGES: TaskStatus[] = ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'];

/**
 * 单条任务是否算作面板提醒项：运行中、失败待重试，或新完成的转写。
 *
 * 「新完成」口径来自 background refreshBadge 的角标规则（完成态且 updatedAt 晚于最近
 * 查看后台任务的时间 ps.taskAckAt）。与角标的有意差异：面板只算 ready、不算 done——
 * ready 是「转写完成，笔记卡片已落入会话」；用户在对话里亲手把卡片存入笔记后变 done，
 * 不应被再次提醒，也避免「看过后又因存入而重新亮起」。
 *
 * taskAckAt 未读到真实值前由调用方传 Number.POSITIVE_INFINITY（首帧防误报：先按
 * 「没有新完成」处理，不先亮再灭）；读到存储值后传实际值（未设置按 0）。
 */
export function isTaskReminderItem(task: Task, taskAckAt: number): boolean {
  if (RUNNING_STAGES.includes(task.status)) return true;
  if (task.status === 'failed') return true;
  return task.status === 'ready' && task.updatedAt > taskAckAt;
}

/** 面板提醒项计数：运行中 + 失败待重试 + 新完成的条数（状态点与菜单计数共用） */
export function taskReminderCount(tasks: Task[], taskAckAt: number): number {
  return tasks.reduce((n, t) => (isTaskReminderItem(t, taskAckAt) ? n + 1 : n), 0);
}
