// popup：任务控制台（B站转笔记 + 网页归档统一队列 + 预览确认 + 重试 + 页面问答入口）
// T1：预览编辑草稿防抖落盘到任务记录（重开恢复）；T2：待办置顶不受 30 条截断；
// T3：chat/bili 任务统一预览确认流 + 打开笔记（obsidian://）/返回来源。
import { useEffect, useRef, useState } from 'preact/hooks';
import type { BiliRef, Task } from '../shared/types';
import { TASK_STATUS_LABEL } from '../shared/types';
import { getTasks, getTaskIndex, updateTask, getSettings, onStorageChanged, sweepOrphans, KEYS } from '../shared/storage';
import { parseBiliUrl } from '../lib/bili-url';
import { renderMarkdown } from '../lib/md';
import './styles.css';

interface BiliTarget extends BiliRef {
  page: number;
  title: string;
  pageUrl: string;
}

/** 未完结状态（T2：全部置顶，时间正序） */
const PENDING_STATUSES = ['queued', 'fetching', 'transcribing', 'tagging', 'review', 'writing', 'waiting-rest', 'failed'];

export function App() {
  const [bili, setBili] = useState<BiliTarget | null>(null);
  const [checked, setChecked] = useState(false);
  const [hint, setHint] = useState('');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [doneCapped, setDoneCapped] = useState(false);

  // 队列刷新（每次刷新顺带 ack：任务台开着时用户正看着队列，不算"未读完成"）
  // R5：任务索引（ps.tasks）与任意任务记录键（ps.t.<id>）变化都刷新；挂载时做一次孤儿调和
  useEffect(() => {
    void sweepOrphans().catch(() => undefined);
    void refresh();
    void chrome.runtime.sendMessage({ type: 'task.ackDone' }).catch(() => undefined);
    return onStorageChanged((key) => {
      if (key === KEYS.tasks || key.startsWith('ps.t.')) {
        void refresh();
        void chrome.runtime.sendMessage({ type: 'task.ackDone' }).catch(() => undefined);
      }
    });
  }, []);

  // 当前 tab 是否 B站观看页（bilibili 域在 host_permissions 内，tab.url 可见）
  useEffect(() => {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const url = tab?.url ?? '';
        const ref = parseBiliUrl(url);
        if (ref) {
          const title = (tab.title ?? '').replace(/_哔哩哔哩.*$/, '').replace(/ - Safari.*$/, '').trim();
          setBili({ ...ref, title: title || ref.bvid || '', pageUrl: url });
        }
      } catch { /* ignore */ }
      setChecked(true);
    })();
  }, []);

  async function refresh() {
    const [map, order] = await Promise.all([getTasks(), getTaskIndex()]);
    const all = order.map((id) => map[id]).filter((t): t is Task => !!t);
    // T2：未完结全部置顶（创建时间正序，先到先办）；done/cancelled 最新在前，封顶 30 条
    const pending = all
      .filter((t) => PENDING_STATUSES.includes(t.status))
      .sort((a, b) => a.createdAt - b.createdAt);
    const finished = all
      .filter((t) => t.status === 'done' || t.status === 'cancelled')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    setDoneCapped(finished.length > 30);
    setTasks([...pending, ...finished.slice(0, 30)]);
  }

  async function enqueue() {
    if (!bili) return;
    setHint('');
    const r = (await chrome.runtime.sendMessage({
      type: 'task.enqueue',
      bvid: bili.bvid,
      aid: bili.aid,
      epId: bili.epId,
      seasonId: bili.seasonId,
      page: bili.page,
      title: bili.title,
      pageUrl: bili.pageUrl,
    })) as { ok: boolean; message?: string };
    if (r?.ok) {
      setHint('已加入队列，页面可以关了');
      void refresh();
    } else {
      setHint(r?.message ?? '入队失败');
    }
  }

  async function summon() {
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id) throw new Error('no tab');
      // 统一走 SW：content script 缺失时动态注入兜底
      const r = (await chrome.runtime.sendMessage({ type: 'ui.summon', tabId: tab.id })) as {
        ok: boolean;
        message?: string;
      };
      if (r?.ok) {
        window.close();
      } else {
        setHint(r?.message ?? '当前页面不支持浮窗');
      }
    } catch {
      setHint('唤起失败，请刷新页面后重试');
    }
  }

  return (
    <div class="wrap">
      <div class="head">
        <img src="/icons/icon48.png" width={20} height={20} alt="" />
        <span class="title">书童 PageSquire</span>
        <button class="gear" title="设置" onClick={() => chrome.runtime.openOptionsPage()} data-testid="popup-settings">⚙</button>
      </div>

      {checked && bili && (
        <button class="primary" onClick={enqueue} data-testid="popup-bili-convert">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>
          字幕转笔记{bili.page > 1 ? `（P${bili.page}）` : ''}
        </button>
      )}
      {checked && !bili && (
        <button class="primary" onClick={summon} data-testid="popup-qa">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2  2 0 0 1 2 2z"/></svg>
          页面问答
        </button>
      )}

      {hint && <div class="hint">{hint}</div>}

      <div class="queue-head">
        <span>任务队列</span>
        <span class="dim">
          {tasks.filter((t) => PENDING_STATUSES.includes(t.status)).length} 进行中
          {tasks.filter((t) => t.status === 'review').length > 0 && (
            <span class="review-count"> · {tasks.filter((t) => t.status === 'review').length} 待确认</span>
          )}
        </span>
      </div>
      <div class="queue" data-testid="popup-queue">
        {tasks.length === 0 && <div class="empty-queue">暂无任务</div>}
        {tasks.map((t) => (
          <TaskRow key={t.id} task={t} />
        ))}
        {doneCapped && <div class="done-capped">已完成任务较多，仅显示最近 30 条；未完结任务始终全部展示</div>}
      </div>
    </div>
  );
}

/** 任务的来源链接（chat=来源页面；bili=原始页面或视频 URL） */
function sourceUrlOf(task: Task): string | undefined {
  if (task.kind === 'chat') return task.sourceUrl || task.pageUrl;
  return task.pageUrl || (task.bvid ? `https://www.bilibili.com/video/${task.bvid}` : undefined);
}

function TaskRow({ task }: { task: Task }) {
  const [busy, setBusy] = useState(false);
  // 预览编辑态（review/写入失败任务）：正文 Markdown + 标签 + 双链
  const [editing, setEditing] = useState(false);
  const [draftBody, setDraftBody] = useState('');
  const [draftTags, setDraftTags] = useState('');
  const [draftLinks, setDraftLinks] = useState('');
  // 写入失败信息（R4：失败不丢弃编辑态，就地提示可重试）
  const [writeError, setWriteError] = useState('');
  // 打开笔记的提示（未配置 vault 名时显示路径）
  const [noteHint, setNoteHint] = useState('');
  // U5：编辑/预览切换（预览用与浮窗同一 Markdown renderer，含表格）
  const [previewing, setPreviewing] = useState(false);
  // T1 草稿防抖落盘
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (draftTimer.current) clearTimeout(draftTimer.current);
    };
  }, []);

  async function retry() {
    setBusy(true);
    await chrome.runtime.sendMessage({ type: 'task.retry', taskId: task.id });
    setBusy(false);
  }

  function startEdit() {
    setDraftBody(task.noteBody ?? '');
    setDraftTags((task.draftTags ?? []).join(', '));
    setDraftLinks((task.draftLinks ?? []).join(', '));
    setWriteError('');
    setEditing(true);
  }

  const splitList = (s: string) =>
    s
      .split(/[,，\n]/)
      .map((x) => x.trim())
      .filter(Boolean);

  /** T1：编辑内容防抖 400ms 落盘到任务记录（记录级写，安全）；重开任务台从记录恢复 */
  function persistDraft(body: string, tags: string, links: string) {
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => {
      void updateTask(task.id, {
        noteBody: body.trim() || task.noteBody,
        draftTags: splitList(tags),
        draftLinks: splitList(links),
      }).catch(() => undefined);
    }, 400);
  }

  async function confirmWrite() {
    if (draftTimer.current) clearTimeout(draftTimer.current); // 先停防抖，避免落盘与确认竞态
    setBusy(true);
    let r: { ok: boolean; message?: string } | null = null;
    try {
      r = (await chrome.runtime.sendMessage({
        type: 'task.confirm',
        taskId: task.id,
        body: draftBody.trim() || task.noteBody,
        tags: splitList(draftTags),
        links: splitList(draftLinks),
      })) as { ok: boolean; message?: string };
    } catch (e) {
      // SW 中途被回收等导致消息端口关闭：视为失败但保留编辑态（自愈 alarm 会复位任务为可重试）
      r = { ok: false, message: `连接扩展服务中断（${e instanceof Error ? e.message.slice(0, 60) : String(e).slice(0, 60)}），请重试` };
    }
    setBusy(false);
    if (!r?.ok) {
      // 写入失败（R4）：保留编辑态与编辑内容，就地展示原因，可直接重试
      setWriteError(r?.message ?? '未知错误');
      return;
    }
    setWriteError('');
    setEditing(false);
  }

  async function discard() {
    if (!confirm(`放弃《${task.title}》的笔记？放弃后不会写入 Obsidian。`)) return;
    setBusy(true);
    await chrome.runtime.sendMessage({ type: 'task.cancel', taskId: task.id });
    setBusy(false);
    setEditing(false);
  }

  /** T3 打开笔记：配置 vault 名 → obsidian:// 直达；未配置 → 复制路径并提示 */
  async function openNote() {
    if (!task.notePath) return;
    const s = await getSettings();
    const vault = (s.obsidianVaultName ?? '').trim();
    if (vault) {
      await chrome.tabs
        .create({
          url: `obsidian://open?vault=${encodeURIComponent(vault)}&file=${encodeURIComponent(task.notePath)}`,
        })
        .catch(() => undefined);
      return;
    }
    try {
      await navigator.clipboard.writeText(task.notePath);
      setNoteHint(`已复制笔记路径（设置页填写 vault 名可直达）：${task.notePath}`);
    } catch {
      setNoteHint(`笔记路径：${task.notePath}`);
    }
  }

  /** T3 返回来源页面 */
  function openSource() {
    const url = sourceUrlOf(task);
    if (url && /^https?:\/\//i.test(url)) void chrome.tabs.create({ url, active: true });
  }

  const statusCls =
    task.status === 'done'
      ? 'ok'
      : task.status === 'failed'
        ? 'err'
        : task.status === 'waiting-rest'
          ? 'warn'
          : task.status === 'review'
            ? 'review'
            : task.status === 'cancelled'
              ? 'cancel'
              : 'run';
  const isChat = task.kind === 'chat';
  const srcUrl = sourceUrlOf(task);
  return (
    <div class={`task ${statusCls}`} data-testid="task-row" data-status={task.status} data-kind={task.kind ?? 'bili'}>
      <div class="t1">
        <span class="kind-chip" title={isChat ? '网页回复归档' : 'B站字幕转笔记'}>{isChat ? '网页' : 'B站'}</span>
        <span class="tname" title={task.title}>{task.title}</span>
        <span class={`st ${statusCls}`}>{TASK_STATUS_LABEL[task.status]}</span>
      </div>
      {task.error && (
        <div class="terr" title={task.error}>
          {task.error}
        </div>
      )}
      {task.status === 'done' && task.notePath && <div class="tpath">📄 {task.notePath}</div>}
      {task.status === 'review' && !editing && (
        <div class="review-hint">草稿就绪，请预览确认后写入</div>
      )}
      {task.incomplete === 'truncated' && (task.status === 'review' || (task.status === 'failed' && editing)) && (
        <div class="rev-warn">⚠ 内容已截断：模型输出达到长度上限，正文可能不完整，可编辑补全后写入</div>
      )}
      {task.incomplete === 'timeout' && task.partialBody && (
        <div class="rev-warn">⏱ 上次生成超时，已保留部分结果（任务详情见编辑器外"重试"）</div>
      )}
      <div class="t2">
        {(task.status === 'failed' && !editing) || task.status === 'waiting-rest' ? (
          <button class="retry" disabled={busy} onClick={retry} data-testid="btn-retry">
            {busy ? '重试中…' : '↻ 重试'}
          </button>
        ) : null}
        {task.status === 'review' && !editing && (
          <button class="review-btn" disabled={busy} onClick={startEdit} data-testid="btn-review">
            👁 预览并确认
          </button>
        )}
        {srcUrl && ['review', 'failed', 'done', 'writing'].includes(task.status) && (
          <button class="srclink" disabled={busy} onClick={openSource} data-testid="btn-open-source" title={srcUrl}>
            ↗ 返回来源
          </button>
        )}
        {task.status === 'done' && task.notePath && (
          <button class="review-btn" disabled={busy} onClick={openNote} data-testid="btn-open-note">
            📂 打开笔记
          </button>
        )}
      </div>
      {noteHint && (
        <div class="rev-warn" data-testid="open-note-hint">{noteHint}</div>
      )}
      {((task.status === 'review' && editing) ||
        // 写入失败后保留编辑器（R4）：编辑内容已持久化到任务，就地重试不丢弃
        (task.status === 'failed' && editing)) && (
        <div class="review-editor" data-testid="review-editor">
          <div class="rev-label">
            笔记正文（Markdown{previewing ? ' · 预览' : '，可编辑；草稿自动保存'}）
            <button
              class="prev-toggle"
              disabled={busy}
              onClick={() => setPreviewing((v) => !v)}
              data-testid="btn-preview-toggle"
            >
              {previewing ? '✎ 编辑' : '👁 预览'}
            </button>
          </div>
          {previewing ? (
            <div
              class="rev-preview"
              data-testid="rev-preview"
              dangerouslySetInnerHTML={{ __html: renderMarkdown(draftBody || '（空）') }}
            />
          ) : (
            <textarea
              class="rev-body"
              rows={14}
              value={draftBody}
              onInput={(e) => {
                const v = (e.target as HTMLTextAreaElement).value;
                setDraftBody(v);
                persistDraft(v, draftTags, draftLinks);
              }}
              data-testid="review-body"
            />
          )}
          <div class="rev-label">标签（逗号分隔）</div>
          <input
            class="rev-tags"
            value={draftTags}
            onInput={(e) => {
              const v = (e.target as HTMLInputElement).value;
              setDraftTags(v);
              persistDraft(draftBody, v, draftLinks);
            }}
            data-testid="review-tags"
          />
          <div class="rev-label">双链（逗号分隔，[[页面名]]）</div>
          <input
            class="rev-links"
            value={draftLinks}
            onInput={(e) => {
              const v = (e.target as HTMLInputElement).value;
              setDraftLinks(v);
              persistDraft(draftBody, draftTags, v);
            }}
            data-testid="review-links"
          />
          {task.tagWarn && <div class="rev-warn">打标提示：{task.tagWarn}</div>}
          {writeError && (
            <div class="rev-warn" data-testid="write-error">
              ⚠ 写入失败：{writeError}（编辑内容已保留，可直接重试）
            </div>
          )}
          <div class="rev-actions">
            <button class="rev-ok" disabled={busy || !draftBody.trim()} onClick={confirmWrite} data-testid="btn-confirm-write">
              {busy ? '写入中…' : '✓ 确认写入 Obsidian'}
            </button>
            <button class="rev-no" disabled={busy} onClick={discard} data-testid="btn-discard">
              ✕ 放弃
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
