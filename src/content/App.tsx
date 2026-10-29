// 浮窗主组件：Tab 壳（对话/任务/历史）+ 多会话 + 页面邮戳 + 流式对话（1b）
import { Fragment } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import type { ChatMessage, Session, SessionSubtitleSource, SubtitleLine, Task, TaskStatus } from '../shared/types';
import { TASK_STATUS_LABEL } from '../shared/types';
import { QUICK_COMMANDS, taskKey } from '../shared/constants';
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
  getTaskRecord,
  deleteTask,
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
  editUserMessageAndRegenerate,
} from '../lib/sessions';
import { collectSources, type SourceEntry } from '../lib/context';
import { captureStamp, initSelectionTracker } from './stamp';
import { renderMarkdown } from '../lib/md';
import { isBiliWatchUrl, parseBiliUrl } from '../lib/bili-url';
import { formatSubtitleText } from '../lib/bilibili';
import { uid, localDateTime, cleanBiliTitle } from '../shared/util';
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

/** 任务运行态集合（R4：运行中任务不在对话流渲染卡片；D5：画布运行详情视图/球红点/徽标共用） */
const RUNNING_STAGES: TaskStatus[] = ['queued', 'fetching', 'transcribing', 'tagging', 'writing', 'waiting-rest'];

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
  const [input, setInput] = useState('');
  const [customs, setCustoms] = useState<QuickCommand[]>([]);
  const [cmdForm, setCmdForm] = useState(false);
  const [cmdDraft, setCmdDraft] = useState({ label: '', prompt: '' });
  /** 1b Tab 壳：当前激活页（对话/任务/历史；历史 Tab 平移自原历史抽屉） */
  const [tab, setTab] = useState<'chat' | 'tasks' | 'history'>('chat');
  /** 输入框左侧「＋」弹出层（页面总结/自定义指令/引用管理/设置 收纳于此） */
  const [plusOpen, setPlusOpen] = useState(false);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  /** 引用面板（C3）：当前会话实际进入上下文的页面列表 */
  const [sourcesOpen, setSourcesOpen] = useState(false);
  /** 字幕预览面板：打开时快照字幕源（src）并解析全文——与当前会话解耦，
   *  切换会话时关闭，避免展示与当前对话无关的旧字幕 */
  const [subPreview, setSubPreview] = useState<{
    src: SessionSubtitleSource;
    /** 带时间戳字幕全文（[mm:ss] 内容 逐行；未截断时会话里存的就是全文） */
    text: string;
    /** partial=true：完整版未能取回（任务缓存与重拉都失败），展示的是进上下文的截断版 */
    partial: boolean;
    loading: boolean;
  } | null>(null);
  /** 「存入 Obsidian」请求在途（防重复点击） */
  const [subSaving, setSubSaving] = useState(false);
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
  /** 浮窗内快捷键（设置页可自定义；随 ps.settings 变更热更新） */
  const [shortcuts, setShortcuts] = useState<PanelShortcutMap>(() =>
    resolvePanelShortcuts(null),
  );
  const shortcutsRef = useRef<PanelShortcutMap>(shortcuts);
  shortcutsRef.current = shortcuts;
  /** 会话绑定标签页（开=每标签页独立会话，关=全局共享）。初值取默认 true，挂载读回
   *  实际设置后纠正；ps.settings 变更热更新。ref 供事件回调读最新值（含挂载初始化路径） */
  const [perTab, setPerTab] = useState(true);
  const perTabRef = useRef(perTab);
  perTabRef.current = perTab;
  /** 当前页面 URL（轮询捕捉 SPA 站内跳转，B 站按钮据此显隐） */
  const [pageUrl, setPageUrl] = useState(location.href);
  const pageUrlRef = useRef(pageUrl);
  /** H1 stick-to-bottom：是否钉底跟随（原 U4 nearBottomRef 语义升级）——只由用户真实
   *  滚动行为改变（滚轮/触摸回看上方、非程序触发的 scroll 上滚或滚回底部附近），
   *  内容增长永不改变它（大帧流式误停跟的根因即旧的"量距底"判定） */
  const pinnedRef = useRef(true);
  const lastScrollTopRef = useRef(0);
  /** H1：程序滚动豁免标志——我们自己设 scrollTop 前置位，scroll 事件里看到即跳过；
   *  rAF 兜底复位（scroll 事件在渲染步骤中先于 rAF 派发：同帧合并事件全被豁免，
   *  赋值未改变值无事件时标志也不滞留，不会吞掉后续用户滚动） */
  const programmaticRef = useRef(false);
  /** H2：钉底状态的渲染镜像（驱动 data-nb 与回底悬浮钮显隐；ref 为主、state 为镜像） */
  const [pinned, setPinned] = useState(true);
  /** H2：回底悬浮钮可见（未钉底且内容可滚：scrollHeight > clientHeight + 48） */
  const [bottomBtn, setBottomBtn] = useState(false);
  /** H1：touchmove 起始 Y（手指下拖 = 视口回看上方 = 解除钉底） */
  const touchStartYRef = useRef<number | null>(null);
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
  /** E2 画布进入来源（轻量一维记录，返回时回到上一页）：任务 Tab 行 → 回任务 Tab；
   *  对话卡片 / ui.openReview 消息（通知直达）→ 回对话。 */
  const [reviewOrigin, setReviewOrigin] = useState<'task-row' | 'chat-card' | 'message'>('message');
  /** R4 任务卡片可见集（Muse 式）：运行中任务不渲染；到达 review/failed 时入集（面板挂载时已就绪的
   *  也入集，否则历史就绪任务无提醒）；从可见态转 done/cancelled 定格显示；切会话/收起清空 */
  const [visibleCards, setVisibleCards] = useState<Set<string>>(new Set());
  /** D3 窜卡修复：taskId → 出生会话（卡片出现时的面板会话 id；null=无会话）。
   *  本内存登记随页面重载丢失——跨重载的防窜卡/防钉底依赖任务记录上的持久化出生登记
   *  （cardBirthSessionId/cardAnchor，首见时写回），无任何出生信息的任务不进对话流。 */
  const cardBirthRef = useRef<Map<string, string | null>>(new Map());
  /** D2 卡片锚定聊天时间线：taskId → 出生时消息数（卡片插在消息序列的该下标处，不再漂移到底部） */
  const cardAnchorRef = useRef<Map<string, number>>(new Map());
  /** D2 待滚入视野的卡片（就绪卡出现时滚动至可见） */
  const pendingScrollIdsRef = useRef<string[]>([]);
  /** 卡片「轨迹 ▾」展开集合（按任务 id） */
  const [auditOpen, setAuditOpen] = useState<Set<string>>(new Set());
  /** 上一帧任务状态快照（判定「转入 review/failed」：非就绪 → 就绪才入可见集） */
  const prevStatusRef = useRef<Map<string, TaskStatus>>(new Map());
  /** R3 运行中任务「先停后删」窗口期（按钮显示"停止中…"并禁用） */
  const [stoppingIds, setStoppingIds] = useState<Set<string>>(new Set());

  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  function showToast(kind: 'ok' | 'err', text: string): void {
    setToast({ kind, text });
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => setToast(null), 4000);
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

  /** 打开字幕预览面板（引用面板字幕徽标入口）。
   *  会话里存的 text 是进上下文的版本：未截断（<96k 字，绝大多数视频）它就是全文，直接展示；
   *  截断版（>3h 超长视频）需另取完整字幕（取回失败则如实展示截断版并标注）。 */
  function openSubtitlePreview(sub: SessionSubtitleSource): void {
    setSubPreview({ src: sub, text: sub.truncated ? '' : sub.text, partial: false, loading: sub.truncated });
    if (!sub.truncated) return;
    void (async () => {
      const full = await fetchFullSubtitleText(sub);
      // 同源校验：期间用户可能重开面板换了一份字幕，旧结果不得覆盖新面板
      setSubPreview((cur) =>
        cur && cur.src === sub ? { ...cur, text: full ?? sub.text, partial: full === null, loading: false } : cur,
      );
    })();
  }

  /** 取完整字幕文本（截断会话专用）：① 优先不重拉——转笔记任务记录里暂存的完整字幕行
   *  （管线 fetching 阶段落盘，同 bvid 同分 P 才可信）；② 无缓存则按 bvid 重拉
   *  （与「引入字幕」同链路，分 P 号从来源 URL 解析）。两路都失败返回 null（兜底截断版）。 */
  async function fetchFullSubtitleText(sub: SessionSubtitleSource): Promise<string | null> {
    const page = parseBiliUrl(sub.url)?.page ?? 1;
    try {
      const map = await getTasks();
      const hit = Object.values(map).find(
        (t) => t.kind !== 'chat' && t.bvid === sub.bvid && t.page === page && !!t.subtitle?.length,
      );
      if (hit?.subtitle?.length) return formatSubtitleText(hit.subtitle);
    } catch { /* 读任务缓存失败：落到重拉 */ }
    const ref = parseBiliUrl(sub.url) ?? (sub.bvid ? { bvid: sub.bvid } : null);
    if (!ref) return null;
    try {
      const r = (await chrome.runtime.sendMessage({ type: 'bili.subtitleForChat', ref, page })) as {
        ok: boolean;
        lines?: SubtitleLine[];
      };
      if (r?.ok && r.lines && r.lines.length > 0) return formatSubtitleText(r.lines);
      return null;
    } catch {
      return null;
    }
  }

  /** 预览面板「复制全部」：完整字幕（带时间戳）进剪贴板，不依赖 Obsidian/网络 */
  async function onCopySubtitle(text: string) {
    const ok = await copyText(text);
    showToast(ok ? 'ok' : 'err', ok ? '字幕已复制' : '复制失败，请手动选择文本复制');
  }

  /** 预览面板「存入 Obsidian」：即时动作（SW subtitle.save），不建任务、不走管线。
   *  未连接时 SW 立即回失败（绝不挂起等待），这里立即 toast 给出路。 */
  async function onSaveSubtitle(sub: SessionSubtitleSource, text: string) {
    if (subSaving) return;
    setSubSaving(true);
    try {
      const r = (await chrome.runtime.sendMessage({
        type: 'subtitle.save',
        title: sub.title,
        url: sub.url,
        text,
      })) as { ok: boolean; path?: string; kind?: string; message?: string };
      if (r?.ok && r.path) {
        showToast('ok', `字幕已存好：${r.path}`);
      } else if (r?.kind === 'unreachable') {
        showToast('err', '未保存：Obsidian 未连接。可先复制，或打开 Obsidian 后重试');
      } else {
        showToast('err', `未保存：${r?.message ?? '未知错误'}`);
      }
    } catch (e) {
      showToast('err', `未保存：${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSubSaving(false);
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
      // perTab 须在 refreshSessions 前就位（ref 直写绕过 setState 异步，挂载解析即按正确模式走）
      perTabRef.current = settings.sessionPerTab;
      setPerTab(settings.sessionPerTab);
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

  // SPA 站内跳转：轮询 URL 变化触发重渲染（对话指令按当前页判定是否 B 站视频——转笔记/引入字幕）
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
      // 全局 active 变化：perTab 开 → 只刷列表、保持本页会话（A 标签页切会话不牵连 B 标签页）；
      // perTab 关 → 跟全局（现状，含本页自己写 activeSessionId 后的回读）
      if (key === KEYS.activeSessionId && !streamingRef.current) refreshSessions(!perTabRef.current);
      if (key === KEYS.quickCommands) getQuickCommands().then(setCustoms);
      // 任务索引/任意任务记录变化（入队、状态推进、草稿落盘）→ 刷新浮窗审阅列表
      if (key === KEYS.tasks || key.startsWith('ps.t.')) void refreshTasks();
      // 设置页保存后热更新浮窗内快捷键与会话绑定模式（不必刷新页面）
      if (key === KEYS.settings)
        getSettings()
          .then((s) => {
            setShortcuts(resolvePanelShortcuts(s.panelShortcuts));
            perTabRef.current = s.sessionPerTab;
            setPerTab(s.sessionPerTab);
          })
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

  // 快捷键 / popup 消息；Phase2 起兼答 SW 的 page.recapture（refresh_page 工具要现场快照）
  useEffect(() => {
    const listener = (
      msg: unknown,
      _sender: unknown,
      sendResponse: (response?: unknown) => void,
    ) => {
      const m = msg as { type?: string; taskId?: string };
      if (m?.type === 'ui.toggle') toggle();
      if (m?.type === 'ui.show') show();
      if (m?.type === 'ui.newChat') void onSummonNewChat();
      if (m?.type === 'ui.openReview') openReviewDrawer(m.taskId);
      if (m?.type === 'page.recapture') {
        // refresh_page：现场重抓当前页快照（captureStamp 同步执行、自带 STAMP_TEXT_LIMIT
        // 截断）；提取失败（mode failed/空正文）→ ok:false。return true 走异步 sendResponse
        setTimeout(() => {
          try {
            const st = captureStamp();
            sendResponse(st.mode === 'failed' || !st.text ? { ok: false } : { ok: true, ...st });
          } catch {
            sendResponse({ ok: false });
          }
        }, 0);
        return true;
      }
      return false; // 其余消息不占用响应通道
    };
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);

  // ---- 1h H1/H2 支撑：程序滚动豁免与钉底状态同步 ----

  /** 程序滚动封装：置豁免标志后设 scrollTop，rAF 复位（见 programmaticRef 注释） */
  function programmaticScrollTo(el: HTMLElement, top: number): void {
    programmaticRef.current = true;
    el.scrollTop = top;
    requestAnimationFrame(() => {
      programmaticRef.current = false;
    });
  }

  /** 钉底状态同步到渲染：state 镜像（data-nb / 回底钮显隐）+ 回底钮可见性刷新
   *  （未钉底时后续增量可能使内容变得可滚）。同值返回自身，避免无谓重渲染 */
  function syncPinnedState(): void {
    setPinned((prev) => (prev === pinnedRef.current ? prev : pinnedRef.current));
    const el = scrollRef.current;
    const btn = !!el && !pinnedRef.current && el.scrollHeight - el.scrollTop - el.clientHeight > 48;
    setBottomBtn((prev) => (prev === btn ? prev : btn));
  }

  /** 钉底双写：ref 为主（effect/事件即时生效），state 为渲染镜像 */
  function setPinnedBoth(v: boolean): void {
    pinnedRef.current = v;
    syncPinnedState();
  }

  /** H2：回底悬浮钮点击——滚到底 + 恢复钉底跟随 + 按钮消失 */
  function onScrollBottomClick(): void {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    programmaticScrollTo(el, el.scrollHeight);
    syncPinnedState();
  }

  // H1 stick-to-bottom（主流跟随方案）：钉底跟随状态只由用户真实滚动行为改变——滚轮/
  // 触摸回看上方、非程序触发的 scroll 上滚（或滚回底部附近）；内容增长永不改变它。
  // 旧 U4 以「scroll 事件里量距底（away>48 即停跟）」判定：大段流式帧（一帧长高 >48px，
  // 如整张表格）时程序拉动滞后会让 away 瞬间超限，被误判为用户上滚而中途停跟——本改造根因。
  // streaming 入 deps：G2 收尾帧（streaming 翻 false）必触发一次本 effect——即使
  // streamText 本就为空（首段 delta 前出错）也能吃到 forceFollowRef 的强制贴底
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (forceFollowRef.current) {
      forceFollowRef.current = false;
      pinnedRef.current = true;
      programmaticScrollTo(el, el.scrollHeight);
      syncPinnedState();
      return;
    }
    if (pinnedRef.current) {
      // 钉底：内容每一帧无条件贴底（不再量 away——量距判定正是大帧误停跟的根因）
      programmaticScrollTo(el, el.scrollHeight);
    } else {
      // 未钉底：不拉动；但增量可能使内容变得可滚 → 刷新回底钮可见性
      syncPinnedState();
    }
  }, [active?.messages.length, streamText, tasks, streaming]);

  // U5b：阅读位置恢复——面板展开（收起重开 / 刷新后加载完会话）时回到上次读到的地方；
  // 无记录但有历史消息 → 默认定位到底部（最新回复）。须在 H1 跟随 effect 之后声明，
  // 恢复值优先。H3：memo.bottom 语义 = 记录时是否钉底（true → 贴底并恢复钉底；false →
  // 恢复像素位置并解除钉底——「收起前在底部→重开贴底；中部→恢复中部」行为不变）
  useEffect(() => {
    if (!visible) return;
    const el = scrollRef.current;
    const sid = active?.id;
    if (!el || !sid) return;
    const memo = scrollMemoRef.current;
    let top: number;
    let pin: boolean;
    if (memo && memo.sid === sid) {
      // 上次钉底 → 贴住最新（期间收起也可能来了新消息）；否则恢复像素位置（内容变化时夹紧）
      if (memo.bottom) {
        top = el.scrollHeight;
        pin = true;
      } else {
        top = Math.min(memo.top, Math.max(0, el.scrollHeight - el.clientHeight));
        pin = false;
      }
    } else if (active.messages.length > 0) {
      top = el.scrollHeight;
      pin = true;
    } else {
      return; // 空会话无需定位
    }
    programmaticScrollTo(el, top);
    lastScrollTopRef.current = top;
    pinnedRef.current = pin;
    syncPinnedState();
  }, [visible, active?.id]);

  // D2：就绪卡出现时滚动至可见（按 taskId 在消息容器内定位；程序滚动豁免防误判用户意图，
  // 滚入后按实测距底重算钉底防流式增量拉走）
  useEffect(() => {
    const ids = pendingScrollIdsRef.current;
    if (ids.length === 0) return;
    pendingScrollIdsRef.current = [];
    const el = scrollRef.current;
    if (!el) return; // 收起态（球视图无消息容器）：下次展开由 reseed 重播再滚
    const last = ids[ids.length - 1]!;
    const card = el.querySelector(`[data-task-id="${last}"]`);
    if (card) {
      programmaticRef.current = true;
      card.scrollIntoView({ block: 'nearest' });
      requestAnimationFrame(() => {
        programmaticRef.current = false;
      });
    }
    pinnedRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 48;
    syncPinnedState();
  }, [visibleCards, tasks]);

  async function refreshSessions(followActive: boolean) {
    const list = await listSessions();
    setSessions(list);
    if (followActive) {
      if (perTabRef.current) {
        // 会话绑定标签页：当前会话只认本页镜像 sid（挂载恢复/删除后解析都走这里）——
        // sid 已被删/被清理则清掉留空白新鲜态，绝不跟全局 active（另一标签页切会话不牵连本页）
        const sid = readUiMirror()?.sid;
        const found = sid ? list.find((s) => s.id === sid) ?? null : null;
        if (sid && !found) updateUiMirror({ sid: undefined });
        setActive(found);
      } else {
        const aid = await getActiveSessionId();
        const found = list.find((s) => s.id === aid) ?? list[0] ?? null;
        setActive(found);
      }
    } else {
      const cur = activeRef.current;
      if (cur) setActive(list.find((s) => s.id === cur.id) ?? null);
    }
  }

  /** D2/D3 持久化：把卡片出生登记写回任务记录（跨重载防窜卡/防钉底；仅记录缺失时写，幂等） */
  async function persistCardBirth(taskId: string, sessionId: string | null, anchor: number): Promise<void> {
    try {
      const cur = await getTaskRecord(taskId);
      if (!cur) return;
      await chrome.storage.local.set({
        [taskKey(taskId)]: { ...cur, cardBirthSessionId: sessionId, cardAnchor: anchor },
      });
    } catch {
      // 写失败不影响当帧显示，下次首见重试
    }
  }

  /** 任务队列快照（任务 Tab 与审阅画布数据源）；顺带维护 R4 卡片可见集。
   *  reseed=true（面板重新展开）时无视上一帧快照，重播出生会话===当前会话的 review/failed 卡片
   *  （内存登记或任务记录持久化出生登记，锚点沿用原值钉在出生时的时间线位置）。 */
  async function refreshTasks(reseed = false) {
    const [map, order] = await Promise.all([getTasks(), getTaskIndex()]);
    const list = order.map((id) => map[id]).filter((t): t is Task => !!t);
    setTasks(list);
    // R4：非就绪（运行中或首帧）→ review/failed 的任务加入可见集（卡片出现在对话流对应位置）；
    // 挂载首帧 prev 为空 → 已处于 review/failed 的任务同样入集（历史就绪任务也要有提醒）。
    // 已在集内的任务转 done/cancelled 时保持（从可见态转来的定格显示）；记录被删除的出集。
    const prev = prevStatusRef.current;
    prevStatusRef.current = new Map(list.map((t) => [t.id, t.status]));
    const sid = activeRef.current?.id ?? null;
    const msgCount = activeRef.current?.messages.length ?? 0;
    const newlyVisible = list.filter(
      (t) =>
        ((t.status === 'review' || t.status === 'failed') &&
          (reseed || !prev.has(t.id) || (prev.get(t.id) !== 'review' && prev.get(t.id) !== 'failed'))) ||
        // 1f F3：对话指令直接存入的回复笔记以 done 终态出生（无 review 前态）——出生会话即
        // 当前会话时入集（done 定格卡，F7 后可点开结果视图）；reseed 不重播（与其它终态定格卡同口径）
        (!reseed &&
          t.kind === 'chat' &&
          t.status === 'done' &&
          !prev.has(t.id) &&
          !!t.sessionId &&
          t.sessionId === sid),
    );
    // D2/D3：出生会话与锚点登记。优先级：内存登记 > 任务记录持久化 cardBirthSessionId >
    // 实时出生（本帧刚转入/新落记录，卡片就出生在当前会话眼前）> 入队会话 sessionId。
    // 无任何出生信息的遗留任务（birth=null）不进任何对话流（只走任务 Tab 角标）——
    // 修复"重载后旧卡片被收养进新对话并贴底"的窜卡复发（登记原本只在内存，一重载就丢）。
    // 空白新鲜态（sid=null，会话懒建）没有对话时间线，不承载任何任务卡片（孤儿 null 不得与空白会话 null 相等配对）。
    const admitted: Task[] = [];
    const mountFrame = prev.size === 0; // 首帧快照无从谈"实时出生"：历史就绪任务不收养进当前会话
    for (const t of newlyVisible) {
      const mem = cardBirthRef.current.get(t.id);
      const birth =
        mem !== undefined
          ? mem
          : t.cardBirthSessionId !== undefined
            ? t.cardBirthSessionId
            : !reseed && !mountFrame
              ? sid
              : t.sessionId ?? null;
      if (birth === null || birth !== sid) continue; // 孤儿（birth=null）永不入对话流；异会话出生不窜卡；空白态（sid=null）不收养任何卡片
      // 锚点：内存优先；重载后取持久化 cardAnchor；仍无则当前消息数（该会话底部）
      if (!cardAnchorRef.current.has(t.id)) {
        cardAnchorRef.current.set(t.id, t.cardAnchor ?? msgCount);
      }
      if (!cardBirthRef.current.has(t.id)) {
        cardBirthRef.current.set(t.id, sid);
        // 持久化出生登记（记录里还没有时写回，幂等；写失败不影响当帧显示，下次首见重试）
        if (t.cardBirthSessionId === undefined || t.cardAnchor === undefined) {
          void persistCardBirth(t.id, sid, cardAnchorRef.current.get(t.id) ?? msgCount);
        }
      }
      admitted.push(t);
    }
    if (admitted.length > 0) {
      const readyIds = admitted.filter((t) => t.status === 'review' || t.status === 'failed').map((t) => t.id);
      if (readyIds.length > 0) pendingScrollIdsRef.current.push(...readyIds); // D2：就绪卡滚动至可见
    }
    setVisibleCards((s) => {
      const live = new Set(list.map((t) => t.id));
      let next: Set<string> | null = null;
      const ensure = () => (next ??= new Set(s));
      for (const t of admitted) {
        if (!s.has(t.id)) ensure().add(t.id);
      }
      for (const id of s) {
        if (!live.has(id)) {
          ensure().delete(id);
          // 记录已删：出生/锚点登记一并清理
          cardBirthRef.current.delete(id);
          cardAnchorRef.current.delete(id);
        }
      }
      return next ?? s; // 无变化时保持引用，跳过重渲染
    });
  }

  /** R4：任务卡片生命周期——切会话/收起面板即消失（清空可见集与轨迹展开态） */
  function resetTaskCards(): void {
    setVisibleCards(new Set());
    setAuditOpen(new Set());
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
      bottom: pinnedRef.current, // H3：bottom 字段语义 = 记录时是否钉底（不再量距底）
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
    resetTaskCards(); // B2：收起面板 → 任务卡片消失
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
    void refreshTasks(true); // R4：重开面板重播就绪提醒卡（收起时已清空可见集）
    if (focusInput) setTimeout(() => inputRef.current?.focus(), 50);
  }

  /** R5/D5 打开审阅画布（画布按任务状态呈现：编辑器/运行详情/结果/已取消）。
   *  E2：origin 记录进入来源，返回/Escape/存入成功后按来源回上一页（任务行→任务 Tab，其余→对话）。
   *  1f F5：同时把 Tab 切到画布来源页（画布只在来源 Tab 上显示，切 Tab 保留不关）。
   *  不聚焦聊天输入——直达画布时按键应落在正文/标签输入框，而非画布后面的聊天框。 */
  function openReviewDrawer(taskId?: string, origin: 'task-row' | 'chat-card' | 'message' = 'message') {
    void refreshTasks();
    if (taskId) {
      setReviewId(taskId);
      setReviewOpen(true);
      setReviewOrigin(origin);
      setTab(origin === 'task-row' ? 'tasks' : 'chat');
    } else {
      setReviewOpen(false);
      setReviewId(null);
      setTab('tasks');
    }
    show(false);
  }

  /** E2 关闭画布 = 回上一页：从任务 Tab 行进入 → 回任务 Tab；从对话卡片/消息进入 → 回对话 */
  function closeReviewDrawer(): void {
    setReviewOpen(false);
    setReviewId(null);
    setTab(reviewOrigin === 'task-row' ? 'tasks' : 'chat');
  }

  /** D9→1f F5 演进：切 Tab 不再关闭画布——仅 setTab；画布渲染按「当前 tab === 来源 tab」
   *  判定（切走时隐藏、组件卸载即落盘草稿，切回自动重现）。真关闭仍走返回按钮/Escape。 */
  function onTabClick(next: 'chat' | 'tasks' | 'history'): void {
    setTab(next);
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
    const s = await createSession(captureStamp());
    // 钉住规则：懒建首建即绑定本标签页（perTab 关时照写，作"本页上次会话"记录，无害）
    updateUiMirror({ sid: s.id });
    return s;
  }

  async function send(text: string) {
    const q = text.trim();
    if (!q || streaming || sendingRef.current) return;
    sendingRef.current = true; // 同步置位，覆盖所有 await 间隙
    setInput('');
    try {
      const session = await ensureSession();
      // D4 正则快速通道（仅剩写入/放弃短口令）：存在可写任务（review/failed）时命中 →
      // 零模型延迟确认；其余输入（含所有动作表述）一律走模型通道，由工具调用承担。
      const writable = await hasWritableTasks();
      const intent = matchQuickIntent(q, writable);
      if (intent) {
        const stamp = captureStamp();
        let updated = await appendMessage(session.id, { role: 'user', content: q, ts: Date.now(), stamp });
        if (!updated) {
          setInput(q);
          await refreshSessions(true);
          return;
        }
        const receipt = await execQuickIntent(intent, q);
        updated = await appendMessage(session.id, {
          role: 'assistant',
          content: receipt,
          ts: Date.now(),
          mid: uid('m_'),
        });
        if (updated) setActive({ ...updated });
        else await refreshSessions(false);
        return;
      }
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
    setPinnedBoth(true); // H1：新消息发出时恢复钉底跟随（用户可能在上方阅读，自己的新消息仍应滚入视野）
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
    // sessionId+mid 供 SW 在页面关闭后续跑落盘——方案C 关页续答）；
    // pageCtx 为模型通道工具的执行依据（当前页是否 B 站视频页、标题、地址、分 P 号）
    const ref = parseBiliUrl(pageUrlRef.current);
    // E1：分 P 号（?p= 参数，parseBiliUrl 已解析）随 bili 定位带给 SW，转笔记/引入字幕按分 P 命中 cid
    const bili = ref
      ? { bvid: ref.bvid, aid: ref.aid, epId: ref.epId, seasonId: ref.seasonId, page: ref.page }
      : undefined;
    port.postMessage({
      type: 'chat.start',
      session: {
        messages: [...(updated.messages ?? [])],
        pinnedSources: updated.pinnedSources,
        subtitleSource: updated.subtitleSource,
      },
      sessionId,
      mid,
      pageCtx: {
        isBili: isBiliWatchUrl(pageUrlRef.current) && !!ref,
        ...(bili ? { bili } : {}),
        title: ref ? biliPageTitle() || document.title : document.title,
        url: location.href,
      },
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
    const aiMsg: ChatMessage = {
      role: 'assistant',
      content: content || '',
      ts: Date.now(),
      mid,
      ...(error ? { error } : {}),
      ...(!error && incomplete ? { incomplete } : {}),
    };
    const updated = await replaceMessageByMid(sessionId, mid, aiMsg).catch(() => null);
    // G2：流式态与最终消息必须同帧提交——setStreaming(false) 若在落盘前先行，中间帧会
    // 同时出现「流式气泡已卸下 + 占位消息（空 content）不渲染」的空档，消息区高度塌缩
    // 把 scrollTop 夹紧、钉底跟随被打断，收尾就跳回提问处。
    setStreaming(false);
    setStreamText('');
    forceFollowRef.current = true; // 收尾帧强制贴底（复用 H1 强制跟随通道；完成/停止/出错同口径）
    if (updated) setActive({ ...updated });
    else await refreshSessions(false);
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
    // 空白新鲜态（本页无会话）没有可弃内容，不必空建——只聚焦输入框，首条消息发出时才懒建
    if (activeRef.current == null) {
      setPlusOpen(false);
      setCmdForm(false);
      setTab('chat');
      setTimeout(() => inputRef.current?.focus(), 50);
      return;
    }
    settlePendingStream();
    setStreaming(false);
    resetTaskCards(); // B2：切会话 → 任务卡片消失
    setSubPreview(null); // 字幕预览是打开时会话的快照，切会话即关（防展示错字幕）
    setPlusOpen(false);
    setCmdForm(false);
    const s = await createSession(captureStamp());
    await refreshSessions(false);
    setActive(s);
    // 钉住规则：真正新建即绑定本标签页（perTab 关时照写，作"本页上次会话"记录，无害）
    updateUiMirror({ sid: s.id });
    setTab('chat'); // 新对话回到对话页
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
    if (id !== active?.id) {
      settlePendingStream();
      setStreaming(false);
      resetTaskCards(); // B2：切会话 → 任务卡片消失
      setSubPreview(null); // 字幕预览随会话关（快照属于原会话）
      await setActiveSessionId(id);
      const s = sessions.find((x) => x.id === id) ?? null;
      setActive(s);
    }
    // 钉住规则：历史页/空白首屏 chips 切换即绑定本标签页（perTab 关时照写，无害）
    updateUiMirror({ sid: id });
    setTab('chat'); // 历史页选中会话 → 回对话页查看
  }

  async function onDeleteSession(id: string) {
    await deleteSession(id);
    // perTab 开且删的正是本页绑定的会话 → 清镜像 sid，本页回空白新鲜态
    //（不被 deleteSession 对全局 active 的重指带去别的会话）；perTab 关时维持原行为
    if (perTabRef.current && readUiMirror()?.sid === id) updateUiMirror({ sid: undefined });
    await refreshSessions(true); // perTab 感知：开=按镜像 sid 解析（已清 → 空白），关=跟全局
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
    // Tab 与＋/—按钮不参与拖拽（保留点击语义；Tab 间隙仍可拖动）
    if ((e.target as HTMLElement).closest?.('button')) return;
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

  // B 站观看页判定已不驱动任何按钮（1b 起全部走对话指令）；仅保留标题清洗供指令链路复用
  const biliRef = parseBiliUrl(pageUrl);
  /** B 站当前页 → 干净视频标题（去掉站点后缀；与 SW 快捷键命令/入队净化同口径） */
  function biliPageTitle(): string {
    return cleanBiliTitle(document.title || biliRef?.bvid || '');
  }

  // ---- 正则快速通道（D4 大幅收缩）：动作识别改由模型通道（SW 流式 tools）承担，
  //      正则只保留「有可写任务时的光杆写入/放弃短口令」——零延迟确认就绪草稿 ----

  type QuickIntentKind = 'write' | 'discard';

  /** R6 写入放宽版：整条消息 ≤14 字、以存入类口吻开头（可带请/帮我类前缀）、不带疑问词
   *  （疑问句不是确认指令——"怎么保存网页"这类无问号短问句不得误触发）。
   *  仅在存在可写任务时优先匹配——把「存入笔记」这类短口吻判给写入待确认草稿。 */
  function isRelaxedWrite(q: string): boolean {
    return (
      q.length <= 14 &&
      /^(?:请|麻烦|麻烦你|帮(?:我)?|给我)?(?:可以了|好了|搞定|存吧|存进去|存入|存进|存到|保存|写入)/.test(q) &&
      !/[?？吗呢]/.test(q) &&
      !/(怎么|如何|什么|哪些|为啥|为什么|几)/.test(q)
    );
  }

  /** 纯正则匹配（无副作用）。D4：convert/archive/subtitle 正则已删（动作走模型通道工具），
   *  仅保留写入/放弃短口令——两者都要求存在可写任务（review/failed）才生效。
   *  写入口吻可带《标题》指名任务（多条就绪并存时；execQuickIntent 按《》子串选中）。 */
  function matchQuickIntent(q: string, writable: boolean): { kind: QuickIntentKind } | null {
    if (writable && isRelaxedWrite(q)) return { kind: 'write' };
    if (writable && /^(不要了?|放弃|算了吧)(《[^》]+》)?[。！!?？，,\s]*$/.test(q)) return { kind: 'discard' };
    return null;
  }

  /** 写入/放弃的拦截门槛：存在可写任务（review=草稿就绪；failed=写入失败重试，画布提示行依赖） */
  async function hasWritableTasks(): Promise<boolean> {
    const map = await getTasks();
    return Object.values(map).some((t) => t.status === 'review' || t.status === 'failed');
  }

  /** 执行命中的意图，返回回执文字（结果语言）。 */
  async function execQuickIntent(intent: { kind: QuickIntentKind }, q: string): Promise<string> {
    if (intent.kind === 'write' || intent.kind === 'discard') {
      // 多条并存时：消息含《标题》子串可选中该任务，否则选 createdAt 最新
      const map = await getTasks();
      const cand = Object.values(map).filter((t) => t.status === 'review' || t.status === 'failed');
      if (cand.length === 0) return '当前没有待写入的笔记草稿';
      const m = /《([^》]+)》/.exec(q);
      const picked = (m && cand.find((t) => t.title.includes(m[1]!))) ?? cand.sort((a, b) => b.createdAt - a.createdAt)[0]!;
      if (!picked) return '当前没有待写入的笔记草稿';
      if (intent.kind === 'discard') {
        try {
          const r = (await chrome.runtime.sendMessage({ type: 'task.cancel', taskId: picked.id })) as { ok: boolean };
          return r?.ok ? '已放弃，未写入 Obsidian' : '未能放弃该任务（可能已被处理）';
        } catch (e) {
          return `未能放弃该任务：${e instanceof Error ? e.message : String(e)}`;
        }
      }
      try {
        // 不带编辑参数：沿用任务记录里已持久化的草稿（画布/任务台编辑已防抖落盘）
        const r = (await chrome.runtime.sendMessage({ type: 'task.confirm', taskId: picked.id })) as {
          ok: boolean;
          notePath?: string;
          message?: string;
        };
        if (r?.ok) return `已存入 Obsidian：${r.notePath ?? picked.title}`;
        return `写入失败：${r?.message ?? '未知错误'}（草稿已保留，可重试）`;
      } catch (e) {
        return `写入失败：${e instanceof Error ? e.message : String(e)}（草稿已保留，可重试）`;
      }
    }
    return '（未识别的操作）';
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
      resetTaskCards(); // B2：收起面板 → 任务卡片消失
      setVisible(false);
      updateUiMirror({ v: 0 });
      void setUiState({ floatingVisible: false });
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [visible]);

  /** 浮窗内快捷键动作（键位可在设置页自定义；见 shared/shortcuts.ts）。
   *  Escape 为"逐层关闭"（1b 起菜单/历史抽屉已不存在）：引用面板 → 字幕预览 → 审阅画布 → 停止生成 → 收起浮窗。 */
  function runPanelAction(id: PanelShortcutAction) {
    switch (id) {
      case 'stopOrCollapse':
        if (plusOpen) setPlusOpen(false);
        else if (sourcesOpen) setSourcesOpen(false);
        else if (subPreview) setSubPreview(null);
        else if (reviewOpen) closeReviewDrawer();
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
      case 'historyDrawer':
        setTab('history');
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
  }, [visible, plusOpen, reviewOpen, sourcesOpen]);

  // E8：是否存在运行中任务（徽标/悬浮球红点呼吸脉动的开关；仅待确认时静态）
  const hasRunning = tasks.some((t) => RUNNING_STAGES.includes(t.status));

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
          {/* B2/D6：收起期间有活跃任务（运行中或待确认）→ 悬浮球红点常亮（点开面板即清除）；
              E8：有运行中任务时呼吸脉动（prefers-reduced-motion 下 CSS 降级为静态） */}
          {(hasRunning || tasks.some((t) => t.status === 'review')) && (
            <span class={`ball-dot${hasRunning ? ' pulse' : ''}`} data-testid="ball-dot" />
          )}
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

  // R5 画布按任务状态呈现（D5）：任意状态都有对应视图（编辑器/运行详情/结果/已取消说明）；
  // 记录消失（被删）时不渲染，抽屉自动关闭
  const reviewTask = reviewId ? (tasks.find((t) => t.id === reviewId) ?? null) : null;
  const editorTask = reviewTask;

  // R4 Muse 式任务卡片：可见集内（review/failed 就绪提醒 + 从可见态转入 done/cancelled 的定格）
  // 任务按 D2 锚点插进消息序列（锚点=出生时消息数）；运行中一律不渲染（感知走任务 Tab 徽标 + AI 回执）
  const cardTasks = tasks
    .filter((t) => visibleCards.has(t.id) && !RUNNING_STAGES.includes(t.status))
    .sort((a, b) => a.createdAt - b.createdAt);
  /** D2：按锚点分桶——锚点 < 消息数 → 插在该下标前；锚点 ≥ 消息数（含编辑截断后超界）→ 尾部 */
  const anchoredCards = new Map<number, Task[]>();
  const tailCards: Task[] = [];
  for (const t of cardTasks) {
    const a = cardAnchorRef.current.get(t.id);
    if (a === undefined || a >= msgs.length) {
      tailCards.push(t);
    } else {
      const bucket = anchoredCards.get(a);
      if (bucket) bucket.push(t);
      else anchoredCards.set(a, [t]);
    }
  }
  /** 渲染一组卡片（沿用 .task-cards 容器保持组内间距） */
  const renderCardGroup = (list: Task[]) =>
    list.length > 0 ? (
      <div class="task-cards" data-testid="task-cards">
        {list.map((t) => (
          <TaskCard
            key={t.id}
            task={t}
            auditOpen={auditOpen.has(t.id)}
            onToggleAudit={() => toggleAudit(t.id)}
            onOpenReview={() => openReviewDrawer(t.id, 'chat-card')}
            onOpenNote={(p) => void openNote(p)}
            onClose={() => onCardClose(t)}
          />
        ))}
      </div>
    ) : null;

  /** 渲染单条消息（用户=气泡+操作行+时间戳；AI=Markdown 气泡+复制/归档徽标）。
   *  D8：时间戳 DOM 移到 .actions 下方；D7：「存入 Obsidian」入口已删，旧消息已归档徽标保留。 */
  const renderMsg = (m: ChatMessage, i: number) => {
    if (m.role === 'user') {
      return (
        <div class="msg user">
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
                onKeyDown={(e) => {
                  // 同底部输入框：Enter 确认重生成（空内容不发），Shift+Enter 换行；输入法选词不误发
                  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
                    e.preventDefault();
                    if (editingMsg.draft.trim()) void onEditSave(i);
                  }
                }}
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
              <div class="actions">
                {/* R2 图标化：复制/编辑为小图标按钮（title 保留中文说明） */}
                <button
                  class="icon-action"
                  title="复制"
                  onClick={() => void onCopy(m.content)}
                  data-testid={`btn-copy-user-${i}`}
                >
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/></svg>
                </button>
                {/* 流式中禁编辑：截断重生成与在途流并发写同一会话 */}
                {!streaming && (
                  <button
                    class="icon-action"
                    title="编辑（保存后按修改内容重新生成）"
                    onClick={() => setEditingMsg({ index: i, draft: m.content })}
                    data-testid={`btn-edit-user-${i}`}
                  >
                    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M17 3a2.828 2.828 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5L17 3z"/></svg>
                  </button>
                )}
              </div>
              {/* D8：时间戳移到操作行下方，随操作行一起 hover 显隐 */}
              <span class="meta">{localDateTime(m.ts).slice(11)}</span>
            </>
          )}
        </div>
      );
    }
    if (!m.content && !m.error && !m.incomplete) return null;
    return (
      <div class="msg ai">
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
            <button
              class="icon-action"
              title="复制"
              onClick={() => void onCopy(m.content)}
              data-testid="btn-copy"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/></svg>
            </button>
            {/* D7 归档入口已删；旧消息兼容：已归档记录仍显示徽标与「打开笔记」 */}
            {m.archived?.notePath ? (
              <>
                <span class="saved" data-testid="arch-done" title={m.archived.notePath}>已归档</span>
                <button class="savebtn" onClick={() => openNote(m.archived!.notePath!)} data-testid="btn-open-note">
                  打开笔记
                </button>
              </>
            ) : m.archived ? (
              <span class="saved" data-testid="arch-pending" title="已加入归档任务，在任务台预览确认">任务台待确认</span>
            ) : null}
          </div>
        )}
      </div>
    );
  };

  // ---- 任务 Tab（1b）：列表规则对齐 popup 任务台 ----
  /** Tab 徽标 = 运行中 + 待确认任务数 */
  const taskBadge = tasks.filter((t) => RUNNING_STAGES.includes(t.status) || t.status === 'review').length;
  /** 1f F4：任务列表纯 createdAt 倒序（最新在最上，不分状态分组——用户首先关心刚发生的）；
   *  截断保留最近 30 条（更早的历史去全屏任务台/popup 看） */
  const taskPaneList = [...tasks].sort((a, b) => b.createdAt - a.createdAt).slice(0, 30);

  /** 卡片「轨迹 ▾」展开/收起 */
  function toggleAudit(id: string): void {
    setAuditOpen((s) => {
      const n = new Set(s);
      if (n.has(id)) n.delete(id);
      else n.add(id);
      return n;
    });
  }

  /** 任务行「停止」→ task.stopRunning（SW 中止在途 LLM 请求，任务转 cancelled） */
  async function stopTask(id: string): Promise<void> {
    try {
      const r = (await chrome.runtime.sendMessage({ type: 'task.stopRunning', taskId: id })) as {
        ok: boolean;
      };
      if (!r?.ok) showToast('err', '该任务已不在运行中');
    } catch (e) {
      showToast('err', e instanceof Error ? e.message : String(e));
    }
  }

  /** 失败画布「重新转写」→ task.retry：任务置回 queued 重跑管线。
   *  processTask 幂等（字幕/正文已有则跳过），只重失败步骤；成功后 status 变 queued，
   *  画布经 storage 监听自动切到运行视图，无需手动关闭。 */
  async function retryTask(id: string): Promise<void> {
    try {
      const r = (await chrome.runtime.sendMessage({ type: 'task.retry', taskId: id })) as {
        ok: boolean;
      };
      if (!r?.ok) showToast('err', '该任务当前不可重跑');
    } catch (e) {
      showToast('err', e instanceof Error ? e.message : String(e));
    }
  }

  /** R3 任务行「删除」：终态/就绪任务直接删；运行中任务先停（task.stopRunning）并轮询到终态
   *  （cancelled/failed/done）再删——防 processTask 在途读-改-写把已删记录复活（已知坑）。
   *  期间该行按钮显示"停止中…"并禁用。 */
  async function deleteTaskWithStop(t: Task): Promise<void> {
    if (!RUNNING_STAGES.includes(t.status)) {
      await deleteTask(t.id);
      return;
    }
    setStoppingIds((s) => new Set(s).add(t.id));
    try {
      try {
        await chrome.runtime.sendMessage({ type: 'task.stopRunning', taskId: t.id });
      } catch { /* SW 不可达：仍走本地轮询+删除 */ }
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const cur = await getTaskRecord(t.id).catch(() => null);
        if (!cur || ['cancelled', 'failed', 'done'].includes(cur.status)) break;
      }
      await deleteTask(t.id);
    } finally {
      setStoppingIds((s) => {
        const n = new Set(s);
        n.delete(t.id);
        return n;
      });
    }
  }

  /** R7 卡片右上角删除任务（SVG 叉，window.confirm 二次确认，与画布放弃同风格；删除即彻底） */
  function onCardClose(t: Task): void {
    if (window.confirm(`删除任务「${t.title}」？删除后不可恢复。`)) void deleteTask(t.id);
  }

  return (
    <div class="panel" data-testid="ps-panel" data-width={Math.round(panelW)} style={{ width: `${Math.round(panelW)}px` }}>
      <div
        class="resize-handle"
        data-testid="btn-resize"
        title="拖动调整面板宽度"
        onPointerDown={onResizePointerDown}
      />
      {/* 1b 顶栏 = logo + Tab（对话/任务(徽标)/历史）+ 新对话 + 收起；Tab 与按钮不参与拖拽 */}
      <div
        class="header"
        data-testid="ps-header"
        title="按住此处可拖动面板"
        onPointerDown={onHeaderPointerDown}
      >
        <img class="logo" src={chrome.runtime.getURL('icons/icon48.png')} alt="" />
        <div class="tabs">
          <button
            class={`tab${tab === 'chat' ? ' on' : ''}`}
            data-testid="tab-chat"
            onClick={() => onTabClick('chat')}
          >
            对话
          </button>
          <button
            class={`tab${tab === 'tasks' ? ' on' : ''}`}
            data-testid="tab-tasks"
            onClick={() => onTabClick('tasks')}
          >
            任务
            {/* 徽标：运行中 + 待确认任务数（绿底白字；为 0 隐藏；面板收起期间由悬浮球红点承担）。
                E8：有运行中任务时呼吸脉动，仅待确认时静态（reduced-motion 由 CSS 降级） */}
            {taskBadge > 0 && (
              <span class={`badge${hasRunning ? ' pulse' : ''}`} data-testid="tab-tasks-badge">
                {taskBadge}
              </span>
            )}
          </button>
          <button
            class={`tab${tab === 'history' ? ' on' : ''}`}
            data-testid="tab-history"
            onClick={() => onTabClick('history')}
          >
            历史
          </button>
        </div>
        <button class="iconbtn accent" title="新对话" onClick={onNewChat} data-testid="btn-new-chat">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>
        </button>
        {/* R1 设置入口上移顶栏（原「＋」弹出层内的「设置」项已删） */}
        <button class="iconbtn" title="设置" onClick={openSettings} data-testid="btn-settings">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
        </button>
        <button class="iconbtn" title="收起（Alt+Shift+S 呼出）" onClick={toggle} data-testid="btn-collapse">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M5 12h14"/></svg>
        </button>
      </div>

      {/* Tab 页容器：对话（消息+输入）/ 任务 / 历史 */}
      <div class="panes">
        {/* 对话页 = 消息区（含 1a 任务卡片区）+ 输入区 */}
        <div class={`pane${tab === 'chat' ? ' on' : ''}`} data-testid="pane-chat">
          {/* 1h H2：msg-wrap 为回底悬浮钮提供不随内容滚动的定位基准 */}
          <div class="msg-wrap">
          <div
            class="messages"
            ref={scrollRef}
            data-testid="ps-messages"
            data-nb={pinned ? '1' : '0'}
            onScroll={(e) => {
              const el = e.target as HTMLDivElement;
              const top = el.scrollTop;
              if (programmaticRef.current) {
                // H1：程序滚动（钉底跟随/位置恢复/强制贴底）引发的 scroll 不视作用户
                // 意图——跳过钉底判定，仅更新基线（标志由 rAF 复位）
                lastScrollTopRef.current = top;
                return;
              }
              const away = el.scrollHeight - top - el.clientHeight;
              if (top < lastScrollTopRef.current - 1) {
                setPinnedBoth(false); // 用户上滚回看上方 → 解除钉底（内容增长永不走到这里）
              } else if (away <= 48) {
                setPinnedBoth(true); // 用户滚回底部附近 → 恢复钉底
              }
              lastScrollTopRef.current = top;
              const sid = activeRef.current?.id;
              if (sid) {
                // U5b：随手记录阅读位置（H3：bottom=记录时是否钉底）
                scrollMemoRef.current = { sid, top, bottom: pinnedRef.current };
                scheduleScrollMirror();
              }
            }}
            onWheel={(e) => {
              // H1：滚轮向上 = 回看上方内容的明确意图 → 解除钉底（领先于 scroll 事件，
              // 程序跟随的 scroll 即便豁免标志被早清也不会吞掉这个信号；向下滚回底部
              // 由 scroll 的 away≤48 恢复）。仅消息容器（含其滚动链）上生效，浮窗其他
              // 区域（输入框等）滚动不受影响；宿主 wheel 隔离（index.tsx）在其外层，不冲突
              if (e.deltaY < 0) setPinnedBoth(false);
            }}
            onTouchStart={(e) => {
              touchStartYRef.current = e.touches.length > 0 ? e.touches[0].clientY : null;
            }}
            onTouchMove={(e) => {
              // H1：手指下拖（clientY 增大）拖动内容下移 = 视口回看上方 → 解除钉底；
              // 上滑回到底部由 scroll 的 away≤48 恢复。阈值 8px 防误触
              const y = e.touches.length > 0 ? e.touches[0].clientY : null;
              if (y != null && touchStartYRef.current != null && y - touchStartYRef.current > 8) {
                setPinnedBoth(false);
              }
            }}
          >
            {msgs.length === 0 && !streaming && (
              <div class="empty">
                <img class="empty-icon" src={chrome.runtime.getURL('icons/icon48.png')} alt="" />
                <div>我是书童，已读懂你眼前的页面</div>
                <div style="font-size:12px;color:#5f7074">试试「把这个视频转成笔记」，或直接提问</div>
              </div>
            )}
            {/* 会话绑定标签页：空白首屏的跨页续聊入口——最近 3 个会话（sessions 已按
                updatedAt 倒序）一键接续，更多去历史页；OFF 模式不显示（跟全局无此需求） */}
            {perTab && msgs.length === 0 && !streaming && sessions.length > 0 && (
              <div class="continue-chips" data-testid="continue-chips">
                <div class="continue-title">继续最近会话</div>
                {sessions.slice(0, 3).map((s, i) => (
                  <button
                    class="continue-chip"
                    key={s.id}
                    data-testid={`continue-chip-${i}`}
                    onClick={() => {
                      void onSwitch(s.id);
                      showToast('ok', '已接续会话');
                    }}
                  >
                    <span class="t">{s.title}</span>
                    <span class="d">{localDateTime(s.updatedAt)}</span>
                  </button>
                ))}
                <button class="continue-more" data-testid="continue-more" onClick={() => setTab('history')}>
                  更多 →
                </button>
              </div>
            )}
        {msgs.map((m, i) => (
          <Fragment key={i}>
            {/* D2：锚点==i 的任务卡片插在本条消息之前（卡片停在出生时的对话时间线位置） */}
            {renderCardGroup(anchoredCards.get(i) ?? [])}
            {renderMsg(m, i)}
          </Fragment>
        ))}
        {/* D2：锚点超出当前消息数的卡片贴尾（出生后无新消息，或编辑截断后锚点超界） */}
        {renderCardGroup(tailCards)}
        {streamingView}
      </div>
          {/* 1h H2：未钉底且内容可滚（scrollHeight>clientHeight+48）→ 消息区右下角内侧
              回底悬浮钮：点击滚到底 + 恢复钉底跟随 + 按钮消失。程序滚动豁免期内
              pinned 恒真不会闪现；无过渡动画（prefers-reduced-motion 天然安全） */}
          {bottomBtn && (
            <button
              class="scroll-bottom-btn"
              title="回到底部（恢复跟随最新内容）"
              data-testid="btn-scroll-bottom"
              onClick={onScrollBottomClick}
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12l7 7 7-7"/></svg>
            </button>
          )}
          </div>

          <div class="foot">
            {/* ＋ 弹出层：页面总结 / 自定义指令 / 引用管理 / 设置（1b 起收纳于此；原 chips 行与引用按钮已删） */}
            {plusOpen && (
              <div class="chips-pop" data-testid="plus-pop">
                {QUICK_COMMANDS.map((c) => (
                  <button
                    class="chip"
                    key={c.id}
                    disabled={streaming}
                    onClick={() => {
                      setPlusOpen(false);
                      send(c.prompt);
                    }}
                  >
                    {c.label}
                  </button>
                ))}
                {customs.map((c) => (
                  <button
                    class="chip custom"
                    key={c.id}
                    disabled={streaming}
                    title={c.prompt}
                    onClick={() => {
                      setPlusOpen(false);
                      send(c.prompt);
                    }}
                  >
                    {c.label}
                    <span
                      class="x"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeCustomCmd(c.id);
                      }}
                    >
                      {/* D10：删除小图标（✕ 文本符号已去） */}
                      <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
                    </span>
                  </button>
                ))}
                <button
                  class="chip add"
                  title="自定义追加快捷指令"
                  onClick={() => {
                    setPlusOpen(false);
                    setCmdForm((v) => !v);
                  }}
                  data-testid="btn-custom-cmd"
                >
                  ＋ 自定义指令
                </button>
                <button
                  class="chip"
                  title="查看实际进入上下文的页面正文/字符数/截断与固定状态"
                  onClick={() => {
                    setPlusOpen(false);
                    setSourcesOpen(true);
                  }}
                  data-testid="btn-sources"
                >
                  引用管理
                </button>
              </div>
            )}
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
            <div class="inputrow">
              <button
                class={`plusbtn${plusOpen ? ' on' : ''}`}
                title="页面总结 · 自定义指令 · 引用管理"
                onClick={() => setPlusOpen((v) => !v)}
                data-testid="btn-plus"
              >
                ＋
              </button>
              <textarea
                ref={inputRef}
                class="ps-input"
                rows={1}
                placeholder="让我做什么？试试「把这个视频转成笔记」，或直接提问"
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
        </div>

        {/* 任务页：1f F4 列表纯 createdAt 倒序（最近 30 条，不分状态分组）。
            D5：所有行可点——点击打开画布，画布按任务状态呈现（编辑器/运行详情/结果/已取消）；
            done 行另有「打开笔记」；头部可全屏打开任务台标签页 */}
        <div class={`pane${tab === 'tasks' ? ' on' : ''}`} data-testid="pane-tasks">
          <div class="pane-head">
            <span>任务（后台运行，页面可关）</span>
            <span class="sp" />
            <button class="minibtn" onClick={openTaskConsole} data-testid="btn-tasks-fullscreen">
              全屏打开
            </button>
          </div>
          <div class="task-scroll">
            {taskPaneList.length === 0 && (
              <div class="empty-pane">
                没有任务。<br />回到对话，试试「把这个视频转成笔记」。
              </div>
            )}
            {taskPaneList.map((t) => {
              const running = RUNNING_STAGES.includes(t.status);
              const stopping = stoppingIds.has(t.id);
              const chipCls =
                t.status === 'review'
                  ? ' review'
                  : t.status === 'done'
                    ? ' ok'
                    : running
                      ? ' run'
                      : '';
              const detail =
                t.status === 'done' && t.notePath
                  ? t.notePath
                  : t.status === 'review'
                    ? '草稿就绪，点本行查看与编辑'
                    : t.status === 'failed'
                      ? (t.error ?? '失败')
                      : taskStageDesc(t);
              return (
                <div
                  class="task-row clickable"
                  key={t.id}
                  data-testid="panel-task-row"
                  data-status={t.status}
                  data-task-id={t.id}
                  title={t.status === 'review' || t.status === 'failed' ? '查看与编辑笔记草稿' : '查看任务详情'}
                  onClick={() => openReviewDrawer(t.id, 'task-row')}
                >
                  <div class="info">
                    <div class="t">{t.title}</div>
                    <div class="d">
                      {t.kind === 'chat' ? '回复归档' : '视频笔记'} · {detail}
                    </div>
                  </div>
                  {/* R4 停止按钮随运行中卡片一起移到任务行（删除图标旁） */}
                  {running && (
                    <button
                      class="tc-stop"
                      title="停止该任务（已生成的部分会保留）"
                      disabled={stopping}
                      onClick={(e) => {
                        e.stopPropagation();
                        void stopTask(t.id);
                      }}
                      data-testid="btn-task-stop"
                    >
                      停止
                    </button>
                  )}
                  {t.status === 'done' && t.notePath && (
                    <button
                      class="savebtn"
                      onClick={(e) => {
                        e.stopPropagation();
                        void openNote(t.notePath!);
                      }}
                      data-testid="btn-row-open-note"
                    >
                      打开笔记
                    </button>
                  )}
                  <span class={`status-chip${chipCls}`}>{TASK_STATUS_LABEL[t.status]}</span>
                  {/* R3 删除：终态/就绪直接删；运行中先停后删（按钮"停止中…"禁用）；hover 显隐参照历史 Tab */}
                  <button
                    class="del"
                    title={running ? '停止并删除该任务' : '删除该任务'}
                    disabled={stopping}
                    onClick={(e) => {
                      e.stopPropagation();
                      void deleteTaskWithStop(t);
                    }}
                    data-testid="btn-task-delete"
                  >
                    {stopping ? (
                      <span class="stopping">停止中…</span>
                    ) : (
                      <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        </div>

        {/* 历史页：原历史抽屉平移（会话标题在 session-bar 删除后的唯一所在）；当前会话高亮 */}
        <div class={`pane${tab === 'history' ? ' on' : ''}`} data-testid="pane-history">
          <div class="pane-head">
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
                  /* 字幕徽标 = 预览/复制/存盘入口（零模型直达，替代让模型在对话里流式吐原文） */
                  <button
                    class="subtag"
                    title="查看字幕全文（可复制 / 存入 Obsidian）"
                    onClick={() => {
                      const sub = active?.subtitleSource;
                      if (sub) openSubtitlePreview(sub);
                    }}
                    data-testid="btn-open-subtitle"
                  >
                    字幕
                  </button>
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

      {/* 字幕预览面板（引用面板字幕徽标进入）：带时间戳全文逐行展示 + 复制全部 + 存入 Obsidian。
          零模型的"看一眼、复制走、偶尔存盘"直达路径；打开/关闭是纯 UI 抽屉，不打断后台对话流 */}
      {subPreview && (
        <div class="drawer" data-testid="subtitle-preview">
          <div class="drawer-head">
            <button
              class="iconbtn"
              style="background:#f2f5f3;color:#18303a"
              title="返回"
              onClick={() => setSubPreview(null)}
              data-testid="btn-subtitle-close"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M15 18l-6-6 6-6"/></svg>
            </button>
            <span>字幕预览</span>
            <span class="sp" />
            <span class="sub-meta">
              {subPreview.src.lang || '未知语言'} ·{' '}
              {subPreview.text ? subPreview.text.split('\n').length : subPreview.src.lines} 行
            </span>
          </div>
          <div class="sub-head">
            <div class="rev-title" title={subPreview.src.title}>{subPreview.src.title}</div>
            {subPreview.partial && (
              <div class="sub-warn" data-testid="subtitle-partial-warn">
                未能取回完整字幕，以下为已进入上下文的截断版（复制/保存按此内容进行）
              </div>
            )}
          </div>
          <div class="sub-lines" data-testid="subtitle-lines">
            {subPreview.loading ? (
              <div class="sub-loading">正在取回完整字幕…</div>
            ) : (
              subPreview.text.split('\n').map((ln, i) => {
                // 行格式与 formatSubtitleText 同款：[mm:ss] 内容（小时级视频分钟可达三位数）
                const m = /^(\[\d{1,3}:\d{2}])\s?(.*)$/.exec(ln);
                return (
                  <div class="sub-line" key={i}>
                    {m && <span class="sub-ts">{m[1]}</span>}
                    <span class="sub-tx">{m ? m[2] : ln}</span>
                  </div>
                );
              })
            )}
          </div>
          <div class="sub-actions">
            <button
              class="minibtn ghost"
              disabled={subPreview.loading || !subPreview.text}
              onClick={() => void onCopySubtitle(subPreview.text)}
              data-testid="btn-copy-subs"
            >
              复制全部
            </button>
            <button
              class="minibtn"
              disabled={subSaving || subPreview.loading || !subPreview.text}
              onClick={() => void onSaveSubtitle(subPreview.src, subPreview.text)}
              data-testid="btn-save-subs"
            >
              {subSaving ? '保存中…' : '存入 Obsidian'}
            </button>
          </div>
        </div>
      )}

      {/* R5/D5 审阅画布 = 唯一形态，按任务状态呈现：review/failed=编辑器、running=任务详情、
          done=写入结果、cancelled=已取消说明；返回按钮关闭画布直达对话。
          1f F5：画布只在「来源 Tab」上显示（task-row→tasks，chat-card/message→chat）——切走时
          隐藏（组件卸载，useNoteDraft 卸载即落盘最后 400ms 编辑），切回自动重现 */}
      {reviewOpen && editorTask && tab === (reviewOrigin === 'task-row' ? 'tasks' : 'chat') && (
        <div class="drawer" data-testid="ps-review-drawer">
          <div class="drawer-head">
            <button
              class="iconbtn"
              style="background:#f2f5f3;color:#18303a"
              title="返回对话"
              onClick={closeReviewDrawer}
              data-testid="btn-review-close"
            >
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M15 18l-6-6 6-6"/></svg>
            </button>
            <span>
              {RUNNING_STAGES.includes(editorTask.status)
                ? '任务详情'
                : editorTask.status === 'done'
                  ? '写入结果'
                  : editorTask.status === 'cancelled'
                    ? '已取消'
                    : '预览确认'}
            </span>
          </div>
          <TaskCanvas
            key={editorTask.id}
            task={editorTask}
            onBack={closeReviewDrawer}
            openNote={openNote}
            onStop={(id) => void stopTask(id)}
            onRetry={(id) => void retryTask(id)}
          />
        </div>
      )}
    </div>
  );
}

/** D5 画布状态分派：running（含 writing，writing 隐藏停止）=任务详情视图；
 *  done=结果视图；cancelled=说明视图；review/failed=审阅编辑器 */
function TaskCanvas({
  task,
  onBack,
  openNote,
  onStop,
  onRetry,
}: {
  task: Task;
  onBack: () => void;
  openNote: (notePath: string) => void;
  onStop: (taskId: string) => void;
  onRetry: (taskId: string) => void;
}) {
  if (RUNNING_STAGES.includes(task.status)) {
    return <TaskRunningView task={task} onStop={onStop} />;
  }
  if (task.status === 'done') {
    return <TaskDoneView task={task} onBack={onBack} openNote={openNote} />;
  }
  if (task.status === 'cancelled') {
    return <TaskCancelledView task={task} onBack={onBack} />;
  }
  return <ReviewEditor task={task} onBack={onBack} onRetry={onRetry} />;
}

/** D5 运行详情视图：标题 + 当前阶段说明 + 审计轨迹 + 停止按钮（writing 态隐藏停止） */
function TaskRunningView({ task, onStop }: { task: Task; onStop: (taskId: string) => void }) {
  return (
    <div class="rev-editor" data-testid="rev-running" data-status={task.status}>
      {/* E3：标题区与提示行独立块纵向堆叠（互不侵占；提示行超长整体换行显示不遮标题） */}
      <div class="rev-head">
        <div class="rev-title" title={task.title}>{task.title}</div>
        <div class="rev-hint" data-testid="rev-stage">
          {task.status === 'writing' ? '正在写入 Obsidian…' : taskStageDesc(task)}
        </div>
      </div>
      <div class="rev-label">审计轨迹</div>
      <TaskSteps task={task} />
      <div class="rev-actions">
        {task.status !== 'writing' && (
          <button
            class="rev-no"
            title="停止该任务（已生成的部分会保留）"
            onClick={() => onStop(task.id)}
            data-testid="btn-canvas-stop"
          >
            停止
          </button>
        )}
      </div>
    </div>
  );
}

/** D5 结果视图：notePath + 打开笔记 + 审计轨迹 */
function TaskDoneView({
  task,
  onBack,
  openNote,
}: {
  task: Task;
  onBack: () => void;
  openNote: (notePath: string) => void;
}) {
  return (
    <div class="rev-done" data-testid="rev-done">
      <div class="ok">已写入 Obsidian</div>
      {task.notePath && <div class="path">{task.notePath}</div>}
      <div class="row">
        {task.notePath && (
          <button class="minibtn" onClick={() => openNote(task.notePath!)} data-testid="btn-open-note">
            打开笔记
          </button>
        )}
        <button class="minibtn ghost" onClick={onBack} data-testid="btn-review-back">
          返回
        </button>
      </div>
      {task.tagWarn && <div class="rev-warn">打标提示：{task.tagWarn}</div>}
      <div class="rev-done-steps">
        <div class="rev-label">审计轨迹</div>
        <TaskSteps task={task} />
      </div>
    </div>
  );
}

/** D5 已取消说明视图：说明 + 折叠的部分内容（partialBody）+ 审计轨迹 */
function TaskCancelledView({ task, onBack }: { task: Task; onBack: () => void }) {
  return (
    <div class="rev-editor" data-testid="rev-cancelled">
      {/* E3：标题区与提示行独立块纵向堆叠 */}
      <div class="rev-head">
        <div class="rev-title" title={task.title}>{task.title}</div>
        <div class="rev-hint">已放弃，未写入 Obsidian</div>
      </div>
      {task.partialBody && (
        <details class="rev-partial">
          <summary>已生成的部分内容（未写入）</summary>
          <div
            class="bubble md rev-preview"
            dangerouslySetInnerHTML={{ __html: renderMarkdown(task.partialBody) }}
          />
        </details>
      )}
      <div class="rev-label">审计轨迹</div>
      <TaskSteps task={task} />
      <div class="rev-actions">
        <button class="minibtn ghost" onClick={onBack} data-testid="btn-review-back">
          返回
        </button>
      </div>
    </div>
  );
}

/** 审计轨迹列表（卡片展开区与画布各状态视图共用） */
function TaskSteps({ task }: { task: Task }) {
  return (
    <div class="tc-audit open">
      {(task.steps ?? []).map((s, i) => (
        <div class="step" key={i}>
          <span class="st">{localDateTime(s.at).slice(11)}</span>
          <b>{s.event}</b>
          {s.detail ? ` · ${s.detail}` : ''}
        </div>
      ))}
      {(task.steps ?? []).length === 0 && <div class="step plan">（无轨迹记录）</div>}
    </div>
  );
}

/** R5/R6 浮窗审阅画布编辑器（与任务台编辑器共用 useNoteDraft，草稿跨入口接力）。
 *  写入双入口：画布底部「存入 Obsidian」按钮，或回到对话说"存进去"（同一 task.confirm 链路，
 *  均沿用画布当前草稿/任务记录中已持久化的编辑）。仅呈现 review/failed（writing 及终态由
 *  TaskCanvas 分派到对应视图）。
 *  failed 态细分两种（提示行与按钮组如实区分，不误导）：
 *  · 无 noteBody（转写/抓取失败）——「存入」因正文空而禁用，提供「重新转写」重跑入口
 *    （task.retry 置回 queued，画布自动切运行视图），有 partialBody 时折叠展示超时部分内容；
 *  · 有 noteBody（上次写入失败）——维持原路径：编辑后「存入」重试。 */
function ReviewEditor({
  task,
  onBack,
  onRetry,
}: {
  task: Task;
  onBack: () => void;
  onRetry: (taskId: string) => void;
}) {
  const d = useNoteDraft(task);
  const [previewing, setPreviewing] = useState(false);
  /** 重新转写请求在途（防重复点击；成功后画布即切运行视图，本组件卸载） */
  const [retrying, setRetrying] = useState(false);
  /** 写入/放弃进行中（含他处发起写入致 status=writing 的窗口）禁用按钮 */
  const busy = d.busy || task.status === 'writing';
  /** 无正文的失败 = 转写/抓取环节失败（存入不可用，重跑是主出口） */
  const transcribeFailed = task.status === 'failed' && !task.noteBody;

  /** R6 画布「存入」：沿用画布当前草稿写入；成功后画布关闭回对话（卡片定格为已存入） */
  async function onConfirmWrite(): Promise<void> {
    if (await d.confirmWrite()) onBack();
  }
  /** R6 画布「放弃」：内置 window.confirm 后 task.cancel；成功后画布关闭回对话（卡片定格为已放弃） */
  async function onDiscard(): Promise<void> {
    if (await d.discard()) onBack();
  }
  /** 失败画布「重新转写」：task.retry 重跑；重跑期间 stopSignal 全程有效，可随时停止 */
  async function onRetryTranscribe(): Promise<void> {
    setRetrying(true);
    onRetry(task.id);
    // 不在这里复位 retrying：成功时状态变 queued、画布切运行视图（组件卸载）；
    // 失败（不可重跑）时 toast 已提示，按钮恢复可点
    setTimeout(() => setRetrying(false), 1500);
  }

  return (
    <div class="rev-editor" data-testid="review-editor">
      {/* E3：标题区与提示行独立块纵向堆叠——failed 态错误文案可长达三行以上，
          固定头部布局保证提示行整体换行显示、绝不遮住/挤占标题区 */}
      <div class="rev-head">
        <div class="rev-title" title={task.title}>{task.title}</div>
        {/* 提示行按失败环节区分措辞：转写失败点不了存入（指引重跑）；写入失败才指引存入 */}
        {task.status === 'failed' ? (
          transcribeFailed ? (
            <div class="rev-hint err" data-testid="rev-hint">
              未能生成笔记：{task.error ?? '未知原因'}。点「重新转写」再试一次，或「放弃」结束
            </div>
          ) : (
            <div class="rev-hint err" data-testid="rev-hint">
              写入失败过：{task.error ?? '未知原因'}。编辑后点「存入」重试，或回到对话说“存进去”
            </div>
          )
        ) : task.status === 'writing' ? (
          <div class="rev-hint" data-testid="rev-hint">正在写入 Obsidian…</div>
        ) : (
          <div class="rev-hint" data-testid="rev-hint">
            编辑后点「存入」，或回到对话说“存进去”
          </div>
        )}
      </div>
      {/* 转写失败画布：超时前已生成的部分内容折叠展示（复用已取消视图的结构与样式），
          仅供参考；重跑成功后 partialBody 会被清理，不再展示 */}
      {transcribeFailed && task.partialBody && (
        <details class="rev-partial" data-testid="rev-partial-failed">
          <summary>上次超时前已生成的部分内容（未写入，仅供参考）</summary>
          <div
            class="bubble md rev-preview"
            dangerouslySetInnerHTML={{ __html: renderMarkdown(task.partialBody) }}
          />
        </details>
      )}
      <div class="rev-label">
        笔记正文（Markdown{previewing ? ' · 预览' : '，可编辑；草稿自动保存'}）
        <button class="prev-toggle" disabled={busy} onClick={() => setPreviewing((v) => !v)} data-testid="btn-preview-toggle">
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
      {/* R6 画布底部按钮组：存入（=对话「存进去」同一链路）/ 放弃（confirm 后 task.cancel）。
          转写失败态在组首加「重新转写」（task.retry 重跑管线；存入按钮的禁用逻辑保持不动） */}
      <div class="rev-actions">
        {transcribeFailed && (
          <button
            class="rev-ok"
            disabled={retrying}
            onClick={() => void onRetryTranscribe()}
            data-testid="btn-retry-transcribe"
          >
            {retrying ? '重新转写中…' : '重新转写'}
          </button>
        )}
        <button
          class={transcribeFailed ? 'rev-no' : 'rev-ok'}
          disabled={busy || !d.draftBody.trim()}
          onClick={() => void onConfirmWrite()}
          data-testid="btn-confirm-write"
        >
          {busy ? '写入中…' : '存入 Obsidian'}
        </button>
        <button class="rev-no" disabled={busy} onClick={() => void onDiscard()} data-testid="btn-discard">
          放弃
        </button>
      </div>
    </div>
  );
}

/** R4 任务卡片（对话流内按 D2 锚点插进时间线的系统卡片，Muse 式）：就绪/失败提醒 → 终态定格
 *  （已存入/已放弃）；1f F7 起全状态整卡可点开画布（画布按状态分派编辑器/详情/结果/说明视图）。
 *  右上角删除任务（R7，confirm 后彻底删除）。
 *  运行中任务不渲染卡片——执行期间感知走任务 Tab 徽标 + AI 回执，停止按钮在任务 Tab 行内。
 *  左侧图形框按任务类型呈现（▶=视频笔记 / ⧉=对话归档；D10 状态符号已去）。 */
function TaskCard({
  task,
  auditOpen,
  onToggleAudit,
  onOpenReview,
  onOpenNote,
  onClose,
}: {
  task: Task;
  auditOpen: boolean;
  onToggleAudit: () => void;
  onOpenReview: () => void;
  onOpenNote: (notePath: string) => void;
  onClose: () => void;
}) {
  const t = task;
  /** 1f F7：全状态整卡可点——点击行为与任务 Tab 行一致（review/failed=编辑器、running=详情+停止、
   *  done=结果、cancelled=说明），与 onOpenReview 同一入口（openReviewDrawer(t.id, 'chat-card')），
   *  画布内部按状态分派视图 */
  const openTitle =
    t.status === 'review' || t.status === 'failed' ? '查看与编辑笔记草稿' : '查看任务详情';
  const cls = t.status === 'review' ? ' ready' : t.status === 'done' ? ' done' : ' drop';
  const icon = t.kind === 'chat' ? '⧉' : '▶';
  return (
    <div
      class={`task-card${cls}`}
      data-testid="task-card"
      data-task-id={t.id}
      data-status={t.status}
      onClick={onOpenReview}
      title={openTitle}
    >
      <div class="tc-head">
        <div class="tc-icon">{icon}</div>
        <div class="tc-title" title={t.title}>{t.title}</div>
        <span class="tc-chip">{TASK_STATUS_LABEL[t.status]}</span>
        {/* R7 删除任务（window.confirm 二次确认，与画布放弃同风格） */}
        <button
          class="tc-close"
          title="删除该任务"
          onClick={(e) => {
            e.stopPropagation();
            onClose();
          }}
          data-testid="btn-card-close"
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round"><path d="M18 6L6 18M6 6l12 12"/></svg>
        </button>
      </div>
      <div class="tc-bar"><i style="width:100%" /></div>
      <div class="tc-stage">
        {t.status === 'review' ? (
          <span>草稿就绪——<b>点击本卡片查看与编辑 ›</b></span>
        ) : t.status === 'done' ? (
          <span>已存入 Obsidian{t.notePath ? ` · ${t.notePath}` : ''}</span>
        ) : t.status === 'cancelled' ? (
          <span>已放弃，未写入 Obsidian</span>
        ) : (
          <span>失败：{t.error ?? '未知原因'}——<b>点击查看草稿与重试 ›</b></span>
        )}
      </div>
      {t.status === 'done' && t.notePath && (
        <div class="tc-row">
          <button
            class="savebtn"
            onClick={(e) => {
              e.stopPropagation();
              onOpenNote(t.notePath!);
            }}
            data-testid="btn-card-open-note"
          >
            打开笔记
          </button>
        </div>
      )}
      <button
        class={`tc-toggle${auditOpen ? ' open' : ''}`}
        onClick={(e) => {
          e.stopPropagation();
          onToggleAudit();
        }}
      >
        <span class="chev">▾</span>轨迹
      </button>
      {auditOpen && <TaskSteps task={t} />}
    </div>
  );
}

/** 任务运行态的阶段说明（任务行第二行与画布运行详情视图共用；waiting-rest 单列文案） */
function taskStageDesc(t: Task): string {
  if (t.status === 'waiting-rest') return '等待 Obsidian 连接，恢复后自动继续';
  return STAGE_DESC[t.status] ?? localDateTime(t.updatedAt);
}

/** 任务卡片阶段行说明（运行中状态的下一句人话） */
const STAGE_DESC: Partial<Record<TaskStatus, string>> = {
  queued: '已入队，等待执行；期间可以继续做其他事，完成后会在这里提醒',
  fetching: '正在抓取 CC 字幕',
  transcribing: 'AI 转写中，通常需要 1~3 分钟',
  tagging: '对照库里已有笔记打标、建双链',
  writing: '正在写入 Obsidian',
};
