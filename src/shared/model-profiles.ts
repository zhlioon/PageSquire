import type { Settings } from './types';

export type ModelProtocol = NonNullable<Settings['llmProtocol']>;
export interface ModelProfile {
  id: string;
  name: string;
  provider: string;
  protocol: ModelProtocol;
  baseUrl: string;
  apiKey: string;
  model: string;
}

const PREFIX = 'ps.modelProfile.';
const LOCAL_PROFILES = 'ps.modelProfiles.local';
const LOCAL_META = 'ps.modelProfiles.meta';
const BACKUP_PREFIX = 'ps.modelProfileBackup.';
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

async function readLocal(): Promise<ModelProfile[]> {
  const entries = (await chrome.storage.local.get(LOCAL_PROFILES))[LOCAL_PROFILES];
  return Array.isArray(entries) ? entries.filter(isProfile) : [];
}

async function readSync(): Promise<ModelProfile[]> {
  const entries = await chrome.storage.sync.get(null);
  return Object.entries(entries).filter(([key]) => key.startsWith(PREFIX)).map(([, p]) => p).filter(isProfile);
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
  return { profiles, sync: m.sync, activeId: m.activeId, pendingConsent: m.pendingConsent };
}

/** 首次打开设置时迁移旧配置；先持久化档案，再标记完成，失败时保留旧设置。 */
export async function initializeModelProfiles(settings: Settings): Promise<void> {
  const m = await meta();
  if (m.initialized) return;
  const syncProfiles = await readSync();
  if (syncProfiles.length) {
    const match = syncProfiles.find(p => p.apiKey === settings.llmApiKey && p.baseUrl === settings.llmBaseUrl && p.model === settings.llmModel && p.protocol === (settings.llmProtocol ?? 'chat-completions'));
    let activeId = m.activeId ?? match?.id ?? syncProfiles[0].id;
    if (settings.llmApiKey.trim() && !match) {
      const p: ModelProfile = { id: crypto.randomUUID(), name: '原有模型配置', provider: '自定义', protocol: settings.llmProtocol ?? 'chat-completions', baseUrl: settings.llmBaseUrl, apiKey: settings.llmApiKey, model: settings.llmModel };
      await chrome.storage.local.set({ [LOCAL_PROFILES]: [...syncProfiles, p] });
      await putMeta({ ...m, sync: false, pendingConsent: true, initialized: true, activeId: p.id });
      return;
    }
    await putMeta({ ...m, initialized: true, activeId });
    return;
  }
  if (settings.llmApiKey.trim()) {
    const p: ModelProfile = { id: crypto.randomUUID(), name: '原有模型配置', provider: '自定义', protocol: settings.llmProtocol ?? 'chat-completions', baseUrl: settings.llmBaseUrl, apiKey: settings.llmApiKey, model: settings.llmModel };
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

export async function saveModelProfile(profile: ModelProfile, original?: ModelProfile): Promise<void> {
  const current = await getModelProfiles();
  const existing = current.profiles.find(p => p.id === profile.id);
  if (!existing && current.profiles.length >= MAX_PROFILES) throw new Error('最多保存 20 份配置，请先删除一份');
  if (original && JSON.stringify(existing) !== JSON.stringify(original)) throw new Error('该配置已在其他设备修改，请重新载入后再保存');
  if (existing && JSON.stringify(existing) !== JSON.stringify(profile)) await chrome.storage.local.set({ [BACKUP_PREFIX + profile.id]: existing });
  const bytes = new TextEncoder().encode(PREFIX + profile.id + JSON.stringify(profile)).length;
  if (current.sync && bytes > chrome.storage.sync.QUOTA_BYTES_PER_ITEM) throw new Error('配置过大，无法同步');
  if (current.sync) await chrome.storage.sync.set({ [PREFIX + profile.id]: profile });
  else await chrome.storage.local.set({ [LOCAL_PROFILES]: [...current.profiles.filter(p => p.id !== profile.id), profile] });
}

export async function deleteModelProfile(id: string): Promise<void> {
  const current = await getModelProfiles();
  if (current.sync) await chrome.storage.sync.remove(PREFIX + id);
  else await chrome.storage.local.set({ [LOCAL_PROFILES]: current.profiles.filter(p => p.id !== id) });
  const m = await meta();
  if (m.activeId === id) await putMeta({ ...m, activeId: undefined, autoSelectSynced: false });
  await chrome.storage.local.remove(BACKUP_PREFIX + id);
}

export async function getModelProfileBackup(id: string): Promise<ModelProfile | undefined> {
  const p = (await chrome.storage.local.get(BACKUP_PREFIX + id))[BACKUP_PREFIX + id];
  return isProfile(p) ? p : undefined;
}

/** 同步值被覆盖时留本机副本；删除时不保留密钥。 */
export async function rememberModelProfileChanges(changes: Record<string, chrome.storage.StorageChange>): Promise<void> {
  for (const [key, change] of Object.entries(changes)) {
    if (!key.startsWith(PREFIX)) continue;
    const id = key.slice(PREFIX.length);
    if (!change.newValue) await chrome.storage.local.remove(BACKUP_PREFIX + id);
    else if (isProfile(change.oldValue) && JSON.stringify(change.oldValue) !== JSON.stringify(change.newValue)) await chrome.storage.local.set({ [BACKUP_PREFIX + id]: change.oldValue });
  }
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
    else if (JSON.stringify(remote) !== JSON.stringify(p)) {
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
  return { ...settings, llmBaseUrl: p.baseUrl, llmApiKey: p.apiKey, llmModel: p.model, llmProtocol: p.protocol };
}
