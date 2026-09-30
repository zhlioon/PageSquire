// popup：任务控制台（M3：B站转笔记 + 队列/重试 + 页面问答入口）
import { useEffect, useState } from 'preact/hooks';
import type { Task } from '../shared/types';
import { TASK_STATUS_LABEL } from '../shared/types';
import { getTasks, getTaskOrder, onStorageChanged, KEYS } from '../shared/storage';
import './styles.css';

interface BiliTarget {
  bvid: string;
  page: number;
  title: string;
}

export function App() {
  const [bili, setBili] = useState<BiliTarget | null>(null);
  const [checked, setChecked] = useState(false);
  const [hint, setHint] = useState('');
  const [tasks, setTasks] = useState<Task[]>([]);

  // 队列刷新
  useEffect(() => {
    void refresh();
    return onStorageChanged((key) => {
      if (key === KEYS.tasks || key === KEYS.taskOrder) void refresh();
    });
  }, []);

  // 当前 tab 是否 B站视频页（bilibili 域在 host_permissions 内，tab.url 可见）
  useEffect(() => {
    (async () => {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        const url = tab?.url ?? '';
        const m = url.match(/https?:\/\/(?:www\.|m\.)?bilibili\.com\/video\/(BV[0-9A-Za-z]+)/);
        if (m) {
          const page = Number(new URL(url).searchParams.get('p') ?? '1') || 1;
          const title = (tab.title ?? '').replace(/_哔哩哔哩.*$/, '').replace(/ - Safari.*$/, '').trim();
          setBili({ bvid: m[1], page, title: title || m[1] });
        }
      } catch { /* ignore */ }
      setChecked(true);
    })();
  }, []);

  async function refresh() {
    const [map, order] = await Promise.all([getTasks(), getTaskOrder()]);
    const list = order.map((id) => map[id]).filter((t): t is Task => !!t);
    setTasks(list.slice(-30).reverse()); // 最新在前，最多显示 30 条
  }

  async function enqueue() {
    if (!bili) return;
    setHint('');
    const r = (await chrome.runtime.sendMessage({
      type: 'task.enqueue',
      bvid: bili.bvid,
      page: bili.page,
      title: bili.title,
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
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>
          页面问答
        </button>
      )}

      {hint && <div class="hint">{hint}</div>}

      <div class="queue-head">
        <span>任务队列</span>
        <span class="dim">{tasks.filter((t) => t.status !== 'done' && t.status !== 'failed').length} 进行中</span>
      </div>
      <div class="queue" data-testid="popup-queue">
        {tasks.length === 0 && <div class="empty-queue">暂无任务</div>}
        {tasks.map((t) => (
          <TaskRow key={t.id} task={t} />
        ))}
      </div>
    </div>
  );
}

function TaskRow({ task }: { task: Task }) {
  const [busy, setBusy] = useState(false);

  async function retry() {
    setBusy(true);
    await chrome.runtime.sendMessage({ type: 'task.retry', taskId: task.id });
    setBusy(false);
  }

  const statusCls =
    task.status === 'done' ? 'ok' : task.status === 'failed' ? 'err' : task.status === 'waiting-rest' ? 'warn' : 'run';
  return (
    <div class={`task ${statusCls}`} data-testid="task-row" data-status={task.status}>
      <div class="t1">
        <span class="tname" title={task.title}>{task.title}</span>
        <span class={`st ${statusCls}`}>{TASK_STATUS_LABEL[task.status]}</span>
      </div>
      {task.error && (
        <div class="terr" title={task.error}>
          {task.error}
        </div>
      )}
      {task.status === 'done' && task.notePath && <div class="tpath">📄 {task.notePath}</div>}
      <div class="t2">
        {task.status === 'failed' || task.status === 'waiting-rest' ? (
          <button class="retry" disabled={busy} onClick={retry} data-testid="btn-retry">
            {busy ? '重试中…' : '↻ 重试'}
          </button>
        ) : null}
      </div>
    </div>
  );
}
