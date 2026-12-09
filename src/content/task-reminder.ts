// 面板后台任务提醒判定（纯函数，Node 可直接导入）：只做判定，不触碰浏览器全局、
// 组件状态与镜像存储。「更多」按钮状态点与「后台任务」计数共用同一判定，App.tsx 不重复写条件。
//
// 与旧口径的区别：旧版「新完成的转写」以 ps.taskAckAt 为时间界，打开「后台任务」层即整体
// 清除；新版改为逐任务已读表 ps.taskCardSeen——ready 任务的笔记卡片必须在对话里被「读到」
// （浮窗展开 + 主对话视图 + 卡片在阅读区露出足够部分）才逐张落盘清除。打开任务层、只开更多
// 菜单、popup 任务台都不再清除面板提醒；ps.taskAckAt 仍由 ackDone 写入，但只服务工具栏角标
// （background refreshBadge 的「新完成 ✓」时间界），面板不再消费它。
import type { Session, Task, TaskCardSeenRecord, TaskStatus } from '../shared/types';

/** 任务运行态集合（R4：运行中任务不在对话流渲染卡片；launcher 呼吸态、面板「更多」状态点/计数与任务层分区共用） */
export const RUNNING_STAGES: TaskStatus[] = ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'];

/**
 * 单条任务是否算作面板提醒项：运行中、失败待重试，或未读的转写卡片。
 *
 * 「未读的转写卡片」= 状态 ready（转写完成，笔记卡片已落入会话）且已读表无该任务条目。
 * 与旧版的有意差异：面板只算 ready、不算 done——用户在对话里亲手把卡片存入笔记后变 done，
 * 不应被再次提醒；ready 一旦读到就永久算已读（逐任务条目），不因打开任务层而回退。
 *
 * ctx.seen 为 null 表示已读表尚未从存储读回（首帧防误报 R8）：先按「没有未读卡片」渲染，
 * 不先亮再灭。ctx.unsurfaceable 为 R11 防死提醒的排除集（见 findUnsurfaceableReadyIds）。
 */
export interface TaskReminderCtx {
  /** 各任务卡片已读表；null = 尚未读回（R8） */
  seen: TaskCardSeenRecord | null;
  /** 永远无法在对话中出现卡片的 ready 任务 id（不计提醒，防死提醒 R11） */
  unsurfaceable?: ReadonlySet<string>;
}

/** ready 任务是否算「未读的转写卡片」。seen=null（未读回）恒 false，与 R8 首帧防误报同口径 */
export function isTaskCardUnread(task: Task, seen: TaskCardSeenRecord | null): boolean {
  if (task.status !== 'ready') return false;
  if (seen === null) return false;
  return seen[task.id] === undefined;
}

export function isTaskReminderItem(task: Task, ctx: TaskReminderCtx): boolean {
  if (RUNNING_STAGES.includes(task.status)) return true;
  if (task.status === 'failed') return true;
  if (!isTaskCardUnread(task, ctx.seen)) return false;
  return !(ctx.unsurfaceable?.has(task.id));
}

/** 面板提醒项计数：运行中 + 失败待重试 + 未读转写卡片的条数（状态点与菜单计数共用） */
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
 * R7 一次性升级兼容：旧规则下（打开任务层写 ps.taskAckAt）已被清除的 ready 任务直接记为已读，
 * 不在升级后重新亮起；旧规则下仍算「新完成」的（updatedAt > taskAckAt）保持未读。
 *
 * 触发条件由调用方控制：ps.taskCardSeen 键不存在（existing 传 undefined）即视为「首次以新版
 * 运行」，返回 migrated=true 且调用方须把 record 写回存储（空表也写——键的存在性即「迁移已
 * 完成」标记，此后 ps.taskAckAt 的变化不再触发迁移）。键已存在时原样透传。
 * 迁移条目的已读时刻取任务自身的 updatedAt：只作「已读」标记，无时间语义。
 */
export function migrateTaskCardSeen(
  tasks: Task[],
  taskAckAt: number | undefined,
  existing: TaskCardSeenRecord | undefined,
): { record: TaskCardSeenRecord; migrated: boolean } {
  if (existing !== undefined) return { record: existing, migrated: false };
  const boundary = typeof taskAckAt === 'number' ? taskAckAt : 0;
  const record: TaskCardSeenRecord = {};
  for (const t of tasks) {
    if (t.status === 'ready' && t.updatedAt <= boundary) record[t.id] = t.updatedAt;
  }
  return { record, migrated: true };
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
