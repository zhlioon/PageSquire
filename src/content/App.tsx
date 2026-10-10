// 浮窗主组件：多会话 + 页面邮戳 + 流式对话
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ChatMessage, Session, SubtitleLine, Task } from '../shared/types';
import { QUICK_COMMANDS, SUBTITLE_CONTEXT_LIMIT } from '../shared/constants';
import {
  getSettings,
  getUiState,
  setUiState,
  getActiveSessionId,
  setActiveSessionId,
  getQuickCommands,
  setQuickCommands,
  getTasks,
  getTaskIndex,
  onStorageChanged,
  sweepOrphans,
  KEYS,
  type QuickCommand,
} from '../shared/storage';
import { useNoteDraft } from '../shared/review-draft';
import {
  listSessions,
  createSession,
  appendMessage,
  replaceMessageByMid,
  deleteSession,
  setSourcePinned,
  setSessionSubtitle,
  renameSession,
  editUserMessageAndRegenerate,
} from '../lib/sessions';
import { collectSources, normalizeSourceUrl, type SourceEntry } from '../lib/context';
import { captureStamp, initSelectionTracker } from './stamp';
import { renderMarkdown } from '../lib/md';
import { isBiliWatchUrl, parseBiliUrl } from '../lib/bili-url';
import { formatSubtitleText } from '../lib/bilibili';
import { uid, localDateTime } from '../shared/util';
import {
  clamp,
  clampBall,
  clampPanelPos,
  anchorForPanel,
  defaultBallPos,
  readUiMirror,
  updateUiMirror,
  PANEL_MIN_W,
  PANEL_DEFAULT_W,
  type Pos,
  type ScrollMemo,
} from './ui-layout';
import {
  PANEL_SHORTCUT_META,
  resolvePanelShortcuts,
  formatKeyCombo,
  type PanelShortcutAction,
  type PanelShortcutMap,
} from '../shared/shortcuts';

interface Props {
  setHostPos: (x: number, y: number) => void;
  drainPending: () => Array<
    { type: 'ui.show' | 'ui.toggle' | 'ui.newChat' } | { type: 'ui.openReview'; taskId?: string }
  >;
}

export function App({ setHostPos, drainPending }: Props) {
  // 初始可见性：镜像优先（同标签页刷新零闪现）；无镜像（跨站首次进入本标签页）
  // 先按收起渲染，异步读回真实状态后再纠正——宁可晚点展开也不闪现收起
  const [visible, setVisible] = useState<boolean>(() => (readUiMirror()?.v ?? 0) === 1);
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
  /** C5 引入视频字幕进行中 */
  const [subLoading, setSubLoading] = useState(false);
  /** 原位编辑：编辑中的用户消息（下标+草稿）与丢弃确认弹层（方案b） */
  const [editingMsg, setEditingMsg] = useState<{ index: number; draft: string } | null>(null);
  const [editConfirm, setEditConfirm] = useState<{
    index: number;
    draft: string;
    afterCount: number;
    archivedCount: number;
    noRemind: boolean;
  } | null>(null);
  /** 悬浮球位置（视口坐标，拖拽后记忆；首帧从标签页镜像同步恢复） */
  const [ballPos, setBallPosState] = useState<Pos>(() => {
    const b = readUiMirror()?.ball;
    return b ? clampBall(b) : defaultBallPos();
  });
  const ballPosRef = useRef(ballPos);
  ballPosRef.current = ballPos;
  /** 面板宽度（U1：拖拽左缘调整，持久化 ps.ui.panelWidth） */
  const [panelW, setPanelW] = useState<number>(() => {
    const w = readUiMirror()?.w;
    return w && w >= PANEL_MIN_W ? clamp(w, PANEL_MIN_W, window.innerWidth - 16) : PANEL_DEFAULT_W;
  });
  const panelWRef = useRef(panelW);
  panelWRef.current = panelW;
  /** 面板位置（U5：拖拽 header 后记忆，收起重开回到此处；null = 从未拖过，按球锚点展开） */
  const [panelPos, setPanelPosState] = useState<Pos | null>(() => {
    const p = readUiMirror()?.panel;
    return p ? clampPanelPos(p, panelW) : null;
  });
  const panelPosRef = useRef(panelPos);
  panelPosRef.current = panelPos;
  /** 位置类拖拽进行中（球/header/调宽）：屏蔽跨标签页 ui 同步，避免拖拽被外部更新打断 */
  const posBusyRef = useRef(false);
  /** 「⋯」菜单（U2：历史/任务/设置收纳） */
  const [menuOpen, setMenuOpen] = useState(false);
  /** 浮窗内快捷键（设置页可自定义；随 ps.settings 变更热更新） */
  const [shortcuts, setShortcuts] = useState<PanelShortcutMap>(() =>
    resolvePanelShortcuts(null),
  );
  const shortcutsRef = useRef<PanelShortcutMap>(shortcuts);
  shortcutsRef.current = shortcuts;
  /** 当前页面 URL（轮询捕捉 SPA 站内跳转，B 站按钮据此显隐） */
  const [pageUrl, setPageUrl] = useState(location.href);
  const pageUrlRef = useRef(pageUrl);
  /** U4：用户是否贴近消息区底部（贴近才自动跟随滚动） */
  const nearBottomRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  /** 发送新消息时强制跟随一次（用户可能在上方阅读，自己的新消息仍应滚入视野） */
  const forceFollowRef = useRef(false);
  /** U5b：消息区阅读位置记忆（收起/刷新后重开恢复）；sid 与当前会话一致才恢复 */
  const scrollMemoRef = useRef<ScrollMemo | null>(null);
  /** 阅读位置防抖写镜像（滚动停顿后落 sessionStorage，供展开态 F5 恢复） */
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 任务队列快照（A 方案：浮窗内审阅待确认笔记，storage 事件驱动刷新） */
  const [tasks, setTasks] = useState<Task[]>([]);
  /** 审阅抽屉开合与其中展开编辑的任务 id（null = 列表视图） */
  const [reviewOpen, setReviewOpen] = useState(false);
  const [reviewId, setReviewId] = useState<string | null>(null);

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

  /** C5：把当前 B 站视频的 CC 字幕引入会话上下文（与转笔记同源抓取链路，一次性拉取）。
   *  无会话时先建会话（以当前页面为邮戳）；换视频重新引入即覆盖旧字幕源。 */
  async function onPullSubtitle() {
    const ref = parseBiliUrl(pageUrlRef.current);
    if (!ref || subLoading) return;
    setSubLoading(true);
    try {
      const { page, ...loc } = ref;
      const r = (await chrome.runtime.sendMessage({
        type: 'bili.subtitleForChat',
        ref: loc,
        page,
      })) as {
        ok: boolean;
        bvid?: string;
        title?: string;
        lines?: SubtitleLine[];
        lang?: string;
        message?: string;
      };
      if (!r?.ok || !r.lines || r.lines.length === 0) {
        showToast('err', r?.message ?? '字幕获取失败');
        return;
      }
      const full = formatSubtitleText(r.lines);
      const capped = full.length > SUBTITLE_CONTEXT_LIMIT;
      const text = capped ? full.slice(0, SUBTITLE_CONTEXT_LIMIT) : full;
      const videoTitle = r.title || document.title.replace(/_哔哩哔哩.*$/, '').trim() || 'B站视频';
      const session = await ensureSession();
      const updated = await setSessionSubtitle(session.id, {
        url: pageUrlRef.current,
        bvid: r.bvid ?? ref.bvid ?? '',
        title: videoTitle,
        lang: r.lang ?? '',
        text,
        lines: r.lines.length,
        chars: full.length,
        truncated: capped,
        fetchedAt: Date.now(),
      });
      if (updated) {
        // 会话还没有对话时标题随引入的视频走（createSession 同款命名），
        // 消除"引入字幕按钮旁挂着旧页面标题"的歧义；已有对话的会话不改名（标题=对话身份）
        let next = updated;
        if (updated.messages.length === 0) {
          const title = `${videoTitle} · ${localDateTime(Date.now()).slice(5)}`;
          await renameSession(updated.id, title).catch(() => undefined);
          next = { ...updated, title };
          void refreshSessions(false); // 历史抽屉列表同步新标题
        }
        setActive(next);
        showToast('ok', `字幕已引入（${r.lines.length} 条${capped ? '，超长已截断' : ''}），直接提问即可`);
      }
    } catch (e) {
      showToast('err', e instanceof Error ? e.message : String(e));
    } finally {
      setSubLoading(false);
    }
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
      setShortcuts(resolvePanelShortcuts(settings.panelShortcuts));
      const ui = await getUiState();
      // 布局记忆恢复：镜像（本标签页快照）字段级优先——另一标签页的改动不牵连本页；
      // 镜像缺失的字段（首进本标签页）用全局 ps.ui 补齐
      const m = readUiMirror();
      scrollMemoRef.current = m?.scroll ?? null; // U5b：接续本标签页上次的阅读位置
      if (ui.ballPos && !m?.ball) {
        const p = clampBall(ui.ballPos);
        ballPosRef.current = p;
        setBallPosState(p);
      }
      if (ui.panelWidth && ui.panelWidth >= PANEL_MIN_W && !m?.w) {
        // U1：恢复记忆宽度并夹紧到当前视口
        const w = clamp(ui.panelWidth, PANEL_MIN_W, window.innerWidth - 16);
        panelWRef.current = w;
        setPanelW(w);
      }
      if (ui.panelPos && !m?.panel) {
        // U5：恢复记忆的面板位置
        const p = clampPanelPos(ui.panelPos, panelWRef.current);
        panelPosRef.current = p;
        setPanelPosState(p);
      }
      // 镜像 = 本标签页上次的用户选择，优先于全局 floatingVisible（另一标签页的收起不应牵连本页刷新）；
      // 读回后回写完整快照：autoExpand 用户从未点过球/收起，不回写则每次加载都要"球→面板"纠偏一次
      const showInitial = settings.autoExpand ? true : (m ? m.v === 1 : ui.floatingVisible);
      setVisible(showInitial);
      updateUiMirror({
        v: showInitial ? 1 : 0,
        ball: ballPosRef.current,
        panel: panelPosRef.current ?? undefined,
        w: Math.round(panelWRef.current),
      });
      await refreshSessions(true);
      void refreshTasks();
      const cmds = await getQuickCommands();
      setCustoms(cmds);
      // 消化模块级监听器在挂载前收到的命令（动态注入竞态窗口）
      for (const c of drainPending()) {
        if (c.type === 'ui.show') show();
        else if (c.type === 'ui.newChat') void onSummonNewChat();
        else if (c.type === 'ui.openReview') openReviewDrawer(c.taskId);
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

  // 宿主定位：面板优先用拖拽记忆位置（U5，夹进视口），无记忆再按球锚点展开；收起 → 悬浮球位置
  useEffect(() => {
    if (visible) {
      const p = panelPosRef.current
        ? clampPanelPos(panelPosRef.current, panelWRef.current)
        : anchorForPanel(ballPosRef.current, panelWRef.current);
      setHostPos(p.x, p.y);
    } else {
      setHostPos(ballPosRef.current.x, ballPosRef.current.y);
    }
  }, [visible, ballPos, panelPos, panelW]);

  // 视口变化（调窗口/缩放/开合 DevTools）：把记忆位置夹回视口——展开中即时回到可见区，
  // 也不给下次展开留下屏外记忆（否则"上次位置"在改变窗口后彻底找不到）
  useEffect(() => {
    const onResize = () => {
      const b = clampBall(ballPosRef.current);
      if (b.x !== ballPosRef.current.x || b.y !== ballPosRef.current.y) {
        ballPosRef.current = b;
        setBallPosState(b);
      }
      if (panelPosRef.current) {
        const p = clampPanelPos(panelPosRef.current, panelWRef.current);
        if (p.x !== panelPosRef.current.x || p.y !== panelPosRef.current.y) {
          panelPosRef.current = p;
          setPanelPosState(p);
        }
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /** U1：左缘拖拽调宽（宽度持久化 ps.ui.panelWidth，重开恢复并夹紧视口） */
  function onResizePointerDown(e: preact.JSX.TargetedEvent<HTMLElement, PointerEvent>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const el = e.currentTarget;
    const startX = e.clientX;
    const orig = panelWRef.current;
    let moved = false;
    posBusyRef.current = true;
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
        if (panelPosRef.current) {
          // U5：有记忆位置 → 左上角不动，仅右溢出时夹紧
          const p = clampPanelPos(panelPosRef.current, w);
          panelPosRef.current = p;
          setPanelPosState(p);
          setHostPos(p.x, p.y);
        } else {
          const { x, y } = anchorForPanel(ballPosRef.current, w);
          setHostPos(x, y);
        }
      }
    };
    const onUp = () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      try {
        el.releasePointerCapture(e.pointerId);
      } catch { /* ignore */ }
      posBusyRef.current = false;
      if (moved) {
        void setUiState({ panelWidth: Math.round(panelWRef.current) }); // 宽度记忆
        updateUiMirror({ w: Math.round(panelWRef.current) }); // 本页刷新首帧直达
      }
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
      // 任务索引/任意任务记录变化（入队、状态推进、草稿落盘）→ 刷新浮窗审阅列表
      if (key === KEYS.tasks || key.startsWith('ps.t.')) void refreshTasks();
      // 设置页保存后热更新浮窗内快捷键（不必刷新页面）
      if (key === KEYS.settings)
        getSettings()
          .then((s) => setShortcuts(resolvePanelShortcuts(s.panelShortcuts)))
          .catch(() => undefined);
      // 其他标签页拖拽出的布局记忆（球位/面板位）：同步到本页；自身拖拽进行中除外
      if (key === KEYS.ui && !posBusyRef.current) {
        void getUiState()
          .then((ui) => {
            if (ui.ballPos) {
              const b = clampBall(ui.ballPos);
              if (b.x !== ballPosRef.current.x || b.y !== ballPosRef.current.y) {
                ballPosRef.current = b;
                setBallPosState(b);
              }
            }
            if (ui.panelPos) {
              const p = clampPanelPos(ui.panelPos, panelWRef.current);
              if (!panelPosRef.current || p.x !== panelPosRef.current.x || p.y !== panelPosRef.current.y) {
                panelPosRef.current = p;
                setPanelPosState(p);
              }
            }
          })
          .catch(() => undefined);
      }
    });
  }, []);

  // 快捷键 / popup 消息
  useEffect(() => {
    const listener = (msg: unknown) => {
      const m = msg as { type?: string; taskId?: string };
      if (m?.type === 'ui.toggle') toggle();
      if (m?.type === 'ui.show') show();
      if (m?.type === 'ui.newChat') void onSummonNewChat();
      if (m?.type === 'ui.openReview') openReviewDrawer(m.taskId);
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

  // U5b：阅读位置恢复——面板展开（收起重开 / 刷新后加载完会话）时回到上次读到的地方；
  // 无记录但有历史消息 → 默认定位到底部（最新回复）。须在 U4 之后声明，恢复值优先。
  useEffect(() => {
    if (!visible) return;
    const el = scrollRef.current;
    const sid = active?.id;
    if (!el || !sid) return;
    const memo = scrollMemoRef.current;
    let top: number;
    if (memo && memo.sid === sid) {
      // 上次就在底部 → 贴住最新（期间收起也可能来了新消息）；否则恢复像素位置（内容变化时夹紧）
      top = memo.bottom ? el.scrollHeight : Math.min(memo.top, Math.max(0, el.scrollHeight - el.clientHeight));
    } else if (active.messages.length > 0) {
      top = el.scrollHeight;
    } else {
      return; // 空会话无需定位
    }
    el.scrollTop = top;
    lastScrollTopRef.current = el.scrollTop;
    nearBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
  }, [visible, active?.id]);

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

  /** 任务队列快照（待确认列表与审阅编辑器数据源） */
  async function refreshTasks() {
    const [map, order] = await Promise.all([getTasks(), getTaskIndex()]);
    setTasks(order.map((id) => map[id]).filter((t): t is Task => !!t));
  }

  /** U5b：立即记录当前阅读位置（收起面板前调用；ref + 镜像双写） */
  function captureScrollNow(): void {
    if (scrollSaveTimerRef.current) {
      clearTimeout(scrollSaveTimerRef.current);
      scrollSaveTimerRef.current = null;
    }
    const el = scrollRef.current;
    const sid = activeRef.current?.id;
    if (!el || !sid) return; // 展开时（球态无容器）或空会话无需记录
    scrollMemoRef.current = {
      sid,
      top: el.scrollTop,
      bottom: el.scrollHeight - el.scrollTop - el.clientHeight <= 48,
    };
    updateUiMirror({ scroll: scrollMemoRef.current });
  }

  /** U5b：滚动停顿后防抖写镜像（覆盖"展开态直接 F5"的恢复场景） */
  function scheduleScrollMirror(): void {
    if (scrollSaveTimerRef.current) clearTimeout(scrollSaveTimerRef.current);
    scrollSaveTimerRef.current = setTimeout(() => {
      scrollSaveTimerRef.current = null;
      if (scrollMemoRef.current) updateUiMirror({ scroll: scrollMemoRef.current });
    }, 400);
  }

  function toggle() {
    captureScrollNow(); // U5b：收起前记录阅读位置（展开方向球态无容器，自动 no-op）
    setVisible((v) => {
      const nv = !v;
      updateUiMirror({ v: nv ? 1 : 0 });
      setUiState({ floatingVisible: nv });
      if (nv) setTimeout(() => inputRef.current?.focus(), 50);
      return nv;
    });
  }
  function show(focusInput = true) {
    setVisible(true);
    updateUiMirror({ v: 1 });
    setUiState({ floatingVisible: true });
    if (focusInput) setTimeout(() => inputRef.current?.focus(), 50);
  }

  /** A 方案：打开审阅抽屉（可带任务 id 直达编辑器）。不聚焦聊天输入——
   *  直达编辑器时按键应落在正文/标签输入框，而非抽屉后面的聊天框。 */
  function openReviewDrawer(taskId?: string) {
    void refreshTasks();
    setReviewId(taskId ?? null);
    setReviewOpen(true);
    show(false);
  }

  function abortStream() {
    // 先显式告知停止（SW 不再续跑落盘），再断开端口；断开本身在新语义下意味着"页面没了，请续答"
    try {
      portRef.current?.postMessage({ type: 'chat.stop' });
    } catch { /* ignore */ }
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
      await beginStream(session.id, updated, mid);
    } finally {
      sendingRef.current = false;
    }
  }

  /** 发起流式（send 与 原位编辑重生成共用）：占位已在会话记录里，接端口、订阅回调、发 chat.start */
  async function beginStream(sessionId: string, updated: Session, mid: string) {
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
      finishAssistant(mid, sessionId, '', '扩展已更新或重载，请刷新页面后重试');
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
        finishAssistant(mid, sessionId, m.full ?? acc, undefined, m.incomplete);
      } else if (m.type === 'stopped') {
        // 流被中止（非错误）：保留已生成部分 + 已停止标记
        finishAssistant(mid, sessionId, m.partial ?? acc, undefined, 'stopped');
      } else if (m.type === 'error') {
        finishAssistant(mid, sessionId, acc, m.message ?? '未知错误');
      }
    });
    port.onDisconnect.addListener(() => {
      if (!finishedRef.current) {
        finishAssistant(mid, sessionId, acc, '连接已断开（service worker 重启或扩展更新）');
      }
    });
    // 发起：把含本轮用户消息的会话发给 SW（C1：pinnedSources 参与引用集计算；C5：字幕源始终进入；
    // sessionId+mid 供 SW 在页面关闭后续跑落盘——方案C 关页续答）
    port.postMessage({
      type: 'chat.start',
      session: {
        messages: [...(updated.messages ?? [])],
        pinnedSources: updated.pinnedSources,
        subtitleSource: updated.subtitleSource,
      },
      sessionId,
      mid,
    });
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

  /** 原位编辑（方案b）：保存→丢弃确认（可"不再提醒"）→截断重生成。保留原邮戳，只改文本与时间。 */
  async function onEditSave(index: number) {
    const draft = editingMsg?.draft?.trim();
    if (!draft) return;
    const after = (activeRef.current?.messages ?? []).slice(index + 1);
    const archivedCount = after.filter((m) => m.archived).length;
    // 无可丢弃内容（编辑的是最后一轮）或用户已勾选不再提醒 → 直接重生成
    const ui = await getUiState().catch(() => null);
    if (after.length === 0 || ui?.editNoConfirm) {
      const d = draft;
      setEditingMsg(null);
      await doEditRegenerate(index, d);
      return;
    }
    setEditConfirm({ index, draft, afterCount: after.length, archivedCount, noRemind: false });
  }

  function onEditConfirmOk() {
    if (!editConfirm) return;
    const { index, draft, noRemind } = editConfirm;
    setEditConfirm(null);
    setEditingMsg(null);
    if (noRemind) void setUiState({ editNoConfirm: true }); // 记住"不再提醒"
    void doEditRegenerate(index, draft);
  }

  async function doEditRegenerate(index: number, draft: string) {
    const s = activeRef.current;
    if (!s || streaming || sendingRef.current) return; // 流式中编辑入口已禁，双保险
    sendingRef.current = true;
    try {
      const r = await editUserMessageAndRegenerate(s.id, index, draft);
      if (!r) {
        showToast('err', '编辑失败：会话已变化，请重试');
        await refreshSessions(false);
        return;
      }
      await beginStream(s.id, r.session, r.mid);
    } finally {
      sendingRef.current = false;
    }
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

  /** 浏览器级命令「呼出并开新对话」：当前已是空会话时只聚焦输入框，不另建会话 */
  async function onSummonNewChat() {
    show();
    const cur = activeRef.current;
    if (cur && cur.messages.length === 0) return;
    await onNewChat();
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
    posBusyRef.current = true;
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
      posBusyRef.current = false;
      if (moved) {
        const p = { x: Math.round(ballPosRef.current.x), y: Math.round(ballPosRef.current.y) };
        void setUiState({ ballPos: p }); // 位置记忆（跨页面/重启恢复）
        updateUiMirror({ ball: p }); // 本页刷新首帧直达
      } else {
        show();
      }
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  }

  /** U5：按住 header 空白区拖动面板；拖过阈值才生效，松手持久化 panelPos（收起重开回到此处） */
  function onHeaderPointerDown(e: preact.JSX.TargetedEvent<HTMLElement, PointerEvent>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // 按钮与「⋯」菜单/遮罩上按下不拖拽（保留点击语义）
    if ((e.target as HTMLElement).closest?.('button, .header-menu, .menu-backdrop')) return;
    const el = e.currentTarget;
    const startX = e.clientX;
    const startY = e.clientY;
    // 从未拖过 → 以当前展开锚点为起点，拖动即产生记忆位置
    const orig = panelPosRef.current ?? anchorForPanel(ballPosRef.current, panelWRef.current);
    let moved = false;
    let cur: Pos | null = null;
    posBusyRef.current = true;
    try {
      el.setPointerCapture(e.pointerId);
    } catch { /* ignore */ }
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && Math.hypot(dx, dy) < 3) return;
      moved = true;
      const p = clampPanelPos({ x: orig.x + dx, y: orig.y + dy }, panelWRef.current);
      cur = p;
      panelPosRef.current = p;
      setPanelPosState(p);
      setHostPos(p.x, p.y);
    };
    const onUp = () => {
      el.removeEventListener('pointermove', onMove);
      el.removeEventListener('pointerup', onUp);
      el.removeEventListener('pointercancel', onUp);
      try {
        el.releasePointerCapture(e.pointerId);
      } catch { /* ignore */ }
      posBusyRef.current = false;
      if (moved && cur) {
        const p = { x: Math.round(cur.x), y: Math.round(cur.y) };
        panelPosRef.current = p;
        setPanelPosState(p);
        void setUiState({ panelPos: p }); // 位置记忆（跨页面/重启恢复）
        updateUiMirror({ panel: p }); // 本页刷新首帧直达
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
  /** C5：当前视频的字幕是否已引入本会话（换视频后重新显示「引入字幕」） */
  const activeSubtitleForPage =
    !!active?.subtitleSource &&
    normalizeSourceUrl(active.subtitleSource.url) === normalizeSourceUrl(pageUrl);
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
      captureScrollNow(); // U5b：收起前记录阅读位置
      setVisible(false);
      updateUiMirror({ v: 0 });
      void setUiState({ floatingVisible: false });
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [visible]);

  /** 浮窗内快捷键动作（键位可在设置页自定义；见 shared/shortcuts.ts）。
   *  Escape 为"逐层关闭"：菜单 → 历史抽屉 → 引用面板 → 停止生成 → 收起浮窗。 */
  function runPanelAction(id: PanelShortcutAction) {
    switch (id) {
      case 'stopOrCollapse':
        if (menuOpen) setMenuOpen(false);
        else if (drawer) setDrawer(false);
        else if (reviewOpen) setReviewOpen(false);
        else if (sourcesOpen) setSourcesOpen(false);
        else if (streamingRef.current) onStopStreaming();
        else toggle();
        return;
      case 'newChat':
        void onNewChat();
        return;
      case 'copyLastReply': {
        const msgs = activeRef.current?.messages ?? [];
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i];
          if (m.role === 'assistant' && m.content && !m.error) {
            void onCopy(m.content);
            return;
          }
        }
        showToast('err', '还没有可复制的回复');
        return;
      }
      case 'saveLastReply': {
        const msgs = activeRef.current?.messages ?? [];
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i];
          if (m.role === 'assistant' && m.content && !m.error && !m.archived) {
            void saveToObsidian(i);
            return;
          }
        }
        showToast('err', '没有可归档的回复');
        return;
      }
      case 'historyDrawer':
        setDrawer(true);
        return;
      case 'sourcesPanel':
        setSourcesOpen(true);
        return;
    }
  }

  // 浮窗内快捷键：仅在面板展开、且按键发生在浮窗内（含输入框/抽屉）时拦截——不劫持
  // 页面与 B 站播放器按键；焦点在页面上时页面快捷键照常工作。
  useEffect(() => {
    if (!visible) return;
    const host = document.getElementById('__pagesquire_host__');
    if (!host) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.isComposing) return; // IME 输入组合中不拦截
      if (typeof e.composedPath === 'function' && !e.composedPath().includes(host)) return;
      const combo = formatKeyCombo(e);
      if (!combo) return;
      for (const { id } of PANEL_SHORTCUT_META) {
        if (shortcutsRef.current[id] === combo) {
          e.preventDefault();
          e.stopPropagation();
          runPanelAction(id);
          return;
        }
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [visible, menuOpen, drawer, reviewOpen, sourcesOpen]);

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
  const sources: SourceEntry[] = active
    ? collectSources(active.messages, active.pinnedSources ?? [], active.subtitleSource)
    : [];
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
          <span style="color:#5f7074">思考中…</span>
        )}
        <span class="cursor" />
      </div>
    </div>
  ) : null;

  // A 方案：待确认任务列表（先到先办）与抽屉中展开编辑的任务
  const reviewList = tasks
    .filter((t) => t.status === 'review')
    .sort((a, b) => a.createdAt - b.createdAt);
  const reviewTask = reviewId ? (tasks.find((t) => t.id === reviewId) ?? null) : null;
  // 编辑器可见态：review=草稿编辑；failed=写入失败就地重试（R4）；done=写入成功结果页；
  // 其余（已放弃/记录消失）自动回落列表视图
  const editorTask =
    reviewTask && ['review', 'failed', 'done'].includes(reviewTask.status) ? reviewTask : null;

  return (
    <div class="panel" data-testid="ps-panel" data-width={Math.round(panelW)} style={{ width: `${Math.round(panelW)}px` }}>
      <div
        class="resize-handle"
        data-testid="btn-resize"
        title="拖动调整面板宽度"
        onPointerDown={onResizePointerDown}
      />
      <div
        class="header"
        data-testid="ps-header"
        title="按住此处可拖动面板"
        onPointerDown={onHeaderPointerDown}
      >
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
                历史会话
              </button>
              <button
                data-testid="btn-tasks"
                onClick={() => {
                  setMenuOpen(false);
                  openTaskConsole();
                }}
              >
                任务队列
              </button>
              <button
                data-testid="btn-settings"
                onClick={() => {
                  setMenuOpen(false);
                  openSettings();
                }}
              >
                设置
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
        <span class="bar-sep" />
        {reviewList.length > 0 && (
          <button
            class="srcbtn review-chip"
            title="有笔记草稿待预览确认，点击在浮窗内审阅"
            onClick={() => {
              setReviewId(null);
              setReviewOpen(true);
              void refreshTasks();
            }}
            data-testid="btn-review-entry"
          >
            待确认 {reviewList.length}
          </button>
        )}
        {isBiliVideo && (
          <button
            class="srcbtn"
            title={
              activeSubtitleForPage
                ? `字幕已引入（${active.subtitleSource!.lines} 条），再次点击重新拉取`
                : '引入本视频 CC 字幕作为对话上下文（在引用面板查看与管理）'
            }
            disabled={subLoading || streaming}
            onClick={() => void onPullSubtitle()}
            data-testid="btn-pull-subtitle"
          >
            {subLoading ? '获取中…' : activeSubtitleForPage ? '字幕已引入' : '引入字幕'}
          </button>
        )}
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
        data-testid="ps-messages"
        data-nb={nearBottomRef.current ? '1' : '0'}
        onScroll={(e) => {
          const el = e.target as HTMLDivElement;
          const away = el.scrollHeight - el.scrollTop - el.clientHeight;
          const down = el.scrollTop > lastScrollTopRef.current + 1; // 向下滚动（内容收缩导致的夹紧不算）
          lastScrollTopRef.current = el.scrollTop;
          if (away > 48) nearBottomRef.current = false; // 上滚离开底部 → 停止跟随
          else if (down) nearBottomRef.current = true; // 主动向下贴近底部 → 恢复跟随
          const sid = activeRef.current?.id;
          if (sid) {
            scrollMemoRef.current = { sid, top: el.scrollTop, bottom: away <= 48 }; // U5b：随手记录阅读位置
            scheduleScrollMirror();
          }
        }}
      >
        {msgs.length === 0 && !streaming && (
          <div class="empty">
            <img class="empty-icon" src={chrome.runtime.getURL('icons/icon48.png')} alt="" />
            <div>我是书童，已读懂你眼前的页面</div>
            <div style="font-size:12px;color:#5f7074">试试「页面总结」，或直接提问</div>
          </div>
        )}
        {msgs.map((m, i) =>
          m.role === 'user' ? (
            <div class="msg user" key={i}>
              {m.stamp && (
                <span class="stamp-chip" title={m.stamp.url}>
                  {m.stamp.title}
                </span>
              )}
              {editingMsg?.index === i ? (
                <div class="edit-box" data-testid="msg-edit-box">
                  <textarea
                    data-testid="msg-edit-input"
                    rows={2}
                    value={editingMsg.draft}
                    onInput={(e) =>
                      setEditingMsg({ index: i, draft: (e.target as HTMLTextAreaElement).value })
                    }
                  />
                  <div class="row">
                    <button class="minibtn ghost" onClick={() => setEditingMsg(null)}>取消</button>
                    <button
                      class="minibtn"
                      disabled={!editingMsg.draft.trim()}
                      onClick={() => void onEditSave(i)}
                      data-testid="msg-edit-save"
                    >
                      保存并重生成
                    </button>
                  </div>
                </div>
              ) : (
                <>
                  <div class="bubble">{m.content}</div>
                  <span class="meta">{localDateTime(m.ts).slice(11)}</span>
                  <div class="actions">
                    <button class="savebtn" onClick={() => void onCopy(m.content)} data-testid={`btn-copy-user-${i}`}>
                      复制
                    </button>
                    {/* 流式中禁编辑：截断重生成与在途流并发写同一会话 */}
                    {!streaming && (
                      <button
                        class="savebtn"
                        onClick={() => setEditingMsg({ index: i, draft: m.content })}
                        data-testid={`btn-edit-user-${i}`}
                      >
                        编辑
                      </button>
                    )}
                  </div>
                </>
              )}
            </div>
          ) : !m.content && !m.error && !m.incomplete ? null : (
            <div class="msg ai" key={i}>
              <div class={`bubble md${m.error ? ' error-bubble' : ''}`}>
                {m.error ? (
                  <span>{m.error}</span>
                ) : m.content ? (
                  <div dangerouslySetInnerHTML={{ __html: renderMarkdown(m.content) }} />
                ) : (
                  <span style="color:#5f7074">（未生成内容）</span>
                )}
              </div>
              {m.incomplete && !m.error && (
                <div class={`incomplete-badge ${m.incomplete}`} data-testid={`badge-incomplete-${m.incomplete}`}>
                  {m.incomplete === 'stopped' ? '已停止 · 内容可能不完整' : '内容已截断'}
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
                        打开笔记
                      </button>
                    </>
                      ) : m.archived ? (
                    <span class="saved" data-testid="arch-pending" title="已加入归档任务，在任务台预览确认">任务台待确认</span>
                      ) : (
                    <button
                      class="savebtn"
                      disabled={!!savingMid}
                      onClick={() => saveToObsidian(i)}
                      data-testid="btn-save-note"
                    >
                      {savingMid === (m.mid ?? String(i)) ? '归档中…' : '存入 Obsidian'}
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

      {editConfirm && (
        <div class="confirm-overlay" data-testid="edit-confirm-overlay">
          <div class="confirm-box" data-testid="edit-confirm">
            <div class="confirm-text">
              此消息之后还有 <b>{editConfirm.afterCount}</b> 条内容
              {editConfirm.archivedCount > 0 && (
                <span class="warn">（含 {editConfirm.archivedCount} 条已归档回复——Obsidian 笔记不会被删，但面板将失去关联）</span>
              )}
              ，保存后将全部丢弃，并按修改后的问题重新生成回答。
            </div>
            <label class="confirm-check">
              <input
                type="checkbox"
                checked={editConfirm.noRemind}
                onChange={(e) =>
                  setEditConfirm({ ...editConfirm, noRemind: (e.target as HTMLInputElement).checked })
                }
                data-testid="edit-confirm-noask"
              />
              不再提醒
            </label>
            <div class="row">
              <button
                class="minibtn ghost"
                onClick={() => {
                  setEditConfirm(null);
                }}
                data-testid="edit-confirm-cancel"
              >
                取消
              </button>
              <button class="minibtn" onClick={onEditConfirmOk} data-testid="edit-confirm-ok">
                丢弃并重生成
              </button>
            </div>
          </div>
        </div>
      )}

      {drawer && (
        <div class="drawer" data-testid="ps-drawer">
          <div class="drawer-head">
            <button class="iconbtn" style="background:#f2f5f3;color:#18303a" title="返回" onClick={() => setDrawer(false)}>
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
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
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
              style="background:#f2f5f3;color:#18303a"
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
                      ? '未提取到正文'
                      : s.mode === 'selection'
                        ? `选区 ${s.chars} 字符`
                        : s.mode === 'subtitle'
                          ? `字幕（${s.subtitleLang || '未知语言'}）· ${s.subtitleLines ?? 0} 条 · ${s.chars} 字符`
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
                {s.mode === 'subtitle' ? (
                  <span class="subtag" title="字幕由用户显式引入，始终进入上下文，不受预算限制">字幕</span>
                ) : (
                  <button
                    class={`pinbtn${s.pinned ? ' on' : ''}`}
                    data-pinned={s.pinned ? 'true' : 'false'}
                    title={s.pinned ? '已固定：正文始终进入上下文，点击取消' : '固定：正文始终进入上下文，不被预算/轮次挤出'}
                    onClick={() => onTogglePin(s.key, !s.pinned)}
                    data-testid={`src-pin-${i}`}
                  >
                    {s.pinned ? '已固定' : '固定'}
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}

      {reviewOpen && (
        <div class="drawer" data-testid="ps-review-drawer">
          <div class="drawer-head">
            <button
              class="iconbtn"
              style="background:#f2f5f3;color:#18303a"
              title={reviewId ? '返回待确认列表' : '返回对话'}
              onClick={() => (reviewId ? setReviewId(null) : setReviewOpen(false))}
              data-testid="btn-review-close"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M15 18l-6-6 6-6"/></svg>
            </button>
            <span>{reviewId ? '预览确认' : `待确认笔记（${reviewList.length}）`}</span>
          </div>
          {reviewId && editorTask ? (
            <ReviewEditor
              key={editorTask.id}
              task={editorTask}
              onBack={() => setReviewId(null)}
              showToast={showToast}
              openNote={openNote}
            />
          ) : (
            <div class="session-list">
              {reviewList.length === 0 && (
                <div class="empty-src">暂无待确认的笔记。转写完成的草稿会出现在这里，确认后写入 Obsidian。</div>
              )}
              {reviewList.map((t) => (
                <div
                  class="session-item"
                  key={t.id}
                  onClick={() => setReviewId(t.id)}
                  data-testid="review-item"
                  title={t.title}
                >
                  <div class="info">
                    <div class="t">{t.title}</div>
                    <div class="d">{t.kind === 'chat' ? '网页' : 'B站'} · {localDateTime(t.createdAt)}</div>
                  </div>
                  <span class="rv-arrow">›</span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

/** A 方案：浮窗内审阅编辑器（与任务台编辑器共用 useNoteDraft，草稿跨入口接力）。
 *  task 状态驱动视图：review/failed=编辑器（failed 为写入失败就地重试），done=写入结果页。 */
function ReviewEditor({
  task,
  onBack,
  showToast,
  openNote,
}: {
  task: Task;
  onBack: () => void;
  showToast: (kind: 'ok' | 'err', text: string) => void;
  openNote: (notePath: string) => void;
}) {
  const d = useNoteDraft(task);
  const [previewing, setPreviewing] = useState(false);

  async function onConfirm() {
    if (await d.confirmWrite()) {
      showToast('ok', '已写入 Obsidian');
      // 与任务台打开同款语义：用户正在看队列并亲自确认完成，推进"新完成 ✓"角标分界
      void chrome.runtime.sendMessage({ type: 'task.ackDone' }).catch(() => undefined);
    }
  }
  async function onDiscard() {
    if (await d.discard()) onBack();
  }

  if (task.status === 'done') {
    return (
      <div class="rev-done" data-testid="rev-done">
        <div class="ok">✓ 已写入 Obsidian</div>
        {task.notePath && <div class="path">{task.notePath}</div>}
        <div class="row">
          {task.notePath && (
            <button class="minibtn" onClick={() => openNote(task.notePath!)} data-testid="btn-open-note">
              打开笔记
            </button>
          )}
          <button class="minibtn ghost" onClick={onBack} data-testid="btn-review-back">
            返回列表
          </button>
        </div>
      </div>
    );
  }

  return (
    <div class="rev-editor" data-testid="review-editor">
      <div class="rev-title" title={task.title}>{task.title}</div>
      <div class="rev-label">
        笔记正文（Markdown{previewing ? ' · 预览' : '，可编辑；草稿自动保存'}）
        <button class="prev-toggle" onClick={() => setPreviewing((v) => !v)} data-testid="btn-preview-toggle">
          {previewing ? '编辑' : '预览'}
        </button>
      </div>
      {previewing ? (
        <div
          class="bubble md rev-preview"
          data-testid="rev-preview"
          dangerouslySetInnerHTML={{ __html: renderMarkdown(d.draftBody || '（空）') }}
        />
      ) : (
        <textarea
          class="rev-body"
          rows={12}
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
      {task.incomplete === 'truncated' && (
        <div class="rev-warn">内容已截断：模型输出达到长度上限，正文可能不完整，可编辑补全后写入</div>
      )}
      {task.tagWarn && <div class="rev-warn">打标提示：{task.tagWarn}</div>}
      {d.writeError && (
        <div class="rev-warn" data-testid="write-error">
          写入失败：{d.writeError}（编辑内容已保留，可直接重试）
        </div>
      )}
      <div class="rev-actions">
        <button class="minibtn" disabled={d.busy || !d.draftBody.trim()} onClick={() => void onConfirm()} data-testid="btn-confirm-write">
          {d.busy ? '写入中…' : '✓ 确认写入 Obsidian'}
        </button>
        <button class="minibtn ghost" disabled={d.busy} onClick={() => void onDiscard()} data-testid="btn-discard">
          ✕ 放弃
        </button>
      </div>
    </div>
  );
}
