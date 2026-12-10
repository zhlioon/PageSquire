// 面板后台任务提醒判定（纯函数，Node 可直接导入）：只做判定，不触碰浏览器全局、
// 组件状态与镜像存储。「更多」按钮状态点、「后台任务」计数、悬浮球红点与工具栏角标
// 共用同一套「没看过」判定，App.tsx / background 不重复写条件。
//
// 现行口径（D 规则）：提醒项 = 「没看过」的 ready（转写结果卡片）与 failed（失败）。
// 「看过」= ps.taskCardSeen 有该任务条目；落盘入口只有两个——进入后台任务（面板任务层 /
// 全屏任务页 / 工具栏任务窗口，ackDone 把当时全部 ready/failed 记为已看）与在对话里读到
// 笔记卡片；任务重新排队（重试/续跑）清条目，之后重新算没看过。运行中（queued/fetching/
// transcribing/tagging/writing/waiting-rest）一律不算提醒；done、cancelled 不算。
// 旧口径（已退役）：「新完成的转写」以 ps.taskAckAt 为时间界、打开任务层即整体清除。
import type { Session, Task, TaskCardSeenRecord, TaskStatus } from '../shared/types';

/** 任务运行态集合（R4：运行中任务不在对话流渲染卡片；launcher 呼吸态、任务层分区共用） */
export const RUNNING_STAGES: TaskStatus[] = ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'];

/**
 * 「没看过」统一判定（状态点/计数、悬浮球红点、任务层未读标记与排序、工具栏角标共用）：
 * 状态 ready 或 failed 且已看表无该任务条目。运行中不算（D1/D5/D6）；seen 为 null 表示
 * 已看表尚未从存储读回（首帧防误报 R8）：一律按「没有未看项」处理，不先亮再灭。
 */
export function isTaskUnseen(task: Task, seen: TaskCardSeenRecord | null): boolean {
  if (task.status !== 'ready' && task.status !== 'failed') return false;
  if (seen === null) return false;
  return seen[task.id] === undefined;
}

/** ready 任务是否算「未读的转写卡片」（对话流读到检测的观察目标只含 ready：failed 的
 *  提醒由「进入后台任务」清除，卡片读取路径不覆盖它）。seen=null（未读回）恒 false，与 R8 同口径 */
export function isTaskCardUnread(task: Task, seen: TaskCardSeenRecord | null): boolean {
  return task.status === 'ready' && isTaskUnseen(task, seen);
}

/**
 * 单条任务是否算作面板提醒项：没看过的 ready（转写结果）或 failed（失败）。
 * ctx.unsurfaceable 为 R11 防死提醒的排除集（见 findUnsurfaceableReadyIds），只作用于 ready——
 * failed 的提醒由进入后台任务清除，不存在永远清不掉的死提醒。
 */
export interface TaskReminderCtx {
  /** 各任务「已看」表；null = 尚未读回（R8） */
  seen: TaskCardSeenRecord | null;
  /** 永远无法在对话中出现卡片的 ready 任务 id（不计提醒，防死提醒 R11） */
  unsurfaceable?: ReadonlySet<string>;
}

export function isTaskReminderItem(task: Task, ctx: TaskReminderCtx): boolean {
  if (!isTaskUnseen(task, ctx.seen)) return false;
  if (task.status === 'ready' && ctx.unsurfaceable?.has(task.id)) return false;
  return true;
}

/** 面板提醒项计数：没看过的 ready + failed 条数（状态点与菜单计数共用） */
export function taskReminderCount(tasks: Task[], ctx: TaskReminderCtx): number {
  return tasks.reduce((n, t) => (isTaskReminderItem(t, ctx) ? n + 1 : n), 0);
}

/**
 * R2「读到」的露出阈值判定：卡片在阅读区内的可见高度 ≥ min(卡片高度的一半, 阅读区高度的一半)
 * 才算读到。只露出一两像素不算；巨型卡片（高于阅读区）按阅读区一半放宽，避免永远凑不满一半卡高。
 * 三个高度都必须为正（几何测量异常时不判读）。
 */
export function isNoteCardReadEnough(visibleHeight: number, cardHeight: number, readerHeight: number): boolean {
  if (!(visibleHeight > 0) || !(cardHeight > 0) || !(readerHeight > 0)) return false;
  return visibleHeight >= Math.min(cardHeight / 2, readerHeight / 2);
}

/**
 * D4 一次性升级迁移的纯函数部分：首次以新版运行时，把当时全部 ready 与 failed 任务记为已看，
 * 只提醒之后新出现的。返回需要补条目的任务 id 列表（调用方经存储层批量落盘并写版本标记
 * KEYS.taskSeenMigrated——ps.taskCardSeen 键在存量用户机器上已存在，键的存在性不是迁移依据，
 * 不能再用「键是否存在」触发迁移）。条目时刻统一取执行时刻：只作「已看」标记，无时间语义。
 */
export function taskSeenMigrationIds(tasks: Task[]): string[] {
  return tasks.filter((t) => t.status === 'ready' || t.status === 'failed').map((t) => t.id);
}

/**
 * R11 防死提醒：找出「永远无法在对话中出现笔记卡片」的 ready 任务 id。
 * 依据 ensureTaskNoteCard（src/lib/pipeline.ts）的行为：无卡片的 ready 任务只有 noteBody
 * 非空才补得出卡片（可能新建会话落入）；noteBody 为空且任何会话里都没有它的卡片时，
 * 任务卡「查看」/task.locate 也只会提示「该任务在会话中暂无笔记卡片」——这样的任务若计入
 * 提醒就成了永远清不掉的死提醒，故排除。sessions 须为全量会话列表（卡片在任何会话都算可读）。
 */
export function findUnsurfaceableReadyIds(
  tasks: Task[],
  sessions: ReadonlyArray<Pick<Session, 'messages'>>,
): Set<string> {
  const out = new Set<string>();
  for (const task of tasks) {
    if (task.status !== 'ready') continue;
    if (task.noteBody?.trim()) continue; // ensureCard 能补出卡片，不算死提醒
    if (sessions.some((s) => s.messages.some((m) => m.note?.taskId === task.id))) continue; // 卡片存在，可读
    out.add(task.id);
  }
  return out;
}
