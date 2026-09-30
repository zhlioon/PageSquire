// 转写→打标→写入 管线（在 offscreen document 中执行；全部状态落盘 chrome.storage）
import type { Task } from '../shared/types';
import { DEFAULT_TRANSCRIBE_PROMPT, REST_POLL_INTERVAL } from '../shared/constants';
import {
  getSettings,
  getTasks,
  getTaskOrder,
  setTasks,
  setTaskOrder,
  updateTask,
} from '../shared/storage';
import { restConnFromSettings, probeRest, putNote, getVaultFile, type RestConn } from './localRest';
import { getVideoInfo, fetchSubtitle, formatSubtitleText } from './bilibili';
import { streamChat } from './llm';
import { runTagging, composeNote, composeRawSubtitleArchive } from './tagging';
import { sanitizeFileName, localDateTime, uid } from '../shared/util';

function notifySw(title: string, message: string): void {
  // 通知职责在 service worker；offscreen 经消息转发（会唤醒 SW）
  void chrome.runtime.sendMessage({ type: 'ps.notify', title, message }).catch(() => undefined);
}

/** 串行执行器状态 */
let processing = false;

export function kickPipeline(): void {
  if (processing) return;
  void loop();
}

async function loop(): Promise<void> {
  processing = true;
  try {
    for (;;) {
      const task = await pickNext();
      if (!task) break;
      await processTask(task);
    }
  } finally {
    processing = false;
  }
}

async function pickNext(): Promise<Task | null> {
  const [tasks, order] = await Promise.all([getTasks(), getTaskOrder()]);
  const runnable = order
    .map((id) => tasks[id])
    .filter((t): t is Task => !!t && (t.status === 'queued' || t.status === 'waiting-rest'));
  if (runnable.length === 0) return null;
  // waiting-rest 的任务等 REST 恢复；queued 优先
  return runnable.find((t) => t.status === 'queued') ?? runnable[0];
}

async function setStatus(task: Task, status: Task['status'], patch: Partial<Task> = {}): Promise<void> {
  await updateTask(task.id, { status, ...patch });
}

async function processTask(task: Task): Promise<void> {
  try {
    const settings = await getSettings();
    const conn = restConnFromSettings(settings);

    // ---- 1. 抓字幕（已有字幕则跳过，用于重试/续跑）----
    if (!task.subtitle || task.subtitle.length === 0) {
      await setStatus(task, 'fetching');
      let bvid = task.bvid;
      let page = task.page;
      let title = task.title;
      // 从 URL 兼容解析（bvid 字段可能存的是完整 URL——popup 传入前已解析，此处兜底）
      if (bvid.startsWith('http')) {
        const m = bvid.match(/video\/(BV[0-9A-Za-z]+)/);
        if (!m) throw new Error('无法从 URL 解析 BV 号');
        bvid = m[1];
        page = Number(new URL(bvid).searchParams.get('p') ?? '1') || 1;
      }
      const info = await getVideoInfo(bvid, page);
      if (info.title) title = info.title;
      const sub = await fetchSubtitle(bvid, info.cid);
      await updateTask(task.id, { subtitle: sub.lines, subtitleLang: sub.lang, title });
      task.subtitle = sub.lines;
      task.subtitleLang = sub.lang;
      task.title = title;
    }

    // ---- 2. LLM 转写（已有正文则跳过）----
    if (!task.noteBody) {
      await setStatus(task, 'transcribing');
      const subtitleText = formatSubtitleText(task.subtitle ?? []);
      const prompt = `${settings.transcribePromptOverride.trim() || DEFAULT_TRANSCRIBE_PROMPT}\n\n【视频标题】\n${task.title}\n\n【字幕全文】\n${subtitleText}`;
      let acc = '';
      await streamChat(settings, [{ role: 'user', content: prompt }], {
        onDelta: (t) => {
          acc += t;
        },
        onDone: (full) => {
          acc = full || acc;
        },
        onError: (m) => {
          throw new Error(m);
        },
      });
      const body = acc.trim();
      if (!body) throw new Error('转写结果为空（模型未返回内容）');
      await updateTask(task.id, { noteBody: body });
      task.noteBody = body;
    }

    // ---- 3+4. 打标 + 写入（写入前探测 REST，不通则等待并自动续跑）----
    const restOk = await waitRestReady(conn, task);
    if (!restOk) return; // 已转入 waiting-rest + 通知引导，由轮询恢复

    await setStatus(task, 'tagging');
    const llm = async (prompt: string): Promise<string> => {
      let acc2 = '';
      await streamChat(settings, [{ role: 'user', content: prompt }], {
        onDelta: (t) => {
          acc2 += t;
        },
        onDone: (full) => {
          acc2 = full || acc2;
        },
        onError: (m) => {
          throw new Error(m);
        },
      });
      return acc2;
    };
    let tags: string[] = [];
    let links: string[] = [];
    let tagWarn: string | null = null;
    try {
      const r = await runTagging(settings, conn, task.title, task.noteBody!, llm);
      tags = r.tags;
      links = r.links;
    } catch (e) {
      // 打标失败不丢笔记：降级存原文并提示（决策日志 #D8）
      tagWarn = e instanceof Error ? e.message : String(e);
    }

    await setStatus(task, 'writing');
    const dir = settings.noteDir.trim().replace(/^\/+/, '') || '11_Generate/';
    const dirNorm = dir.endsWith('/') ? dir : dir + '/';
    const base = sanitizeFileName(task.title);
    const notePath = await uniquePath(conn, dirNorm + base + '.md');
    const content = composeNote({
      title: task.title,
      url: `https://www.bilibili.com/video/${task.bvid}`,
      date: localDateTime(),
      body: task.noteBody!,
      tags,
      links,
    });
    await putNote(conn, notePath, content);

    // 原始字幕归档（可选）
    if (settings.archiveRawSubtitle && task.subtitle?.length) {
      try {
        const rawPath = `${dirNorm}.ps-raw/${base}-${uid().slice(0, 6)}.md`;
        await putNote(
          conn,
          rawPath,
          composeRawSubtitleArchive({
            title: task.title,
            url: `https://www.bilibili.com/video/${task.bvid}`,
            lang: task.subtitleLang ?? '',
            text: formatSubtitleText(task.subtitle),
          }),
        );
      } catch {
        // 归档失败不影响主任务
      }
    }

    await setStatus(task, 'done', { notePath, error: undefined });
    notifySw(
      '书童：笔记已写入 Obsidian',
      `《${task.title.slice(0, 40)}》已保存到 ${notePath}${tagWarn ? `（打标失败已跳过：${tagWarn.slice(0, 60)}）` : ''}${links.length ? `，双链 ${links.length} 条` : ''}`,
    );
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    await setStatus(task, 'failed', { error: message });
    notifySw('书童：转笔记失败', `《${task.title.slice(0, 40)}》${message.slice(0, 120)}`);
  }
}

/** REST 探测：不通则置 waiting-rest + 引导通知，然后轮询直到恢复 */
async function waitRestReady(conn: RestConn, task: Task): Promise<boolean> {
  let probe = await probeRest(conn);
  if (probe.ok) return true;
  await setStatus(task, 'waiting-rest', { error: probe.message });
  notifySw(
    '书童：等待 Obsidian 连接',
    'Local REST API 未连接，任务已挂起。请在 Obsidian 中启用 Local REST API 插件（并保持 Obsidian 打开），恢复后会自动继续。',
  );
  const deadline = Date.now() + 30 * 60 * 1000; // 最多等 30 分钟
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, REST_POLL_INTERVAL));
    // 若任务被重置/删除，退出等待
    const cur = (await getTasks())[task.id];
    if (!cur || cur.status === 'queued') return cur?.status === 'queued';
    if (cur.status !== 'waiting-rest') return false;
    probe = await probeRest(conn);
    if (probe.ok) {
      await setStatus(task, 'tagging');
      return true;
    }
  }
  await setStatus(task, 'failed', { error: '等待 Obsidian Local REST API 超时（30 分钟）' });
  return false;
}

/** 目标文件已存在则追加时间后缀，避免覆盖 */
async function uniquePath(conn: RestConn, path: string): Promise<string> {
  const existing = await getVaultFile(conn, path);
  if (existing === null) return path;
  const dot = path.lastIndexOf('.');
  const stamp = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const suffix = `-${stamp.getFullYear()}${p(stamp.getMonth() + 1)}${p(stamp.getDate())}-${p(stamp.getHours())}${p(stamp.getMinutes())}`;
  return dot > 0 ? path.slice(0, dot) + suffix + path.slice(dot) : path + suffix;
}

/** 入队（由 SW 调用；仅写 storage，立即返回以满足 1 秒内响应） */
export async function enqueueTask(input: { bvid: string; page: number; title: string }): Promise<Task> {
  const tasks = await getTasks();
  const order = await getTaskOrder();
  const now = Date.now();
  const task: Task = {
    id: uid('t_'),
    bvid: input.bvid,
    page: input.page,
    title: input.title,
    status: 'queued',
    createdAt: now,
    updatedAt: now,
    attempts: 1,
  };
  tasks[task.id] = task;
  await setTasks(tasks);
  await setTaskOrder([...order, task.id]);
  return task;
}
