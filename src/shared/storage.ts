// chrome.storage.local 的薄封装：类型化读写 + 变更订阅
import { KEYS, DEFAULT_SETTINGS } from './constants';
import type { Settings, Session, Task } from './types';

export { KEYS };

export interface UiState {
  /** 浮窗是否展开（用户上次手动操作的结果） */
  floatingVisible: boolean;
  /** 悬浮球位置（视口左上原点 px；拖拽后记忆，跨页面/重启恢复） */
  ballPos?: { x: number; y: number };
}

export async function getSettings(): Promise<Settings> {
  const v = (await chrome.storage.local.get(KEYS.settings))[KEYS.settings] as
    | Partial<Settings>
    | undefined;
  return { ...DEFAULT_SETTINGS, ...(v ?? {}) };
}

export async function setSettings(patch: Partial<Settings>): Promise<void> {
  const cur = await getSettings();
  await chrome.storage.local.set({ [KEYS.settings]: { ...cur, ...patch } });
}

export async function getSessions(): Promise<Record<string, Session>> {
  const v = (await chrome.storage.local.get(KEYS.sessions))[KEYS.sessions] as
    | Record<string, Session>
    | undefined;
  return v ?? {};
}

export async function setSessions(sessions: Record<string, Session>): Promise<void> {
  await chrome.storage.local.set({ [KEYS.sessions]: sessions });
}

export async function getActiveSessionId(): Promise<string | undefined> {
  const v = (await chrome.storage.local.get(KEYS.activeSessionId))[KEYS.activeSessionId];
  return v as string | undefined;
}

export async function setActiveSessionId(id: string | undefined): Promise<void> {
  if (id === undefined) await chrome.storage.local.remove(KEYS.activeSessionId);
  else await chrome.storage.local.set({ [KEYS.activeSessionId]: id });
}

export async function getTasks(): Promise<Record<string, Task>> {
  const v = (await chrome.storage.local.get(KEYS.tasks))[KEYS.tasks] as
    | Record<string, Task>
    | undefined;
  return v ?? {};
}

export async function setTasks(tasks: Record<string, Task>): Promise<void> {
  await chrome.storage.local.set({ [KEYS.tasks]: tasks });
}

/** 单任务更新（读-改-写） */
export async function updateTask(id: string, patch: Partial<Task>): Promise<Task | null> {
  const tasks = await getTasks();
  const t = tasks[id];
  if (!t) return null;
  const next = { ...t, ...patch, updatedAt: Date.now() };
  tasks[id] = next;
  await setTasks(tasks);
  return next;
}

export async function getTaskOrder(): Promise<string[]> {
  const v = (await chrome.storage.local.get(KEYS.taskOrder))[KEYS.taskOrder] as
    | string[]
    | undefined;
  return v ?? [];
}

export async function setTaskOrder(order: string[]): Promise<void> {
  await chrome.storage.local.set({ [KEYS.taskOrder]: order });
}

export async function getUiState(): Promise<UiState> {
  const v = (await chrome.storage.local.get(KEYS.ui))[KEYS.ui] as Partial<UiState> | undefined;
  return { floatingVisible: false, ...(v ?? {}) };
}

export async function setUiState(patch: Partial<UiState>): Promise<void> {
  const cur = await getUiState();
  await chrome.storage.local.set({ [KEYS.ui]: { ...cur, ...patch } });
}

export interface QuickCommand {
  id: string;
  label: string;
  prompt: string;
}

export async function getQuickCommands(): Promise<QuickCommand[]> {
  const v = (await chrome.storage.local.get(KEYS.quickCommands))[KEYS.quickCommands] as
    | QuickCommand[]
    | undefined;
  return Array.isArray(v) ? v : [];
}

export async function setQuickCommands(cmds: QuickCommand[]): Promise<void> {
  await chrome.storage.local.set({ [KEYS.quickCommands]: cmds });
}

/** storage 变更订阅（返回取消函数）。仅关心 ps. 前缀键。 */
export function onStorageChanged(cb: (key: string, newValue: unknown, oldValue: unknown) => void): () => void {
  const listener = (
    changes: Record<string, chrome.storage.StorageChange>,
    area: string,
  ) => {
    if (area !== 'local') return;
    for (const [key, change] of Object.entries(changes)) {
      if (key.startsWith('ps.')) cb(key, change.newValue, change.oldValue);
    }
  };
  chrome.storage.onChanged.addListener(listener);
  return () => chrome.storage.onChanged.removeListener(listener);
}
