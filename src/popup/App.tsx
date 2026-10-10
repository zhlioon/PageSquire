// popup：任务控制台（B站转笔记 + 网页归档统一队列 + 预览确认 + 重试 + 页面问答入口）
// T1：预览编辑草稿防抖落盘到任务记录（重开恢复，与浮窗审阅抽屉共用 useNoteDraft）；
// T2：待办置顶不受 30 条截断；T3：chat/bili 任务统一预览确认流 + 打开笔记（obsidian://）/返回来源。
// 通知回落深链：popup.html?task=<id> 自动展开该任务的编辑器。
import { useEffect, useRef, useState } from 'preact/hooks';
import type { BiliRef, Task } from '../shared/types';
import { TASK_STATUS_LABEL } from '../shared/types';
import { getTasks, getTaskIndex, getSettings, onStorageChanged, sweepOrphans, KEYS } from '../shared/storage';
import { useNoteDraft } from '../shared/review-draft';
import { parseBiliUrl } from '../lib/bili-url';
import { renderMarkdown } from '../lib/md';
import './styles.css';

interface BiliTarget extends BiliRef {
  page: number;
  title: string;
  pageUrl: string;
}

/** 标签页形态打开时的来源标签页 id（SW open.page 写入 ?summon=；工具栏弹窗形态为 null）。
 *  「页面问答」据此唤回来源页面的浮窗——任务台自己是扩展页，唤自身必失败。 */
const summonFrom = Number(new URLSearchParams(location.search).get('summon')) || null;
/** 深链任务 id（通知点击时活动页承载不了浮窗的回落路径）：review 态自动展开编辑器 */
const deepTaskId = new URLSearchParams(location.search).get('task');

/** 未完结状态（T2：全部置顶，时间正序） */
const PENDING_STATUSES = ['queued', 'fetching', 'transcribing', 'tagging', 'review', 'writing', 'waiting-rest', 'failed'];

export function App() {
  const [bili, setBili] = useState<BiliTarget | null>(null);
  const [checked, setChecked] = useState(false);
  /** 活动标签页是扩展自身（任务台标签页形态） */
  const [selfTab, setSelfTab] = useState(false);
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

  // 当前 tab 是否 B站观看页（bilibili 域在 host_permissions 内，tab.url 可见）；
  // 顺带判定活动页是否扩展自身（任务台标签页形态——此时无来源参数则隐藏「页面问答」）
  useEffect(() => {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const url = tab?.url ?? '';
        setSelfTab(url.startsWith(location.origin));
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
      // 标签页形态（面板菜单打开）优先唤回来源页面；工具栏弹窗形态唤起当前活动页
      let target = summonFrom ?? undefined;
      if (!target) {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        target = tab?.id;
      }
      if (!target) throw new Error('no tab');
      // 统一走 SW：content script 缺失时动态注入兜底
      const r = (await chrome.runtime.sendMessage({ type: 'ui.summon', tabId: target })) as {
        ok: boolean;
        message?: string;
      };
      if (r?.ok) {
        if (summonFrom !== null) {
          await chrome.tabs.update(summonFrom, { active: true }).catch(() => undefined);
        }
        // 标签页形态下 window.close() 不一定生效，用 tabs.remove 兜底；弹窗形态 getCurrent 为空则仅 window.close()
        chrome.tabs.getCurrent((t) => {
          if (t?.id) void chrome.tabs.remove(t.id);
        });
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
        <button class="gear" title="设置" onClick={() => chrome.runtime.openOptionsPage()} data-testid="popup-settings">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </button>
      </div>

      {checked && bili && (
        <button class="primary" onClick={enqueue} data-testid="popup-bili-convert">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor"><path d="M8 5.14v14l11-7-11-7z"/></svg>
          字幕转笔记{bili.page > 1 ? `（P${bili.page}）` : ''}
        </button>
      )}
      {checked && !bili && (summonFrom !== null || !selfTab) && (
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
          <TaskRow key={t.id} task={t} autoOpen={!!deepTaskId && t.id === deepTaskId} />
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

function TaskRow({ task, autoOpen }: { task: Task; autoOpen?: boolean }) {
  const [busy, setBusy] = useState(false);
  // 预览编辑态（review/写入失败任务）：正文 Markdown + 标签 + 双链（草稿逻辑与浮窗审阅抽屉共用）
  const [editing, setEditing] = useState(false);
  const d = useNoteDraft(task);
  // 打开笔记的提示（未配置 vault 名时显示路径）
  const [noteHint, setNoteHint] = useState('');
  // U5：编辑/预览切换（预览用与浮窗同一 Markdown renderer，含表格）
  const [previewing, setPreviewing] = useState(false);
  // 深链（popup.html?task=<id>，通知回落路径）：review 态自动展开编辑器
  const autoOpenedRef = useRef(false);
  useEffect(() => {
    if (autoOpen && !autoOpenedRef.current && task.status === 'review') {
      autoOpenedRef.current = true;
      startEdit();
    }
  }, [autoOpen, task.status]);

  async function retry() {
    setBusy(true);
    await chrome.runtime.sendMessage({ type: 'task.retry', taskId: task.id });
    setBusy(false);
  }

  function startEdit() {
    d.resetFromTask(); // 每次进入重读任务记录（沿用已落盘的编辑，跨入口接力）
    setEditing(true);
  }

  async function confirmWrite() {
    if (await d.confirmWrite()) setEditing(false); // 失败保留编辑态与原因（R4），就地重试
  }

  async function discard() {
    if (await d.discard()) setEditing(false);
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
      {task.status === 'done' && task.notePath && <div class="tpath">{task.notePath}</div>}
      {task.status === 'review' && !editing && (
        <div class="review-hint">草稿就绪，请预览确认后写入</div>
      )}
      {task.incomplete === 'truncated' && (task.status === 'review' || (task.status === 'failed' && editing)) && (
        <div class="rev-warn">内容已截断：模型输出达到长度上限，正文可能不完整，可编辑补全后写入</div>
      )}
      {task.incomplete === 'timeout' && task.partialBody && (
        <div class="rev-warn">上次生成超时，已保留部分结果（任务详情见编辑器外"重试"）</div>
      )}
      <div class="t2">
        {(task.status === 'failed' && !editing) || task.status === 'waiting-rest' ? (
          <button class="retry" disabled={busy} onClick={retry} data-testid="btn-retry">
            {busy ? '重试中…' : '↻ 重试'}
          </button>
        ) : null}
        {task.status === 'review' && !editing && (
          <button class="review-btn" disabled={busy} onClick={startEdit} data-testid="btn-review">
            预览并确认
          </button>
        )}
        {srcUrl && ['review', 'failed', 'done', 'writing'].includes(task.status) && (
          <button class="srclink" disabled={busy} onClick={openSource} data-testid="btn-open-source" title={srcUrl}>
            ↗ 返回来源
          </button>
        )}
        {task.status === 'done' && task.notePath && (
          <button class="review-btn" disabled={busy} onClick={openNote} data-testid="btn-open-note">
            打开笔记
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
              disabled={d.busy}
              onClick={() => setPreviewing((v) => !v)}
              data-testid="btn-preview-toggle"
            >
              {previewing ? '编辑' : '预览'}
            </button>
          </div>
          {previewing ? (
            <div
              class="rev-preview"
              data-testid="rev-preview"
              dangerouslySetInnerHTML={{ __html: renderMarkdown(d.draftBody || '（空）') }}
            />
          ) : (
            <textarea
              class="rev-body"
              rows={14}
              value={d.draftBody}
              onInput={(e) => d.setBody((e.target as HTMLTextAreaElement).value)}
              data-testid="review-body"
            />
          )}
          <div class="rev-label">标签（逗号分隔）</div>
          <input
            class="rev-tags"
            value={d.draftTags}
            onInput={(e) => d.setTags((e.target as HTMLInputElement).value)}
            data-testid="review-tags"
          />
          <div class="rev-label">双链（逗号分隔，[[页面名]]）</div>
          <input
            class="rev-links"
            value={d.draftLinks}
            onInput={(e) => d.setLinks((e.target as HTMLInputElement).value)}
            data-testid="review-links"
          />
          {task.tagWarn && <div class="rev-warn">打标提示：{task.tagWarn}</div>}
          {d.writeError && (
            <div class="rev-warn" data-testid="write-error">
              写入失败：{d.writeError}（编辑内容已保留，可直接重试）
            </div>
          )}
          <div class="rev-actions">
            <button class="rev-ok" disabled={d.busy || !d.draftBody.trim()} onClick={confirmWrite} data-testid="btn-confirm-write">
              {d.busy ? '写入中…' : '✓ 确认写入 Obsidian'}
            </button>
            <button class="rev-no" disabled={d.busy} onClick={discard} data-testid="btn-discard">
              ✕ 放弃
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
