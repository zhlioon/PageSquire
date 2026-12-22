import type { ModelLimits, Settings } from './types';

export type ModelProtocol = NonNullable<Settings['llmProtocol']>;
export interface ModelProfile {
  id: string;
  name: string;
  provider: string;
  protocol: ModelProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
  limits?: ModelLimits;
}

const PREFIX = 'ps.modelProfile.';
const LOCAL_PROFILES = 'ps.modelProfiles.local';
const LOCAL_META = 'ps.modelProfiles.meta';
/** 「恢复上一版」功能已移除，其遗留备份键前缀仅用于一次性清理（cleanupLegacyProfileBackups） */
const LEGACY_BACKUP_PREFIX = 'ps.modelProfileBackup.';
const MAX_PROFILES = 20;
type Meta = { sync: boolean; activeId?: string; initialized?: boolean; autoSelectSynced?: boolean; pendingConsent?: boolean };

async function meta(): Promise<Meta> {
  return { sync: true, ...((await chrome.storage.local.get(LOCAL_META))[LOCAL_META] as Partial<Meta> | undefined) };
}

async function putMeta(value: Meta): Promise<void> {
  await chrome.storage.local.set({ [LOCAL_META]: value });
}

function isProfile(value: unknown): value is ModelProfile {
  if (!value || typeof value !== 'object') return false;
  const p = value as Partial<ModelProfile>;
  return typeof p.id === 'string' && typeof p.name === 'string' && typeof p.baseUrl === 'string' &&
    typeof p.apiKey === 'string' && typeof p.model === 'string' &&
    ['chat-completions', 'responses', 'messages'].includes(p.protocol ?? '');
}

/** limits 形状校验（读存储时的信任边界）：仅接受三项正安全整数或整体缺失；
 *  旧版本/其他设备写入的损坏值（负数、小数、未知键、非数字）整体丢弃，
 *  由模型目录与保守估算兜底，不影响配置其余字段。 */
function validLimits(limits: unknown): limits is ModelLimits {
  if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return false;
  const record = limits as Record<string, unknown>;
  return Object.entries(record).every(([key, value]) =>
    ['contextWindow', 'maxInputTokens', 'maxOutputTokens'].includes(key) &&
    typeof value === 'number' && Number.isSafeInteger(value) && value > 0);
}

/** 读取后消毒：limits 不合法时剥离该字段（保留配置本身），写回时即恢复干净形态。 */
function sanitizeProfile(profile: ModelProfile): ModelProfile {
  return profile.limits === undefined || validLimits(profile.limits)
    ? profile
    : { ...profile, limits: undefined };
}

async function readLocal(): Promise<ModelProfile[]> {
  const entries = (await chrome.storage.local.get(LOCAL_PROFILES))[LOCAL_PROFILES];
  return Array.isArray(entries) ? entries.filter(isProfile).map(sanitizeProfile) : [];
}

async function readSync(): Promise<ModelProfile[]> {
  const entries = await chrome.storage.sync.get(null);
  return Object.entries(entries).filter(([key]) => key.startsWith(PREFIX)).map(([, p]) => p).filter(isProfile).map(sanitizeProfile);
}

export async function getModelProfiles(): Promise<{ profiles: ModelProfile[]; sync: boolean; activeId?: string; pendingConsent?: boolean }> {
  const m = await meta();
  const profiles = m.sync ? await readSync() : await readLocal();
  profiles.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'));
  if (m.sync && m.autoSelectSynced && !m.activeId && profiles.length) {
    const activeId = profiles[0].id;
    await putMeta({ ...m, activeId, autoSelectSynced: false });
    return { profiles, sync: m.sync, activeId, pendingConsent: m.pendingConsent };
  }
  // 配置可经同步删除，使用中编号却只保存在本机。失效时不可默选其他服务。
  const activeId = profiles.some(p => p.id === m.activeId) ? m.activeId : undefined;
  return { profiles, sync: m.sync, activeId, pendingConsent: m.pendingConsent };
}

/** 首次打开设置时迁移旧配置；先持久化档案，再标记完成，失败时保留旧设置。 */
export async function initializeModelProfiles(settings: Settings): Promise<void> {
  void cleanupLegacyProfileBackups().catch(() => undefined); // 遗留备份清理兜底（主路径：background onInstalled）
  const m = await meta();
  if (m.initialized) return;
  const syncProfiles = await readSync();
  if (syncProfiles.length) {
    const match = syncProfiles.find(p => p.apiKey === settings.llmApiKey && p.baseUrl === settings.llmBaseUrl && p.model === settings.llmModel && p.protocol === (settings.llmProtocol ?? 'chat-completions'));
    let activeId = m.activeId ?? match?.id ?? syncProfiles[0].id;
    if (settings.llmApiKey.trim() && !match) {
      const p: ModelProfile = { id: crypto.randomUUID(), name: '原有模型配置', provider: '自定义', protocol: settings.llmProtocol ?? 'chat-completions', baseUrl: settings.llmBaseUrl, apiKey: settings.llmApiKey, model: settings.llmModel, ...(settings.llmLimits ? { limits: settings.llmLimits } : {}) };
      await chrome.storage.local.set({ [LOCAL_PROFILES]: [...syncProfiles, p] });
      await putMeta({ ...m, sync: false, pendingConsent: true, initialized: true, activeId: p.id });
      return;
    }
    await putMeta({ ...m, initialized: true, activeId });
    return;
  }
  if (settings.llmApiKey.trim()) {
    const p: ModelProfile = { id: crypto.randomUUID(), name: '原有模型配置', provider: '自定义', protocol: settings.llmProtocol ?? 'chat-completions', baseUrl: settings.llmBaseUrl, apiKey: settings.llmApiKey, model: settings.llmModel, ...(settings.llmLimits ? { limits: settings.llmLimits } : {}) };
    await chrome.storage.local.set({ [LOCAL_PROFILES]: [p] });
    await putMeta({ ...m, sync: false, pendingConsent: true, initialized: true, activeId: p.id });
  } else await putMeta({ ...m, initialized: true, autoSelectSynced: true });
}

export async function getActiveModelProfile(): Promise<ModelProfile | undefined> {
  const { profiles, activeId } = await getModelProfiles();
  return profiles.find(p => p.id === activeId);
}

export async function hasInitializedModelProfiles(): Promise<boolean> {
  return !!(await meta()).initialized;
}

export async function setActiveModelProfile(id: string): Promise<void> {
  const current = await getModelProfiles();
  if (!current.profiles.some(p => p.id === id)) throw new Error('配置不存在，请刷新列表');
  await putMeta({ ...(await meta()), activeId: id, autoSelectSynced: false });
}

/** 顺序无关的配置等值比较。chrome.storage（local/sync）读回的对象 key 会按字母序重排，
 *  不能用 JSON.stringify 逐字比较来判断「配置是否已被其他设备修改」，
 *  否则内容相同、仅 key 顺序不同的配置会被误判为冲突。 */
function sameProfile(a: ModelProfile, b: ModelProfile): boolean {
  return a.id === b.id && a.name === b.name && a.provider === b.provider && a.protocol === b.protocol &&
    a.baseUrl === b.baseUrl && a.apiKey === b.apiKey && a.model === b.model &&
    a.limits?.contextWindow === b.limits?.contextWindow &&
    a.limits?.maxInputTokens === b.limits?.maxInputTokens &&
    a.limits?.maxOutputTokens === b.limits?.maxOutputTokens;
}

export async function saveModelProfile(profile: ModelProfile, original?: ModelProfile): Promise<void> {
  const current = await getModelProfiles();
  const existing = current.profiles.find(p => p.id === profile.id);
  if (!existing && current.profiles.length >= MAX_PROFILES) throw new Error('最多保存 20 份配置，请先删除一份');
  // original 存在但 existing 已消失（配置在存储中被删）仍视为冲突，语义与文案不变
  if (original && !(existing && sameProfile(existing, original))) throw new Error('该配置已在其他设备修改，请重新载入后再保存');
  const bytes = new TextEncoder().encode(PREFIX + profile.id + JSON.stringify(profile)).length;
  if (current.sync && bytes > chrome.storage.sync.QUOTA_BYTES_PER_ITEM) throw new Error('配置过大，无法同步');
  if (current.sync) await chrome.storage.sync.set({ [PREFIX + profile.id]: profile });
  else await chrome.storage.local.set({ [LOCAL_PROFILES]: [...current.profiles.filter(p => p.id !== profile.id), profile] });
}

export async function deleteModelProfile(id: string, replacementId?: string): Promise<void> {
  const current = await getModelProfiles();
  const remaining = current.profiles.filter(p => p.id !== id);
  const m = await meta();
  const isActive = m.activeId === id;
  if (remaining.length === current.profiles.length ||
      (isActive && (remaining.length || replacementId) && !remaining.some(p => p.id === replacementId)) ||
      (!isActive && replacementId)) {
    throw new Error('使用中的配置或列表已变化，请重新确认。');
  }
  const nextMeta = { ...m, activeId: replacementId, autoSelectSynced: false };
  if (current.sync) {
    await chrome.storage.sync.remove(PREFIX + id);
    if (isActive) await putMeta(nextMeta);
  } else {
    await chrome.storage.local.set({ [LOCAL_PROFILES]: remaining, ...(isActive ? { [LOCAL_META]: nextMeta } : {}) });
  }
}

/** 「恢复上一版」功能已移除（需求 5）：清除其遗留的备份键。
 *  只匹配 ps.modelProfileBackup. 前缀，绝不触碰正式模型配置（ps.modelProfile.*、
 *  ps.modelProfiles.local、ps.modelProfiles.meta）或其他任何用户数据。
 *  调用时机：background onInstalled 一次性清理（扩展更新必然触发，覆盖全部存量用户）；
 *  initializeModelProfiles 处兜底（清理幂等且轻量）。 */
export async function cleanupLegacyProfileBackups(): Promise<number> {
  const all = await chrome.storage.local.get(null);
  const stale = Object.keys(all).filter((k) => k.startsWith(LEGACY_BACKUP_PREFIX));
  if (stale.length) await chrome.storage.local.remove(stale);
  return stale.length;
}

/** 取消同步只复制到本机，不删除云端；重新启用合并不同编号，重复编号保留云端版本。 */
export async function setModelSync(enabled: boolean): Promise<void> {
  const m = await meta();
  if (enabled === m.sync) {
    if (m.pendingConsent) await putMeta({ ...m, pendingConsent: false });
    return;
  }
  if (!enabled) {
    const profiles = await readSync();
    await chrome.storage.local.set({ [LOCAL_PROFILES]: profiles });
    await putMeta({ ...m, sync: false, pendingConsent: false });
    return;
  }
  const local = await readLocal();
  const cloud = await readSync();
  const merged = new Map(cloud.map(p => [p.id, p]));
  let activeId = m.activeId;
  for (const p of local) {
    const remote = merged.get(p.id);
    if (!remote) merged.set(p.id, p);
    else if (!sameProfile(remote, p)) {
      const copy = { ...p, id: crypto.randomUUID(), name: `${p.name}（本机）` };
      merged.set(copy.id, copy);
      if (activeId === p.id) activeId = copy.id;
    }
  }
  const entries = Object.fromEntries([...merged.values()].map(p => [PREFIX + p.id, p]));
  await chrome.storage.sync.set(entries);
  await putMeta({ ...m, sync: true, activeId, pendingConsent: false });
}

export function settingsFromProfile(settings: Settings, p: ModelProfile): Settings {
  return { ...settings, llmBaseUrl: p.baseUrl, llmApiKey: p.apiKey, llmModel: p.model, llmProtocol: p.protocol, llmLimits: p.limits };
}
