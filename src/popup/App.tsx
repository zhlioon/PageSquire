// popup：任务中心（A3 task-card 视觉；任务进度/状态列表 + 取消/重试/打开笔记/返回来源 + 页面问答入口）
// 统一笔记卡片收口：预览编辑与存入已统一到页面聊天内的笔记卡片；本页保留状态监控、取消与重试。
// T2：待办置顶不受 30 条截断；T3：打开笔记（obsidian://）/返回来源。
import { useEffect, useState } from 'preact/hooks';
import type { Task, TaskStatus } from '../shared/types';
import { TASK_STATUS_LABEL } from '../shared/types';
import { getTasks, getTaskIndex, getSettings, onStorageChanged, sweepOrphans, KEYS } from '../shared/storage';
import { Icon, Logo } from '../shared/ui/Icon';
import '../shared/design/tokens.css';
import '../shared/design/base.css';
import '../shared/design/components.css';
import './styles.css';

/** 标签页形态打开时的来源标签页 id（SW open.page 写入 ?summon=；工具栏弹窗形态为 null）。
 *  「页面问答」据此唤回来源页面的浮窗——任务台自己是扩展页，唤自身必失败。 */
const summonFrom = Number(new URLSearchParams(location.search).get('summon')) || null;

/** 未完结任务全部展示，已生成卡片归入最近完成。 */
const PENDING_STATUSES: TaskStatus[] = ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest', 'failed'];
/** 运行中可停止的状态（发 task.stopRunning） */
const STOPPABLE_STATUSES: TaskStatus[] = ['queued', 'fetching', 'transcribing', 'tagging', 'waiting-rest'];

export function App() {
  /** 活动标签页是扩展自身（任务台标签页形态） */
  const [selfTab, setSelfTab] = useState(false);
  const [checked, setChecked] = useState(false);
  const [hint, setHint] = useState('');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [doneCapped, setDoneCapped] = useState(false);

  // 队列刷新（每次刷新顺带 ack：任务台开着时用户正看着队列，ackDone 把全部 ready/failed
  // 任务记为已看——面板状态点/计数、悬浮球红点与工具栏角标随之消除，D2 入口①）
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

  // 判定活动页是否扩展自身（任务台标签页形态——此时无来源参数则隐藏「页面问答」）
  useEffect(() => {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        setSelfTab((tab?.url ?? '').startsWith(location.origin));
      } catch { /* ignore */ }
      setChecked(true);
    })();
  }, []);

  async function refresh() {
    const [map, order] = await Promise.all([getTasks(), getTaskIndex()]);
    const all = order.map((id) => map[id]).filter((t): t is Task => !!t);
    // 未完结全部置顶；已生成、已存入与已停止按最近更新时间展示，封顶 30 条。
    const pending = all
      .filter((t) => PENDING_STATUSES.includes(t.status))
      .sort((a, b) => a.createdAt - b.createdAt);
    const finished = all
      .filter((t) => t.status === 'ready' || t.status === 'done' || t.status === 'cancelled')
      .sort((a, b) => b.updatedAt - a.updatedAt);
    setDoneCapped(finished.length > 30);
    setTasks([...pending, ...finished.slice(0, 30)]);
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

  const running = tasks.filter((t) => PENDING_STATUSES.includes(t.status) && t.status !== 'failed').length;
  const failed = tasks.filter((t) => t.status === 'failed').length;
  const pending = tasks.filter((t) => PENDING_STATUSES.includes(t.status));
  const finished = tasks.filter((t) => !PENDING_STATUSES.includes(t.status));

  return (
    <div class="wrap">
      <div class="head">
        <Logo size={20} />
        <span class="title">后台任务</span>
        <span class="summary" data-testid="task-summary">
          {running} 进行中{failed > 0 && ` · ${failed} 失败`}
        </span>
        <button
          class="icon-button gear"
          title="设置"
          aria-label="设置"
          onClick={() => chrome.runtime.openOptionsPage()}
          data-testid="popup-settings"
        >
          <Icon name="settings" size={15} />
        </button>
      </div>

      {checked && (summonFrom !== null || !selfTab) && (
        <button class="primary qa-entry" onClick={summon} data-testid="popup-qa">
          <Icon name="message" size={16} />
          页面问答
        </button>
      )}

      {hint && <div class="hint">{hint}</div>}

      <div class="queue" data-testid="popup-queue">
        {tasks.length === 0 && <div class="empty-queue">暂无任务</div>}
        {pending.length > 0 && <h2 class="queue-label">进行中与失败</h2>}
        {pending.map((t) => (
          <TaskRow key={t.id} task={t} />
        ))}
        {finished.length > 0 && <h2 class="queue-label">最近完成</h2>}
        {finished.map((t) => (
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
  // 打开笔记的提示（未配置 vault 名时显示路径）
  const [noteHint, setNoteHint] = useState('');

  async function retry() {
    setBusy(true);
    await chrome.runtime.sendMessage({ type: 'task.retry', taskId: task.id }).catch(() => undefined);
    setBusy(false);
  }

  async function cancel() {
    setBusy(true);
    const type = STOPPABLE_STATUSES.includes(task.status) ? 'task.stopRunning' : 'task.cancel';
    await chrome.runtime.sendMessage({ type, taskId: task.id }).catch(() => undefined);
    setBusy(false);
  }

  async function locateCard() {
    setBusy(true);
    setNoteHint('');
    try {
      const result = await chrome.runtime.sendMessage({ type: 'task.locate', taskId: task.id });
      if (!result?.ok) setNoteHint(result?.message || '未能打开对应笔记卡片');
    } catch {
      setNoteHint('打开卡片失败，请稍后重试');
    } finally {
      setBusy(false);
    }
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
    task.status === 'done' || task.status === 'ready'
      ? 'ok'
      : task.status === 'failed'
        ? 'err'
        : task.status === 'waiting-rest'
          ? 'warn'
          : task.status === 'cancelled'
            ? 'cancel'
            : 'run';
  const isChat = task.kind === 'chat';
  const srcUrl = sourceUrlOf(task);
  const canRetry = task.status === 'failed' || task.status === 'waiting-rest';
  const canCancel = STOPPABLE_STATUSES.includes(task.status) || task.status === 'failed';
  // A3 整卡可点开：仅 done 且有 notePath 时整卡打开笔记，其余展示态不提供无目标的整卡点击层
  const cardOpenable = task.status === 'done' && !!task.notePath;

  return (
    <div class={`task-card ps-task ${statusCls}`} data-testid="task-row" data-status={task.status} data-kind={task.kind ?? 'bili'}>
      {cardOpenable && (
        <button type="button" class="task-open" aria-label="打开笔记" title="打开笔记" onClick={openNote} />
      )}
      <div class="task-header">
        <span class="kind-chip" title={isChat ? '网页回复归档' : 'B站字幕转笔记'}>
          {isChat ? '网页' : 'B站'}
        </span>
        <span class="tname" title={task.title}>
          {task.title}
        </span>
        <span class={`task-status ${statusCls}`}>{TASK_STATUS_LABEL[task.status]}</span>
      </div>
      {task.error && (
        <div class="terr" title={task.error}>
          {task.error}
        </div>
      )}
      {task.status === 'done' && task.notePath && <div class="tpath">{task.notePath}</div>}
      {task.status === 'ready' && (
        <div class="review-hint" data-testid="review-hint">
          笔记卡片保留在原对话，可随时查看
        </div>
      )}
      {task.incomplete === 'truncated' && task.status === 'ready' && (
        <div class="rev-warn">内容已截断：模型输出达到长度上限，正文可能不完整，可回页面聊天卡片中编辑补全后存入</div>
      )}
      {/* 限定 failed 态展示：重跑期间（queued/running）不再提示"上次超时"，避免误导 */}
      {task.status === 'failed' && task.incomplete === 'timeout' && (
        <div class="rev-warn">上次转写超时，点「↻ 重试」重新转写</div>
      )}
      {/* 操作按钮行：重试 / 取消 / 打开笔记 / 返回来源 */}
      <div class="t2 task-actions">
        {task.status === 'ready' && (
          <button class="card-btn" disabled={busy} onClick={locateCard} data-testid="btn-locate-card">
            {busy ? '打开中…' : '查看卡片'}
          </button>
        )}
        {canRetry && (
          <button class="card-btn retry" disabled={busy} onClick={retry} data-testid="btn-retry">
            {busy ? '重试中…' : '↻ 重试'}
          </button>
        )}
        {canCancel && (
          <button class="card-btn" disabled={busy} onClick={cancel} data-testid="btn-cancel">
            取消
          </button>
        )}
        {task.status === 'done' && task.notePath && (
          <button class="card-btn review-btn" disabled={busy} onClick={openNote} data-testid="btn-open-note">
            打开笔记
          </button>
        )}
        {srcUrl && (
          <button class="card-btn srclink" disabled={busy} onClick={openSource} data-testid="btn-open-source" title={srcUrl}>
            ↗ 返回来源
          </button>
        )}
      </div>
      {noteHint && (
        <div class="rev-warn" data-testid="open-note-hint">{noteHint}</div>
      )}
    </div>
  );
}
