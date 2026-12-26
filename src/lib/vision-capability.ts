import type { Settings } from '../shared/types';
import { resolveChatBudget } from './chat-budget';
import { keyFingerprint } from './fingerprint';
import { streamChat } from './llm';

export type VisionState = 'unknown' | 'supported' | 'unsupported' | 'uncertain';
type Entry = { state: VisionState; at: number; checking?: boolean };
const RETRY_MS = 10 * 60_000;
const TIMEOUT_MS = 20_000;
const pending = new Map<string, Promise<VisionState>>();

export async function visionKey(s: Settings): Promise<string> {
  const id = [s.llmBaseUrl.trim().replace(/\/+$/, ''), s.llmProtocol ?? 'chat-completions', s.llmModel, s.llmApiKey];
  return 'ps.vision.' + await keyFingerprint(JSON.stringify(id));
}

async function read(key: string): Promise<Entry> {
  const value = (await chrome.storage.local.get(key))[key] as Entry | undefined;
  if (value && ['supported', 'unsupported', 'uncertain', 'unknown'].includes(value.state)) return value;
  return { state: 'unknown', at: 0 };
}

export async function getVisionState(settings: Settings): Promise<VisionState> {
  try { return (await read(await visionKey(settings))).state; }
  catch { return 'unknown'; }
}

// 只采信服务端明确拒绝图片输入的错误。格式、尺寸、鉴权和临时故障不能证明模型没有视觉能力。
function rejectsImages(error: unknown): boolean {
  const detail = error instanceof Error ? error.message : String(error);
  if (/HTTP\s+(?:401|403|408|413|415|429|5\d\d)|format|mime|media.type|image size|dimension|limit|quota|permission|格式|大小|尺寸|限制|权限|额度/i.test(detail)) return false;
  return /(?:doesn['’]t|does not|cannot|can['’]t|not|never) (?:accept|support|process|handle) (?:the |any )?(?:images?\b|image_url|input_image|vision|visual inputs?|multimodal)|(?:image[_ ]?urls?|input_image|images?|vision|multimodal)(?: input| modality| content| type)?s?['"]? (?:is |are |currently )?(?:not supported|unsupported|not allowed)|unsupported (?:image input|image_url|input_image|image modality)|image_url is only supported by|only supports? text input|(?:不支持|不接受|无法处理)(?:输入|上传|识别)?(?:图片|图像|视觉|多模态)|仅支持(?:纯)?文本输入|(?:图片|图像|视觉|多模态)(?:输入)?(?:暂)?不支持/i.test(detail);
}

async function save(key: string, state: VisionState): Promise<void> {
  await chrome.storage.local.set({ [key]: { state, at: Date.now() } });
}

export async function noteVisionFailure(settings: Settings, error: unknown): Promise<boolean> {
  if (!rejectsImages(error)) return false;
  try {
    const key = await visionKey(settings);
    pending.delete(key); // 真实请求被拒，旧探测结果不能覆盖本次结论。
    await save(key, 'unsupported');
  } catch { /* 本机写入失败也要让当前请求按不支持处理 */ }
  return true;
}

async function probe(settings: Settings): Promise<VisionState> {
  const digits = String(100000 + crypto.getRandomValues(new Uint32Array(1))[0] % 900000);
  const canvas = new OffscreenCanvas(400, 120);
  const ctx = canvas.getContext('2d');
  if (!ctx) return 'uncertain';
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = 'black';
  ctx.font = 'bold 80px monospace';
  ctx.textAlign = 'center';
  ctx.fillText(digits, 200, 88);
  const bytes = new Uint8Array(await (await canvas.convertToBlob({ type: 'image/png' })).arrayBuffer());
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  const image = 'data:image/png;base64,' + btoa(binary);
  let answer = '', failure = '';
  try {
    await streamChat(settings, [{ role: 'user', content: '只输出图片中的六位数字，不要解释。', images: [image] }], {
      onDelta() {},
      onDone(full, meta) { if (meta.finishReason === 'stop') answer = full.trim(); },
      onError(message) { failure = message; },
    }, AbortSignal.timeout(TIMEOUT_MS), undefined, { budget: resolveChatBudget(settings, 128) });
  } catch (e) {
    return rejectsImages(e) ? 'unsupported' : 'uncertain';
  }
  if (failure) return rejectsImages(failure) ? 'unsupported' : 'uncertain';
  return answer === digits ? 'supported' : 'uncertain';
}

export async function ensureVision(settings: Settings, force = false): Promise<VisionState> {
  if (!settings.llmModel || !settings.llmApiKey || !settings.llmBaseUrl) return 'unknown';
  try {
    const key = await visionKey(settings);
    const active = pending.get(key);
    if (active) return await active;
    const task: Promise<VisionState> = read(key).then(async (previous): Promise<VisionState> => {
      if (!force && previous.state !== 'unknown' &&
        (previous.state !== 'uncertain' || Date.now() - previous.at < RETRY_MS)) return previous.state;
      if (pending.get(key) !== task) return 'unsupported';
      await chrome.storage.local.set({ [key]: { ...previous, checking: true, at: Date.now() } });
      const state = await probe(settings).catch(() => 'uncertain' as const);
      if (pending.get(key) !== task) return 'unsupported';
      await save(key, state);
      return state;
    });
    pending.set(key, task);
    try { return await task; }
    finally { if (pending.get(key) === task) pending.delete(key); }
  } catch { return 'uncertain'; }
}
