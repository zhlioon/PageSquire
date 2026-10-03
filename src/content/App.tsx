// 浮窗主组件：多会话 + 页面邮戳 + 流式对话
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ChatMessage, Session } from '../shared/types';
import { QUICK_COMMANDS } from '../shared/constants';
import {
  getSettings,
  getUiState,
  setUiState,
  getActiveSessionId,
  setActiveSessionId,
  getQuickCommands,
  setQuickCommands,
  onStorageChanged,
  sweepOrphans,
  KEYS,
  type QuickCommand,
} from '../shared/storage';
import {
  listSessions,
  createSession,
  appendMessage,
  replaceMessageByMid,
  deleteSession,
  setSourcePinned,
} from '../lib/sessions';
import { collectSources, type SourceEntry } from '../lib/context';
import { captureStamp, initSelectionTracker } from './stamp';
import { renderMarkdown } from '../lib/md';
import { isBiliWatchUrl, parseBiliUrl } from '../lib/bili-url';
import { uid, localDateTime } from '../shared/util';

interface Props {
  setHostPos: (x: number, y: number) => void;
  drainPending: () => Array<'ui.show' | 'ui.toggle'>;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(Math.max(v, lo), hi);

/** 悬浮球位置夹紧到当前视口 */
function clampBall(p: { x: number; y: number }): { x: number; y: number } {
  return { x: clamp(p.x, 8, window.innerWidth - 54), y: clamp(p.y, 8, window.innerHeight - 54) };
}

/** 面板宽度范围（U1：可拖拽调整） */
const PANEL_MIN_W = 360;

/** 面板展开位置：以球为锚点朝屏幕中心方向展开，并按实际宽度夹进视口 */
function anchorForPanel(b: { x: number; y: number }, pw: number): { x: number; y: number } {
  const ph = Math.min(620, window.innerHeight - 40);
  const x = b.x > window.innerWidth / 2 ? b.x - pw + 46 : b.x;
  const y = b.y > window.innerHeight / 2 ? b.y - ph + 46 : b.y;
  return { x: clamp(x, 8, Math.max(8, window.innerWidth - pw - 8)), y: clamp(y, 8, window.innerHeight - ph - 8) };
}

export function App({ setHostPos, drainPending }: Props) {
  const [visible, setVisible] = useState(true);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [active, setActive] = useState<Session | null>(null);
  const [streaming, setStreaming] = useState(false);
  const [streamText, setStreamText] = useState('');
  const [drawer, setDrawer] = useState(false);
  const [input, setInput] = useState('');
  const [customs, setCustoms] = useState<QuickCommand[]>([]);
  const [cmdForm, setCmdForm] = useState(false);
  const [cmdDraft, setCmdDraft] = useState({ label: '', prompt: '' });
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  /** 引用面板（C3）：当前会话实际进入上下文的页面列表 */
  const [sourcesOpen, setSourcesOpen] = useState(false);
  const [savingMid, setSavingMid] = useState<string | null>(null);
  /** 悬浮球位置（视口坐标，拖拽后记忆） */
  const [ballPos, setBallPosState] = useState<{ x: number; y: number }>(() => ({
    x: window.innerWidth - 66,
    y: window.innerHeight - 66,
  }));
  const ballPosRef = useRef(ballPos);
  ballPosRef.current = ballPos;
  /** 面板宽度（U1：拖拽左缘调整，持久化 ps.ui.panelWidth） */
  const [panelW, setPanelW] = useState(400);
  const panelWRef = useRef(panelW);
  panelWRef.current = panelW;
  /** 「⋯」菜单（U2：历史/任务/设置收纳） */
  const [menuOpen, setMenuOpen] = useState(false);
  /** 当前页面 URL（轮询捕捉 SPA 站内跳转，B 站按钮据此显隐） */
  const [pageUrl, setPageUrl] = useState(location.href);
  const pageUrlRef = useRef(pageUrl);
  /** U4：用户是否贴近消息区底部（贴近才自动跟随滚动） */
  const nearBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  /** 发送新消息时强制跟随一次（用户可能在上方阅读，自己的新消息仍应滚入视野） */
  const forceFollowRef = useRef(false);

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function showToast(kind: 'ok' | 'err', text: string): void {
    setToast({ kind, text });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 4000);
  }

  /** T3 统一归档流：网页回复存入 Obsidian = 入队 kind='chat' 任务（任务台预览确认后写入） */
  async function saveToObsidian(index: number): Promise<void> {
    const msgs = active?.messages ?? [];
    const m = msgs[index];
    if (!m || m.role !== 'assistant' || !m.content || m.error || m.archived) return;
    // 来源 = 该轮用户消息的页面邮戳（跨页对话时保留当时页面）
    let stamp: ChatMessage['stamp'] = undefined;
    for (let i = index - 1; i >= 0; i--) {
      if (msgs[i].role === 'user') {
        stamp = msgs[i].stamp;
        break;
      }
    }
    const title = stamp?.title ?? active?.title ?? '书童对话';
    const key = m.mid ?? String(index);
    setSavingMid(key);
    try {
      const r = (await chrome.runtime.sendMessage({
        type: 'task.enqueueChat',
        title,
        url: stamp?.url ?? location.href,
        content: m.content,
        sessionId: active?.id,
        mid: m.mid,
      })) as { ok: boolean; taskId?: string; message?: string };
      if (r?.ok) {
        // SW 会回写消息 archived.taskId → storage 事件驱动本组件刷新出「任务台待确认」标识
        showToast('ok', '已加入归档任务，到任务台预览确认后写入');
      } else {
        showToast('err', r?.message ?? '归档失败');
      }
    } catch (e) {
      showToast('err', e instanceof Error ? e.message : String(e));
    } finally {
      setSavingMid(null);
    }
  }

  /** T3 打开笔记：配置 vault 名 → obsidian:// 直达；未配置 → 复制路径并提示 */
  async function openNote(notePath: string): Promise<void> {
    try {
      const r = (await chrome.runtime.sendMessage({ type: 'open.note', notePath })) as {
        ok: boolean;
        opened?: boolean;
        path?: string;
        message?: string;
      };
      if (r?.ok && r.opened) return;
      if (r?.ok && r.path) {
        try {
          await navigator.clipboard.writeText(r.path);
          showToast('ok', `已复制笔记路径（设置页填写 vault 名可一键直达）：${r.path}`);
        } catch {
          showToast('ok', `笔记已保存到：${r.path}`);
        }
      } else {
        showToast('err', r?.message ?? '打开笔记失败');
      }
    } catch (e) {
      showToast('err', e instanceof Error ? e.message : String(e));
    }
  }

  /** C2 固定来源：pin 随会话记录持久化，固定页正文始终进入上下文 */
  async function onTogglePin(sourceKey: string, pinned: boolean) {
    if (!active) return;
    const updated = await setSourcePinned(active.id, sourceKey, pinned).catch(() => null);
    if (updated) setActive({ ...updated });
  }

  const portRef = useRef<chrome.runtime.Port | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const activeRef = useRef<Session | null>(null);
  activeRef.current = active;
  const streamingRef = useRef(false);
  streamingRef.current = streaming;
  /** 发送锁：在任何 await 之前同步置位，杜绝双发竞态 */
  const sendingRef = useRef(false);
  /** 当前流式占位 mid 与完成标志 */
  const pendingMidRef = useRef<string | null>(null);
  const finishedRef = useRef(true);
  /** 已流式输出的累计文本（停止/切换会话时保留部分内容用） */
  const accRef = useRef('');

  // 初始化：恢复可见性 + 会话 + 悬浮球记忆位置；完成后消化注入早期排队的命令
  useEffect(() => {
    initSelectionTracker(); // C4：跟踪页面非平凡选区（点击输入框后原选区会丢失）
    (async () => {
      void sweepOrphans().catch(() => undefined); // R5：启动孤儿调和（记录在而索引缺失时并入）
      const settings = await getSettings();
      const ui = await getUiState();
      if (ui.ballPos) {
        const p = clampBall(ui.ballPos);
        ballPosRef.current = p;
        setBallPosState(p);
      }
      if (ui.panelWidth && ui.panelWidth >= PANEL_MIN_W) {
        // U1：恢复记忆宽度并夹紧到当前视口
        const w = clamp(ui.panelWidth, PANEL_MIN_W, window.innerWidth - 16);
        panelWRef.current = w;
        setPanelW(w);
      }
      const showInitial = settings.autoExpand ? true : ui.floatingVisible;
      setVisible(showInitial);
      await refreshSessions(true);
      const cmds = await getQuickCommands();
      setCustoms(cmds);
      // 消化模块级监听器在挂载前收到的命令（动态注入竞态窗口）
      for (const c of drainPending()) {
        if (c === 'ui.show') show();
        else toggle();
      }
    })();
  }, []);

  // SPA 站内跳转：轮询 URL 变化触发重渲染（B 站视频页按钮据此显隐）
  useEffect(() => {
    const timer = setInterval(() => {
      if (location.href !== pageUrlRef.current) {
        pageUrlRef.current = location.href;
        setPageUrl(location.href);
      }
    }, 800);
    return () => clearInterval(timer);
  }, []);

  // 宿主定位：面板可见 → 面板锚定（按实际宽度）；收起 → 悬浮球位置
  useEffect(() => {
    if (visible) {
      const { x, y } = anchorForPanel(ballPosRef.current, panelWRef.current);
      setHostPos(x, y);
    } else {
      const { x, y } = ballPosRef.current;
      setHostPos(x, y);
    }
  }, [visible, ballPos, panelW]);

  /** U1：左缘拖拽调宽（宽度持久化 ps.ui.panelWidth，重开恢复并夹紧视口） */
  function onResizePointerDown(e: preact.JSX.TargetedEvent<HTMLElement, PointerEvent>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = e.currentTarget;
    const startX = e.clientX;
    const orig = panelWRef.current;
    let moved = false;
    try {
      el.setPointerCapture(e.pointerId);
    } catch { /* ignore */ }
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (!moved && Math.abs(dx) < 3) return;
      moved = true;
      const w = clamp(orig - dx, PANEL_MIN_W, window.innerWidth - 16);
      panelWRef.current = w;
      setPanelW(w);
      if (visible) {
        const { x, y } = anchorForPanel(ballPosRef.current, w);
        setHostPos(x, y);
      }
    };
    const onUp = () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      try {
        el.releasePointerCapture(e.pointerId);
      } catch { /* ignore */ }
      if (moved) void setUiState({ panelWidth: Math.round(panelWRef.current) }); // 宽度记忆
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  }

  /** U3：复制文本（clipboard API 优先，textarea+execCommand 兜底） */
  async function copyText(text: string): Promise<boolean> {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
      } catch {
        return false;
      }
    }
  }

  async function onCopy(content: string) {
    const ok = await copyText(content);
    showToast(ok ? 'ok' : 'err', ok ? '已复制' : '复制失败，请手动选择文本复制');
  }

  // 跨标签页/其他上下文的同步（R5：记录级键 ps.s.<id> 与索引 ps.sessions 都监听）
  useEffect(() => {
    return onStorageChanged((key) => {
      if ((key === KEYS.sessions || key.startsWith('ps.s.')) && !streamingRef.current) refreshSessions(false);
      if (key === KEYS.activeSessionId && !streamingRef.current) refreshSessions(true);
      if (key === KEYS.quickCommands) getQuickCommands().then(setCustoms);
    });
  }, []);

  // 快捷键 / popup 消息
  useEffect(() => {
    const listener = (msg: unknown) => {
      const m = msg as { type?: string };
      if (m?.type === 'ui.toggle') toggle();
      if (m?.type === 'ui.show') show();
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

  // U4：自动滚动仅在用户贴近底部（距底 ≤48px）时跟随；上滚阅读不被流式增量拉回。
  // 双重判定：标志位（scroll 事件维护）+ 实测距离——滚动事件可能与流式自动滚动合并
  // （合并事件在底部触发，会把标志位误置回 true），实测距离保证"人不在底部就不拉"。
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (forceFollowRef.current) {
      forceFollowRef.current = false;
      nearBottomRef.current = true;
      el.scrollTop = el.scrollHeight;
      return;
    }
    const away = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (nearBottomRef.current && away <= 48) el.scrollTop = el.scrollHeight;
  }, [active?.messages.length, streamText, drawer]);

  async function refreshSessions(followActive: boolean) {
    const list = await listSessions();
    setSessions(list);
    if (followActive) {
      const aid = await getActiveSessionId();
      const found = list.find((s) => s.id === aid) ?? list[0] ?? null;
      setActive(found);
    } else {
      const cur = activeRef.current;
      if (cur) setActive(list.find((s) => s.id === cur.id) ?? null);
    }
  }

  function toggle() {
    setVisible((v) => {
      const nv = !v;
      setUiState({ floatingVisible: nv });
      if (nv) setTimeout(() => inputRef.current?.focus(), 50);
      return nv;
    });
  }
  function show() {
    setVisible(true);
    setUiState({ floatingVisible: true });
    setTimeout(() => inputRef.current?.focus(), 50);
  }

  function abortStream() {
    try {
      portRef.current?.disconnect();
    } catch { /* ignore */ }
    portRef.current = null;
  }

  async function ensureSession(): Promise<Session> {
    if (activeRef.current) return activeRef.current;
    return createSession(captureStamp());
  }

  async function send(text: string) {
    const q = text.trim();
    if (!q || streaming || sendingRef.current) return;
    sendingRef.current = true; // 同步置位，覆盖所有 await 间隙
    setInput('');
    try {
      const session = await ensureSession();
      const stamp = captureStamp();
      const userMsg: ChatMessage = { role: 'user', content: q, ts: Date.now(), stamp };
      const mid = uid('m_');
      // 立即落盘：用户消息 + 带 mid 的助手占位（完成/出错按 mid 回写，绝不覆盖他人消息）
      let updated = await appendMessage(session.id, userMsg);
      if (!updated) {
        // 会话已被其他标签页删除等：中止，恢复输入
        setInput(q);
        await refreshSessions(true);
        return;
      }
      updated = await appendMessage(session.id, {
        role: 'assistant',
        content: '',
        ts: Date.now(),
        mid,
      });
      if (!updated) {
        setInput(q);
        await refreshSessions(true);
        return;
      }
      setActive({ ...updated });
      pendingMidRef.current = mid;
      finishedRef.current = false;
      accRef.current = '';
      nearBottomRef.current = true; // U4：新消息发出时恢复自动跟随
      forceFollowRef.current = true;

      setStreaming(true);
      setStreamText('');
      // MV3：connect 不会唤醒已停止的 SW，先以一次性消息唤醒
      try {
        await chrome.runtime.sendMessage({ type: 'sw.wake' });
      } catch { /* ignore */ }
      let port: chrome.runtime.Port;
      try {
        port = chrome.runtime.connect({ name: 'ps-chat' });
      } catch {
        finishAssistant(mid, session.id, '', '扩展已更新或重载，请刷新页面后重试');
        return;
      }
      portRef.current = port;
      let acc = '';
      port.onMessage.addListener((m: { type: string; text?: string; full?: string; message?: string; partial?: string; incomplete?: 'stopped' | 'truncated' }) => {
        if (m.type === 'delta' && m.text) {
          acc += m.text;
          accRef.current = acc;
          setStreamText(acc);
        } else if (m.type === 'done') {
          // 模型输出截断（finish_reason=length）：正文保留 + incomplete 徽标，不算错误（R3）
          finishAssistant(mid, session.id, m.full ?? acc, undefined, m.incomplete);
        } else if (m.type === 'stopped') {
          // 流被中止（非错误）：保留已生成部分 + 已停止标记
          finishAssistant(mid, session.id, m.partial ?? acc, undefined, 'stopped');
        } else if (m.type === 'error') {
          finishAssistant(mid, session.id, acc, m.message ?? '未知错误');
        }
      });
      port.onDisconnect.addListener(() => {
        if (!finishedRef.current) {
          finishAssistant(mid, session.id, acc, '连接已断开（service worker 重启或扩展更新）');
        }
      });
      // 发起：把含本轮用户消息的会话发给 SW（C1：pinnedSources 参与引用集计算）
      const msgs = [...(updated.messages ?? [])];
      port.postMessage({
        type: 'chat.start',
        session: { messages: msgs, pinnedSources: updated.pinnedSources },
      });
    } finally {
      sendingRef.current = false;
    }
  }

  async function finishAssistant(
    mid: string,
    sessionId: string,
    content: string,
    error?: string,
    incomplete?: ChatMessage['incomplete'],
  ) {
    if (finishedRef.current) return; // done 与 onDisconnect 双触发防护
    finishedRef.current = true;
    abortStream();
    setStreaming(false);
    const aiMsg: ChatMessage = {
      role: 'assistant',
      content: content || '',
      ts: Date.now(),
      mid,
      ...(error ? { error } : {}),
      ...(!error && incomplete ? { incomplete } : {}),
    };
    const updated = await replaceMessageByMid(sessionId, mid, aiMsg).catch(() => null);
    if (updated) setActive({ ...updated });
    else await refreshSessions(false);
    setStreamText('');
    pendingMidRef.current = null;
    accRef.current = '';
  }

  /** 用户点击「停止」：保留已生成部分并标记 incomplete='stopped'（非错误气泡，R3）。
   *  finishAssistant 首行即置 finishedRef，随后断开端口触发的 onDisconnect 不会误报"连接断开"。 */
  function onStopStreaming() {
    const mid = pendingMidRef.current;
    const s = activeRef.current;
    if (!mid || !s || finishedRef.current) return;
    void finishAssistant(mid, s.id, accRef.current, undefined, 'stopped');
  }

  /** 切换/新建前若仍在流式：保留已生成部分并按"已停止"标记回写（不再静默丢弃，R3） */
  function settlePendingStream() {
    const mid = pendingMidRef.current;
    const s = activeRef.current;
    if (mid && s && !finishedRef.current) {
      void finishAssistant(mid, s.id, accRef.current, undefined, 'stopped');
    } else {
      abortStream();
    }
  }

  async function onNewChat() {
    settlePendingStream();
    setStreaming(false);
    const s = await createSession(captureStamp());
    await refreshSessions(false);
    setActive(s);
    setDrawer(false);
    setTimeout(() => inputRef.current?.focus(), 50);
  }

  async function onSwitch(id: string) {
    if (id === active?.id) {
      setDrawer(false);
      return;
    }
    settlePendingStream();
    setStreaming(false);
    await setActiveSessionId(id);
    const s = sessions.find((x) => x.id === id) ?? null;
    setActive(s);
    setDrawer(false);
  }

  async function onDeleteSession(id: string) {
    await deleteSession(id);
    await refreshSessions(true);
  }

  async function saveCustomCmd() {
    const label = cmdDraft.label.trim();
    const prompt = cmdDraft.prompt.trim();
    if (!label || !prompt) return;
    const next = [...customs, { id: uid('q_'), label, prompt }];
    await setQuickCommands(next);
    setCustoms(next);
    setCmdDraft({ label: '', prompt: '' });
    setCmdForm(false);
  }

  async function removeCustomCmd(id: string) {
    const next = customs.filter((c) => c.id !== id);
    await setQuickCommands(next);
    setCustoms(next);
  }

  /** 悬浮球：按住拖动（>5px 视为拖拽并记忆位置）；轻点展开 */
  function onBallPointerDown(e: preact.JSX.TargetedEvent<HTMLElement, PointerEvent>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = e.currentTarget;
    const startX = e.clientX;
    const startY = e.clientY;
    const orig = { ...ballPosRef.current };
    let moved = false;
    try {
      el.setPointerCapture(e.pointerId);
    } catch { /* ignore */ }
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 5) return;
      moved = true;
      const p = clampBall({ x: orig.x + dx, y: orig.y + dy });
      ballPosRef.current = p;
      setBallPosState(p);
      setHostPos(p.x, p.y);
    };
    const onUp = () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      try {
        el.releasePointerCapture(e.pointerId);
      } catch { /* ignore */ }
      if (moved) {
        void setUiState({ ballPos: ballPosRef.current }); // 位置记忆（跨页面/重启恢复）
      } else {
        show();
      }
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  }

  function openSettings(): void {
    void chrome.runtime.sendMessage({ type: 'open.options' }).catch(() => undefined);
  }
  function openTaskConsole(): void {
    void chrome.runtime.sendMessage({ type: 'open.page', url: 'popup.html' }).catch(() => undefined);
  }

  // B 站观看页（普通视频/av 链接/番剧/活动页/列表播放页）：浮窗 header 提供一键转笔记（入队 1 秒内返回，页面可关）
  // 页面级入口在工具栏图标（B 站观看页弹出任务台，内含同款按钮）——fix6 移除页面胶囊（用户反馈累赘）
  const isBiliVideo = isBiliWatchUrl(pageUrl) && !!parseBiliUrl(pageUrl);
  const biliRef = parseBiliUrl(pageUrl);
  async function onBiliConvert() {
    if (!biliRef) return;
    const title = (document.title || biliRef.bvid || '')
      .replace(/_哔哩哔哩.*$/, '')
      .replace(/ - bilibili.*$/i, '')
      .trim();
    try {
      const r = (await chrome.runtime.sendMessage({
        type: 'task.enqueue',
        ...biliRef,
        title: title || biliRef.bvid || '',
        pageUrl,
      })) as { ok: boolean; message?: string };
      if (r?.ok) showToast('ok', '已加入转写队列，页面可以关了');
      else showToast('err', r?.message ?? '入队失败');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      showToast('err', msg.includes('invalidated') ? '扩展已更新或重载，请刷新本页面后重试' : msg);
    }
  }

  // 按下浮窗外网页区域（主键）→ 立即收起面板（pointerdown 阶段响应，不等 click 合成，
  // 重页面主线程阻塞时 click 派发明显滞后；对话不中断，流式继续后台落盘）
  useEffect(() => {
    if (!visible) return;
    const host = document.getElementById('__pagesquire_host__');
    if (!host) return;
    const onDown = (e: PointerEvent) => {
      if (e.pointerType === 'mouse' && e.button !== 0) return; // 右键/中键不收起
      if (host.contains(e.target as Node)) return; // 浮窗内（含胶囊）按下不收起
      setVisible(false);
      void setUiState({ floatingVisible: false });
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [visible]);

  if (!visible) {
    return (
      <>
        <button
          class="ball"
          title="书童（点击展开，按住可拖动）"
          data-testid="ps-ball"
          onPointerDown={onBallPointerDown}
        >
          <img src={chrome.runtime.getURL('icons/icon48.png')} alt="" />
        </button>
        {toast && <div class={`toast ${toast.kind}`} data-testid="ps-toast">{toast.text}</div>}
      </>
    );
  }

  const msgs = active?.messages ?? [];
  // 引用集（C3：与 SW 组装上下文同源的纯函数计算；引用编号 = 进入上下文的顺序号）
  const sources: SourceEntry[] = active ? collectSources(active.messages, active.pinnedSources ?? []) : [];
  const sourceRows: Array<{ s: SourceEntry; ref: number | null }> = [];
  {
    let n = 0;
    for (const s of sources) {
      if (s.included) n++;
      sourceRows.push({ s, ref: s.included ? n : null });
    }
  }
  const streamingView = streaming ? (
    <div class="msg ai">
      <div class="bubble md">
        {streamText ? (
          <div dangerouslySetInnerHTML={{ __html: renderMarkdown(streamText) }} />
        ) : (
          <span style="color:#9ca3af">思考中…</span>
        )}
        <span class="cursor" />
      </div>
    </div>
  ) : null;

  return (
    <div class="panel" data-testid="ps-panel" data-width={Math.round(panelW)} style={{ width: `${Math.round(panelW)}px` }}>
      <div
        class="resize-handle"
        data-testid="btn-resize"
        title="拖动调整面板宽度"
        onPointerDown={onResizePointerDown}
      />
      <div class="header">
        <img class="logo" src={chrome.runtime.getURL('icons/icon48.png')} alt="" />
        <span class="title">书童</span>
        {isBiliVideo && (
          <button class="bili-convert" title="字幕转笔记：抓取本视频 CC 字幕，转写为书面笔记并写入 Obsidian" onClick={onBiliConvert} data-testid="btn-bili-convert">
            <svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor" style="vertical-align:-2px"><path d="M8 5.14v14l11-7-11-7z"/></svg>
            字幕转笔记
          </button>
        )}
        <button class="iconbtn" title="更多（历史会话 · 任务队列 · 设置）" onClick={() => setMenuOpen((v) => !v)} data-testid="btn-menu">
          <svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="2"/><circle cx="12" cy="12" r="2"/><circle cx="19" cy="12" r="2"/></svg>
        </button>
        {menuOpen && (
          <>
            <div class="menu-backdrop" onClick={() => setMenuOpen(false)} />
            <div class="header-menu" data-testid="ps-menu">
              <button
                data-testid="btn-history"
                onClick={() => {
                  setMenuOpen(false);
                  setDrawer(true);
                }}
              >
                🕘 历史会话
              </button>
              <button
                data-testid="btn-tasks"
                onClick={() => {
                  setMenuOpen(false);
                  openTaskConsole();
                }}
              >
                📋 任务队列
              </button>
              <button
                data-testid="btn-settings"
                onClick={() => {
                  setMenuOpen(false);
                  openSettings();
                }}
              >
                ⚙ 设置
              </button>
            </div>
          </>
        )}
        <button class="iconbtn accent" title="新对话" onClick={onNewChat} data-testid="btn-new-chat">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
        </button>
        <button class="iconbtn" title="收起（Alt+Shift+S 呼出）" onClick={toggle} data-testid="btn-collapse">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 12h14"/></svg>
        </button>
      </div>

      <div class="session-bar">
        <span class="name" title={active?.title ?? ''} onClick={() => setDrawer(true)}>
          {active?.title ?? '新对话'}
        </span>
        <button
          class="srcbtn"
          title="引用页面：查看实际进入上下文的页面正文/字符数/截断与固定状态"
          onClick={() => setSourcesOpen(true)}
          data-testid="btn-sources"
        >
          引用 {sourceRows.filter((r) => r.s.included).length}
        </button>
        <span>{msgs.length ? `${msgs.length} 条` : ''}</span>
      </div>

      <div
        class="messages"
        ref={scrollRef}
        data-nb={nearBottomRef.current ? '1' : '0'}
        onScroll={(e) => {
          const el = e.target as HTMLDivElement;
          const away = el.scrollHeight - el.scrollTop - el.clientHeight;
          const down = el.scrollTop > lastScrollTopRef.current + 1; // 向下滚动（内容收缩导致的夹紧不算）
          lastScrollTopRef.current = el.scrollTop;
          if (away > 48) nearBottomRef.current = false; // 上滚离开底部 → 停止跟随
          else if (down) nearBottomRef.current = true; // 主动向下贴近底部 → 恢复跟随
        }}
      >
        {msgs.length === 0 && !streaming && (
          <div class="empty">
            <div class="big">📚</div>
            <div>我是书童，已读懂你眼前的页面</div>
            <div style="font-size:12px;color:#b0b6c3">试试「页面总结」，或直接提问</div>
          </div>
        )}
        {msgs.map((m, i) =>
          m.role === 'user' ? (
            <div class="msg user" key={i}>
              {m.stamp && (
                <span class="stamp-chip" title={m.stamp.url}>
                  📄 {m.stamp.title}
                </span>
              )}
              <div class="bubble">{m.content}</div>
              <span class="meta">{localDateTime(m.ts).slice(11)}</span>
            </div>
          ) : !m.content && !m.error && !m.incomplete ? null : (
            <div class="msg ai" key={i}>
              <div class={`bubble md${m.error ? ' error-bubble' : ''}`}>
                {m.error ? (
                  <span>⚠ {m.error}</span>
                ) : m.content ? (
                  <div dangerouslySetInnerHTML={{ __html: renderMarkdown(m.content) }} />
                ) : (
                  <span style="color:#9ca3af">（未生成内容）</span>
                )}
              </div>
              {m.incomplete && !m.error && (
                <div class={`incomplete-badge ${m.incomplete}`} data-testid={`badge-incomplete-${m.incomplete}`}>
                  {m.incomplete === 'stopped' ? '⏹ 已停止 · 内容可能不完整' : '✂ 内容已截断'}
                </div>
              )}
              {!m.error && m.content && (
                <div class="actions">
                  <button class="savebtn" onClick={() => void onCopy(m.content)} data-testid="btn-copy">
                    ⧉ 复制
                  </button>
                  {m.archived?.notePath ? (
                    <>
                      <span class="saved" data-testid="arch-done" title={m.archived.notePath}>✓ 已归档</span>
                      <button class="savebtn" onClick={() => openNote(m.archived!.notePath!)} data-testid="btn-open-note">
                        📂 打开笔记
                      </button>
                    </>
                  ) : m.archived ? (
                    <span class="saved" data-testid="arch-pending" title="已加入归档任务，在任务台预览确认">📋 任务台待确认</span>
                  ) : (
                    <button
                      class="savebtn"
                      disabled={!!savingMid}
                      onClick={() => saveToObsidian(i)}
                      data-testid="btn-save-note"
                    >
                      {savingMid === (m.mid ?? String(i)) ? '归档中…' : '⬇ 存入 Obsidian'}
                    </button>
                  )}
                </div>
              )}
            </div>
          ),
        )}
        {streamingView}
      </div>

      <div class="foot">
        {cmdForm && (
          <div class="cmd-form">
            <input
              placeholder="指令名称（如：提取要点）"
              value={cmdDraft.label}
              onInput={(e) => setCmdDraft({ ...cmdDraft, label: (e.target as HTMLInputElement).value })}
            />
            <textarea
              placeholder="发送给 AI 的提示词"
              value={cmdDraft.prompt}
              onInput={(e) => setCmdDraft({ ...cmdDraft, prompt: (e.target as HTMLTextAreaElement).value })}
            />
            <div class="row">
              <button class="minibtn ghost" onClick={() => setCmdForm(false)}>取消</button>
              <button class="minibtn" onClick={saveCustomCmd}>保存</button>
            </div>
          </div>
        )}
        <div class="chips">
          {QUICK_COMMANDS.map((c) => (
            <button class="chip" key={c.id} disabled={streaming} onClick={() => send(c.prompt)}>{c.label}</button>
          ))}
          {customs.map((c) => (
            <button
              class="chip custom"
              key={c.id}
              disabled={streaming}
              onClick={() => send(c.prompt)}
              title={c.prompt}
            >
              {c.label}
              <span
                class="x"
                onClick={(e) => {
                  e.stopPropagation();
                  removeCustomCmd(c.id);
                }}
              >
                ✕
              </span>
            </button>
          ))}
          <button class="chip add" disabled={streaming} title="自定义追加快捷指令" onClick={() => setCmdForm((v) => !v)}>＋ 自定义</button>
        </div>
        <div class="inputrow">
          <textarea
            ref={inputRef}
            class="ps-input"
            rows={1}
            placeholder="问问这个页面…（Enter 发送 / Shift+Enter 换行）"
            value={input}
            onInput={(e) => {
              const el = e.target as HTMLTextAreaElement;
              setInput(el.value);
              el.style.height = 'auto';
              el.style.height = Math.min(el.scrollHeight, 120) + 'px';
            }}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                e.preventDefault();
                send(input);
              }
            }}
          />
          {streaming && (
            <button
              class="stopbtn"
              title="停止生成（保留已生成部分）"
              onClick={onStopStreaming}
              data-testid="btn-stop"
            >
              <svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>
              停止
            </button>
          )}
          <button
            class="sendbtn"
            title="发送"
            disabled={streaming || !input.trim()}
            onClick={() => send(input)}
            data-testid="btn-send"
          >
            <svg viewBox="0 0 24 24" fill="currentColor"><path d="M3.4 20.4l17.45-7.48a1 1 0 0 0 0-1.84L3.4 3.6a.99.99 0 0 0-1.39.91L2 9.12c0 .5.37.93.87.99L17 12 2.87 13.88c-.5.07-.87.5-.87 1l.01 4.61c0 .71.73 1.2 1.39.91z"/></svg>
          </button>
        </div>
      </div>

      {toast && <div class={`toast ${toast.kind}`} data-testid="ps-toast">{toast.text}</div>}

      {drawer && (
        <div class="drawer" data-testid="ps-drawer">
          <div class="drawer-head">
            <button class="iconbtn" style="background:#f0f1f6;color:#4b5563" title="返回" onClick={() => setDrawer(false)}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M15 18l-6-6 6-6"/></svg>
            </button>
            <span>历史会话</span>
            <span class="sp" />
            <button class="minibtn" onClick={onNewChat}>＋ 新对话</button>
          </div>
          <div class="session-list">
            {sessions.length === 0 && <div style="text-align:center;color:#9ca3af;padding:30px">暂无会话</div>}
            {sessions.map((s) => (
              <div
                class={`session-item${s.id === active?.id ? ' active' : ''}`}
                key={s.id}
                onClick={() => onSwitch(s.id)}
              >
                <div class="info">
                  <div class="t">{s.title}</div>
                  <div class="d">{localDateTime(s.updatedAt)} · {s.messages.length} 条</div>
                </div>
                <button
                  class="del"
                  title="删除会话"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (confirm(`删除会话「${s.title}」？`)) onDeleteSession(s.id);
                  }}
                >
                  🗑
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {sourcesOpen && (
        <div class="drawer" data-testid="ps-sources-drawer">
          <div class="drawer-head">
            <button
              class="iconbtn"
              style="background:#f0f1f6;color:#4b5563"
              title="返回"
              onClick={() => setSourcesOpen(false)}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M15 18l-6-6 6-6"/></svg>
            </button>
            <span>引用页面（{sourceRows.filter((r) => r.s.included).length}/{sourceRows.length} 进入上下文）</span>
          </div>
          <div class="session-list">
            {sourceRows.length === 0 && (
              <div class="empty-src">还没有引用页面。发送第一条消息后，提问页面的正文会作为「引用」进入上下文；同一页面多轮追问只保留最新一份。</div>
            )}
            {sourceRows.map(({ s, ref }, i) => (
              <div class={`source-item${s.included ? '' : ' excl'}`} key={s.key} data-testid="source-item">
                <div class="info">
                  <div class="t" title={s.title}>
                    {ref ? `【引用${ref}】` : ''}{s.title}
                  </div>
                  <div class="d url" title={s.url}>{s.url}</div>
                  <div class="d">
                    {s.mode === 'failed'
                      ? '⚠ 未提取到正文'
                      : s.mode === 'selection'
                        ? `✂ 选区 ${s.chars} 字符`
                        : `${s.chars} 字符`}
                    {s.truncated ? ' · 已截断' : ''}
                    {' · '}
                    {s.included
                      ? '进入上下文'
                      : s.excludeReason === 'over-budget'
                        ? '超出预算，未进上下文'
                        : '未进上下文'}
                  </div>
                </div>
                <button
                  class={`pinbtn${s.pinned ? ' on' : ''}`}
                  data-pinned={s.pinned ? 'true' : 'false'}
                  title={s.pinned ? '已固定：正文始终进入上下文，点击取消' : '固定：正文始终进入上下文，不被预算/轮次挤出'}
                  onClick={() => onTogglePin(s.key, !s.pinned)}
                  data-testid={`src-pin-${i}`}
                >
                  📌 {s.pinned ? '已固定' : '固定'}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
