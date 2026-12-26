// 浮窗主组件（A3 形态）：一条会话栏 + 消息区 + composer 输入区 + 全屏 layers。
// 业务链路（会话/邮戳/流式/任务/存储/协议调用）与迁移前一致，仅渲染结构与视觉换 A3。
// 结构对照 docs/migration-matrix.md 第一节与 design-demos/2026-10-29/a3.js/a3.html。
import { Fragment } from 'preact';
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type {
  ChatMessage,
  NoteCardData,
  PageStamp,
  QuoteFollowup,
  SearchTrace,
  Session,
  SessionMaterials,
  SessionSubtitleSource,
  SubtitleLine,
  Task,
  TaskCardSeenRecord,
  TaskStatus,
} from '../shared/types';
import { TASK_STATUS_LABEL } from '../shared/types';
import {
  BLANK_DRAFT_SESSION_ID,
  feedbackKey,
  pagesKey,
  QUICK_COMMANDS,
  subtitleKey,
  taskKey,
  TOOL_STATUS_LABELS,
  TOOL_STATUS_FALLBACK,
} from '../shared/constants';
import {
  getSessionDraft,
  setComposerDraft,
  setNoteEditDraft,
  type NoteEditDraftData,
} from '../shared/drafts';
import {
  getLocalUiSettings,
  getPageSources,
  getSessionMaterials,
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
  ensureTaskCardSeenMigrated,
  markTaskCardSeen,
  onStorageChanged,
  sweepOrphans,
  KEYS,
  type PageSourceMap,
  type QuickCommand,
} from '../shared/storage';
import {
  listSessions,
  createSession,
  replaceMessageByMid,
  deleteSession,
  setSourcePinned,
  editUserMessageAndRegenerate,
  retryFailedReply,
} from '../lib/sessions';
// 消息排队引擎（第二波接线，architecture §2.6）：队列状态归一化与 queue.op 回执类型；
// import 锚点独立于既有块（多人同文件改动约定）
import { claimRecheckDelayMs, readQueueState, type QueueOpResult } from '../lib/chat-queue';
import { queueKey, sessionKey, QUEUE_MAX_ITEMS } from '../shared/constants';
import type { PageSourceRecord, QueueItem, QueuePauseReason, QueueState } from '../shared/types';
import { MAX_VISUALS, type VisualRef } from '../shared/visual';
import { VisualCapture } from './VisualCapture';
import { VisualImages, importVisual, visualSources } from './VisualImages';
import { captureQuestionFrame } from './visual-runtime';
import { QueueBar } from './QueueBar';
import { AnswerError } from './AnswerError';
import { collectSources, type SourceEntry } from '../lib/context';
import { formatFeedbackRecord, formatFeedbackRecords, type VideoFeedbackRecord } from '../shared/video-feedback';
import {
  formatQuoteQuestionBody,
  hasQuoteQuestion,
  isPageSelection,
} from '../shared/quote-followups';
import { normalizeNoteTags } from '../shared/note-tags';
import { trackVideoPreload } from './video-preload';
import { videoPreloadKey } from '../lib/bili-url';
import {
  captureQuestion,
  captureStamp,
  inspectPlaylist,
  inspectVideoStats,
  suppressSelectionTracking,
} from './stamp';
import { ComposerQuoteFollowups, findQuoteRange, QuoteEditor, SentQuoteFollowups, useQuoteSelection } from './QuoteFollowups';
import { PageQuoteButton } from './PageQuoteButton';
import { QuickAsk, type QuickAskHandle, type QuickAskInput } from './QuickAsk';
import type { SubmitResult } from './submit-types';
import { useQuickAskShortcut } from './quick-ask-shortcut';
import { ChatProgress } from './ChatProgress';
import { finalActivity } from '../shared/chat-activity';
import type { ChatActivity } from '../shared/types';
import { renderMarkdown } from '../lib/md';
import { appendSearchSources, safeSearchSources } from '../shared/search-format';
import { isBiliWatchUrl, parseBiliUrl } from '../lib/bili-url';
import { formatSubtitleText } from '../lib/bilibili';
import { uid, localDateTime, cleanBiliTitle } from '../shared/util';
import {
  clamp,
  clampBall,
  clampPanelPos,
  anchorForPanel,
  defaultBallPos,
  toBallAnchor,
  fromBallAnchor,
  ballAnchorFromStored,
  readUiMirror,
  updateUiMirror,
  pageKey,
  sidForPage,
  bindSidToPage,
  migrateMirrorSid,
  initialPanelVisible,
  PANEL_MIN_W,
  panelDisplayWidth,
  PANEL_DEFAULT_W,
  type Pos,
  type BallAnchor,
  type ScrollMemo,
} from './ui-layout';
import { INSTANCE_ID } from './instance';
import { isAtBottom, canClearUnread, latestAnswerSignature } from './unread-rules';
import {
  RUNNING_STAGES,
  findUnsurfaceableReadyIds,
  isNoteCardReadEnough,
  isTaskCardUnread,
  isTaskUnseen,
  taskReminderCount,
} from './task-reminder';
import { BLUR_COLLAPSE_DEBOUNCE_MS, shouldCollapseOnBlur } from './collapse-rule';
import {
  PANEL_SHORTCUT_META,
  runtimeShortcuts,
  formatKeyCombo,
  type PanelShortcutAction,
  type PanelShortcutMap,
} from '../shared/shortcuts';
import { Icon, Logo } from '../shared/ui/Icon';

// 本文档生命周期标记已随「取消单纯刷新导致的暂停」移除（2026-12-24 用户决定：
// 刷新／浏览器重启恢复／扩展重载后的新文档不再登记 refresh 暂停，由文档挂载后的
// 初始接续自动继续——见下方队列装载 effect 的 schedulePump）

/** 已读取原文分段浏览的每页记录数（路C）：只渲染当前页，防上万条原文整段拼装卡顿 */
const PAGEFULL_FEEDBACK_PAGE_SIZE = 200;
/** 渲染期 materials 不属于当前会话时的统一空值（稳定引用，避免每帧新对象） */
const EMPTY_SESSION_MATERIALS: SessionMaterials = {};

/** A3 layer 清单：null=主对话；transcript/pagefull 返回时先回 sources */
type LayerName = 'history' | 'sources' | 'transcript' | 'pagefull' | 'tasks';

/** 统一笔记卡片在消息列表中的稳定定位键 */
function noteKeyOf(m: ChatMessage, index: number): string {
  return m.mid || `idx-${index}`;
}

/** 回复不完整徽标文案：stopped=用户停止；interrupted=服务端流式异常结束，按原因分三档——
 *  内容安全拦截（sensitive/content_filter/refusal/safety，大小写不敏感）、连接中断（network_error）、
 *  其余原因与未知值按「回答提前结束」显示；其余（truncated）=输出截断 */
function incompleteBadgeText(m: ChatMessage): string {
  if (m.incomplete === 'stopped') return '已停止 · 内容可能不完整';
  if (m.incomplete === 'interrupted') {
    const reason = (m.incompleteDetail ?? '').toLowerCase();
    if (reason === 'sensitive' || reason === 'content_filter' || reason === 'refusal' || reason === 'safety') {
      return '被服务端拦截 · 内容可能不完整';
    }
    if (reason === 'network_error') return '连接中断 · 内容可能不完整';
    return '回答提前结束 · 内容可能不完整';
  }
  return '内容已截断';
}

/** 定位指定任务对应的笔记卡片：优先匹配 note.taskId===taskId，找不到则取该会话最新卡片 */
function pickTaskNoteMessage(messages: ChatMessage[], taskId: string): { msg: ChatMessage; index: number } | null {
  let best: { msg: ChatMessage; index: number } | null = null;
  let bestScore = -1;
  for (let i = 0; i < messages.length; i++) {
    const m = messages[i]!;
    if (!m.note || m.note.taskId !== taskId) continue;
    const score = m.note.editedAt ?? m.note.savedAt ?? m.ts ?? 0;
    if (!best || score >= bestScore) {
      best = { msg: m, index: i };
      bestScore = score;
    }
  }
  return best;
}

/** R11 会话未就绪时的空排除集（稳定引用，避免 useMemo 每帧重算） */
const EMPTY_TASK_SET: ReadonlySet<string> = new Set();
/** R2「读到」检测的 IO 触发步进（0~1 每 5%）：IntersectionObserver 只能在固定比例边界派发
 *  回调，而实际阈值是动态的 min(卡高/2, 阅读区高/2)——步进只负责让滚动过程持续产回调，
 *  精确达标判定在回调里用 isNoteCardReadEnough 逐条做 */
const READ_TICK_STEPS = Array.from({ length: 21 }, (_, i) => i / 20);

/** 模型配置脱敏条目（background modelProfiles.* 回执；绝不含 apiKey/baseUrl） */
interface PanelModelEntry {
  id: string;
  name: string;
  provider: string;
  model: string;
}

interface PanelModelInfo {
  profiles: PanelModelEntry[];
  activeId?: string;
  legacyModel?: string;
  blocked?: 'missing' | 'choose' | 'invalid' | 'permission';
}
const modelHints = {
  missing: '尚未配置 AI 模型，配置后即可提问。',
  choose: '请重新选择要使用的模型。',
  invalid: '当前模型配置不完整，请检查设置。',
  permission: '尚未授权访问当前模型服务，请前往设置授权。',
};

const imageUnsupported = '当前模型不支持图片，请切换模型或移除图片。';
async function unsupportedImages(): Promise<boolean> {
  try {
    const response = await chrome.runtime.sendMessage({ type: 'vision.status' });
    return response?.ok && response.state === 'unsupported';
  } catch { return false; }
}

interface Props {
  setHostPos: (x: number, y: number) => void;
  drainPending: () => Array<
    | { type: 'ui.show' | 'ui.toggle' | 'visual.annotate' }
    | { type: 'ui.openReview'; taskId?: string }
    | { type: 'task.locate'; taskId?: string }
  >;
}

export function App({ setHostPos, drainPending }: Props) {
  // 初始可见性：镜像优先（同标签页刷新零闪现）；无镜像（新标签页首次进入）
  // 先按收起渲染，异步读回 autoExpand 等设置后再纠正——宁可晚点展开也不闪现收起
  const [visible, setVisible] = useState<boolean>(() => (readUiMirror()?.v ?? 0) === 1);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [active, setActive] = useState<Session | null>(null);
  const [streaming, setStreaming] = useState(false);
  /** D6 未读红点：回答收尾时若用户未读到最新输出（收起态、在覆盖层或上滚停在上方历史）置位，
   *  仅当面板展开、位于主对话视图且消息区已滚到底部时清除；初始从镜像恢复 */
  const [unread, setUnread] = useState<boolean>(() => readUiMirror()?.unread === true);
  const unreadRef = useRef(unread);
  unreadRef.current = unread;
  const answerReadsRef = useRef(readUiMirror()?.answerReads ?? []);
  /** 挂载首次会话加载是否完成：防止刷新展开首帧 active 尚未读回（空容器）时提前误清 unread */
  const [sessionsReady, setSessionsReady] = useState(false);
  /** 当前会话的页面正文记录（ps.pages.<sessionId>，R2）：正文不入消息 stamp，
   *  参考资料/查看全文/复制从本状态取；随活动会话切换加载，发送时增量更新 */
  const [pageStore, setPageStore] = useState<PageSourceMap>({});
  /** 当前会话的原材料（路C：字幕原文 ps.sub.<id> / 弹幕快照 ps.fb.<id>，不入会话记录）。
   *  状态带所属会话 id：渲染只认 sid === active.id 的结果——切换会话后、新会话材料装载
   *  完成前（含读取失败）一律按「没有材料」渲染。宁可比作短暂没有字幕行，也不能把
   *  上一会话的字幕/快照显示出来（串会话）；装载与存储事件监听见下方两个 effect。 */
  const [materials, setMaterials] = useState<{ sid: string; data: SessionMaterials }>({ sid: '', data: {} });
  const [streamText, setStreamText] = useState('');
  const [streamActivity, setStreamActivity] = useState<ChatActivity[]>([]);
  const activityRef = useRef<ChatActivity[]>([]);
  const [searchStage, setSearchStage] = useState<'search' | 'read' | null>(null);
  /** 正在执行的工具状态文案（tool.status 端口消息驱动；null = 无工具在执行） */
  const [toolStatus, setToolStatus] = useState<string | null>(null);
  const [input, setInput] = useState('');
  const inputRefValue = useRef(input);
  const [quoteDrafts, setQuoteDrafts] = useState<QuoteFollowup[]>([]);
  const quoteDraftRef = useRef(quoteDrafts);
  const [images, setImages] = useState<VisualRef[]>([]);
  const imageRef = useRef(images);
  const assistantImages = useRef<VisualRef[]>([]);
  const [processing, setProcessing] = useState(false);
  const importing = useRef(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [capturing, setCapturing] = useState(false);
  const captureTarget = useRef<string | null>(null);
  const beginCapture = useRef<() => void>(() => {});
  const [visualError, setVisualError] = useState('');
  const [imageBlocked, setImageBlocked] = useState(false);
  /** 有会话按会话隔离。首次发送之前，按页模式在扩展存储中使用单独的页面草稿。
   *  URL 仅用于 chrome.storage.local 的草稿键，引用及追问不放入网页 sessionStorage。 */
  const draftSidOf = (s: Session | null | undefined): string => s?.id ?? (perTabRef.current
    ? BLANK_DRAFT_SESSION_ID + ':' + pageKeyRef.current : BLANK_DRAFT_SESSION_ID);
  const activeDraftSidRef = useRef<string>(BLANK_DRAFT_SESSION_ID);
  const composerDraftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 对话框主动编辑序号（防止异步 getSessionDraft 返回时覆盖用户刚打的字） */
  const composerTouchedSeqRef = useRef(0);
  /** 递增加载序号（防止连续切换会话时异步读取乱序回写） */
  const draftLoadSeqRef = useRef(0);
  /** 最近一次已触发草稿加载的会话作用域键（null = 尚未完成首次加载） */
  const lastLoadedDraftSidRef = useRef<string | null>(null);
  const legacyDraftRef = useRef<string | null>(null);
  const [customs, setCustoms] = useState<QuickCommand[]>([]);
  const [cmdForm, setCmdForm] = useState(false);
  const [cmdDraft, setCmdDraft] = useState({ label: '', prompt: '' });
  const [pageQuoteEnabled, setPageQuoteEnabled] = useState(false);
  /** 快捷提问小窗句柄（划选图标 onAsk 与快捷键都经它打开；第三波补 takeOver/reset 接线） */
  const quickAskRef = useRef<QuickAskHandle | null>(null);
  const allComposerQuotes = quoteDrafts;
  /** A3 layer：顶栏标题→history；source-trigger/引用管理→sources；字幕→transcript；
   *  页面全文→pagefull；更多菜单→tasks；任务卡→note。null=主对话 */
  const [layer, setLayer] = useState<LayerName | null>(null);
  /** layer 的实时镜像（URL 变化切会话由轮询闭包调用，读不到最新 state，须经 ref） */
  const layerStateRef = useRef(layer);
  layerStateRef.current = layer;
  /** pagefull 层当前展示的来源条目 */
  const [pagefullSrc, setPagefullSrc] = useState<SourceEntry | null>(null);
  /** 已读取原文的分段浏览页码（路C：弹幕评论原文按每页 200 条分段渲染，防整段拼装卡顿）；
   *  页面全文等其他用途不分页，重开条目时归 1 */
  const [pagefullPage, setPagefullPage] = useState(1);
  /** pagefull 内容区滚动容器：翻页后滚动回顶部（页首说明固定，从说明开始读） */
  const pagefullContentRef = useRef<HTMLDivElement | null>(null);
  /** 输入区「＋」弹出层（快捷指令/自定义指令/引用管理） */
  const [plusOpen, setPlusOpen] = useState(false);
  /** 顶栏「更多」菜单（后台任务/设置） */
  const [menuOpen, setMenuOpen] = useState(false);
  /** 输入区模型切换入口（本轮）：当前使用配置 + 全部配置列表。同步存储区已设
   *  TRUSTED_CONTEXTS，内容脚本读不到——数据经 background 消息（modelProfiles.*）获取，
   *  回执脱敏（只含 id/name/provider/model，无密钥）。null = 尚未取得（按钮显示占位） */
  const [modelInfo, setModelInfo] = useState<PanelModelInfo | null>(null);
  const modelRequest = useRef(0);
  const recoveryRef = useRef<Pick<ChatMessage, 'modelIssue' | 'checkTaskBeforeRetry'>>({});
  /** 模型切换菜单（向上展开，样式沿用更多菜单的键盘与焦点模式） */
  const [modelMenuOpen, setModelMenuOpen] = useState(false);
  const modelBtnRef = useRef<HTMLButtonElement | null>(null);
  const [toast, setToast] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  /** 字幕 transcript 层：打开时快照字幕源（src）并解析全文——与当前会话解耦，
   *  切换会话时关闭，避免展示与当前对话无关的旧字幕 */
  const [subPreview, setSubPreview] = useState<{
    src: SessionSubtitleSource;
    /** 带时间戳字幕全文（[mm:ss] 内容 逐行；未截断时会话里存的就是全文） */
    text: string;
    /** partial=true：完整版未能取回（任务缓存与重拉都失败），展示的是进上下文的截断版 */
    partial: boolean;
    /** 取回完整字幕失败时的具体原因（含未登录 B 站提示），用于向用户说明 */
    reason?: string;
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
  /** 通用确认弹层（A3 confirm-overlay）：任务删除/会话删除等（替换 window.confirm） */
  const [askConfirm, setAskConfirm] = useState<{ title: string; text: string; onOk: () => void } | null>(null);
  /** 球位记忆解析链（初始化与挂载 effect 统一走这条）：镜像 ballA（全局球位的本地即时缓存，
   *  见 UiMirror.ballA）→ 镜像旧 ball（ballAnchorFromStored 归一，老用户升级一次性按当前视口
   *  换算）→ ps.ui.ballPos（同上归一，异步补齐，见挂载 effect）→ null（显示用 defaultBallPos） */
  const resolveBallAnchor = (): BallAnchor | null => {
    const m = readUiMirror();
    return m?.ballA ?? (m?.ball ? ballAnchorFromStored(m.ball) : null);
  };
  /** 悬浮球/launcher 显示位置（视口坐标）：由锚点派生 clampBall(fromBallAnchor(anchor))，
   *  无记忆时 defaultBallPos。只作渲染与拖拽，不再是记忆真源 */
  const [ballPos, setBallPosState] = useState<Pos>(() => {
    const a = resolveBallAnchor();
    return a ? clampBall(fromBallAnchor(a)) : defaultBallPos();
  });
  /** 球位记忆真源：距边锚点（见 BallAnchor）。滚动条出现/消失、窗口尺寸变化时贴边距离不变
   *  → 球贴边不动；旧方案存视口坐标，挂载时被各页 clampBall 夹过的显示值回写记忆，同标签页
   *  每经过一个更窄页面球单向缩一点、回宽页面不恢复（漂移根因，已废除该写入路径）。
   *  undefined=首帧尚未解析的哨兵（避免每次渲染重读镜像），首帧与显示坐标同帧就位 */
  const ballAnchorRef = useRef<BallAnchor | null | undefined>(undefined);
  if (ballAnchorRef.current === undefined) ballAnchorRef.current = resolveBallAnchor();
  /** 球位锚点是否就绪：首帧镜像解析出锚点（同标签页刷新）→ 同步就绪，球/面板立即渲染零闪现，
   *  行为与锚点改造前完全一致；镜像无锚点（新标签页/存储禁用/旧格式纯 '1' 镜像）→ 未就绪，
   *  首帧不渲染——chrome.storage 只能异步读，先画默认位再跳到记忆位置是「先画错再跳对」，
   *  宁可等挂载 effect 解析出最终锚点（全局记忆或默认位）后一次性出现在正确位置（与顶部
   *  visible 同一哲学：宁可晚点出现也不闪跳）。挂载 effect 完成（含异常兜底走默认位）后置就绪 */
  const [anchorReady, setAnchorReady] = useState<boolean>(() => ballAnchorRef.current !== null);
  const ballPosRef = useRef(ballPos);
  ballPosRef.current = ballPos;
  /** 面板宽度偏好（U1：拖拽左缘调整，持久化 ps.ui.panelWidth）。记忆真源——不按视口夹紧，
   *  显示用有效宽度见 effW（B：窄窗口只收拢显示，夹紧值不落盘，窗口变宽自动恢复偏好宽度） */
  const [panelW, setPanelW] = useState<number>(() => {
    const w = readUiMirror()?.w;
    return w && w >= PANEL_MIN_W ? w : PANEL_DEFAULT_W;
  });
  const panelWRef = useRef(panelW);
  panelWRef.current = panelW;
  /** 视口宽（B：resize 时更新）——有效宽度的钳制源；初值同步取当前视口，首帧即按窄视口收拢 */
  const [viewportW, setViewportW] = useState<number>(() => window.innerWidth);
  const viewportWRef = useRef(viewportW);
  viewportWRef.current = viewportW;
  /** 有效宽度 = clamp(偏好宽度, PANEL_MIN_W, 视口-16)（B）：渲染与布局计算一律用它，不改写 panelW。
   *  与球位收拢同原则：记忆真源（偏好宽度/锚点）不动，只纠正显示，不给存储留下漂移值。
   *  初帧即生效（无记忆宽度默认 430，390px 视口显示 374，验收 D4 不再溢出） */
  const effW = panelDisplayWidth(panelW, viewportW);
  const effWRef = useRef(effW);
  effWRef.current = effW;
  /** 面板位置（拖动顶栏或调宽后偏离球锚点时记忆；null = 按球锚点展开） */
  const [panelPos, setPanelPosState] = useState<Pos | null>(() => {
    const p = readUiMirror()?.panel;
    return p ? clampPanelPos(p, effW) : null;
  });
  const panelPosRef = useRef(panelPos);
  panelPosRef.current = panelPos;
  /** 位置类拖拽进行中（球/顶栏/调宽）：屏蔽跨标签页 ui 同步，避免拖拽被外部更新打断 */
  const posBusyRef = useRef(false);
  /** 浮窗内快捷键（设置页可自定义；随 ps.settings 变更热更新） */
  const [shortcuts, setShortcuts] = useState<PanelShortcutMap>(() =>
    runtimeShortcuts(),
  );
  const shortcutsRef = useRef<PanelShortcutMap>(shortcuts);
  shortcutsRef.current = shortcuts;
  // 快捷提问快捷键（默认 Alt+Q，设置页可改/禁用）：网页聚焦且有选中文字时生效，与浮窗内
  // 快捷键分层——浮窗内按键由下方循环处理且跳过 quickAsk。会话未就绪前不注册（与图标一致）
  useQuickAskShortcut({
    combo: sessionsReady && shortcutsRef.current.quickAsk !== null ? shortcutsRef.current.quickAsk : null,
    onTrigger: (candidate) => quickAskRef.current?.open(candidate),
  });
  /** 会话按页面绑定（设置项 sessionPerTab，开=每个页面（标签页内按 URL）独立会话，关=全局共享）。
   *  初值取默认 true，挂载读回实际设置后纠正；ps.settings 变更热更新。ref 供事件回调读最新值
   *  （含挂载初始化路径与轮询闭包） */
  const [perTab, setPerTab] = useState(true);
  const perTabRef = useRef(perTab);
  perTabRef.current = perTab;
  /** 当前页面 URL（轮询捕捉 SPA 站内跳转，B 站按钮据此显隐） */
  const [pageUrl, setPageUrl] = useState(location.href);
  const pageUrlRef = useRef(pageUrl);
  /** 会话所属页面的 key（pageKey=去 hash 的 URL）：轮询发现它与当前 URL 不同即切会话。
   *  只在切换提交时推进——切换中途作废（发送在途等）时保持旧值，下个 tick 自然重试 */
  const pageKeyRef = useRef(pageKey());
  /** 切会话序号：URL 连续变化时旧的那次切换据此作废（见 switchSessionForPage） */
  const switchSeqRef = useRef(0);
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
  const scrollMemoRef = useRef<ScrollMemo | null>(readUiMirror()?.scroll ?? null);
  /** 阅读位置防抖写镜像（滚动停顿后落 sessionStorage，供展开态 F5 恢复） */
  const scrollSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 任务队列快照（storage 事件驱动刷新；tasks layer 与对话内任务卡数据源） */
  const [tasks, setTasks] = useState<Task[]>([]);
  /** 各任务「已看」表（ps.taskCardSeen）：任务提醒的逐任务真源——ready（转写结果）/failed
   *  （失败）只有进入后台任务（ackDone 批量落盘）或在对话里读到笔记卡片（R2/R3）才算看过
   *  （D2），重新排队清条目（D3）；面板状态点/计数、悬浮球红点与工具栏角标共用（见
   *  task-reminder.ts 模块说明）。
   *  首帧防误报（R8）：null = 尚未从存储读回，一律按「没有未读项」渲染，不先亮再灭 */
  const [taskCardSeen, setTaskCardSeen] = useState<TaskCardSeenRecord | null>(null);
  /** 当前处于原位编辑态的笔记卡片键（同一时刻至多一张，参与 Esc 逐层关闭） */
  const [editingNoteKey, setEditingNoteKey] = useState<string | null>(null);
  const editingNoteKeyRef = useRef<string | null>(null);
  editingNoteKeyRef.current = editingNoteKey;
  /** 从会话草稿恢复出的笔记卡片编辑草稿（切回会话/刷新/收起重开时喂给对应 NoteCard） */
  const [restoredNoteDraft, setRestoredNoteDraft] = useState<{ noteKey: string; draft: NoteEditDraftData } | null>(null);
  /** 内存实时追踪当前会话未提交的笔记卡片编辑草稿（切换会话/卸载前同步 flush 用） */
  const pendingNoteEditRef = useRef<{
    sid: string;
    mid?: string;
    noteKey: string;
    draft: NoteEditDraftData;
    dirty: boolean;
  } | null>(null);
  const noteEditDraftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 笔记卡片编辑态主动操作序号（防止异步恢复覆盖用户刚手动点开的编辑操作） */
  const noteEditTouchedSeqRef = useRef(0);
  const cancelNoteEditRef = useRef<(() => void) | null>(null);
  /** 定位卡片后的短暂高亮键（任务卡点击 / task.locate 触发，约 2.2s 自动清除） */
  const [highlightedNoteKey, setHighlightedNoteKey] = useState<string | null>(null);
  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 待滚入视野并高亮的笔记卡片键（跨会话切换后等目标会话渲染完成再滚） */
  const pendingLocateKeyRef = useRef<string | null>(null);
  const [locateTick, setLocateTick] = useState(0);
  /** R4 任务卡片可见集（对话流内）：仅用于任务失败提醒（failed 入集；从可见态被用户放弃转
   *  cancelled 时当前会话定格；重试重入运行态或成功后转 review/done 时出集——review/done 已有
   *  内嵌 NoteCard 落入聊天流，不再重复插 TaskCard）。切会话/收起清空 */
  const [visibleCards, setVisibleCards] = useState<Set<string>>(new Set());
  /** D3 窜卡修复：taskId → 出生会话（卡片出现时的面板会话 id；null=无会话）。
   *  本内存登记随页面重载丢失——跨重载的防窜卡/防钉底依赖任务记录上的持久化出生登记
   *  （cardBirthSessionId/cardAnchor，首见时写回），无任何出生信息的任务不进对话流。 */
  const cardBirthRef = useRef<Map<string, string | null>>(new Map());
  /** D2 卡片锚定聊天时间线：taskId → 出生时消息数（卡片插在消息序列的该下标处，不再漂移到底部） */
  const cardAnchorRef = useRef<Map<string, number>>(new Map());
  /** 卡片「轨迹 ▾」展开集合（按任务 id） */
  const [auditOpen, setAuditOpen] = useState<Set<string>>(new Set());
  /** D8 任务层「本次未读」快照：打开层时记入当时的全部未看任务（ready/failed 且已看表无
   *  条目；seen 未读回时按全部 ready/failed 处理——ack 同样会全量落盘），层开着期间新转入
   *  ready/failed 的任务也并入；「未读」标记与分区置顶只消费这份快照，关层即清。打开即
   *  ack（D2），此后已看表里不再有这些条目，快照是列表标记的唯一来源 */
  const [paneUnreadIds, setPaneUnreadIds] = useState<Set<string>>(() => new Set());
  /** 层打开时刻的任务状态基线（D8：层开着期间的状态迁移靠它与已看表竞速兜底——ack 落盘
   *  可能在「新转入 ready/failed」与快照合并之间抢先完成，基线比对保证迁移任务不漏标） */
  const paneOpenStatusRef = useRef<Map<string, TaskStatus> | null>(null);
  /** 从「更多」菜单的「后台任务」进入任务层时置位：层渲染后滚到第一条未读（D8） */
  const openTasksScrollUnreadRef = useRef(false);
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

  const portRef = useRef<chrome.runtime.Port | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const [quoteEditor, setQuoteEditor] = useState<{ id: string; initial?: { caret?: number; select?: { start: number; end: number } } } | null>(null);
  const quoteAction = useQuoteSelection(
    panelRef, visible && layer === null && !askConfirm && !editConfirm && !menuOpen && !modelMenuOpen && !plusOpen && !cmdForm,
  );
  useEffect(() => {
    if (!visible) setQuoteEditor(null);
  }, [visible]);

  // 面板展开并确认该条目已在草稿清单后进入编辑态（编辑态渲染在 .composer-box 内，无需定位计算）。
  // initial 供快捷提问小窗转移时恢复追问输入框的光标与选区。
  const [pendingPageQuote, setPendingPageQuote] = useState<{
    id: string; initial?: { caret?: number; select?: { start: number; end: number; direction?: 'forward' | 'backward' | 'none' } };
  } | null>(null);
  useLayoutEffect(() => {
    if (!visible || !pendingPageQuote) return;
    if (!quoteDrafts.some((quote) => quote.id === pendingPageQuote.id)) return;
    setQuoteEditor(pendingPageQuote.initial
      ? { id: pendingPageQuote.id, initial: pendingPageQuote.initial }
      : { id: pendingPageQuote.id });
    setPendingPageQuote(null);
  }, [visible, pendingPageQuote, quoteDrafts]);

  /** 进入引用编辑态（面板须已展开）；编辑态挂载后聚焦追问输入框并按 initial 恢复光标/选区
   *  （select.direction 为活动端方向——小窗转移来的反向选区照原方向恢复）。 */
  function openQuoteEdit(id: string, initial?: { caret?: number; select?: { start: number; end: number; direction?: 'forward' | 'backward' | 'none' } }): void {
    setPlusOpen(false);
    setCmdForm(false);
    setQuoteEditor(initial ? { id, initial } : { id });
  }

  /** 快捷提问小窗的提交：把小窗内容组装成单条网页选段引用，走统一提交入口
   *  （source:'quick'——不消费主输入框草稿与引用清单、不弹 toast、不展开面板；
   *  仅空白首建时把空白态草稿原样转交新会话）。 */
  async function quickAskSubmit(input: QuickAskInput): Promise<SubmitResult> {
    const quotes: QuoteFollowup[] = [{
      id: uid('quote_'),
      text: input.text,
      question: input.question,
      origin: 'page',
      at: Date.now(),
      sourcePage: input.sourcePage,
      nearby: input.nearby,
    }];
    return submitQuestion({ question: '', quotes, source: 'quick' });
  }

  /** 主图标轻点/键盘激活（收起态的两处入口统一走这里）：快捷提问小窗编辑中 →
   *  把选段与问题转移到主面板的引用编辑态（architecture §3.5）；否则照常展开。
   *  转移全程不发送、不调模型、不动主输入框草稿、不清其他引用。 */
  function openPanelFromLauncher() {
    // ① 页面正在切换：不转移（小窗草稿随 pageUrl 变化的 reset() 自然清掉），照常展开并提示
    if (perTabRef.current && pageKey() !== pageKeyRef.current) {
      show();
      showToast('err', '页面已切换，请重新划选');
      return;
    }
    // ② 无小窗在编辑：照常展开
    const t = quickAskRef.current?.takeOver() ?? null;
    if (!t) {
      show();
      return;
    }
    // ③ 转移：展开（不抢主输入框焦点）→ 关闭各层/菜单/弹出层（沿用原 askFromPage 的收尾）
    show(false);
    window.getSelection()?.removeAllRanges();
    setLayer(null);
    setPagefullSrc(null);
    setMenuOpen(false);
    setModelMenuOpen(false);
    setPlusOpen(false);
    setCmdForm(false);
    // ④ 同页同文优先复用相同追问，其次复用空追问或纯引用；不同的非空追问各自保留。
    //    复用条目时以此处实际选中的位置更新前后文。
    const prev = quoteDraftRef.current;
    const sameText = prev.filter((q) => isPageSelection(q)
      && q.text === t.text && q.sourcePage?.url === t.sourcePage.url);
    const first = sameText[0];
    const existing = sameText.find(q => q.question.trim() === t.question.trim())
      ?? (!t.question.trim() || !first?.question.trim() ? first : undefined);
    const carrierId = existing?.id ?? uid('quote_');
    if (existing) {
      onComposerInput(inputRefValue.current, prev.map(q => q.id === carrierId
        ? { ...q, nearby: t.nearby, question: q.question.trim() ? q.question : t.question } : q));
    } else {
      onComposerInput(inputRefValue.current, [...prev, {
        id: carrierId, text: t.text, question: t.question, origin: 'page', at: Date.now(), sourcePage: t.sourcePage,
        nearby: t.nearby,
      }]);
    }
    // ⑤ 进入该条目的编辑态并恢复光标/选区（面板刚由收起变展开时经 pendingPageQuote
    //    等 .composer-box 渲染出来，与第二波 askFromPage 同机制）
    setPendingPageQuote({ id: carrierId, initial: { caret: t.caret, select: t.select } });
  }
  const composerWrapRef = useRef<HTMLDivElement | null>(null);
  const workspaceOf = () => panelRef.current?.querySelector<HTMLElement>('.workspace') ?? null;
  const activeRef = useRef<Session | null>(null);
  activeRef.current = active;
  const streamingRef = useRef(false);
  streamingRef.current = streaming;
  /** 面板可见性实时镜像（finishAssistant 收尾与已读判定时读取，避免异步闭包滞后一帧） */
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const preloadKey = videoPreloadKey(pageUrl);
  const preloadTick = useRef<() => void>();
  useEffect(() => {
    if (!preloadKey) return;
    const tracker = trackVideoPreload(preloadKey, visibleRef);
    preloadTick.current = tracker.panelOpened;
    return () => { preloadTick.current = undefined; tracker.dispose(); };
  }, [preloadKey]);
  useEffect(() => { if (visible) preloadTick.current?.(); }, [visible]);
  /** 最近一次因页面/窗口失焦触发的收起时刻（避免点击工具栏图标时先 blur 收起再被 action.onClicked 反手重开） */
  const lastBlurCollapseAtRef = useRef(0);
  /** 页面卸载/刷新保护：F5 或导航刷新时会依次派发 beforeunload/pagehide/visibilitychange(hidden)，
   *  不能把卸载当成切换标签页去覆写 sessionStorage 展开镜像（否则违反 DESIGN.md 7.1 刷新保持展开态）。 */
  const unloadingRef = useRef(false);
  const beforeUnloadAtRef = useRef(0);
  const collapsePanelRef = useRef<(byBlur?: boolean) => void>(() => {});
  /** 发送锁：在任何 await 之前同步置位，杜绝双发竞态 */
  const sendingRef = useRef(false);
  /** 当前流式占位 mid 与完成标志 */
  const pendingMidRef = useRef<string | null>(null);
  const finishedRef = useRef(true);
  /** 收尾落盘在途时非空（见 finishAssistant）：切会话前须等它结束——其末尾 setActive(旧会话)
   *  若晚于切换提交落地，会把旧会话设回当前 */
  const finishingRef = useRef<Promise<void> | null>(null);
  // ---- 消息排队引擎（第二波接线，architecture §2.5/§2.6）----
  /** 当前活动会话的待发送队列状态（null = 无活动会话或未装载）：随会话切换装载，
   *  队列键 storage 变化实时更新；切换会话后不得显示上一个会话的队列 */
  const [queue, setQueue] = useState<QueueState | null>(null);
  const queueRef = useRef<QueueState | null>(null);
  queueRef.current = queue;
  /** 队列自动接续在途标志：同一时刻只允许一个 dispatch 在途（pumpQueue 单飞） */
  const pumpingRef = useRef(false);
  /** 队列接续防抖定时器（触发时机③：队列键/会话记录键的 storage 变化驱动） */
  const pumpDebounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** page 比对的接续窗口定时器（多标签同会话：页面不符的标签页给匹配页一个接手机会） */
  const pageGraceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 续启认领让位后的到点复查定时器（外部复验 Q3）：宽限内让位后，认领方若在宽限内消失
   *  （如扩展再次重载），存储不再变化而接续只由「存储变化」「文档挂载」触发——没有复查就
   *  永远卡住。让位时安排一次宽限期满的复查；同一时刻最多挂一个 */
  const claimRecheckRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 卸载时清掉复查定时器
  useEffect(() => () => {
    if (claimRecheckRef.current) clearTimeout(claimRecheckRef.current);
  }, []);
  /** 队列连续执行中（R6 悬浮球呼吸不闪断）：成功收尾且有后续项时在 setStreaming(false)
   *  之前同步置位，dispatch 接续完成（started→流已起）或确认无法接续时复位 */
  const [queueBusy, setQueueBusy] = useState(false);
  const queueBusyRef = useRef(queueBusy);
  queueBusyRef.current = queueBusy;
  /** model 暂停的引导 toast 已弹标志（同一轮暂停只弹一次；恢复可用后复位） */
  const modelHintShownRef = useRef(false);
  /** 待发送条列表展开态（受控提升到 App：展开/收起改变 composer-wrap 高度，
   *  syncComposerHeight 的上限重算须随它触发，矮窗口不溢出） */
  const [queueListOpen, setQueueListOpen] = useState(false);
  /** 本轮流式是否由 retryReply 发起（R4：重试成功收尾 → resumeReason('failed')） */
  const retryTurnRef = useRef(false);
  /** 被重试的失败消息是否带 modelIssue（R4：重试成功同时 resumeReason('model')） */
  const retryHadModelIssueRef = useRef(false);
  /** 正在重试的失败消息（sid+mid 绑定）：点击即置位（与 sendingRef 同步防重入配合，连点只发一次），
   *  按钮显示「重试中…」并禁用；retryReply 的 finally 必清（成功、失败、modelReady 提前返回、
   *  抛异常均复位）——成功时错误块已随消息摘除，绑定 sid+mid 保证切换会话不影响其他消息 */
  const [retryingMsg, setRetryingMsg] = useState<{ sid: string; mid: string } | null>(null);
  /** 本轮 beginStream 对应的队列条目（busy 拒绝时原样带回给 queue.op requeue，
   *  引擎按其 pageKey/record 退回，不用邮戳反推页面键；resumed＝本轮是续启在途项——
   *  此时不得退回：另一个端口正在生成的就是这一条，退回修复 1） */
  const dispatchItemRef = useRef<{ sessionId: string; mid: string; item: QueueItem; resumed?: boolean } | null>(null);
  /** 已流式输出的累计文本（停止/切换会话时保留部分内容用） */
  const accRef = useRef('');
  /** 仅供本轮收尾：停止或断线时仍保留已收到的来源。 */
  const searchRef = useRef<SearchTrace | undefined>(undefined);
  const answerSignature = latestAnswerSignature(active?.messages ?? [], streaming ? { mid: pendingMidRef.current, text: streamText } : undefined);
  const currentAnswerRef = useRef({ sid: active?.id ?? '', signature: answerSignature });
  currentAnswerRef.current = { sid: active?.id ?? '', signature: answerSignature };
  const answerStateSidRef = useRef<string | null>(null);
  /** layer/菜单关闭后的焦点恢复目标 */
  const layerFocusRef = useRef<HTMLElement | null>(null);
  const layerRef = useRef<HTMLElement | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement | null>(null);
  const launcherRef = useRef<HTMLButtonElement | null>(null);
  const askCancelRef = useRef<HTMLButtonElement | null>(null);

  // 初始化：恢复可见性 + 会话 + 悬浮球记忆位置；完成后消化注入早期排队的命令
  useEffect(() => {
    // 旧格式迁移（会话绑定由"整个标签页一个 sid"改为"按页面 URL 映射"）：同步跑在任何按页面解析
    // 会话之前（含下方 storage 监听的注册），老用户升级后当前页面照旧续原会话
    migrateMirrorSid();
    (async () => {
      // 挂载初始化整体 try/finally：任何一步存储异常（getSettings/getUiState reject 等）都在
      // finally 置锚点就绪（无锚点则默认位）——首帧隐藏的兜底必须稳，绝不允许球因存储故障永不出现
      try {
        void sweepOrphans().catch(() => undefined); // R5：启动孤儿调和（记录在而索引缺失时并入）
        const settings = await getLocalUiSettings();
        setShortcuts(runtimeShortcuts(settings.panelShortcuts));
        setPageQuoteEnabled(settings.pageQuoteButton !== false);
        // perTab 须在 refreshSessions 前就位（ref 直写绕过 setState 异步，挂载解析即按正确模式走）
        perTabRef.current = settings.sessionPerTab;
        setPerTab(settings.sessionPerTab);
        const ui = await getUiState();
        // 布局记忆恢复：镜像缺失的字段（首进本标签页）用全局 ps.ui 补齐。panel/w 的镜像仍是
        // 本标签页独立快照（另一标签页的改动不牵连本页刷新）；球位镜像（ballA）已降级为全局
        // 球位的本地即时缓存（正常情形与全局一致，见下方挂载回写与 storage.onChanged 的持续刷新）
        const m = readUiMirror(); // 旧 sid 已在本 effect 开头迁移成 sids，这里读到的即新格式
        scrollMemoRef.current = m?.scroll ?? null; // U5b：接续本标签页上次的阅读位置
        if (ui.ballPos && !m?.ballA && !m?.ball) {
          // 镜像缺球位字段（首进本标签页）→ 全局 ps.ui 补齐：ballPos 现为锚点格式，
          // 旧记录残留 {x,y} 经归一按当前视口一次性换算（升级兼容，不做迁移写入）
          const a = ballAnchorFromStored(ui.ballPos);
          if (a) {
            const p = clampBall(fromBallAnchor(a));
            ballAnchorRef.current = a;
            ballPosRef.current = p;
            setBallPosState(p);
          }
        }
        // 锚点就绪置位：上方镜像/全局 ps.ui 任一解析出锚点即用之，都无（从未拖过球/归一失败）
        // 按默认位锚点兜底——新标签页的首帧隐藏到此解除，球/面板在正确位置一次性出现。
        // 必须先于下方 setVisible(showInitial)（同一同步段、中间无 await）：autoExpand/镜像
        // 展开的首渲染与锚点同帧生效，不出现「先空白再出面板」的两段式
        if (ballAnchorRef.current == null) ballAnchorRef.current = toBallAnchor(defaultBallPos());
        setAnchorReady(true);
        if (ui.panelWidth && ui.panelWidth >= PANEL_MIN_W && !m?.w) {
          // U1：恢复记忆宽度。B：只恢复偏好真源、不按视口夹紧（显示收拢由 effW 承担，
          // 夹紧值不落盘——窗口变宽后自动恢复偏好宽度）
          panelWRef.current = ui.panelWidth;
          setPanelW(ui.panelWidth);
        }
        if (ui.panelPos && !m?.panel) {
          // U5：恢复记忆的面板位置
          const p = clampPanelPos(ui.panelPos, panelWRef.current);
          panelPosRef.current = p;
          setPanelPosState(p);
        }
        // 初始展开判定：仅当 autoExpand 开启时默认展开；否则有本标签页镜像则沿用 m.v === 1
        // （同标签页刷新保持展开/收起态），无镜像（新标签页）一律默认为收起（悬浮球），不再沿用全局 floatingVisible。
        // 读回后回写完整快照：autoExpand 用户从未点过球/收起，不回写则每次加载都要"球→面板"纠偏一次
        const showInitial = initialPanelVisible(settings.autoExpand, m);
        setVisible(showInitial);
        // 挂载回写镜像（布局快照）：ballA 写的是「全局球位的本地缓存」初值——镜像/全局记忆
        // 解析出的最终锚点（无则默认位），刷新首帧同步直达；此后本页拖拽与 storage.onChanged
        // 的跨标签页同步都会刷新这份缓存（镜像不再是独立球位记忆源，刷新不回跳）。
        // panel/w 仍是本标签页独立记忆（面板布局有真实的按页独立需求，不跨标签同步）。
        // 球位写锚点不写显示坐标——显示值经 clampBall（带滚动条的窄页面把贴右缘的球往里夹），
        // 旧实现把夹过的值回写镜像，同标签页每经过一个更窄页面球单向缩一点、回宽页面不恢复
        // （漂移污染源，本行即根治点）。有真实记忆写原锚点（严禁从夹紧后的显示坐标反推）；
        // 无记忆写默认位锚点并同步进 ref，使 resize 期间也贴角跟随。旧 ball 字段不再写：
        // 读取归一后 ballA 优先，镜像残留旧 ball 无妨
        const ballA = ballAnchorRef.current ?? toBallAnchor(defaultBallPos());
        ballAnchorRef.current = ballA;
        updateUiMirror({
          v: showInitial ? 1 : 0,
          ballA,
          panel: panelPosRef.current ?? undefined,
          // B：镜像 w 记偏好宽度而非显示收拢值——窄窗口的夹紧只作用于显示（effW），不进任何存储
          w: Math.round(panelWRef.current),
        });
        await refreshSessions(true);
        setSessionsReady(true);
        void refreshTasks();
        // 「已看」表读回 + D4 一次性升级迁移：首次以新版运行时（版本标记
        // ps.taskCardSeenMigrated 缺失）把当时全部 ready/failed 任务记为已看，只提醒之后
        // 新出现的。旧版按 ps.taskAckAt 分界的 R7 迁移退役；ps.taskCardSeen 键在存量用户
        // 机器上已存在，键的存在性不是迁移依据。background 启动也会跑同一迁移（幂等，
        // 保证工具栏角标不在面板挂载前先亮旧任务）。读回失败保持 null（R8：按没有未读
        // 卡片处理），下次挂载重试
        void (async () => {
          try {
            await ensureTaskCardSeenMigrated();
            const raw = (await chrome.storage.local.get(KEYS.taskCardSeen))[KEYS.taskCardSeen] as
              | TaskCardSeenRecord
              | undefined;
            setTaskCardSeen(raw && typeof raw === 'object' ? raw : {});
          } catch {
            // 存储异常时保持未读回状态（R8 口径），不阻塞挂载其余流程
          }
        })();
        refreshModelInfo(); // 输入区模型切换入口的初始数据（经 background，脱敏回执）
        const cmds = await getQuickCommands();
        setCustoms(cmds);
        // 消化模块级监听器在挂载前收到的命令（动态注入竞态窗口）
        for (const c of drainPending()) {
          if (c.type === 'ui.show') show();
          else if (c.type === 'visual.annotate') beginCapture.current();
          else if (c.type === 'task.locate' || c.type === 'ui.openReview') void locateTaskCard(c.taskId);
          else toggle();
        }
      } finally {
        // 异常兜底：读取/归一链路任何一步抛出（存储故障）也置就绪——此刻若仍无锚点则按
        // 默认位锚点渲染（ballPos state 首帧初值即 defaultBallPos），球绝不因存储故障永不出现
        if (ballAnchorRef.current == null) ballAnchorRef.current = toBallAnchor(defaultBallPos());
        setAnchorReady(true);
        setSessionsReady(true);
      }
    })();
  }, []);

  // SPA 站内跳转：轮询 URL 变化触发重渲染（对话指令按当前页判定是否 B 站视频——转笔记/引入字幕）；
  // 会话按页面绑定开启时，换页（去 hash 后的 URL 变化）同时切到该页绑定的会话。整页导航会重载
  // 内容脚本、由挂载初始化按新 URL 解析，不经这里；全局共享（perTab 关）时换页不切会话，只推进基线
  useEffect(() => {
    const timer = setInterval(() => {
      const href = location.href;
      if (href !== pageUrlRef.current) {
        pageUrlRef.current = href;
        setPageUrl(href);
      }
      const key = pageKey(href);
      if (key !== pageKeyRef.current) {
        if (perTabRef.current) void switchSessionForPage(key);
        else pageKeyRef.current = key;
      }
    }, 800);
    return () => clearInterval(timer);
  }, []);

  // 宿主定位：面板优先用拖拽记忆位置（U5，夹进视口），无记忆再按球锚点展开；收起 → launcher 位置。
  // B：位置按有效宽度（effW）计算，视口收拢/恢复随依赖项联动
  useEffect(() => {
    if (visible) {
      const p = panelPosRef.current
        ? clampPanelPos(panelPosRef.current, effWRef.current)
        : anchorForPanel(ballPosRef.current, effWRef.current);
      setHostPos(p.x, p.y);
    } else {
      setHostPos(ballPosRef.current.x, ballPosRef.current.y);
    }
  }, [visible, ballPos, panelPos, effW]);

  // 视口变化（调窗口/缩放/开合 DevTools）：把记忆位置夹回视口、宽度收拢进视口——展开中即时回到可见区，
  // 也不给下次展开留下屏外记忆（否则"上次位置"在改变窗口后彻底找不到）
  useEffect(() => {
    const onResize = () => {
      // B：更新视口宽（有效宽度 = clamp(偏好宽度, MIN, 视口-16) 随渲染收拢，窗口变宽自动恢复
      // 偏好宽度）；面板位置按新有效宽度重新夹紧。与球位同原则：只纠正显示，不落盘——
      // panelW 偏好、ps.ui.panelWidth、镜像 w 都不被窄窗口的夹紧值污染
      if (window.innerWidth !== viewportWRef.current) setViewportW(window.innerWidth);
      const w = panelDisplayWidth(panelWRef.current, window.innerWidth);
      if (panelPosRef.current) {
        const p = clampPanelPos(panelPosRef.current, w);
        if (p.x !== panelPosRef.current.x || p.y !== panelPosRef.current.y) {
          panelPosRef.current = p;
          setPanelPosState(p);
        }
      }
      // 从锚点重算显示坐标再夹紧：锚点（距边距离）不变 → 球贴边不动，滚动条出现/消失、
      // 窗口尺寸变化只纠正显示，不落盘（记忆真源仍是锚点，不给下次留下漂移过的值）；
      // 锚点未就位（挂载极早期）退回夹紧当前显示值
      const a = ballAnchorRef.current;
      const b = clampBall(a ? fromBallAnchor(a) : ballPosRef.current);
      if (b.x !== ballPosRef.current.x || b.y !== ballPosRef.current.y) {
        ballPosRef.current = b;
        setBallPosState(b);
      }
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  /** 左缘调宽以按下时的实际右缘为定点。窄窗口从显示宽度起算，不从偏好宽度起算。 */
  function onResizePointerDown(e: preact.JSX.TargetedEvent<HTMLElement, PointerEvent>) {
    if (window.innerWidth - 16 <= PANEL_MIN_W) return;
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    const rect = panelRef.current?.getBoundingClientRect();
    if (!rect) return;
    const el = e.currentTarget;
    const startX = e.clientX;
    const anchored = !panelPosRef.current;
    let moved = false;
    posBusyRef.current = true;
    try {
      el.setPointerCapture(e.pointerId);
    } catch { /* ignore */ }
    const onMove = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      if (!moved && Math.abs(dx) < 3) return;
      if (window.innerWidth - 16 <= PANEL_MIN_W) return;
      const right = Math.min(Math.round(rect.right), window.innerWidth - 8);
      const w = clamp(Math.round(rect.width - dx), PANEL_MIN_W, right - 8);
      if (!moved && w === Math.round(rect.width)) return;
      moved = true;
      const p = clampPanelPos({ x: right - w, y: Math.round(rect.top) }, w);
      // 右侧球通常仍能自然对齐；左侧球或受视口夹紧时，记住新的面板位置。
      const anchor = anchored ? anchorForPanel(ballPosRef.current, w) : null;
      panelPosRef.current = anchor && Math.round(anchor.x) === p.x && Math.round(anchor.y) === p.y ? null : p;
      setPanelPosState(panelPosRef.current);
      panelWRef.current = w;
      setPanelW(w);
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
        // 宽度与位置一起保存，避免存储回读、重开及刷新时套用旧的左缘。
        const panel = panelPosRef.current ?? undefined;
        const w = panelWRef.current;
        void setUiState({ panelWidth: w, ...(panel ? { panelPos: panel } : {}) });
        updateUiMirror({ w, panel });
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
        ta.dataset.psCopyHelper = '1'; // 标记书童自己的兜底控件（选区跟踪据此排除）
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        suppressSelectionTracking(); // 兜底的程序选区是书童自己的动作，不得被记成网页框选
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

  // 跨标签页/其他上下文的同步（R5：记录级键 ps.s.<id> 与索引 ps.sessions 都监听）。
  // 路 C 后流式期间不再从会话记录合并 videoFeedback（快照在 ps.fb.<id>，由上面的
  // 材料键监听单独刷新），ps.s.<id> 的其余变化维持原语义：非流式刷列表。
  useEffect(() => {
    return onStorageChanged((key, newValue) => {
      if (key === KEYS.sessions || key.startsWith('ps.s.')) {
        if (!streamingRef.current) void refreshSessions(false);
      }
      // 全局 active 变化：perTab 开 → 只刷列表、保持本页会话（A 标签页切会话不牵连 B 标签页）；
      // perTab 关 → 跟全局（现状，含本页自己写 activeSessionId 后的回读）
      if (key === KEYS.activeSessionId && !streamingRef.current) refreshSessions(!perTabRef.current);
      if (key === KEYS.quickCommands) getQuickCommands().then(setCustoms);
      // 任务索引/任意任务记录变化（入队、状态推进、草稿落盘）→ 刷新任务列表
      if (key === KEYS.tasks || key.startsWith('ps.t.')) void refreshTasks();
      // 卡片已读表（本页 IO 读到卡片写入回显 / 其他标签页读到卡片）：跨上下文同步
      // 「未读转写卡片」提醒；键被删（升级清理/测试清场）按空表处理
      if (key === KEYS.taskCardSeen) setTaskCardSeen((newValue as TaskCardSeenRecord | undefined) ?? {});
      // 设置页保存后热更新浮窗内快捷键与会话绑定模式（不必刷新页面）
      if (key === KEYS.settings)
        getLocalUiSettings()
          .then((s) => {
            setShortcuts(runtimeShortcuts(s.panelShortcuts));
            setPageQuoteEnabled(s.pageQuoteButton !== false);
            perTabRef.current = s.sessionPerTab;
            setPerTab(s.sessionPerTab);
          })
          .catch(() => undefined);
      // 其他标签页拖拽出的布局记忆（球位/面板位）：同步到本页；自身拖拽进行中除外
      if (key === KEYS.ui && !posBusyRef.current) {
        void getUiState()
          .then((ui) => {
            if (ui.ballPos) {
              // 其他标签页拖出的球位记忆（锚点格式；旧 {x,y} 归一兼容）→ 同步锚点真源，
              // 显示坐标由锚点还原后夹紧（行为与旧实现等价，数据源由坐标变锚点）；
              // 同时回写本页镜像 ballA——镜像球位是全局记忆的本地即时缓存而非独立记忆源，
              // 不回写则本页刷新会读到自己拖动前的旧值而"回跳"到旧位置
              const a = ballAnchorFromStored(ui.ballPos);
              if (a) {
                ballAnchorRef.current = a;
                updateUiMirror({ ballA: a }); // 缓存跟随全局：刷新快速路径读到的永远是全局最新
                const b = clampBall(fromBallAnchor(a));
                if (b.x !== ballPosRef.current.x || b.y !== ballPosRef.current.y) {
                  ballPosRef.current = b;
                  setBallPosState(b);
                }
              }
            }
            if (ui.panelPos) {
              const p = clampPanelPos(ui.panelPos, effWRef.current);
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

  // 快捷键 / popup 消息；Phase2 起兼答 SW 的 page.recapture（refresh_page 工具要现场快照）；
  // WP4 起兼答 page.inspect（inspect_page 工具要页面结构化数据）
  useEffect(() => {
    const listener = (
      msg: unknown,
      _sender: unknown,
      sendResponse: (response?: unknown) => void,
    ) => {
      const m = msg as { type?: string; taskId?: string; target?: string; source?: string };
      if (m?.type === 'visual.annotate') {
        beginCapture.current();
        sendResponse({ ok: true });
        return false;
      }
      if (m?.type === 'ui.toggle') {
        if (m.source === 'action' && !visibleRef.current && Date.now() - lastBlurCollapseAtRef.current < 300) {
          lastBlurCollapseAtRef.current = 0;
          return false;
        }
        toggle();
      }
      if (m?.type === 'queue.pageProbe') {
        // R1/R2 提交页在岗询问（后台 gate 判定用）：同步报告本文档当前 pageKey——
        // 不经定时器（后台标签页的定时器节流不影响同步应答）；后台侧 2s 超时兜底
        sendResponse({ ok: true, pageKey: pageKey() });
        return false;
      }
      if (m?.type === 'ui.collapse') collapsePanelRef.current(true);
      if (m?.type === 'ui.show') show();
      if (m?.type === 'ui.modelProfilesChanged' && visibleRef.current) void refreshModelInfo();
      if (m?.type === 'task.locate' || m?.type === 'ui.openReview') void locateTaskCard(m.taskId);
      if (m?.type === 'page.recapture') {
        // refresh_page：现场重抓当前页快照（captureStamp 同步执行、自带 STAMP_TEXT_LIMIT
        // 截断；主动重读页面时不获取输入框内尚未发送的引用）；提取失败
        // （mode failed/空正文）→ ok:false。return true 走异步 sendResponse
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
      if (m?.type === 'page.inspect') {
        // inspect_page：按 target 读播放清单/互动数据（提取失败 → ok:false，SW 侧如实回执）
        setTimeout(() => {
          try {
            if (m.target === 'playlist') {
              const items = inspectPlaylist();
              sendResponse(items.length > 0 ? { ok: true, target: 'playlist', items } : { ok: false });
            } else if (m.target === 'stats') {
              const stats = inspectVideoStats();
              sendResponse(stats ? { ok: true, target: 'stats', stats } : { ok: false });
            } else {
              sendResponse({ ok: false });
            }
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

  // ---- 1h H1/H2 支撑：程序滚动豁免、已读到底部判定与钉底状态同步 ----

  /** 判断消息区是否已滚动到底部（内容不满一屏自然满足；容器未挂载时视为未在底部） */
  function isAtMessagesBottom(el: HTMLElement | null = scrollRef.current): boolean {
    return isAtBottom(el);
  }

  /** D6：置位未读红点（ref + state + 镜像三写） */
  function markUnread(): void {
    rememberAnswerRead(true);
    unreadRef.current = true;
    setUnread(true);
    syncPinnedState();
  }

  /** D6：清除未读红点（ref + state + 镜像三写；仅在当前存在未读时写镜像，避免每次滚动无谓写存储） */
  function clearUnread(): void {
    rememberAnswerRead(false);
    unreadRef.current = false;
    setUnread(false);
    syncPinnedState();
  }

  function rememberAnswerRead(nextUnread: boolean): void {
    const current = currentAnswerRef.current;
    if (!current.sid) return;
    const previous = answerReadsRef.current.find((entry) => entry.sid === current.sid);
    if (previous?.signature === current.signature && previous.unread === nextUnread && readUiMirror()?.unread === nextUnread) return;
    answerReadsRef.current = [
      ...answerReadsRef.current.filter((entry) => entry.sid !== current.sid),
      { ...current, unread: nextUnread },
    ].slice(-64);
    updateUiMirror({ unread: nextUnread, answerReads: answerReadsRef.current });
  }

  /** D6：仅当面板展开、位于主对话视图且消息区已滚到底部（含不满一屏）时清除未读红点 */
  function clearUnreadIfRead(): void {
    if (answerStateSidRef.current !== currentAnswerRef.current.sid) return;
    if (!canClearUnread({ visible: visibleRef.current, layerOpen: layerStateRef.current !== null, atBottom: isAtMessagesBottom(scrollRef.current) })) return;
    clearUnread();
  }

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
    const btn = unreadRef.current && !!el && !pinnedRef.current && el.scrollHeight - el.scrollTop - el.clientHeight > 48;
    setBottomBtn((prev) => (prev === btn ? prev : btn));
  }

  /** 钉底双写：ref 为主（effect/事件即时生效），state 为渲染镜像 */
  function setPinnedBoth(v: boolean): void {
    pinnedRef.current = v;
    syncPinnedState();
  }

  /** H2：回底悬浮钮点击——滚到底 + 恢复钉底跟随 + 按钮消失 + 若在主对话底部则清未读 */
  function onScrollBottomClick(): void {
    const el = scrollRef.current;
    if (!el) return;
    pinnedRef.current = true;
    programmaticScrollTo(el, el.scrollHeight);
    syncPinnedState();
    clearUnreadIfRead();
  }

  // H1 stick-to-bottom（主流跟随方案）：钉底跟随状态只由用户真实滚动行为改变——滚轮/
  // 触摸回看上方、非程序触发的 scroll 上滚（或滚回底部附近）；内容增长永不改变它。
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
      clearUnreadIfRead();
      return;
    }
    if (pinnedRef.current) {
      // 钉底：内容每一帧无条件贴底（不再量 away——量距判定正是大帧误停跟的根因）
      programmaticScrollTo(el, el.scrollHeight);
    } else {
      // 未钉底：不拉动；但增量可能使内容变得可滚 → 刷新回底钮可见性
      syncPinnedState();
    }
  }, [active?.messages.length, streamText, streamActivity, tasks, streaming]);

  // U5b：阅读位置恢复——面板展开（收起重开 / 刷新后加载完会话）时回到上次读到的地方；
  // 无记录但有历史消息 → 默认定位到底部（最新回复）。须在 H1 跟随 effect 之后声明，
  // 恢复值优先。H3：memo.bottom 语义 = 记录时是否钉底（true → 贴底并恢复钉底；false →
  // 恢复像素位置并解除钉底——「收起前在底部→重开贴底；中部→恢复中部」行为不变）
  useEffect(() => {
    if (!visible) return;
    if (pendingLocateKeyRef.current) return; // 正待定位某张笔记卡片，由定位 effect 接管滚动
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

  /** 在消息容器内执行程序滚动至指定子元素（豁免 H1 用户滚动判定） */
  function scrollMessageChildIntoView(target: HTMLElement | null, block: ScrollLogicalPosition = 'nearest'): void {
    const el = scrollRef.current;
    if (!el || !target) return;
    programmaticRef.current = true;
    target.scrollIntoView({ block });
    requestAnimationFrame(() => {
      programmaticRef.current = false;
      lastScrollTopRef.current = el.scrollTop;
      pinnedRef.current = isAtMessagesBottom(el);
      syncPinnedState();
      clearUnreadIfRead();
    });
  }

  // 定位并高亮目标笔记卡片（任务卡点击 / task.locate 消息共用）
  useEffect(() => {
    const key = pendingLocateKeyRef.current;
    if (!key || !visible || layer !== null) return;
    const el = scrollRef.current;
    if (!el) return;
    const safeKey = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(key) : key.replace(/"/g, '\\"');
    const card = el.querySelector<HTMLElement>(`[data-note-key="${safeKey}"]`);
    if (!card) return;
    pendingLocateKeyRef.current = null;
    scrollMessageChildIntoView(card, 'center');
    setHighlightedNoteKey(key);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => {
      setHighlightedNoteKey((cur) => (cur === key ? null : cur));
      highlightTimerRef.current = null;
    }, 2200);
  }, [visible, active?.id, active?.messages.length, layer, locateTick]);

  // 卸载时清理高亮定时器
  useEffect(() => () => {
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
  }, []);

  /** 当前会话中待观察的未读转写卡片（R2 的观察目标，通常 0-2 个）：ready 且尚未读到的任务，
   *  在当前会话里有对应笔记卡片。只观察当前会话——其它会话的未读卡片继续提醒（R4），等各自
   *  会话被打开、卡片进入视野时再逐张清除。seen 未读回（null）时不观察（R8 首帧防误报） */
  const watchCards = useMemo(() => {
    if (!taskCardSeen) return [];
    const messages = active?.messages ?? [];
    const out: { taskId: string; noteKey: string }[] = [];
    for (const t of tasks) {
      if (!isTaskCardUnread(t, taskCardSeen)) continue;
      const hit = pickTaskNoteMessage(messages, t.id);
      if (hit) out.push({ taskId: t.id, noteKey: noteKeyOf(hit.msg, hit.index) });
    }
    return out;
  }, [taskCardSeen, tasks, active?.id, active?.messages]);

  // 「读到」检测（R2/R3/R9）：IntersectionObserver（root=阅读区滚动容器）观察 watchCards
  // 对应的卡片元素，露出高度达标即落盘已读（markTaskCardSeen → storage.onChanged →
  // taskCardSeen 刷新 → 提醒计数回落并停止观察）。三条件必须同时成立：浮窗展开可见 +
  // 主对话视图（无覆盖层）+ 卡片在阅读区内露出 ≥ min(卡高/2, 阅读区高/2)（isNoteCardReadEnough）。
  // root 与卡片同处浮窗 Shadow DOM 一棵树，intersectionRect 已被滚动容器裁剪，Shadow DOM
  // 不影响 IO 判定（root 为目标祖先即可）。程序定位（locateTaskCard 把卡片滚进阅读区）与
  // 手动滚动走同一回调（R9）。本 effect 声明在 U5b 阅读位置恢复与定位滚动 effect 之后：
  // 先恢复/滚动、后挂观察器，IO 首次观察拿到的即落定后的几何，不把恢复前的位置误判成读到。
  // 卡片落盘后 watchCards 缩短 → 观察器重挂，已读任务自动停止观察，不泄漏
  useEffect(() => {
    if (!visible || layer !== null || !sessionsReady) return;
    const root = scrollRef.current;
    if (!root || watchCards.length === 0) return;
    const io = new IntersectionObserver(
      (entries) => {
        // R2 前两条件的兜底：effect 随 visible/layer 重挂已覆盖常规路径，这里防御同一帧内
        // 可见性/覆盖层刚变化而重挂尚未执行的异步回调边帧
        if (!visibleRef.current || layerStateRef.current !== null) return;
        const hitIds: string[] = [];
        for (const entry of entries) {
          if (!entry.isIntersecting) continue;
          const taskId = (entry.target as HTMLElement).dataset.noteTaskId;
          if (!taskId) continue;
          const readerH = entry.rootBounds?.height ?? root.clientHeight;
          if (isNoteCardReadEnough(entry.intersectionRect.height, entry.boundingClientRect.height, readerH)) {
            hitIds.push(taskId);
          }
        }
        // 同一批达标卡片顺序逐个 await 标记：存储层已有同上下文串行队列兜底并发，这里
        // 顺序执行只为批内有序、便于阅读。单个标记失败不跳过同批其余卡片，整段也不会
        // 产生未处理的 Promise 拒绝
        if (hitIds.length > 0) {
          void (async () => {
            for (const id of hitIds) {
              try {
                await markTaskCardSeen(id);
              } catch {
                // 单个标记失败（存储异常等）：放弃该张，其余照常；卡片仍在视野内，
                // 后续观察周期会再次触发标记
              }
            }
          })();
        }
      },
      { root, threshold: READ_TICK_STEPS },
    );
    for (const w of watchCards) {
      const safeKey = typeof CSS !== 'undefined' && typeof CSS.escape === 'function' ? CSS.escape(w.noteKey) : w.noteKey.replace(/"/g, '\\"');
      const el = root.querySelector<HTMLElement>(`[data-note-key="${safeKey}"]`);
      if (el && el.dataset.noteTaskId === w.taskId) io.observe(el);
    }
    return () => io.disconnect();
  }, [visible, layer, sessionsReady, watchCards]);

  // ---- 输入框高度自适应：随内容行数增减，上限夹紧（手动拖拽调高已移除） ----

  /** 按内容实测高度同步输入框。上限 = max(80, min(280, workspace*0.45, workspace-extra-180))：
   *  280 硬顶约 11 行；消息区保底 180px；极矮窗口保 3 行（80px）以免自适应失效。
   *  extra = 输入区容器去掉文本框本体的高度（内边距/工具行/弹出表单），随弹层开合变化。
   *  贴底时保持贴底；用户上滚阅读时高度变化不拉动阅读位置。 */
  function syncComposerHeight(): void {
    const panel = panelRef.current;
    const inputEl = inputRef.current;
    const wrap = composerWrapRef.current;
    const workspace = workspaceOf();
    if (!panel || !inputEl || !wrap || !workspace) return;
    const extra = wrap.getBoundingClientRect().height - inputEl.getBoundingClientRect().height;
    const maximum = Math.max(
      80,
      Math.min(280, Math.floor(workspace.clientHeight * 0.45), Math.floor(workspace.clientHeight - extra - 180)),
    );
    const el = scrollRef.current;
    const atBottom = el ? el.scrollHeight - el.scrollTop - el.clientHeight < 30 : true;
    // 实测内容高：先压到 0 再读 scrollHeight（同步读改，同一任务内完成，不产生中间帧）
    inputEl.style.height = '0px';
    const needed = inputEl.scrollHeight;
    inputEl.style.height = `${Math.round(Math.min(maximum, Math.max(32, needed)))}px`;
    if (atBottom && el) {
      const previous = el.style.scrollBehavior;
      el.style.scrollBehavior = 'auto';
      el.scrollTop = el.scrollHeight;
      el.style.scrollBehavior = previous;
    }
  }

  // 内容变化（输入/粘贴/删除/失败回填/发送清空）与弹层开合（＋弹出层/自定义指令表单/引用清单
  // 改变 extra→上限；引用编辑态进入/退出时主输入框卸载/重挂载）立即重测；
  // 待发送条出现/条数变化/列表展开收起同样改变 extra → 随队列状态重算（矮窗口不溢出）；
  // 面板尺寸变化（拖宽/调窗口/浏览器缩放）经 ResizeObserver 重算夹紧
  useEffect(() => {
    if (!visible) return;
    syncComposerHeight();
  }, [visible, input, quoteDrafts, images, visualError, processing, plusOpen, cmdForm, quoteEditor, queue, queueListOpen]);
  // 队列清空后自动回折叠（与新条目再次入队时默认收起同口径）
  useEffect(() => {
    if (!queue?.items.length) setQueueListOpen(false);
  }, [queue?.items.length]);

  useEffect(() => {
    if (!visible) return;
    const panel = panelRef.current;
    if (!panel) return;
    const ro = new ResizeObserver(() => syncComposerHeight());
    ro.observe(panel);
    return () => ro.disconnect();
  }, [visible]);

  // D6：仅当面板展开、位于主对话视图且消息区已滚到底部（含不满一屏）时清除未读红点。
  // 声明在 U5b 滚动恢复与 syncComposerHeight 之后，确保基于恢复并布局完成后的真实位置判定；
  // 挂载首次会话加载完成（sessionsReady）前不清除，避免把尚待恢复到上方历史位置的未读误清。
  useEffect(() => {
    if (!visible || layer !== null || !sessionsReady) return;
    if (pendingLocateKeyRef.current) return; // 定位卡片后由 scrollMessageChildIntoView 的 rAF 复检
    clearUnreadIfRead();
  }, [visible, layer, active?.id, sessionsReady]);

  // 记录实际新增的助手输出。单纯回看历史只改变滚动位置，不会重新制造未读。
  useEffect(() => {
    const sid = active?.id;
    if (!sessionsReady) return;
    if (!sid) {
      answerStateSidRef.current = '';
      unreadRef.current = false;
      setUnread(false);
      updateUiMirror({ unread: false });
      syncPinnedState();
      return;
    }
    const previous = answerReadsRef.current.find((entry) => entry.sid === sid);
    const firstSession = answerStateSidRef.current === null;
    answerStateSidRef.current = sid;
    const following = visible && layer === null && pinnedRef.current;
    const changed = !!previous && previous.signature !== answerSignature && !!answerSignature;
    const restoredUnread = previous?.unread ?? (firstSession && readUiMirror()?.unread === true);
    const nextUnread = restoredUnread || (changed && !following);
    if (nextUnread) markUnread();
    else clearUnread();
    if (visible && layer === null) clearUnreadIfRead();
  }, [active?.id, answerSignature, sessionsReady, visible, layer]);

  // ---- 按会话自动暂存与恢复（composer 对话输入框 + noteEdit 笔记卡片编辑框） ----

  function cancelComposerDraftTimer(): void {
    if (composerDraftTimerRef.current) {
      clearTimeout(composerDraftTimerRef.current);
      composerDraftTimerRef.current = null;
    }
  }

  function cancelNoteEditDraftTimer(): void {
    if (noteEditDraftTimerRef.current) {
      clearTimeout(noteEditDraftTimerRef.current);
      noteEditDraftTimerRef.current = null;
    }
  }

  /** 将当前会话未落盘的 composer 与 noteEdit 草稿立刻刷入 chrome.storage.local。
   *  仅在有待写入防抖（composer）或存在脏编辑草稿（noteEdit）时写盘，避免误清未加载会话的既有草稿。 */
  function flushCurrentDrafts(): Promise<void> {
    const sid = activeDraftSidRef.current;
    const ops: Promise<void>[] = [];
    if (composerDraftTimerRef.current) {
      clearTimeout(composerDraftTimerRef.current);
      composerDraftTimerRef.current = null;
      ops.push(setComposerDraft(sid, inputRefValue.current, quoteDraftRef.current, imageRef.current));
    }
    if (noteEditDraftTimerRef.current) {
      clearTimeout(noteEditDraftTimerRef.current);
      noteEditDraftTimerRef.current = null;
    }
    const pendingNote = pendingNoteEditRef.current;
    if (pendingNote && pendingNote.dirty) {
      ops.push(
        setNoteEditDraft(pendingNote.sid, {
          ...(pendingNote.mid !== undefined ? { mid: pendingNote.mid } : {}),
          noteKey: pendingNote.noteKey,
          draft: pendingNote.draft,
        }),
      );
    }
    return ops.length > 0 ? Promise.all(ops).then(() => undefined) : Promise.resolve();
  }

  function applyComposerDraft(text: string, quotes: QuoteFollowup[], pictures: VisualRef[] = []): void {
    imageRef.current = pictures;
    setImages(pictures);
    inputRefValue.current = text;
    quoteDraftRef.current = quotes;
    setInput(text);
    setQuoteDrafts(quotes);
  }

  /** 正文和选段同步写入本会话草稿，切换时由 flushCurrentDrafts 刷新。 */
  function onComposerInput(text: string, quotes = quoteDraftRef.current, pictures = imageRef.current): void {
    composerTouchedSeqRef.current += 1;
    applyComposerDraft(text, quotes, pictures);
    const sid = activeDraftSidRef.current;
    cancelComposerDraftTimer();
    composerDraftTimerRef.current = setTimeout(() => {
      composerDraftTimerRef.current = null;
      void setComposerDraft(sid, text, quotes, pictures);
    }, 200);
  }

  function addQuoteFollowup(): void {
    const selection = quoteAction.selection;
    if (!selection) return;
    const quote: QuoteFollowup = {
      id: uid('quote_'),
      text: selection.text,
      question: '',
      ...(selection.sourceMid ? { sourceMid: selection.sourceMid } : {}),
    };
    onComposerInput(inputRefValue.current, [...quoteDraftRef.current, quote]);
    openQuoteEdit(quote.id);
    quoteAction.clearSelection();
  }

  /** 清单 ✎ 编辑：保留「把书童回答里的原文滚入视野」（用户编辑时能看到原文），去掉浮层锚点计算。 */
  function editQuoteFollowup(quote: QuoteFollowup): void {
    const panel = panelRef.current;
    if (!panel) return;
    const sources = panel.querySelectorAll<HTMLElement>('[data-quote-source]');
    const source = quote.sourceMid ? Array.from(sources).find((item) => item.dataset.sourceMid === quote.sourceMid) : undefined;
    if (!source) {
      openQuoteEdit(quote.id);
      return;
    }
    const messages = scrollRef.current;
    const range = findQuoteRange(source, quote.text);
    if (range && messages) {
      const msgBounds = messages.getBoundingClientRect();
      const rawRect = range.getBoundingClientRect();
      if (rawRect.top < msgBounds.top || rawRect.bottom > msgBounds.bottom) {
        const delta = rawRect.top - msgBounds.top - (msgBounds.height - rawRect.height) / 2;
        programmaticRef.current = true;
        messages.scrollTop = Math.max(0, messages.scrollTop + delta);
        requestAnimationFrame(() => {
          programmaticRef.current = false;
          lastScrollTopRef.current = messages.scrollTop;
          pinnedRef.current = isAtMessagesBottom(messages);
          syncPinnedState();
          clearUnreadIfRead();
        });
      }
      openQuoteEdit(quote.id);
      return;
    }
    scrollMessageChildIntoView(source, 'nearest');
    openQuoteEdit(quote.id);
  }

  /** 笔记卡片编辑字段变更：脏状态防抖 200ms 暂存；手动改回原样（dirty=false）立即清理 */
  function handleNoteDraftChange(
    sid: string,
    mid: string | undefined,
    noteKey: string,
    dirty: boolean,
    nextDraft: NoteEditDraftData,
  ): void {
    noteEditTouchedSeqRef.current += 1;
    cancelNoteEditDraftTimer();
    if (dirty) {
      const snapshot: NoteEditDraftData = { ...nextDraft };
      pendingNoteEditRef.current = {
        sid,
        ...(mid !== undefined ? { mid } : {}),
        noteKey,
        draft: snapshot,
        dirty: true,
      };
      noteEditDraftTimerRef.current = setTimeout(() => {
        noteEditDraftTimerRef.current = null;
        void setNoteEditDraft(sid, {
          ...(mid !== undefined ? { mid } : {}),
          noteKey,
          draft: snapshot,
        });
      }, 200);
    } else {
      pendingNoteEditRef.current = null;
      setRestoredNoteDraft((cur) => (cur?.noteKey === noteKey ? null : cur));
      void setNoteEditDraft(sid, null);
    }
  }

  /** 保存成功或取消编辑时：立即取消防抖、清空内存与存储中的 noteEdit 草稿 */
  function handleNoteDraftClear(sid: string, noteKey?: string): void {
    noteEditTouchedSeqRef.current += 1;
    cancelNoteEditDraftTimer();
    if (!noteKey || pendingNoteEditRef.current?.noteKey === noteKey) {
      pendingNoteEditRef.current = null;
    }
    setRestoredNoteDraft((cur) => (!noteKey || cur?.noteKey === noteKey ? null : cur));
    void setNoteEditDraft(sid, null);
  }

  /** 加载目标会话的草稿（composer + noteEdit），并按递增序号防乱序回写。
   *  返回 { restoredNoteEdit } 供 onSwitch 决定是否聚焦聊天输入框（恢复卡片编辑态时不抢焦点）。 */
  async function loadDraftForSession(
    targetSession: Session | null,
    opts?: { resetBeforeLoad?: boolean },
  ): Promise<{ restoredNoteEdit: boolean }> {
    const targetSid = draftSidOf(targetSession);
    const seq = ++draftLoadSeqRef.current;
    activeDraftSidRef.current = targetSid;
    lastLoadedDraftSidRef.current = targetSid;
    cancelComposerDraftTimer();
    cancelNoteEditDraftTimer();

    if (opts?.resetBeforeLoad) {
      setVisualError('');
      applyComposerDraft('', []);
      setQuoteEditor(null);
      quoteAction.clearSelection();
      pendingNoteEditRef.current = null;
      setRestoredNoteDraft(null);
      setEditingNoteKey(null);
    }

    const touchedComposerSeq = composerTouchedSeqRef.current;
    const touchedNoteSeq = noteEditTouchedSeqRef.current;
    let saved = await getSessionDraft(targetSid);
    let inherited = false;
    // 兼容升级前的空白草稿。旧版只保存主输入文字和回答引用，没有网页引用。
    if (!targetSession && !saved && targetSid !== BLANK_DRAFT_SESSION_ID) {
      const legacy = await getSessionDraft(BLANK_DRAFT_SESSION_ID);
      if (legacy && !legacy.images?.length && !legacy.quotes?.some(isPageSelection)) {
        saved = legacy;
        inherited = true;
      }
    }

    if (seq !== draftLoadSeqRef.current) return { restoredNoteEdit: false };
    if (draftSidOf(activeRef.current) !== targetSid) return { restoredNoteEdit: false };

    if (composerTouchedSeqRef.current === touchedComposerSeq) {
      legacyDraftRef.current = inherited ? targetSid : null;
      applyComposerDraft(saved?.composer ?? '', saved?.quotes ?? [], saved?.images);
    }

    if (noteEditTouchedSeqRef.current !== touchedNoteSeq) {
      return { restoredNoteEdit: false };
    }

    const noteEdit = saved?.noteEdit;
    if (noteEdit && targetSession) {
      const msgs = targetSession.messages ?? [];
      let matchedIdx = -1;
      if (noteEdit.mid) {
        matchedIdx = msgs.findIndex((m) => !!m.mid && m.mid === noteEdit.mid && !!m.note);
      }
      if (matchedIdx < 0) {
        matchedIdx = msgs.findIndex((m, idx) => !!m.note && (
          noteKeyOf(m, idx) === noteEdit.noteKey || (!noteEdit.mid && noteEdit.noteKey === `idx-${idx}`)
        ));
      }
      if (matchedIdx >= 0) {
        const matchedMsg = msgs[matchedIdx]!;
        const matchedKey = noteKeyOf(matchedMsg, matchedIdx);
        const restoredDraft: NoteEditDraftData = { ...noteEdit.draft };
        pendingNoteEditRef.current = {
          sid: targetSid,
          ...(matchedMsg.mid !== undefined ? { mid: matchedMsg.mid } : {}),
          noteKey: matchedKey,
          draft: restoredDraft,
          dirty: true,
        };
        setRestoredNoteDraft({ noteKey: matchedKey, draft: restoredDraft });
        setEditingNoteKey(matchedKey);
        return { restoredNoteEdit: true };
      }
      // 对应卡片已不存在（如被截断重生成）→ 清理失效草稿
      void setNoteEditDraft(targetSid, null);
    } else if (noteEdit && !targetSession) {
      void setNoteEditDraft(targetSid, null);
    }

    pendingNoteEditRef.current = null;
    setRestoredNoteDraft(null);
    setEditingNoteKey(null);
    return { restoredNoteEdit: false };
  }

  // 页面卸载/隐藏前同步触发 flush，避免 200ms 防抖窗口内刷新/关闭丢草稿
  useEffect(() => {
    const onPageHide = () => {
      void flushCurrentDrafts();
    };
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        void flushCurrentDrafts();
      }
    };
    window.addEventListener('pagehide', onPageHide);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      document.removeEventListener('visibilitychange', onVisibilityChange);
      cancelComposerDraftTimer();
      cancelNoteEditDraftTimer();
    };
  }, []);

  // 首次会话加载完成或活动会话切换（含空白新鲜态）时自动加载对应会话草稿；
  // 已由 onSwitch / onNewChat / locateTaskCard / send 显式同步过 lastLoadedDraftSidRef 时自动跳过，避免重复读取。
  // 发送在途（sendingRef）期间也让位：submitQuestionInner 建会话会写全局 active 指针，共享会话下
  // 本页随存储事件在发送的 await 窗口内就切到新会话——此刻草稿归属由发送路径全权管理（空白首建
  // 由其迁移改挂，失败则保持原作用域），自动加载若抢先 resetBeforeLoad 会清空输入区、并把
  // activeDraftSidRef 切走令迁移守卫失效（R2 缺陷 1：空白态小窗首问在共享模式下必现）
  useEffect(() => {
    if (!sessionsReady || sendingRef.current) return;
    const targetSid = draftSidOf(activeRef.current);
    if (lastLoadedDraftSidRef.current === targetSid) return;
    void loadDraftForSession(activeRef.current, { resetBeforeLoad: lastLoadedDraftSidRef.current !== null });
  }, [sessionsReady, active?.id]);

  // 活动会话的页面正文记录（R2）：随会话切换加载一次；发送时由 send 增量更新本状态。
  // 只按会话 id 触发，消息追加（同 id setActive）不重复读存储。
  useEffect(() => {
    const sid = active?.id;
    if (!sid) {
      setPageStore({});
      return;
    }
    let cancelled = false;
    void getPageSources(sid)
      .then((map) => {
        if (!cancelled) setPageStore(map);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionsReady, active?.id]);

  // B6：后台概要生成把结果写入页面记录后，界面状态实时刷新——监听当前会话的页面记录键
  // （chrome.storage.onChanged，事件驱动，不轮询）
  useEffect(() => {
    const sid = active?.id;
    if (!sid) return undefined;
    const key = pagesKey(sid);
    return onStorageChanged((changedKey) => {
      if (changedKey !== key) return;
      void getPageSources(sid)
        .then((map) => setPageStore(map))
        .catch(() => undefined);
    });
  }, [sessionsReady, active?.id]);

  // 活动会话的原材料（路C）：随会话切换装载一次；后台工具写 ps.sub./ps.fb.（保存弹幕
  // 读取进度、引入字幕等）时经 storage 事件重新装载，界面与存储保持一致。
  // 写入状态一律带 sid；读失败时保留旧值无害——旧值带旧 sid，不会被当成当前会话的数据渲染
  useEffect(() => {
    const sid = active?.id;
    if (!sid) {
      setMaterials({ sid: '', data: {} });
      return;
    }
    let cancelled = false;
    void getSessionMaterials(sid)
      .then((m) => {
        if (!cancelled) setMaterials({ sid, data: m });
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionsReady, active?.id]);

  useEffect(() => {
    const sid = active?.id;
    if (!sid) return undefined;
    const keys = new Set([subtitleKey(sid), feedbackKey(sid)]);
    return onStorageChanged((changedKey) => {
      if (!keys.has(changedKey)) return;
      void getSessionMaterials(sid)
        .then((m) => {
          // 只写入仍属于当前活动会话的结果：快速切换会话时，旧会话迟到的装载不得覆盖新会话
          if (activeRef.current?.id === sid) setMaterials({ sid, data: m });
        })
        .catch(() => undefined);
    });
  }, [sessionsReady, active?.id]);

  // 活动会话的待发送队列状态（R2）：随会话切换装载一次（active 为空 → null，切换后不显示
  // 上一会话的队列）；队列键的 storage 变化实时更新（读写都带会话复核，防迟到装载串会话）
  useEffect(() => {
    const sid = active?.id;
    if (!sid) {
      setQueue(null);
      return undefined;
    }
    let cancelled = false;
    const key = queueKey(sid);
    void chrome.storage.local.get(key)
      .then((raw) => {
        if (cancelled) return;
        const state = readQueueState(raw[key]);
        setQueue(state);
        // 取消刷新暂停后的初始接续（R2）：文档挂载/会话切换后首次读到非空队列 → 触发一轮
        // 自动接续。刷新／浏览器重启恢复／扩展重载后的新文档没有存储变化，这里是其自动
        // 继续的入口；队列为空（绝大多数新文档）不调度，避免空跑
        if (state.items.length > 0 || state.inflight) schedulePump();
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [sessionsReady, active?.id]);

  // 队列接续触发时机③（R3）：当前活动会话的队列键或会话记录键在存储里变化 → 防抖后尝试
  // 自动接续（覆盖：刷新前/别的标签页里后台接管的那次生成结束后接着执行；含本页收尾链路的
  // 存储写入）。pumpQueue 自带前置门与单飞，这里只负责"notify"
  useEffect(() => {
    const sid = active?.id;
    if (!sid) return undefined;
    const qKey = queueKey(sid);
    const sKey = sessionKey(sid);
    return onStorageChanged((changedKey) => {
      if (changedKey !== qKey && changedKey !== sKey) return;
      if (changedKey === qKey && activeRef.current?.id === sid) {
        void chrome.storage.local.get(qKey)
          .then((raw) => {
            if (activeRef.current?.id === sid) setQueue(readQueueState(raw[qKey]));
          })
          .catch(() => undefined);
      }
      schedulePump();
    });
  }, [sessionsReady, active?.id]);

  // 「取消单纯刷新导致的暂停」（2026-12-24 用户决定）：启动时的 refresh 暂停登记已删除。
  // 刷新／浏览器重启恢复／扩展重载后的新文档从这里接上：装载到非空队列（有待发送项或
  // inflight）→ schedulePump() 走现有自动接续（gate 的 dispatch 判定按 R4 ①②③④在
  // pumpQueue 内完成，无需导航类型与提交页身份的启动判定）

  async function refreshSessions(followActive: boolean) {
    const list = await listSessions();
    setSessions(list);
    if (followActive) {
      if (perTabRef.current) {
        // 会话按页面绑定：当前会话只认本页（当前 URL）在镜像里的绑定 sid（挂载恢复/删除后解析都走这里）——
        // 绑定的会话已被删/被清理则清掉该页绑定、留空白新鲜态，绝不跟全局 active（另一标签页切会话不牵连本页）
        const key = pageKey();
        const sid = sidForPage(readUiMirror(), key);
        const found = sid ? list.find((s) => s.id === sid) ?? null : null;
        if (sid && !found) bindSidToPage(key, undefined);
        activeRef.current = found;
        setActive(found);
      } else {
        const aid = await getActiveSessionId();
        const found = list.find((s) => s.id === aid) ?? list[0] ?? null;
        activeRef.current = found;
        setActive(found);
      }
    } else {
      const cur = activeRef.current;
      if (cur) {
        const next = list.find((s) => s.id === cur.id) ?? null;
        activeRef.current = next;
        setActive(next);
      }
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

  /** 任务队列快照（tasks layer 数据源）；顺带维护对话流失败提醒卡片可见集。
   *  reseed=true（面板重新展开）时无视上一帧快照，仅重播出生会话===当前会话的 failed 卡片
   *  （review/done 已有聊天流内嵌 NoteCard，不再重复插入 TaskCard）。 */
  async function refreshTasks(reseed = false) {
    const [map, order] = await Promise.all([getTasks(), getTaskIndex()]);
    const list = order.map((id) => map[id]).filter((t): t is Task => !!t);
    setTasks(list);
    // R4：聊天流 visibleCards 仅承载任务失败提醒（failed）。B 站转写完成转 review 后已向会话落入
    // 内嵌 NoteCard，不再向聊天流插入「笔记卡片已就绪」TaskCard；任务列表层（layer==='tasks'）仍
    // 完整展示 review/done 卡片并支持定位高亮。已在集内的失败卡转 cancelled（用户放弃）时当前会话定格；
    // 重试后重新进入运行态或转 review/done、以及记录被删除时移出可见集。
    const prev = prevStatusRef.current;
    prevStatusRef.current = new Map(list.map((t) => [t.id, t.status]));
    const sid = activeRef.current?.id ?? null;
    const msgCount = activeRef.current?.messages.length ?? 0;
    const newlyVisible = list.filter(
      (t) =>
        t.status === 'failed' &&
        (reseed || !prev.has(t.id) || prev.get(t.id) !== 'failed'),
    );
    // D2/D3：出生会话与锚点登记。优先级：内存登记 > 任务记录持久化 cardBirthSessionId >
    // 实时出生（本帧刚转入/新落记录，卡片就出生在当前会话眼前）> 入队会话 sessionId。
    // 无任何出生信息的遗留任务（birth=null）不进任何对话流（只走更多菜单状态点）——
    // 修复"重载后旧卡片被收养进新对话并贴底"的窜卡复发（登记原本只在内存，一重载就丢）。
    // 空白新鲜态（sid=null，会话懒建）没有对话时间线，不承载任何任务卡片（孤儿 null 不得与空白会话 null 相等配对）。
    const admitted: Task[] = [];
    const mountFrame = prev.size === 0; // 首帧快照无从谈"实时出生"：历史失败任务不收养进当前会话
    for (const t of newlyVisible) {
      const mem = cardBirthRef.current.get(t.id);
      const birth =
        mem !== undefined
          ? mem
          : t.cardBirthSessionId !== undefined
            ? t.cardBirthSessionId
            : t.sessionId ?? (!reseed && !mountFrame ? sid : null);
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
    const statusById = new Map(list.map((t) => [t.id, t.status]));
    setVisibleCards((s) => {
      let next: Set<string> | null = null;
      const ensure = () => (next ??= new Set(s));
      for (const t of admitted) {
        if (!s.has(t.id)) ensure().add(t.id);
      }
      for (const id of s) {
        const st = statusById.get(id);
        if (!st) {
          ensure().delete(id);
          // 记录已删：出生/锚点登记一并清理
          cardBirthRef.current.delete(id);
          cardAnchorRef.current.delete(id);
        } else if (st !== 'failed' && st !== 'cancelled') {
          // 重试后重新进入运行态或已成功转为 review/done（已有内嵌 NoteCard）：移出聊天流失败提醒集
          ensure().delete(id);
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

  // 展开后尽快聚焦。用户已经在网页按下鼠标时，不再用延迟聚焦打断普通划选或拖图。
  const openFocusFrame = useRef(0);
  function scheduleInputFocus() {
    cancelAnimationFrame(openFocusFrame.current);
    openFocusFrame.current = requestAnimationFrame(() => {
      if (!captureTarget.current) inputRef.current?.focus({ preventScroll: true });
    });
  }
  useEffect(() => {
    const cancel = () => cancelAnimationFrame(openFocusFrame.current);
    document.addEventListener('pointerdown', cancel, true);
    return () => {
      cancel();
      document.removeEventListener('pointerdown', cancel, true);
    };
  }, []);

  function toggle() {
    captureScrollNow(); // U5b：收起前记录阅读位置（展开方向球态无容器，自动 no-op）
    resetTaskCards(); // B2：收起面板 → 任务卡片消失
    setEditingNoteKey(null);
    setMenuOpen(false);
    setLayer(null);
    setVisible((v) => {
      const nv = !v;
      visibleRef.current = nv;
      updateUiMirror({ v: nv ? 1 : 0 });
      setUiState({ floatingVisible: nv });
      if (nv) scheduleInputFocus();
      else setTimeout(() => launcherRef.current?.focus({ preventScroll: true }), 50); // a3：收起后焦点落 launcher
      return nv;
    });
  }
  function show(focusInput = true) {
    setVisible(true);
    updateUiMirror({ v: 1 });
    setUiState({ floatingVisible: true });
    void refreshTasks(true); // R4：重开面板重播就绪提醒卡（收起时已清空可见集）
    if (focusInput) scheduleInputFocus();
  }

  // ---- A3 layer / 菜单管理 ----

  /** 打开 layer（a3.js openLayer：从菜单进入时记录 more 按钮为焦点恢复目标） */
  function openLayer(name: LayerName): void {
    const fromMenu = menuOpen;
    if (menuOpen) setMenuOpen(false);
    layerFocusRef.current = fromMenu
      ? (moreBtnRef.current as HTMLElement | null)
      : ((document.activeElement as HTMLElement) ?? null);
    setLayer(name);
  }

  /** 关闭 layer 回主对话（恢复触发控件焦点；不在浮窗内则回输入框） */
  function closeLayer(restore = true): void {
    setLayer(null);
    setPagefullSrc(null);
    if (restore) {
      const t = layerFocusRef.current;
      if (t && t.isConnected && panelRef.current?.contains(t)) t.focus();
      else inputRef.current?.focus();
    }
  }

  /** 定位任务对应的笔记卡片（任务卡点击与 task.locate 消息共用）：
   *  打开浮窗 → 切换到该任务关联会话 → 按 note.taskId===task.id 精确找到笔记卡片
   *  → 滚动到它并短暂高亮。无 taskId 时兜底打开任务列表层。 */
  async function locateTaskCard(taskId?: string): Promise<void> {
    setMenuOpen(false);
    setModelMenuOpen(false);
    setPlusOpen(false);
    setCmdForm(false);
    if (!taskId) {
      setLayer('tasks');
      show(false);
      void refreshTasks();
      return;
    }
    show(false);
    setLayer(null);
    setPagefullSrc(null);
    await chrome.runtime.sendMessage({ type: 'task.ensureCard', taskId }).catch(() => undefined);
    const [taskRec, list] = await Promise.all([
      getTaskRecord(taskId).catch(() => null),
      listSessions().catch(() => [] as Session[]),
    ]);
    const task = taskRec ?? tasks.find((t) => t.id === taskId) ?? null;
    if (!task) {
      showToast('err', '未找到对应任务记录');
      return;
    }
    setSessions(list);
    // 优先取任务关联会话；若会话里无该任务卡片则全会话反查 note.taskId===task.id 兜底
    let targetSession = task.sessionId ? list.find((s) => s.id === task.sessionId) ?? null : null;
    let hit = targetSession ? pickTaskNoteMessage(targetSession.messages, task.id) : null;
    if (!hit) {
      const fallback = list.find((s) => s.messages.some((m) => m.note?.taskId === task.id)) ?? null;
      if (fallback) {
        targetSession = fallback;
        hit = pickTaskNoteMessage(fallback.messages, task.id);
      }
    }
    if (targetSession) {
      const switched = targetSession.id !== activeRef.current?.id;
      if (switched) {
        await flushCurrentDrafts();
        await stopStreamingAndWait();
        setStreaming(false);
        resetTaskCards();
        setSubPreview(null);
        setEditingMsg(null);
        setEditConfirm(null);
        setEditingNoteKey(null);
        setRestoredNoteDraft(null);
        if (!perTabRef.current) await setActiveSessionId(targetSession.id);
        bindSidToPage(pageKey(), targetSession.id);
      }
      if (hit) {
        pendingLocateKeyRef.current = noteKeyOf(hit.msg, hit.index);
        setLocateTick((n) => n + 1);
      }
      activeRef.current = targetSession;
      setActive({ ...targetSession });
      if (switched) {
        void loadDraftForSession(targetSession, { resetBeforeLoad: true });
      }
      if (!hit) {
        if (RUNNING_STAGES.includes(task.status)) {
          showToast('ok', `「${task.title}」正在处理中，完成后笔记卡片将出现在此会话`);
        } else if (task.status === 'done' && task.notePath) {
          void openNote(task.notePath);
        } else {
          showToast('err', '该任务在会话中暂无笔记卡片');
        }
      }
      return;
    }
    if (task.status === 'done' && task.notePath) {
      void openNote(task.notePath);
      return;
    }
    showToast('err', '未找到该任务关联的会话或笔记卡片');
  }

  /** 用后端返回的最新会话刷新本地 active 与 sessions 列表（note.updateCard 等复用） */
  function applyUpdatedSession(updated: Session): void {
    setSessions((prev) => {
      const exists = prev.some((s) => s.id === updated.id);
      return exists ? prev.map((s) => (s.id === updated.id ? updated : s)) : [updated, ...prev];
    });
    if (activeRef.current?.id === updated.id) {
      activeRef.current = updated;
      setActive({ ...updated });
    }
  }

  /** 笔记卡片存入成功后即时更新本地状态行（同时触发存储刷新与后端对齐） */
  function markNoteSavedLocal(
    sessionId: string,
    mid: string | undefined,
    noteKey: string,
    notePath?: string,
    stalePreserved?: boolean,
  ): void {
    const savedAt = Date.now();
    const patchSession = (s: Session): Session => {
      if (s.id !== sessionId) return s;
      let changed = false;
      const messages = s.messages.map((m, idx) => {
        if (!m.note) return m;
        const matched = mid ? m.mid === mid : noteKeyOf(m, idx) === noteKey;
        if (!matched) return m;
        changed = true;
        return {
          ...m,
          note: {
            ...m.note,
            status: stalePreserved ? ('draft' as const) : ('saved' as const),
            notePath: notePath ?? m.note.notePath,
            savedAt,
          },
        };
      });
      return changed ? { ...s, messages, updatedAt: savedAt } : s;
    };
    setSessions((prev) => prev.map(patchSession));
    if (activeRef.current?.id === sessionId) {
      const next = patchSession(activeRef.current);
      activeRef.current = next;
      setActive({ ...next });
    }
    void refreshSessions(false);
    void refreshTasks();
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


  async function ensureSession(stamp: PageStamp): Promise<Session> {
    if (activeRef.current) return activeRef.current;
    const key = pageKey();
    const s = await createSession(stamp);
    // 钉住规则：懒建首建即绑定本页面（perTab 关时照写，作"本页上次会话"记录，无害）
    bindSidToPage(key, s.id);
    return s;
  }

  // ---- 消息排队引擎：队列辅助（R2/R3/R4，import 锚点见文件头 chat-queue 引入处）----

  /** queue.op 消息封装：断连/无响应一律回 undefined（调用方按「结果未明」处理）。
   *  载荷带本上下文的调度者实例 id（退回修复 3：续启认领按「标签页＋实例」互斥） */
  async function queueOp(payload: Record<string, unknown>): Promise<{ ok?: boolean; result?: QueueOpResult; message?: string } | undefined> {
    try {
      return (await chrome.runtime.sendMessage({ type: 'queue.op', instanceId: INSTANCE_ID, ...payload })) as
        | { ok?: boolean; result?: QueueOpResult; message?: string }
        | undefined;
    } catch {
      return undefined;
    }
  }

  /** 读取指定会话的队列状态（readQueueState 归一化；读失败按空态处理） */
  async function readQueueOf(sid: string): Promise<QueueState> {
    try {
      const raw = (await chrome.storage.local.get(queueKey(sid)))[queueKey(sid)];
      return readQueueState(raw);
    } catch {
      return readQueueState(undefined);
    }
  }

  /** 立即重读当前活动会话的队列状态（写操作回执后同步刷新，不等 storage 事件） */
  async function refreshQueueState(sid: string): Promise<void> {
    if (activeRef.current?.id !== sid) return;
    const q = await readQueueOf(sid);
    if (activeRef.current?.id === sid) setQueue(q);
  }

  /** 触发时机③的防抖入口：存储变化驱动的自动接续。pumpQueue 自带单飞（pumpingRef），
   *  防抖只为合并同一轮落盘引发的多个存储事件 */
  function schedulePump(): void {
    if (pumpDebounceRef.current) clearTimeout(pumpDebounceRef.current);
    pumpDebounceRef.current = setTimeout(() => {
      pumpDebounceRef.current = null;
      void pumpQueue();
    }, 120);
  }

  /** 暂停指定会话的队列（R4）：仅当该会话队列非空（有待发送项或 inflight）才发——
   *  不给从未用过队列的会话制造队列键（后台 pauseOp 对空队列亦拒绝写入，双保险） */
  async function pauseQueue(reason: QueuePauseReason, sessionId?: string): Promise<void> {
    const sid = sessionId ?? activeRef.current?.id;
    if (!sid) return;
    const q = sid === activeRef.current?.id ? queueRef.current : null;
    if (q && q.items.length === 0 && !q.inflight) return;
    const res = await queueOp({ op: 'pause', sessionId: sid, reason });
    if (res?.ok) await refreshQueueState(sid);
  }

  /** 只清一个暂停原因（R4：重试成功后自动恢复用；还有别的原因时仍暂停） */
  async function resumeReasonQueueOp(reason: QueuePauseReason, sessionId?: string): Promise<void> {
    const sid = sessionId ?? activeRef.current?.id;
    if (!sid) return;
    const res = await queueOp({ op: 'resumeReason', sessionId: sid, reason });
    if (res?.ok) await refreshQueueState(sid);
  }

  /** 手动「继续」（R4）：resume 清全部原因 → 立即尝试接续 */
  async function resumeQueueManually(): Promise<void> {
    const sid = activeRef.current?.id;
    if (!sid) return;
    const res = await queueOp({ op: 'resume', sessionId: sid });
    if (!res?.ok) return;
    await refreshQueueState(sid);
    void pumpQueue({ manual: true });
  }

  /** 取消一条待发送项（R4）：返回 ok:false（已出队/不存在）时只刷新状态，不报错弹窗 */
  async function cancelQueuedItem(itemId: string): Promise<void> {
    const sid = activeRef.current?.id;
    if (!sid) return;
    await queueOp({ op: 'cancel', sessionId: sid, itemId }).catch(() => undefined);
    await refreshQueueState(sid);
  }

  /** model 暂停原因的引导 toast：同一轮暂停只弹一次——自动接续会被存储事件反复触发，
   *  不反复弹（面板收起时也不展开面板，纯 toast）；恢复可用后复位 */
  function showModelHintOnce(info: PanelModelInfo | null): void {
    if (modelHintShownRef.current) return;
    modelHintShownRef.current = true;
    showToast('err', info?.blocked ? modelHints[info.blocked] : '无法读取模型配置，请刷新页面后重试。');
  }

  /** 自动接续（R3）：把队列里下一条送进现有流式链路。前置不满足/无需接续时静默返回；
   *  dispatch 结果未明（无响应/失败）→ pause('uncertain')。manual=true 跳过网页比对（用户显式继续）。
   *  判定一律读存储最新状态（不依赖 React 渲染时序——手动「继续」与自动接续是否成立
   *  不该随渲染节拍漂移）；finishAssistantNow 置 queueBusy 的那次判断保持同步（G2）。 */
  async function pumpQueue({ manual = false, pageRecheck = false }: { manual?: boolean; pageRecheck?: boolean } = {}): Promise<void> {
    if (pumpingRef.current) return; // 单飞：后到的直接返回（在途那次负责复位 queueBusy）
    // 流式/发送/收尾在途时直接返回且不复位 queueBusy——可能正有 beginStream 在起，
    // 此刻复位会让悬浮球呼吸闪断（R6）；之后的存储事件仍会再次触发接续
    if (streamingRef.current || sendingRef.current || finishingRef.current) return;
    pumpingRef.current = true;
    try {
      const sid = activeRef.current?.id;
      if (!sid) {
        setQueueBusy(false);
        return;
      }
      const state = await readQueueOf(sid);
      if (state.items.length === 0 && !state.inflight) {
        setQueueBusy(false); // 队列已空：接续结束
        return;
      }
      // paused 非空 → 不自动接续；唯一例外：只差 model 原因且配置已修好 → 清 model 后继续
      let modelChecked = false;
      if (state.paused.length > 0) {
        if (!state.paused.includes('model')) {
          setQueueBusy(false);
          return;
        }
        const info = await refreshModelInfo();
        if (!info || info.blocked) {
          showModelHintOnce(info);
          setQueueBusy(false);
          return; // 仍不可用：保持暂停（引导只弹一次）
        }
        await resumeReasonQueueOp('model');
        modelHintShownRef.current = false;
        modelChecked = true;
      }
      // 自动触发前比对网页：当前网页 ≠ 首项提交时的网页 → pause('page')，不分发
      //（页面快照已冻结，beginStream 经 retryStamp 走 skipLivePage，不会串用当前网页）。
      // Q1 修复（R1）：比对立判先问后台 gate——提交页按标签身份（条目 fromTabId）判定，
      // 不只比网址。调用方是旁观页且提交页在岗 → 'yield' 静默让位（提交页正在生成上一条
      // 时队首本来就在，不能由旁观页替整个会话登记暂停）；提交页自己离页/不在岗/旧数据
      // （R4）/询问未知 → 'legacy' 照旧：先给一个短接续窗口（持有匹配网页的其他标签页可能
      // 正在接续）——窗口过后队列仍未被接走才登记暂停。手动「继续」完全不看网页。
      // pageRecheck（窗口到点的复查）同样先过 gate：否则提交页接走下一条开始生成时，
      // 旁观页上一轮设下的窗口会到点误登记（Q1-a 的实际时序）
      if (!manual && state.items.length > 0 && pageKey() !== state.items[0]?.pageKey) {
        const gate = await queueOp({ op: 'gate', mode: 'dispatch', sessionId: sid, pageKey: pageKey() });
        const g = gate?.result as { verdict?: 'proceed' | 'yield' | 'legacy'; running?: boolean } | undefined;
        const verdict = g?.verdict;
        if (verdict === 'yield') {
          if (pageGraceRef.current) {
            clearTimeout(pageGraceRef.current); // 静默让位：撤掉早先设下的复查窗口
            pageGraceRef.current = null;
          }
          setQueueBusy(false);
          return;
        }
        if (verdict === 'proceed') {
          // gate 读到的状态已变（队首被接走或变成本文档同址条目）：本地 state 过期，
          // 不设窗口也不登记——按最新状态裁决交给下游 dispatch（下个触发点重做）
          setQueueBusy(false);
          return;
        }
        // 'legacy'（提交页自己离页/不在岗/旧数据）与无响应（保守＝改动前行为）
        if (!pageRecheck) {
          if (pageGraceRef.current) clearTimeout(pageGraceRef.current);
          pageGraceRef.current = setTimeout(() => {
            pageGraceRef.current = null;
            void pumpQueue({ pageRecheck: true });
          }, 400);
        } else if (g?.running === true) {
          // 退回修复 4：在途项还在生成时不登记 page 暂停（保持改动前时点——等它结束后，
          // 由收尾落盘的存储事件触发下一轮接续再登记）。此时点「继续」也不会被吞：
          // 暂停还没登记，A 结束后的自动接续是唯一裁判；若在这里登记，用户对 A 生成期间
          // 点的「继续」会被 A 结束后的重新登记抵消（得点两次）
          setQueueBusy(false);
        } else {
          await pauseQueue('page');
          setQueueBusy(false);
        }
        return;
      }
      if (!modelChecked) {
        const info = await refreshModelInfo();
        if (!info || info.blocked) {
          await pauseQueue('model');
          showModelHintOnce(info);
          setQueueBusy(false);
          return;
        }
      }
      const res = await queueOp({ op: 'dispatch', sessionId: sid, resume: manual });
      if (!res?.ok) {
        // 分发请求失败或无响应（结果未明）：uncertain 暂停（dispatch 按 I3 幂等，重试不会重复发送）
        await pauseQueue('uncertain');
        showToast('err', '待发送的问题暂未发出：上一条的执行结果未确认，已暂停');
        setQueueBusy(false);
        await refreshQueueState(sid);
        return;
      }
      const result = res.result;
      await refreshQueueState(sid);
      if (!result || !('mode' in result) || result.mode !== 'started') {
        // 认领宽限内的让位（外部复验 Q3）：结果是 inflight/foreign 且带认领 → 设一个一次性
        // 定时器，宽限期满到点复查。复查就是普通 pumpQueue()：重新读存储、重新过「是否暂停/
        // 网页是否一致/模型是否可用」再走加锁的分发判定；到点按最新状态重新决定要不要再等
        //（每个定时器的时长 ≥ 剩余宽限 + 余量，不会空转）。已在等的定时器不重复设。
        if (result && 'mode' in result && result.mode === 'inflight' && result.running === false && result.foreign === true) {
          const claim = result.state.inflight?.claim;
          const delay = claim ? claimRecheckDelayMs(claim, Date.now()) : null;
          if (delay !== null && !claimRecheckRef.current) {
            claimRecheckRef.current = setTimeout(() => {
              claimRecheckRef.current = null;
              void pumpQueue();
            }, delay);
          }
        }
        setQueueBusy(false); // inflight/paused/empty/busy：不动
        return;
      }
      // beginStream 前复核仍是该会话（期间切走则不开始；inflight 留给续启/接管）
      if (activeRef.current?.id !== sid) return;
      const record = result.item.record;
      if (record) {
        // 与存储层同一规则（B5）：同文本复用旧记录（保留其概要状态）
        setPageStore((prev) => {
          const old = prev[record.key];
          if (old && old.text === record.text) return prev;
          return { ...prev, [record.key]: record };
        });
      }
      dispatchItemRef.current = { sessionId: sid, mid: result.mid, item: result.item, resumed: result.resumed === true };
      await beginStream(sid, result.session, result.mid, result.item.msg.stamp);
      // streaming 已被 beginStream 同步置 true：同一拍卸下「队列接续中」标志（R6 不闪断）
      setQueueBusy(false);
    } finally {
      pumpingRef.current = false;
    }
  }

  /** 统一提交入口（R1，architecture §2.6）：主面板发送/快捷指令与（第三波）快捷提问小窗共用。
   *  忙（回答生成中、已有待发送项或在途）时由后台 queue.op submit 仲裁入队，空闲立即发送。
   *  source='quick'（快捷提问小窗）：不消费主输入框草稿与引用清单（它们不是这次发送的内容）、
   *  不弹 toast、不展开面板；仅空白首建（wasBlank）时把空白态草稿原样转交新会话——读输入区
   *  当前的文字与引用写入新会话草稿键、清空空白草稿键（含 perTab 的 __blank__:<pageKey>）。
   *  发送锁在此统一持有（入口同步置位、finally 清零，覆盖 quick 路径——R12 的
   *  waitSendSettled 与切换在途防护都看 sendingRef）。 */
  async function submitQuestion(input: {
    question: string;
    quotes: QuoteFollowup[];
    source: 'panel' | 'quick';
    /** 仅 panel 路径区分主输入框发送（消费草稿）与快捷指令（不消费草稿）——草稿清理条件与旧 send 逐字段相同 */
    fromComposer?: boolean;
  }): Promise<SubmitResult> {
    if (sendingRef.current) return { mode: 'error', message: '正在发送，请稍候' };
    sendingRef.current = true;
    try {
      return await submitQuestionInner(input);
    } finally {
      sendingRef.current = false;
    }
  }

  /** submitQuestion 的实际执行体（发送锁由 submitQuestion 统一持有） */
  async function submitQuestionInner(input: {
    question: string;
    quotes: QuoteFollowup[];
    source: 'panel' | 'quick';
    fromComposer?: boolean;
  }): Promise<SubmitResult> {
    const pictures = input.fromComposer ? imageRef.current : [];
    const q = input.question.trim() || (pictures.length ? '请分析所附图片。' : '');
    const quotes = input.quotes;
    if (!q && !hasQuoteQuestion(quotes)) return { mode: 'error', message: '请输入要发送的问题' };
    // 页面正在切换：提交可能落错页面，直接拒绝（输入由调用方保留）
    if (perTabRef.current && pageKey() !== pageKeyRef.current) {
      return { mode: 'error', message: '页面正在切换，请稍后再发送' };
    }
    // 保存提交瞬间的画面令牌与草稿版本，等待模型配置时的新输入不能随上一条清空。
    const frameKey = pictures.length ? undefined : captureQuestionFrame();
    const fromDraftSid = activeDraftSidRef.current;
    const draftVersion = composerTouchedSeqRef.current;
    // 模型不可用：给引导（.model-help 照常显示），不清输入。提示取本次刷新的回执
    //（modelInfo 闭包值可能滞后一帧）。toast 仅 panel 路径——quick 的小窗自己显示提示
    const info = await refreshModelInfo();
    if (!info || info.blocked) {
      const hint = info?.blocked ? modelHints[info.blocked] : '无法读取模型配置，请刷新页面后重试。';
      if (input.source === 'panel') showToast('err', hint);
      return { mode: 'blocked', hint };
    }
    if (pictures.length && await unsupportedImages()) {
      setImageBlocked(true);
      return { mode: 'blocked', hint: imageUnsupported };
    }
    const clearDraft = !!input.fromComposer;
    const wasBlank = activeRef.current == null;
    try {
      const { stamp, record } = captureQuestion(quotes);
      const session = await ensureSession(stamp);
      const userMsg: ChatMessage = {
        role: 'user', content: q, ts: Date.now(), stamp,
        ...(pictures.length ? { images: pictures } : {}),
        ...(frameKey ? { frameKey } : {}),
        ...(quotes.length ? { quotes: quotes.map(({ nearby: _nearby, ...quote }) => ({ ...quote, question: quote.question.trim() })) } : {}),
      };
      // 后台仲裁（会话锁内）：忙 → 入队（上限 QUEUE_MAX_ITEMS，超出 full 不写入）；
      // 空闲 → 一次原子写「用户消息＋空占位＋页面记录＋队列置 inflight」并返回 sent。
      // 条目对象只建一次：busy 拒绝时原样带回给 requeue（id/record/pageKey 全程一致）
      const queueItem: QueueItem = {
        id: uid('q_'),
        sessionId: session.id,
        createdAt: Date.now(),
        source: input.source,
        pageKey: pageKey(),
        msg: userMsg,
        ...(record ? { record } : {}),
      };
      const res = (await chrome.runtime.sendMessage({
        type: 'queue.op',
        op: 'submit',
        sessionId: session.id,
        item: queueItem,
      }).catch(() => undefined)) as
        | { ok: true; result: { mode: 'sent'; session: Session; mid: string; record?: PageSourceRecord } | { mode: 'queued'; state: QueueState } | { mode: 'full'; state: QueueState } }
        | { ok: false; message?: string }
        | undefined;
      if (!res?.ok) {
        const message = res?.message ?? '发送失败，请重试';
        if (input.source === 'panel') showToast('err', message);
        return { mode: 'error', message };
      }
      if (res.result.mode === 'full') {
        // 队列已满：不清任何输入（输入与引用保留）
        if (input.source === 'panel') showToast('err', `待发送队列已满（最多 ${QUEUE_MAX_ITEMS} 条），请稍后再发`);
        return { mode: 'full' };
      }
      // sent / queued：问题已落盘 → 草稿收尾。panel 且消费主草稿（clearDraft）时按旧规则清输入
      // （等落盘后再清）；空白首建（panel 与 quick 都可能）把空白态草稿迁移给新会话：panel 发送的
      // 那条已随消息落盘（上面照旧清掉，剩下的原样迁移）；quick 不消费主草稿（主问题与引用都不是
      // 这次发送的内容），原样转交。迁移把 activeDraftSidRef/lastLoadedDraftSidRef 指向新会话，
      // 自动加载草稿 effect 因 lastLoadedDraftSidRef 已同步而跳过，不会把输入区清空（R2 缺陷 1）
      if (activeDraftSidRef.current === fromDraftSid) {
        if (input.source === 'panel' && clearDraft && composerTouchedSeqRef.current === draftVersion) {
          composerTouchedSeqRef.current += 1;
          cancelComposerDraftTimer();
          applyComposerDraft('', []);
          void setComposerDraft(fromDraftSid, '', [], []);
        }
        if (wasBlank) {
          cancelComposerDraftTimer();
          activeDraftSidRef.current = session.id;
          lastLoadedDraftSidRef.current = session.id;
          // 先迁移再清旧键，避免旧键清理触发最后一份图片引用回收。
          await setComposerDraft(session.id, inputRefValue.current, quoteDraftRef.current, imageRef.current);
          if (legacyDraftRef.current === fromDraftSid) {
            legacyDraftRef.current = null;
            void setComposerDraft(BLANK_DRAFT_SESSION_ID, '', [], []);
          }
          void setComposerDraft(fromDraftSid, '', [], []);
        }
      }
      if (res.result.mode === 'queued') {
        await refreshQueueState(session.id);
        return { mode: 'queued' };
      }
      // sent：pageStore 同步（同文本复用旧记录），接现有流式链路
      const recordSent = res.result.record;
      if (recordSent) {
        setPageStore((prev) => {
          const old = prev[recordSent.key];
          if (old && old.text === recordSent.text) return prev;
          return { ...prev, [recordSent.key]: recordSent };
        });
      }
      dispatchItemRef.current = { sessionId: session.id, mid: res.result.mid, item: queueItem };
      await beginStream(res.result.session.id, res.result.session, res.result.mid);
      return { mode: 'sent' };
    } catch (e) {
      const message = e instanceof Error ? e.message : '发送失败，请重试';
      if (input.source === 'panel') showToast('err', message);
      return { mode: 'error', message };
    }
  }

  /** 主面板发送（Enter/发送按钮/快捷指令）：统一走 submitQuestion。回答生成中提交＝入队
   *  （原「streaming 时直接 return」取消）；发送锁在 submitQuestion 内统一持有（覆盖
   *  quick 路径），这里只保留入口的同步防重入判断。 */
  async function send(text: string, fromComposer = false) {
    const q = text.trim();
    // 网页与回答引用均只随主动发送的草稿交付，快捷指令不消费草稿。
    const quotes = fromComposer ? quoteDraftRef.current : [];
    if (fromComposer && importing.current) return;
    if (!q && !hasQuoteQuestion(quotes) && !(fromComposer && imageRef.current.length)) return;
    if (sendingRef.current) return; // 同步防重入（置位/清零在 submitQuestion 内）
    await submitQuestion({ question: text, quotes, source: 'panel', fromComposer });
  }

  async function retryReply(failed: ChatMessage) {
    const s = activeRef.current;
    if (!s || !failed.mid || streaming || sendingRef.current || editingMsg) return;
    sendingRef.current = true;
    // 「重试中…」与消息绑定（sid+mid），同步置位不等待网络；finally 必清，不产生人为等待
    setRetryingMsg({ sid: s.id, mid: failed.mid });
    try {
      if (!await modelReady()) return;
      const result = await retryFailedReply(s.id, failed.mid);
      if (!result) {
        showToast('err', '会话已变化，请检查最新消息。');
        await refreshSessions(false);
        return;
      }
      // R4：标记本轮为重试——成功收尾（无 error、非 stopped）时自动恢复队列
      //（resumeReason('failed')；被重试的失败带 modelIssue → 同时 resumeReason('model')）
      retryTurnRef.current = true;
      retryHadModelIssueRef.current = !!failed.modelIssue;
      await beginStream(s.id, result.session, result.mid, result.session.messages.at(-2)?.stamp);
    } catch (error) {
      showToast('err', error instanceof Error ? error.message : '重试失败，请稍后再试。');
    } finally {
      sendingRef.current = false;
      setRetryingMsg(null);
    }
  }

  /** 使用原始页面定位重试，防止切换页面后串用当前视频。 */
  async function beginStream(sessionId: string, updated: Session, mid: string, retryStamp?: PageStamp) {
    recoveryRef.current = {};
    assistantImages.current = [];
    setActive({ ...updated });
    pendingMidRef.current = mid;
    finishedRef.current = false;
    activityRef.current = [];
    setStreamActivity([]);
    accRef.current = '';
    searchRef.current = undefined;
    setSearchStage(null);
    setToolStatus(null);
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
    port.onMessage.addListener((m: { type: string; text?: string; full?: string; note?: NoteCardData; message?: string; partial?: string; incomplete?: 'stopped' | 'truncated' | 'interrupted'; incompleteDetail?: string; stage?: 'search' | 'read'; state?: 'running' | 'done' | 'failed'; name?: string; search?: SearchTrace; images?: VisualRef[]; busy?: boolean }) => {
      if (pendingMidRef.current !== mid || portRef.current !== port || finishedRef.current) return;
      if (m.type === 'error' && m.busy) {
        // R5：后台运行登记拒绝（I1——同会话别的端口正在生成）。不得调用 finishAssistant
        //（不向会话写任何东西）：本地收场（占位与流式状态清掉、断开端口），从存储重读会话，
        // toast 说明。出队新条目/立即发送被拒 → 该条经 queue.op requeue 原样退回队列头部
        //（引擎锁内核对该轮的用户消息与空占位后摘掉），等对方那一轮结束后由自动接续再发——
        // 问题不会因此丢失或卡死；续启在途项被拒 → 不退回（退回修复 1，见下方 async 块）
        finishedRef.current = true;
        abortStream();
        pendingMidRef.current = null;
        accRef.current = '';
        searchRef.current = undefined;
        setStreaming(false);
        setStreamText('');
        setSearchStage(null);
        setToolStatus(null);
        void refreshSessions(false);
        void (async () => {
          // 原样退回：带上 dispatch/submit 交给本轮的原始条目（pageKey/record 不经邮戳反推）。
          // 退回修复 1：本轮是「续启在途项」（dispatch 结果来自 resume-check）时不得退回——
          // 拒绝我们的那个端口正在生成的就是这一条，摘消息/退回会把对方正在生成的轮次拆掉
          //（引擎侧 requeue 对带认领标记的 inflight 亦拒退，双保险）；只本地收场、重读存储
          const reg = dispatchItemRef.current;
          const isResume = !!reg && reg.sessionId === sessionId && reg.mid === mid && reg.resumed === true;
          const requeueItem = !isResume && reg && reg.sessionId === sessionId && reg.mid === mid ? reg.item : undefined;
          if (requeueItem) {
            const res = await queueOp({ op: 'requeue', sessionId, item: requeueItem }).catch(() => undefined);
            if (res?.ok) await refreshQueueState(sessionId);
          } else {
            // 续启被拒（或无条目可退回）：只重读存储，另一个端口正在生成的就是这一条
            await refreshQueueState(sessionId);
          }
        })();
        showToast('err', m.message ?? '同一对话正在生成回答，请等待完成');
        return;
      }
      if (m.type === 'chat.activity') {
        const { index, step } = m as typeof m & { index: number; step: ChatActivity };
        const next = activityRef.current.slice();
        next[index] = step;
        activityRef.current = next;
        setStreamActivity(next);
        return;
      }
      if (m.search) searchRef.current = m.search;
      if (m.images?.length) assistantImages.current = m.images;
      if (m.type === 'tool.status' && (m.name === 'save_note' || m.name === 'convert_video_to_note')) {
        recoveryRef.current.checkTaskBeforeRetry = true;
      }
      if (m.type === 'error') {
        const issue = m as Pick<ChatMessage, 'modelIssue' | 'checkTaskBeforeRetry'>;
        if (issue.modelIssue) recoveryRef.current.modelIssue = issue.modelIssue;
        if (issue.checkTaskBeforeRetry) recoveryRef.current.checkTaskBeforeRetry = true;
      }
      if (m.type === 'delta' && m.text) {
        acc += m.text;
        accRef.current = acc;
        setStreamText(acc);
      } else if (m.type === 'stream.reset') {
        acc = '';
        accRef.current = '';
        setStreamText('');
        setToolStatus(null); // 工具轮结束、进入回喂轮：动作文案随之卸下，回到「思考中…」
      } else if (m.type === 'search.status' && m.stage) {
        if (m.state === 'running') setSearchStage(m.stage);
        else setSearchStage((current) => current === m.stage ? null : current);
      } else if (m.type === 'tool.status' && m.name) {
        // 工具执行期间头部标签与正文占位显示对应动作；执行完成（含抛错后的 finally）即恢复
        setToolStatus(m.state === 'running' ? (TOOL_STATUS_LABELS[m.name] ?? TOOL_STATUS_FALLBACK) : null);
      } else if (m.type === 'done') {
        // 带笔记卡片的消息同样落盘模型本轮文字（同一 assistant 消息内 content 与 note 并存，渲染文字在上、卡片在下）；
        // 模型输出截断（finish_reason=length）：正文保留 + incomplete 徽标，不算错误（R3）；
        // 服务端流式异常结束（sensitive 等）：正文保留 + interrupted 徽标，原始原因随 incompleteDetail 落盘
        finishAssistant(mid, sessionId, m.full ?? acc, undefined, m.incomplete, m.note, m.incompleteDetail);
      } else if (m.type === 'stopped') {
        // 流被中止（非错误）：保留已生成部分 + 已停止标记
        finishAssistant(mid, sessionId, m.partial ?? acc, undefined, 'stopped');
      } else if (m.type === 'error') {
        finishAssistant(mid, sessionId, acc, m.message ?? '未知错误');
      }
    });
    port.onDisconnect.addListener(() => {
      if (pendingMidRef.current === mid && !finishedRef.current) {
        finishAssistant(mid, sessionId, acc, '连接已断开（service worker 重启或扩展更新）');
      }
    });
    // 发起：把含本轮用户消息的会话发给 SW（C1：pinnedSources 参与引用集计算；C5：字幕源始终进入；
    // sessionId+mid 供 SW 在页面关闭后续跑落盘——方案C 关页续答）；
    // pageCtx 为模型通道工具的执行依据（当前页是否 B 站视频页、标题、地址、分 P 号）
    const sourceUrl = retryStamp?.url || pageUrlRef.current;
    const ref = parseBiliUrl(sourceUrl);
    // E1：分 P 号（?p= 参数，parseBiliUrl 已解析）随 bili 定位带给 SW，转笔记/引入字幕按分 P 命中 cid
    const bili = ref
      ? { bvid: ref.bvid, aid: ref.aid, epId: ref.epId, seasonId: ref.seasonId, page: ref.page }
      : undefined;
    try {
      port.postMessage({
        type: 'chat.start',
        // 路 C：字幕原文与弹幕快照在独立键，后台按 sessionId 自行装载，载荷不再携带
        session: {
          messages: [...(updated.messages ?? [])],
          pinnedSources: updated.pinnedSources,
        },
        sessionId,
        mid,
        pageCtx: {
          isBili: isBiliWatchUrl(sourceUrl) && !!ref,
          ...(bili ? { bili } : {}),
          title: retryStamp?.title || (ref ? biliPageTitle() || document.title : document.title),
          url: retryStamp?.url || location.href,
          skipLivePage: !!retryStamp && location.href !== retryStamp.url,
        },
      });
    } catch {
      await finishAssistant(mid, sessionId, '', '连接已断开，请重试。');
    }
  }

  /** 回答收尾的唯一入口（函数体见 finishAssistantNow）：done／stopped／error／断连／停止各路共用。
   *  登记在途收尾供 stopStreamingAndWait 等待；已收尾或在途时返回在途 Promise 而不另起一次
   *  （done 与 onDisconnect 双触发防护不变）。 */
  function finishAssistant(
    mid: string,
    sessionId: string,
    content: string,
    error?: string,
    incomplete?: ChatMessage['incomplete'],
    note?: NoteCardData,
    incompleteDetail?: string,
  ): Promise<void> {
    if (finishedRef.current) return finishingRef.current ?? Promise.resolve();
    const p = finishAssistantNow(mid, sessionId, content, error, incomplete, note, incompleteDetail).finally(() => {
      if (finishingRef.current === p) finishingRef.current = null;
    });
    finishingRef.current = p;
    return p;
  }

  async function finishAssistantNow(
    mid: string,
    sessionId: string,
    content: string,
    error?: string,
    incomplete?: ChatMessage['incomplete'],
    note?: NoteCardData,
    incompleteDetail?: string,
  ) {
    if (finishedRef.current) return; // done 与 onDisconnect 双触发防护
    finishedRef.current = true;
    abortStream();
    const aiMsg: ChatMessage = {
      role: 'assistant',
      content: content || '',
      ts: Date.now(),
      mid,
      ...(note ? { note } : {}),
      ...(assistantImages.current.length ? { images: assistantImages.current } : {}),
      ...(error ? { error, ...recoveryRef.current } : {}),
      ...(!error && incomplete ? { incomplete } : {}),
      ...(!error && incompleteDetail ? { incompleteDetail } : {}),
      ...finalActivity(activityRef.current),
      ...(searchRef.current ? { search: searchRef.current } : {}),
    };
    const updated = await replaceMessageByMid(sessionId, mid, aiMsg).catch(() => null);
    // R6：队列连续执行期间悬浮球呼吸不闪断——成功收尾且本会话队列有待发送项且未暂停时，
    // 在 setStreaming(false) 之前同步置位（自动接续 started 后由 pumpQueue 同拍复位；
    // dispatch 无法接续/前置不满足时也由 pumpQueue 复位）
    const sidQueue = sessionId === activeRef.current?.id ? queueRef.current : null;
    if (!error && incomplete !== 'stopped' && sidQueue && sidQueue.items.length > 0 && sidQueue.paused.length === 0) {
      queueBusyRef.current = true;
      setQueueBusy(true);
    }
    // G2：流式态与最终消息必须同帧提交——setStreaming(false) 若在落盘前先行，中间帧会
    // 同时出现「流式气泡已卸下 + 占位消息（空 content）不渲染」的空档，消息区高度塌缩
    // 把 scrollTop 夹紧、钉底跟随被打断，收尾就跳回提问处。
    setStreaming(false);
    setStreamText('');
    setSearchStage(null);
    setToolStatus(null);
    // 收尾帧跟随以用户最新阅读意图为准（DESIGN.md「阅读与滚动」：上滚即暂停自动跟随，收尾不能把阅读
    // 位置拉回底部）：此刻仍钉底才复用 H1 强制跟随通道——钉底用户的收尾照旧强制贴底，上面的
    // G2 同帧提交通道不变；已上滚则不置位，交给 H1 的未钉底分支（只刷新回底钮，不拉动）。
    // 完成/停止/出错/断连同口径。必须读实时 ref：pinnedRef 只随用户滚动即时变化，state 镜像
    // 可能滞后一帧。
    forceFollowRef.current = pinnedRef.current;
    if (updated) setActive({ ...updated });
    else await refreshSessions(false);
    pendingMidRef.current = null;
    accRef.current = '';
    searchRef.current = undefined;
    // ---- R4 暂停/恢复触发（仅当该会话队列非空才发，不给没用过队列的会话制造队列键）----
    const wasRetry = retryTurnRef.current;
    const wasRetryModelIssue = retryHadModelIssueRef.current;
    retryTurnRef.current = false;
    retryHadModelIssueRef.current = false;
    if (error) {
      // 回答失败收尾（含连接断开）→ 暂停；模型配置相关失败同时暂停 model 原因
      await pauseQueue('failed', sessionId);
      if (recoveryRef.current.modelIssue) await pauseQueue('model', sessionId);
    } else if (incomplete === 'stopped') {
      // 用户主动停止（停止按钮/Esc 链停止/切会话切页引起的停流）→ 暂停
      await pauseQueue('stopped', sessionId);
    } else if (updated && wasRetry) {
      // 重试成功收尾 → 自动恢复（还有别的原因时仍暂停）；带 modelIssue 的一次失败被
      // 重试成功 → 同时清 model 原因
      await resumeReasonQueueOp('failed', sessionId);
      if (wasRetryModelIssue) await resumeReasonQueueOp('model', sessionId);
    }
    if (updated && !error && incomplete !== 'stopped') {
      // R3 触发时机①：成功收尾（非 stopped、非 error）→ 接续队列。经防抖调度：此刻
      // finishingRef 仍是本次收尾在途（pump 的前置门），待收尾 Promise 落定后门即打开。
      // 未读规则不变：新输出的未读状态由会话输出指纹 effect 统一维护，收起态收尾照旧置未读
      schedulePump();
    }
  }

  /** 停止当前流式：保留已生成部分并标记 incomplete='stopped'（非错误气泡，R3），返回这次收尾的 Promise；
   *  无流可停（未在生成／已收尾）时返回在途的那次收尾（可为 null）。
   *  finishAssistant 首行即置 finishedRef，随后断开端口触发的 onDisconnect 不会误报"连接断开"。 */
  function stopStream(): Promise<void> | null {
    const mid = pendingMidRef.current;
    const s = activeRef.current;
    if (!mid || !s || finishedRef.current) return finishingRef.current;
    return finishAssistant(mid, s.id, accRef.current, undefined, 'stopped');
  }

  /** 用户点击「停止」 */
  function onStopStreaming() {
    void stopStream();
  }

  /** 停止的可等待版（URL 变化切会话专用，见 switchSessionForPage）：等收尾落盘完成——
   *  finishAssistant 末尾的 setActive(旧会话) 必须先落地，切换提交才不会被它覆盖回旧会话。
   *  收尾已由别人发起（done／error／断连／刚点过停止）时等的是那次在途收尾，不重复发起。
   *  返回是否真的等了一次收尾（无流可停且无在途收尾 → false，调用方据此决定是否回读会话列表）。 */
  async function stopStreamingAndWait(): Promise<boolean> {
    const p = stopStream();
    if (!p) return false;
    await p.catch(() => undefined);
    return true;
  }

  /** 原位编辑（方案b）：保存→丢弃确认（可"不再提醒"）→截断重生成。保留原邮戳，只改文本与时间。 */
  async function onEditSave(index: number) {
    if (!editingMsg) return;
    const draft = editingMsg.draft.trim();
    const messages = activeRef.current?.messages ?? [];
    if (!draft && !hasQuoteQuestion(messages[index]?.quotes)) return;
    const after = messages.slice(index + 1);
    const archivedCount = after.filter((m) => m.archived).length;
    // 无可丢弃内容（编辑的是最后一轮）或用户已勾选不再提醒 → 直接重生成
    const ui = await getUiState().catch(() => null);
    if (after.length === 0 || ui?.editNoConfirm) {
      const d = draft;
      await doEditRegenerate(index, d);
      return;
    }
    setEditConfirm({ index, draft, afterCount: after.length, archivedCount, noRemind: false });
  }

  function onEditConfirmOk() {
    if (!editConfirm) return;
    const { index, draft, noRemind } = editConfirm;
    setEditConfirm(null);
    if (noRemind) void setUiState({ editNoConfirm: true }); // 记住"不再提醒"
    void doEditRegenerate(index, draft);
  }

  async function doEditRegenerate(index: number, draft: string) {
    const s = activeRef.current;
    if (!s || streaming || sendingRef.current) return; // 流式中编辑入口已禁，双保险
    sendingRef.current = true;
    try {
      if (!await modelReady()) return;
      const r = await editUserMessageAndRegenerate(s.id, index, draft);
      if (!r) {
        showToast('err', '编辑失败：会话已变化，请重试');
        await refreshSessions(false);
        return;
      }
      setEditingMsg(null);
      await beginStream(s.id, r.session, r.mid);
    } finally {
      sendingRef.current = false;
    }
  }

  /** R12：发送在途（用户消息已落盘、尚未进入流式的窗口）等待——此刻切走，随后 beginStream
   *  开头的 setActive(旧会话) 会把界面设回旧会话。25ms 轮询等 sendingRef 清零，上限 5 秒
   *  放行（不得永久卡住新对话）。 */
  async function waitSendSettled(): Promise<void> {
    const deadline = Date.now() + 5000;
    while (sendingRef.current && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
  }

  /** R4：切走前旧会话队列的暂停登记——旧会话有待发送项且 paused 为空 → pause('session')。
   *  读最新队列状态判定（停止流引起的 'stopped' 暂停已落盘，不重复登记 session 原因）。 */
  async function pauseSessionQueueIfPending(prevSid: string): Promise<void> {
    const q = await readQueueOf(prevSid);
    if (q.items.length > 0 && q.paused.length === 0) {
      await queueOp({ op: 'pause', sessionId: prevSid, reason: 'session' });
    }
  }

  async function onNewChat() {
    // 空白新鲜态（本页无会话）没有可弃内容，不必空建——只聚焦输入框，首条消息发出时才懒建
    if (activeRef.current == null) {
      setPlusOpen(false);
      setCmdForm(false);
      setMenuOpen(false);
      setLayer(null);
      setTimeout(() => inputRef.current?.focus(), 50);
      return;
    }
    // R12：先等发送在途走完（否则 beginStream 的 setActive 会把旧会话设回当前），
    // 再停流并等收尾落盘（与 onSwitch 同口径）。
    // 序号作废：等待期间用户又点了新对话/切了会话，早先的调用让位于最后一次选择。
    const seq = ++switchSeqRef.current;
    await waitSendSettled();
    if (seq !== switchSeqRef.current) return;
    const prevSid = activeRef.current?.id;
    await flushCurrentDrafts();
    await stopStreamingAndWait();
    if (seq !== switchSeqRef.current) return;
    if (prevSid) void pauseSessionQueueIfPending(prevSid);
    setStreaming(false);
    resetTaskCards(); // B2：切会话 → 任务卡片消失
    setEditingNoteKey(null);
    setRestoredNoteDraft(null);
    pendingNoteEditRef.current = null;
    setSubPreview(null); // 字幕预览是打开时会话的快照，切会话即关（防展示错字幕）
    // 原位编辑按下标定位消息、丢弃确认的 onOk 直接作用于"当前会话"：不随切换清掉会改到新会话的消息上
    setEditingMsg(null);
    setEditConfirm(null);
    setPlusOpen(false);
    setCmdForm(false);
    setMenuOpen(false);
    setLayer(null);
    const s = await createSession(captureStamp());
    if (seq !== switchSeqRef.current) return;
    await refreshSessions(false);
    activeRef.current = s;
    setActive(s);
    // 钉住规则：真正新建即绑定本页面（perTab 关时照写，作"本页上次会话"记录，无害）
    bindSidToPage(pageKey(), s.id);
    await loadDraftForSession(s, { resetBeforeLoad: true });
    setTimeout(() => inputRef.current?.focus(), 50);
  }

  async function onSwitch(id: string) {
    let restoredNoteEdit = false;
    if (id !== activeRef.current?.id) {
      // R12：与 onNewChat 同口径——先等发送在途走完，再停流等收尾落盘；序号作废保证
      // 并发的切换/新建以最后一次选择为准（参照 switchSessionForPage 的 switchSeqRef 做法）
      const seq = ++switchSeqRef.current;
      await waitSendSettled();
      if (seq !== switchSeqRef.current) return;
      const prevSid = activeRef.current?.id;
      await flushCurrentDrafts();
      // 生成中：先停流并等收尾落盘。收尾末尾的 setActive(旧会话) 必须早于下面的 setActive(目标) 落地——
      // 收尾要 3 次存储往返而切换只要 1 次，不等收尾的「发后不管」式停止会让旧会话被设回当前
      //（存储与页面绑定已是目标会话，面板却停在旧会话）
      await stopStreamingAndWait();
      if (seq !== switchSeqRef.current) return;
      if (prevSid && prevSid !== id) void pauseSessionQueueIfPending(prevSid);
      setStreaming(false);
      resetTaskCards(); // B2：切会话 → 任务卡片消失
      setEditingNoteKey(null);
      setRestoredNoteDraft(null);
      pendingNoteEditRef.current = null;
      setSubPreview(null); // 字幕预览随会话关（快照属于原会话）
      // 原位编辑按下标定位消息、丢弃确认的 onOk 直接作用于"当前会话"：不随切换清掉会改到新会话的消息上
      setEditingMsg(null);
      setEditConfirm(null);
      await setActiveSessionId(id);
      const s = sessions.find((x) => x.id === id) ?? null;
      activeRef.current = s;
      setActive(s);
      const loaded = await loadDraftForSession(s, { resetBeforeLoad: true });
      restoredNoteEdit = loaded.restoredNoteEdit;
    }
    // 钉住规则：历史层/空白首屏 chips 切换即绑定本页面（perTab 关时照写，无害）
    bindSidToPage(pageKey(), id);
    setLayer(null); // 选中会话 → 回主对话查看
    if (!restoredNoteEdit) {
      setTimeout(() => inputRef.current?.focus(), 0);
    }
  }

  /** 换页后切到该页面绑定的会话（perTab 开时由 SPA 轮询调用；整页导航会重载内容脚本，走挂载初始化，
   *  不经此处）。全程经 ref 读实时值——轮询闭包停留在首次渲染，读不到最新 state。
   *  三步：先取会话列表 → 确实要换会话时停掉进行中的回答并**等它落盘** → 同步提交。
   *  - 停流必须等：finishAssistant 末尾 setActive(旧会话)，不等它落地就切，旧会话会被设回当前
   *   （与 onSwitch / onNewChat 的 stopStreamingAndWait 同口径，不能用发后不管的停止）；
   *  - 列表先取：取列表与收尾同帧提交，不出现"旧会话收尾帧 → 新会话"的中间帧。
   *  目标会话与当前相同（同一会话绑在多个页面上）不算切换：不停止生成、不清卡片，
   *  只推进基线。提交前复核，任一不成立即本轮作废、不推进 pageKeyRef，下个 tick 重试：
   *  - 发送在途（send 的建会话／落盘 await 中，尚未进入流式）：此刻切走，随后 beginStream 的
   *    setActive 会把旧会话设回当前；
   *  - 期间 URL 又变（序号失效）；
   *  - 本页绑定在等待期间被改写（用户刚手动切了会话或发了消息），按最新绑定重新解析。
   *  静默切换：不改面板开合、不弹层、不抢焦点；设置已被关（全局共享）则换页不切会话。 */
  async function switchSessionForPage(newKey: string): Promise<void> {
    if (sendingRef.current) return;
    const seq = ++switchSeqRef.current;
    const list = await listSessions().catch(() => null);
    if (!list || seq !== switchSeqRef.current) return;
    if (!perTabRef.current) {
      pageKeyRef.current = newKey; // 全局共享：换页不切会话
      return;
    }
    const bound = sidForPage(readUiMirror(), newKey);
    const target = bound ? list.find((s) => s.id === bound) ?? null : null;
    // 两页均无会话时，仍需切换未发送的草稿，避免 SPA 换页把旧选段带到新页。
    if (target && target.id === activeRef.current?.id) {
      pageKeyRef.current = newKey;
      return;
    }
    await flushCurrentDrafts();
    const settled = await stopStreamingAndWait();
    if (seq !== switchSeqRef.current) return;
    if (sendingRef.current || sidForPage(readUiMirror(), newKey) !== bound) return;
    // R4：切走前旧会话队列未暂停且有待发送项 → pause('session')
    //（停止流引起的 'stopped' 已在 stopStreamingAndWait 落盘，此处读最新状态不会重复登记）
    const prevSid = activeRef.current?.id;
    if (prevSid) void pauseSessionQueueIfPending(prevSid);
    // 走到这里已无在途流（停流在上方等完了，发送在途已作废重试）
    setStreaming(false);
    resetTaskCards(); // B2：切会话 → 任务卡片消失
    setSubPreview(null); // 字幕预览随会话关（快照属于原会话）
    // 原位编辑按下标定位消息、丢弃确认的 onOk 直接作用于"当前会话"：不随切换清掉会改到新会话的消息上
    setEditingMsg(null);
    setEditConfirm(null);
    setEditingNoteKey(null);
    setRestoredNoteDraft(null);
    pendingNoteEditRef.current = null;
    if (layerStateRef.current === 'transcript') {
      // 字幕层展示的就是 subPreview，清掉后不能留它开着（否则 Esc 链会从一个不存在的字幕层跳去参考资料）。
      // 焦点原在浮窗内时回到输入框——层卸载不得让焦点掉到网页（DESIGN.md「返回与焦点」）；不在浮窗内则不动
      const refocus = document.activeElement === document.getElementById('__pagesquire_host__');
      setLayer(null);
      if (refocus) setTimeout(() => inputRef.current?.focus(), 0);
    }
    setSessions(list);
    if (bound && !target) bindSidToPage(newKey, undefined); // 绑定的会话已被删/被清理 → 空白
    // ref 直写：提交后、重渲染前若有 refreshSessions(false) 读 activeRef，拿到的须是新会话而非旧的
    activeRef.current = target;
    setActive(target);
    pageKeyRef.current = newKey;
    void loadDraftForSession(target, { resetBeforeLoad: true });
    // 收尾改写了旧会话记录，而上面的列表取于收尾之前：回读刷新（历史层／续聊 chips 的数据源）
    if (settled) void refreshSessions(false);
  }

  async function onDeleteSession(id: string) {
    if (activeDraftSidRef.current === id) {
      cancelComposerDraftTimer();
      cancelNoteEditDraftTimer();
      pendingNoteEditRef.current = null;
      setRestoredNoteDraft(null);
      setEditingNoteKey(null);
      // 删的是当前会话：原位编辑/丢弃确认按下标定位，留着会作用到刷新后显示的新会话上
      setEditingMsg(null);
      setEditConfirm(null);
    }
    await deleteSession(id);
    // perTab 开且删的正是本页绑定的会话 → 清掉本页的绑定，本页回空白新鲜态
    //（不被 deleteSession 对全局 active 的重指带去别的会话）；perTab 关时维持原行为
    if (perTabRef.current && sidForPage(readUiMirror(), pageKey()) === id) bindSidToPage(pageKey(), undefined);
    await refreshSessions(true); // perTab 感知：开=按本页绑定解析（已清 → 空白），关=跟全局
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

  /** launcher（收起态图标）：按住拖动（>5px 视为拖拽并记忆位置）；轻点展开。
   *  轻点分支由 pointerup 消化并置抑制标志——onClick 只兜键盘 Enter/Space 与合成 click，
   *  不与指针路径双触发。 */
  const ballPointerTapRef = useRef(false);
  function onBallClick(): void {
    if (ballPointerTapRef.current) return; // 指针轻点已在 pointerup 里处理
    openPanelFromLauncher();
  }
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
        const a = toBallAnchor(p); // 落盘记忆是锚点（距较近边的距离），非视口坐标
        ballAnchorRef.current = a; // 记忆真源同步，resize/后续还原都以新锚点为准
        // 抑制随后的合成 click：拖拽松手后浏览器仍会派发 click，若不抑制会误触
        // show() 展开，且其 setUiState({floatingVisible}) 与本处 setUiState({ballPos})
        // 的读-改-写竞态会把刚写的位置记忆覆盖掉（验收 D3）
        ballPointerTapRef.current = true;
        setTimeout(() => (ballPointerTapRef.current = false), 400);
        void setUiState({ ballPos: a }); // 位置记忆（锚点格式，跨页面/重启恢复）——全局真源
        updateUiMirror({ ballA: a }); // 全局缓存的本地刷新：本页刷新首帧直达
      } else {
        ballPointerTapRef.current = true; // 抑制随后的合成 click，防双 show
        setTimeout(() => (ballPointerTapRef.current = false), 400);
        openPanelFromLauncher();
      }
    };
    el.addEventListener('pointermove', onMove);
    el.addEventListener('pointerup', onUp);
    el.addEventListener('pointercancel', onUp);
  }

  /** U5：按住顶栏空白区拖动面板；拖过阈值才生效，松手持久化 panelPos（收起重开回到此处） */
  function onHeaderPointerDown(e: preact.JSX.TargetedEvent<HTMLElement, PointerEvent>) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    // 标题/按钮不参与拖拽（保留点击语义；间隙仍可拖动）
    if ((e.target as HTMLElement).closest?.('button')) return;
    const el = e.currentTarget;
    const startX = e.clientX;
    const startY = e.clientY;
    // 从未拖过 → 以当前展开锚点为起点，拖动即产生记忆位置
    const orig = panelPosRef.current ?? anchorForPanel(ballPosRef.current, effWRef.current);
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
      const p = clampPanelPos({ x: orig.x + dx, y: orig.y + dy }, effWRef.current);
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

  // ---- 输入区模型切换入口（本轮）----
  function openModelSettings(profileId?: string) {
    void chrome.runtime.sendMessage({type: 'open.modelSettings', profileId}).catch(() => showToast('err', '打开设置失败，请刷新后重试。'));
  }

  async function refreshModelInfo(): Promise<PanelModelInfo | null> {
    const request = ++modelRequest.current;
    try {
      const info = await chrome.runtime.sendMessage({ type: 'modelProfiles.list' });
      if (!info?.ok) return null;
      if (request === modelRequest.current) setModelInfo(info);
      return info;
    } catch { return null; }
  }

  async function modelReady() {
    const info = await refreshModelInfo();
    if (!info) showToast('err', '无法读取模型配置，请刷新页面后重试。');
    else if (info.blocked) showToast('err', modelHints[info.blocked]);
    return !!info && !info.blocked;
  }

  /** 切换当前使用配置：background 写 activeId 并把 ps.settings 对齐到该配置。
   *  已启动调用在开始时已取得设置快照，不受影响（切换不打断已启动调用的既有规则）。 */
  async function switchModelProfile(p: PanelModelEntry): Promise<void> {
    try {
      const r = (await chrome.runtime.sendMessage({ type: 'modelProfiles.setActive', id: p.id })) as {
        ok: boolean;
        message?: string;
      };
      if (!r?.ok) {
        showToast('err', `切换失败：${r?.message ?? '未知原因'}`);
        return;
      }
      // 用回执即时更新按钮文字（不等下一次刷新）
      await refreshModelInfo();
      setModelMenuOpen(false);
      modelBtnRef.current?.focus();
      showToast('ok', `已切换到「${p.name}」`);
    } catch (e) {
      showToast('err', `切换失败：${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // B 站观看页判定已不驱动任何按钮（1b 起全部走对话指令）；仅保留标题清洗供指令链路复用
  const biliRef = parseBiliUrl(pageUrl);
  /** B 站当前页 → 干净视频标题（去掉站点后缀；与 SW 快捷键命令/入队净化同口径） */
  function biliPageTitle(): string {
    return cleanBiliTitle(document.title || biliRef?.bvid || '');
  }

  // ---- 字幕 transcript 层（预览/复制/即时存盘三件套，行为原样） ----

  /** C2 固定来源：pin 随会话记录持久化，固定页正文始终进入上下文 */
  async function onTogglePin(sourceKey: string, pinned: boolean) {
    if (!active) return;
    const updated = await setSourcePinned(active.id, sourceKey, pinned).catch(() => null);
    if (updated) setActive({ ...updated });
  }

  /** 打开字幕 transcript 层。
   *  会话里存的 text 是进上下文的版本：未截断（<2 万字，短视频）它就是全文，直接展示；
   *  截断版（长视频）需另取完整字幕（取回失败则如实展示截断版并标注）。 */
  function openSubtitlePreview(sub: SessionSubtitleSource): void {
    setSubPreview({ src: sub, text: sub.truncated ? '' : sub.text, partial: false, loading: sub.truncated });
    setLayer('transcript');
    if (!sub.truncated) return;
    void (async () => {
      const full = await fetchFullSubtitleText(sub);
      // 同源校验：期间用户可能重开层换了一份字幕，旧结果不得覆盖新层
      setSubPreview((cur) =>
        cur && cur.src === sub
          ? { ...cur, text: full.text ?? sub.text, partial: full.text === null, reason: full.text === null ? full.reason : undefined, loading: false }
          : cur,
      );
    })();
  }

  /** 取完整字幕文本（截断会话专用）：① 优先不重拉——转笔记任务记录里暂存的完整字幕行
   *  （管线 fetching 阶段落盘，同 bvid 同分 P 才可信）；② 无缓存则按 bvid 重拉
   *  （与「引入字幕」同链路，分 P 号从来源 URL 解析）。失败保留具体错误原因以便前端提示。 */
  async function fetchFullSubtitleText(sub: SessionSubtitleSource): Promise<{ text: string | null; reason?: string }> {
    const page = parseBiliUrl(sub.url)?.page ?? 1;
    try {
      const map = await getTasks();
      const hit = Object.values(map).find(
        (t) => t.kind !== 'chat' && t.bvid === sub.bvid && t.page === page && !!t.subtitle?.length,
      );
      if (hit?.subtitle?.length) return { text: formatSubtitleText(hit.subtitle) };
    } catch { /* 读任务缓存失败：落到重拉 */ }
    const ref = parseBiliUrl(sub.url) ?? (sub.bvid ? { bvid: sub.bvid } : null);
    if (!ref) return { text: null };
    try {
      const r = (await chrome.runtime.sendMessage({ type: 'bili.subtitleForChat', ref, page })) as {
        ok: boolean;
        lines?: SubtitleLine[];
        message?: string;
      };
      if (r?.ok && r.lines && r.lines.length > 0) return { text: formatSubtitleText(r.lines) };
      return { text: null, ...(r?.message ? { reason: r.message } : {}) };
    } catch (e) {
      return { text: null, reason: e instanceof Error ? e.message : String(e) };
    }
  }

  /** transcript 层「复制字幕」：完整字幕（带时间戳）进剪贴板，不依赖 Obsidian/网络 */
  async function onCopySubtitle(text: string) {
    const ok = await copyText(text);
    showToast(ok ? 'ok' : 'err', ok ? '字幕已复制' : '复制失败，请手动选择文本复制');
  }

  /** transcript 层「存入 Obsidian」：即时动作（SW subtitle.save），不建任务、不走管线。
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

  useEffect(() => {
    const onBeforeUnload = () => {
      beforeUnloadAtRef.current = Date.now();
      void flushCurrentDrafts();
    };
    const onPageHide = () => {
      unloadingRef.current = true;
      void flushCurrentDrafts();
    };
    const onPageShow = () => {
      unloadingRef.current = false;
      beforeUnloadAtRef.current = 0;
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    return () => {
      window.removeEventListener('beforeunload', onBeforeUnload);
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    };
  }, []);

  const collapsePanel = (byBlur = false) => {
    if (!visibleRef.current || captureTarget.current) return;
    if (byBlur && (unloadingRef.current || Date.now() - beforeUnloadAtRef.current < 800)) {
      void flushCurrentDrafts();
      return;
    }
    if (byBlur) lastBlurCollapseAtRef.current = Date.now();
    void flushCurrentDrafts();
    captureScrollNow();
    resetTaskCards();
    setQuoteEditor(null);
    visibleRef.current = false;
    setVisible(false);
    updateUiMirror({ v: 0 });
    void setUiState({ floatingVisible: false });
  };
  collapsePanelRef.current = collapsePanel;

  // 完整点击浮窗外网页区域（主键）→ 收起面板；焦点离开当前网页时按 0.4.3 收起规则细分：
  // 仅「仍在浏览器内操作界面」（地址栏/浏览器菜单/扩展弹窗：窗口聚焦+标签前台）或页面内
  // iframe 夺焦才收起；切外部应用、切标签页、切另一个窗口、最小化一律不收起。
  // 等待 click 合成，保证从网页开始的拖图可以在面板内完成。
  useEffect(() => {
    if (!visible) return;
    const host = document.getElementById('__pagesquire_host__');
    if (!host) return;
    let blurTimer: ReturnType<typeof setTimeout> | undefined;
    const onClick = (e: MouseEvent) => {
      if (e.button !== 0 || !e.isTrusted || !e.detail || host.contains(e.target as Node)) return;
      if ((e.target as Element)?.id === '__pagesquire_visual_permission__') return;
      collapsePanel(false);
    };
    const onBlur = () => {
      clearTimeout(blurTimer);
      blurTimer = setTimeout(() => {
        const active = document.activeElement;
        const focusInPageIframe = active instanceof HTMLIFrameElement && !host.contains(active);
        if (focusInPageIframe) {
          collapsePanel(true); // 页面内 iframe 夺焦：本地可靠判定，无需后台探测
          return;
        }
        if (document.hasFocus()) return; // 防抖期间焦点已回到本页（地址栏点回网页）：取消收起
        if (document.visibilityState !== 'visible') return; // 已切走标签/最小化：不收起
        // 向后台询问窗口/标签焦点状态；询问失败（SW 不可达等）保守不收起——
        // 宁可少收起，不在切微信等外部应用时误收
        void chrome.runtime
          .sendMessage({ type: 'win.focusState' })
          .then((r) => {
            if (document.hasFocus()) return; // 探测往返期间焦点已回到本页：取消收起
            const p = (r ?? {}) as { ok?: boolean; windowFocused?: boolean; tabActive?: boolean };
            if (
              shouldCollapseOnBlur({
                visibilityState: document.visibilityState,
                focusInPageIframe,
                windowFocused: p.windowFocused === true,
                tabActive: p.tabActive === true,
                probeFailed: p.ok !== true,
              })
            ) {
              collapsePanel(true);
            }
          })
          .catch(() => undefined);
      }, BLUR_COLLAPSE_DEBOUNCE_MS);
    };
    const onFocus = () => clearTimeout(blurTimer); // 焦点回到本页即取消待执行的收起
    document.addEventListener('click', onClick, true);
    window.addEventListener('blur', onBlur);
    window.addEventListener('focus', onFocus);
    return () => {
      clearTimeout(blurTimer);
      document.removeEventListener('click', onClick, true);
      window.removeEventListener('blur', onBlur);
      window.removeEventListener('focus', onFocus);
    };
  }, [visible]);

  /** A3 Esc 逐层关闭（a3.js 顺序）：确认弹层 → transcript/pagefull（先回 sources）→ 其他 layer →
   *  更多菜单 → 模型切换菜单 → ＋弹出层 → 笔记卡片原位编辑 → 流式停止 → 收起浮窗。
   *  panelShortcuts 的 stopOrCollapse 与 Esc 共用本链。
   *  每层关闭后恢复焦点到浮窗内（a3.js 回 composer）——否则焦点随层卸载落到 body，
   *  后续按键不再发自浮窗内，Esc 链会断在半路。 */
  function closeTopmost(): boolean {
    // 快捷提问小窗是最内层（R8）：Esc 先关它——不管主面板展开还是收起、焦点是否在小窗
    // 输入框里。小窗自身在 document 捕获阶段的 Esc 处理是另一条入口（先于本链触发时
    // stopPropagation 使本层收不到），两条路互斥不重复关；关闭保留草稿、面板不收起。
    if (quickAskRef.current?.isOpen()) {
      quickAskRef.current.close();
      return true;
    }
    if (askConfirm) {
      setAskConfirm(null);
      return true;
    }
    if (editConfirm) {
      setEditConfirm(null);
      return true;
    }
    if (layer === 'transcript' || layer === 'pagefull') {
      setLayer('sources'); // 新层挂载后由 layer focus 效果接管焦点
      return true;
    }
    if (layer) {
      setLayer(null);
      setPagefullSrc(null);
      setTimeout(() => {
        const t = layerFocusRef.current;
        if (t && t.isConnected && panelRef.current?.contains(t)) t.focus();
        else inputRef.current?.focus();
      }, 0);
      return true;
    }
    if (menuOpen) {
      setMenuOpen(false);
      moreBtnRef.current?.focus();
      return true;
    }
    if (modelMenuOpen) {
      // 输入区模型切换菜单（与快捷指令弹出层同级：Esc 逐层关闭中先于停止/收起）
      setModelMenuOpen(false);
      modelBtnRef.current?.focus();
      return true;
    }
    if (plusOpen || cmdForm) {
      setPlusOpen(false);
      setCmdForm(false);
      setTimeout(() => inputRef.current?.focus(), 0);
      return true;
    }
    if (quoteEditor) {
      setQuoteEditor(null);
      // 编辑态下主输入框尚未重挂载，等渲染后回焦（普通态下 inputRef 已在，立即生效）
      setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
      return true;
    }
    if (editingNoteKey) {
      if (cancelNoteEditRef.current) cancelNoteEditRef.current();
      else setEditingNoteKey(null);
      return true;
    }
    if (streamingRef.current) {
      onStopStreaming();
      return true;
    }
    if (visible) {
      toggle();
      return true;
    }
    return false;
  }

  /** 浮窗内快捷键动作（键位可在设置页自定义；见 shared/shortcuts.ts） */
  function runPanelAction(id: PanelShortcutAction) {
    switch (id) {
      case 'stopOrCollapse':
        closeTopmost();
        return;
      case 'newChat':
        void onNewChat();
        return;
      case 'copyLastReply': {
        const msgs = activeRef.current?.messages ?? [];
        for (let i = msgs.length - 1; i >= 0; i--) {
          const m = msgs[i];
          if (m.role === 'assistant' && !m.error) {
            if (m.content) {
              // 带笔记卡片且有文字：文字在前、笔记 Markdown 在后（与浮窗「文字在上、卡片在下」一致）
              if (m.note) {
                const noteMd = m.note.title ? `# ${m.note.title}\n\n${m.note.body}` : m.note.body;
                void onCopy(`${m.content}\n\n${noteMd}`);
                return;
              }
              void onCopy(appendSearchSources(m.content, m.search));
              return;
            }
            if (m.note) {
              const md = m.note.title ? `# ${m.note.title}\n\n${m.note.body}` : m.note.body;
              void onCopy(md);
              return;
            }
          }
        }
        showToast('err', '还没有可复制的回复');
        return;
      }
      case 'historyDrawer':
        openLayer('history');
        return;
      case 'sourcesPanel':
        openLayer('sources');
        return;
      case 'quickAsk':
        // 快捷提问不归浮窗内快捷键管（网页聚焦且有选中文字时才生效，见 quick-ask-shortcut.ts）
        return;
    }
  }

  // 浮窗内快捷键：仅在面板展开、且按键发生在浮窗内（含输入框/layer）时拦截——不劫持
  // 页面与 B 站播放器按键；焦点在页面上时页面快捷键照常工作。
  // runtimeShortcuts 已过滤旧配置中的输入、编辑与导航键，所有控件均可正常操作。
  // Escape 链：stopOrCollapse 默认键即 Escape；被用户改键后裸 Esc 走 A3 逐层关闭（兜底）。
  useEffect(() => {
    if (!visible) return;
    const host = document.getElementById('__pagesquire_host__');
    if (!host) return;
    const onKey = (e: KeyboardEvent) => {
      if (captureTarget.current || e.composedPath().some(n => n instanceof HTMLDialogElement)) return;
      if (e.isComposing || e.keyCode === 229) return; // IME 输入组合中不拦截
      if (typeof e.composedPath === 'function' && !e.composedPath().includes(host)) return;
      const combo = formatKeyCombo(e);
      if (combo) {
        for (const { id } of PANEL_SHORTCUT_META) {
          if (id === 'quickAsk') continue; // 网页选区由 quick-ask-shortcut.ts 处理
          if (shortcutsRef.current[id] === combo) {
            e.preventDefault();
            e.stopPropagation();
            runPanelAction(id);
            return;
          }
        }
      }
      if (e.key === 'Escape' && shortcutsRef.current.stopOrCollapse !== 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        closeTopmost();
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [visible, layer, menuOpen, modelMenuOpen, plusOpen, cmdForm, askConfirm, editConfirm, editingNoteKey, quoteEditor]);

  // 更多菜单键盘导航（a3.js）：ArrowUp/Down/Home/End 移动、Esc 关闭并回焦更多按钮、Tab 收起
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      const items = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>('[role=menuitem]') ?? [],
      );
      const i = items.indexOf(document.activeElement as HTMLElement);
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setMenuOpen(false);
        moreBtnRef.current?.focus();
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const target =
          e.key === 'Home'
            ? items[0]
            : e.key === 'End'
              ? items[items.length - 1]
              : items[(i + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]!;
        target?.focus();
      } else if (e.key === 'Tab') {
        setMenuOpen(false);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [menuOpen]);

  // 更多菜单：浮出后点击菜单/按钮以外区域收起（pointerdown 捕获阶段）
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: PointerEvent) => {
      for (const node of e.composedPath()) {
        if (!(node instanceof Element)) continue;
        if (node.classList?.contains('more-menu')) return;
        if (node.closest?.('[data-testid="btn-menu"]')) return;
      }
      setMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [menuOpen]);

  // 菜单打开聚焦首项；layer 打开聚焦 layer 容器；确认弹层打开聚焦取消按钮
  useEffect(() => {
    if (menuOpen) {
      (panelRef.current?.querySelector<HTMLElement>('[role=menuitem]'))?.focus();
    }
  }, [menuOpen]);

  // ---- 输入区模型切换菜单（本轮）：键盘/焦点/点外关闭，沿用更多菜单模式 ----
  // ↑↓/Home/End 移动（菜单项 roving focus）、Enter 触发聚焦项、Esc 关闭回按钮、Tab 收起
  useEffect(() => {
    if (!modelMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      const items = Array.from(
        panelRef.current?.querySelectorAll<HTMLElement>('[role=menuitemradio]') ?? [],
      );
      const i = items.findIndex(item => item.matches(':focus'));
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        setModelMenuOpen(false);
        modelBtnRef.current?.focus();
      } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) {
        if (items.length === 0) return;
        e.preventDefault();
        e.stopPropagation();
        const target =
          e.key === 'Home'
            ? items[0]
            : e.key === 'End'
              ? items[items.length - 1]
              : items[(i + (e.key === 'ArrowUp' ? -1 : 1) + items.length) % items.length]!;
        target?.focus();
      } else if (e.key === 'Tab') {
        setModelMenuOpen(false);
      }
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [modelMenuOpen]);

  // 打开时聚焦当前使用项（无当前项则首项）
  useEffect(() => {
    if (!modelMenuOpen) return;
    const items = panelRef.current?.querySelectorAll<HTMLElement>('[role=menuitemradio]');
    if (!items || items.length === 0) return;
    const cur = Array.from(items).find((el) => el.getAttribute('aria-checked') === 'true');
    (cur ?? items[0])?.focus();
  }, [modelMenuOpen]);

  // 点外关闭（菜单/触发按钮以外按下即收起）
  useEffect(() => {
    if (!modelMenuOpen) return;
    const onDown = (e: PointerEvent) => {
      for (const node of e.composedPath()) {
        if (!(node instanceof Element)) continue;
        if (node.closest?.('[data-testid="ps-model-menu"]')) return;
        if (node.closest?.('[data-testid="btn-model-entry"]')) return;
      }
      setModelMenuOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
  }, [modelMenuOpen]);

  // 面板展开时刷新模型入口数据（设置页的修改/切换/同步可能发生在浮窗收起期间）
  useEffect(() => {
    if (!visible) return;
    const reload = () => { if (!document.hidden) void refreshModelInfo(); };
    reload();
    window.addEventListener('focus', reload);
    document.addEventListener('visibilitychange', reload);
    const onProfilesChanged = (changes: Record<string, chrome.storage.StorageChange>, area: string) => {
      if (area === 'local' && Object.keys(changes).some(key => key.startsWith('ps.modelProfile'))) void refreshModelInfo();
    };
    chrome.storage.onChanged.addListener(onProfilesChanged);
    return () => {
      window.removeEventListener('focus', reload);
      document.removeEventListener('visibilitychange', reload);
      chrome.storage.onChanged.removeListener(onProfilesChanged);
    };
  }, [visible]);
  useEffect(() => {
    if (layer) layerRef.current?.focus({ preventScroll: true });
  }, [layer]);
  // D8 任务层「本次未读」快照（声明在 ack effect 之前：同一提交内先拍快照、后发 ack，
  // 快照拿到的是 ack 落盘前的未看集合）。打开时把当时的全部未看 ready/failed 记入快照，
  // 层开着期间新转入 ready/failed 的也并入（基线比对与已看表竞速兜底）；关层即清
  useEffect(() => {
    if (layer !== 'tasks') {
      paneOpenStatusRef.current = null;
      setPaneUnreadIds((s) => (s.size > 0 ? new Set<string>() : s));
      return;
    }
    if (paneOpenStatusRef.current === null) {
      paneOpenStatusRef.current = new Map(tasks.map((t) => [t.id, t.status]));
      const snap = new Set<string>();
      for (const t of tasks) {
        if (t.status !== 'ready' && t.status !== 'failed') continue;
        // seen 未读回（null）时按全部 ready/failed 处理：ack 同样会全量落盘，标记口径一致
        if (taskCardSeen === null || isTaskUnseen(t, taskCardSeen)) snap.add(t.id);
      }
      setPaneUnreadIds(snap);
      return;
    }
    const baseline = paneOpenStatusRef.current;
    setPaneUnreadIds((s) => {
      let next: Set<string> | null = null;
      const ensure = () => (next ??= new Set(s));
      for (const t of tasks) {
        if (t.status !== 'ready' && t.status !== 'failed') continue;
        if ((baseline.get(t.id) !== t.status || isTaskUnseen(t, taskCardSeen)) && !s.has(t.id)) {
          ensure().add(t.id);
        }
      }
      return next ?? s;
    });
  }, [layer, tasks, taskCardSeen]);

  // 进入后台任务＝记为已看（D2 入口①）：打开任务层即发 task.ackDone，后台把当前全部
  // ready/failed 任务批量落盘「已看」；层保持打开期间任务列表有变化重发（消息与口径均与
  // popup 任务台一致，见 src/popup/App.tsx），页面开着期间新完成/新失败的也算看过。统一按
  // layer==='tasks' 处理，菜单「后台任务」与 locateTaskCard 无 taskId 兜底两个入口都被覆盖。
  // 面板状态点/计数、悬浮球红点与工具栏角标都随已看表落盘消除（判定见 task-reminder.ts）
  useEffect(() => {
    if (layer !== 'tasks') return;
    void chrome.runtime.sendMessage({ type: 'task.ackDone' }).catch(() => undefined);
    return onStorageChanged((key) => {
      if (key === KEYS.tasks || key.startsWith('ps.t.')) {
        void chrome.runtime.sendMessage({ type: 'task.ackDone' }).catch(() => undefined);
      }
    });
  }, [layer]);

  // D8：从「更多」菜单的「后台任务」进入时滚到第一条未读（无未读回顶部）。未读标记由
  // 快照驱动，DOM 在快照 setState 后的重渲染落定，短轮询等标记出现再滚
  useEffect(() => {
    if (layer !== 'tasks' || !openTasksScrollUnreadRef.current) return;
    openTasksScrollUnreadRef.current = false;
    let tries = 0;
    const timer = setInterval(() => {
      tries++;
      const content = panelRef.current?.querySelector<HTMLElement>('[data-testid="ps-tasks-layer"] .layer-content');
      if (!content) {
        if (tries >= 10) clearInterval(timer);
        return;
      }
      const first = content.querySelector<HTMLElement>('[data-unread="1"]');
      if (first) first.scrollIntoView({ block: 'center' });
      else content.scrollTop = 0;
      clearInterval(timer);
    }, 60);
    return () => clearInterval(timer);
  }, [layer]);
  useEffect(() => {
    if (askConfirm || editConfirm) askCancelRef.current?.focus();
  }, [askConfirm, editConfirm]);

  // E8：是否存在运行中任务（launcher 活动态呼吸判定；launcher 已改用 D6 两态模型）
  const hasRunning = tasks.some((t) => RUNNING_STAGES.includes(t.status));
  /** R11 防死提醒排除集：无卡片且 ensureCard 也补不出（noteBody 为空）的 ready 任务不算
   *  提醒（findUnsurfaceableReadyIds）。会话列表就绪前不判定——空列表会把「卡片在别的会话」
   *  误判成「无卡片」；就绪后随任务/会话变化重算 */
  const unsurfaceableCards = useMemo(
    () => (sessionsReady ? findUnsurfaceableReadyIds(tasks, sessions) : EMPTY_TASK_SET),
    [sessionsReady, tasks, sessions],
  );
  /** 面板内更多按钮状态点与「后台任务」计数（D1）：只统计「没看过」的转写结果（ready）
   *  与失败（failed）——运行中一律不算，done/cancelled 不算；两个清除入口是进入后台任务
   *  与在对话里读到笔记卡片（D2）。判定收敛在 task-reminder.ts（状态点、计数、悬浮球红点
   *  与工具栏角标共用）。面板有意只算 ready 不算 done——用户把卡片存入笔记后不应被提醒 */
  const menuTaskCount = taskReminderCount(tasks, { seen: taskCardSeen, unsurfaceable: unsurfaceableCards });
  const hasPendingDot = menuTaskCount > 0;
  /** 当前使用的模型配置（输入区切换入口按钮文字；脱敏条目） */
  const activeModelEntry = modelInfo?.profiles.find((p) => p.id === modelInfo.activeId);
  /** D6 两态（仅收起态 launcher）：活动中 = 回答生成中、队列接续中或后台任务运行中
   *  （光晕呼吸，不渲染红点差异）。queueBusy 覆盖「收尾成功→下一条 beginStream」的间隙，
   *  队列连续执行期间呼吸不出现哪怕一帧的熄灭（R6） */
  const ballActive = streaming || queueBusy || hasRunning;
  /** D5：红点 = 有未读回答 **或** 有没看过的转写结果/失败；进行中只呼吸不亮点。
   *  点球只展开面板不算看过——要进后台任务或读到卡片才灭 */
  const hasBallDot = unread || menuTaskCount > 0;

  // 仅有图片或正在框选时读取已知能力，切换模型或在设置页重测后同步更新。
  useEffect(() => {
    if (!images.length && !capturing) { setImageBlocked(false); return; }
    let current = 0;
    const refresh = async () => {
      const request = ++current;
      const blocked = await unsupportedImages();
      if (request === current) setImageBlocked(blocked);
    };
    void refresh();
    const unsubscribe = onStorageChanged(key => { if (key.startsWith('ps.vision.')) void refresh(); });
    return () => { current++; unsubscribe(); };
  }, [!!images.length, capturing, modelInfo]);

  function changeImages(next: VisualRef[]) {
    setVisualError('');
    onComposerInput(inputRefValue.current, quoteDraftRef.current, next);
  }

  async function attach(sources: (File | string)[]) {
    if (!sources.length) return;
    if (importing.current) {
      setVisualError('图片处理中，请稍后再添加。');
      return;
    }
    importing.current = true;
    setProcessing(true);
    setVisualError('');
    const sid = activeDraftSidRef.current;
    const failures: string[] = [];
    try {
      for (const source of sources) {
        if (imageRef.current.length >= MAX_VISUALS) {
          failures.push(`每条消息最多添加 ${MAX_VISUALS} 张图片，超出的图片未添加。`);
          break;
        }
        try {
          const ref = await importVisual(source);
          if (sid !== activeDraftSidRef.current) {
            showToast('err', '会话已切换，图片未添加。');
            return;
          }
          changeImages([...imageRef.current, ref]);
        } catch (e) {
          failures.push(e instanceof Error ? e.message : '无法读取图片，请换一张重试。');
        }
      }
      if (sid === activeDraftSidRef.current && failures.length) setVisualError([...new Set(failures)].join(' '));
    } finally {
      importing.current = false;
      setProcessing(false);
    }
  }

  beginCapture.current = () => {
    if (captureTarget.current) return;
    if (quickAskRef.current?.isOpen() || askConfirm || editConfirm || layer || quoteEditor ||
        cmdForm || panelRef.current?.querySelector('dialog[open]')) {
      showToast('err', '请先完成当前操作，再开始截图。');
      return;
    }
    if (imageRef.current.length >= MAX_VISUALS || importing.current || sendingRef.current) {
      showToast('err', imageRef.current.length >= MAX_VISUALS
        ? `每条消息最多添加 ${MAX_VISUALS} 张图片，请先移除部分图片。` : '正在处理问题或图片，请稍后重试。');
      return;
    }
    setPlusOpen(false);
    setMenuOpen(false);
    setModelMenuOpen(false);
    captureTarget.current = activeDraftSidRef.current;
    setCapturing(true);
  };

  function endCapture(entries?: VisualRef[], error?: string) {
    const sameDraft = captureTarget.current === activeDraftSidRef.current;
    captureTarget.current = null;
    setCapturing(false);
    if (entries && sameDraft) {
      changeImages([...imageRef.current, ...entries]);
      if (!visibleRef.current) show();
      else scheduleInputFocus();
    } else {
      if (entries) showToast('err', '会话已切换，截图未添加。');
      else if (error) showToast('err', error);
      if (visibleRef.current) scheduleInputFocus();
    }
  }
  const captureLayer = capturing && <VisualCapture offset={images.length} warning={imageBlocked ? imageUnsupported : ''}
    onCancel={error => endCapture(undefined, error)} onFinish={entries => endCapture(entries)} />;

  if (!anchorReady) {
    // 球位锚点未就绪（新标签页/存储禁用/旧格式纯 '1' 镜像的首帧）：chrome.storage 只能异步读，
    // 先画默认位再跳到记忆位置是「先画错再跳对」——球与面板都不渲染，等挂载 effect 解析出
    // 最终锚点（全局记忆或默认位，含异常兜底）后一次性出现在正确位置（与 visible 同哲学：
    // 宁可晚点出现也不闪跳）。同标签页刷新（镜像有锚点）不进此分支，首帧即渲染零闪现
    return null;
  }

  // 划选图标 → 打开快捷提问小窗；编辑中点主图标 → 转移到主面板（openPanelFromLauncher）。
  // 小窗与图标共用「任一入口开启即渲染」的口径。
  const pageButton = sessionsReady && pageQuoteEnabled && !askConfirm && !editConfirm && !cmdForm
    ? <PageQuoteButton key={pageUrl} onAsk={(candidate) => quickAskRef.current?.open(candidate)} /> : null;
  // 小窗的模型不可用引导（R1）：'choose' 展开面板走现有「选择模型 →」路径；其余开设置页。
  // submitQuestion 返回的 blocked 只是 modelInfo 异步刷新间隙的兜底显示（R1 口径）。
  const quickAskModelBlocked = !modelInfo?.blocked ? null : {
    hint: modelHints[modelInfo.blocked],
    actionLabel: modelInfo.blocked === 'choose' ? '选择模型' : modelInfo.blocked === 'missing' ? '去配置模型' : '去设置',
    onAction: () => {
      if (modelInfo!.blocked === 'choose') {
        show(false);
        setTimeout(() => modelBtnRef.current?.click(), 80); // 面板渲染后展开模型切换菜单
      } else {
        openModelSettings(modelInfo.activeId);
      }
    },
  };
  const quickAsk = sessionsReady && (pageQuoteEnabled || shortcuts.quickAsk !== null)
    ? <QuickAsk
        ref={quickAskRef}
        pageUrl={pageUrl}
        panelVisible={visible}
        busy={streaming || (queue?.items.length ?? 0) > 0 || !!queue?.inflight}
        modelBlocked={quickAskModelBlocked}
        launcherRef={launcherRef}
        submit={quickAskSubmit}
      />
    : null;
  if (!visible) {
    return (
      <>
        {captureLayer}
        {pageButton}
        {quickAsk}
        <button
          class={`launcher${ballActive ? ' is-generating' : ''}`}
          ref={launcherRef}
          title="书童（点击展开，按住可拖动）"
          aria-label="展开书童"
          data-testid="ps-ball"
          {...(ballActive ? { 'data-generating': '1' } : {})}
          onPointerDown={onBallPointerDown}
          onClick={onBallClick}
        >
          <Logo class="logo" size={20} />
          {/* D5：红点 = 尚未读到的回答（读到主对话底部清除）或没看过的转写结果/失败
              （进入后台任务或读到卡片才清除；点球只展开面板不算看过，无脉动）；
              E8：活动中（生成中或任务运行中）→ is-generating 光晕呼吸（reduced-motion 下 CSS 降级为常态） */}
          {hasBallDot && <span class="ball-dot" data-testid="ball-dot" />}
        </button>
        {toast && <div class={`toast ${toast.kind}`} data-testid="ps-toast">{toast.text}</div>}
      </>
    );
  }

  const msgs = active?.messages ?? [];
  // 路 C：materials 状态带所属会话 id，只有属于当前活动会话才使用；否则按「没有材料」
  // 渲染（切换后、装载完成前短暂没有字幕行可接受，显示别的会话的字幕/快照不可接受）
  const activeMaterials = active && materials.sid === active.id ? materials.data : EMPTY_SESSION_MATERIALS;
  // 引用集（C3：与 SW 组装上下文同源的纯函数计算；引用编号 = 进入上下文的顺序号）。
  // R2：页面正文从页面记录（pageStore）合并，旧会话无记录时回退消息上的 stamp.text；
  // 路 C：字幕与弹幕快照从 materials（独立键装载）取，会话记录里已没有
  const sources: SourceEntry[] = active
    ? collectSources(active.messages, active.pinnedSources ?? [], activeMaterials.subtitleSource, undefined, activeMaterials.videoFeedback, pageStore)
    : [];
  const sourceRows: Array<{ s: SourceEntry; ref: number | null }> = [];
  {
    let n = 0;
    for (const s of sources) {
      if (s.included) n++;
      sourceRows.push({ s, ref: s.included ? n : null });
    }
  }
  const includedCount = sourceRows.filter((r) => r.s.included).length;
  /** source-trigger 文案：引用 N 项 / 视频字幕 / 文章正文 / 普通问答 */
  const sourceLabel =
    includedCount > 1
      ? `引用 ${includedCount} 项`
      : includedCount === 1
        ? sourceRows.find((r) => r.s.included)!.s.mode === 'subtitle'
          ? '视频字幕'
          : sourceRows.find((r) => r.s.included)!.s.mode === 'danmaku'
            ? '视频弹幕'
            : sourceRows.find((r) => r.s.included)!.s.mode === 'comments'
              ? '视频评论'
              : '文章正文'
        : '普通问答';
  /** 每条 AI 回复的 citation 徽标依据：最近一条用户消息的页面邮戳（无则字幕源） */
  const replyCitations: Array<PageStamp | null> = [];
  {
    let last: PageStamp | null = null;
    for (const m of msgs) {
      if (m.role === 'user') last = m.stamp ?? last;
      replyCitations.push(m.role === 'assistant' ? last : null);
    }
  }
  /** 流式状态文字的单一来源：工具动作优先于搜索阶段（两者正常不会同时出现）；null = 无进行中动作。
   *  A（状态收敛）：正文区是状态的唯一载体——头部只留「书童」标识、输入区不再有状态提示 */
  const statusLabel = toolStatus ?? (searchStage ? (searchStage === 'search' ? '正在搜索' : '正在读取网页') : null);
  const renderStatusRow = (label: string, extraStyle?: string) => (
    <span
      class="stream-status"
      role="status"
      data-testid={toolStatus ? 'stream-tool-status' : searchStage ? 'stream-search-status' : 'stream-placeholder'}
      style={extraStyle}
    >
      {label}<span class="stream-status-dots" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>
    </span>
  );
  const streamingView = streaming ? (
    <article class="answer" data-testid="stream-answer">
      <div class="answer-head">
        <span class="answer-dot" />
        <span>书童</span>
      </div>
      <ChatProgress steps={streamActivity} live />
      {/* 正文四态：①无正文无状态=占位「思考中…」②无正文有状态=占位「{状态}…」③有正文有状态=正文下方
          追加状态行（状态结束随 stream.reset/tool.status done 移除）④有正文无状态=只有正文。
          有状态行时不再挂打字光标（.stream-cursor 的伪元素会落到状态行下方，且此时并未在出字） */}
      <div class={`answer-content${streamText && !statusLabel ? ' stream-cursor' : ''}`}>
        {streamText ? (
          <>
            <div dangerouslySetInnerHTML={{ __html: renderMarkdown(streamText) }} />
            {statusLabel ? renderStatusRow(statusLabel, 'margin-top:var(--ps-space-3)') : null}
          </>
        ) : (
          renderStatusRow(statusLabel ?? '思考中')
        )}
      </div>
    </article>
  ) : null;

  // 所属对话展示运行进度与失败恢复，生成卡片后由 NoteCard 承载结果，避免重复任务卡。
  const cardTasks = tasks
    .filter((t) => (RUNNING_STAGES.includes(t.status) && (t.cardBirthSessionId ?? t.sessionId) === active?.id) || (visibleCards.has(t.id) && (t.status === 'failed' || t.status === 'cancelled')))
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
            onLocate={() => void locateTaskCard(t.id)}
            onOpenNote={(p) => void openNote(p)}
            onRetry={(id) => void retryTask(id)}
            onDelete={() => onCardDelete(t)}
            onStop={(id) => void stopTask(id)}
            stopping={stoppingIds.has(t.id)}
          />
        ))}
      </div>
    ) : null;

  /** 回复来源区（网络来源列表 + 页面引用 citation 徽标）：普通回复与带文字的笔记卡片消息共用同一片段。 */
  const renderReplySources = (m: ChatMessage, cite: PageStamp | null) => {
    const webSources = safeSearchSources(m.search);
    return (
      <>
        {!!m.images?.length && (
          <details class="answer-web-sources">
            <summary>参考图片（{m.images.length}）</summary>
            <VisualImages images={m.images} />
          </details>
        )}
        {webSources.length > 0 && (
          <details class="answer-web-sources" data-testid="answer-search-sources">
            <summary>网络来源（{webSources.length}）</summary>
            <ul>
              {webSources.map((source) => (
                <li key={source.url}>
                  <a href={source.url} target="_blank" rel="noopener noreferrer" data-testid="search-source-link">{source.title || source.url}</a>
                </li>
              ))}
            </ul>
          </details>
        )}
        {/* 来源 citation 徽标：该轮问题引用的页面（点击开 sources layer） */}
        {!m.error && m.content && (cite?.title || activeMaterials.subtitleSource) && (
          <button class="citation" onClick={() => openLayer('sources')} data-testid="btn-citation">
            <Icon name="source" size={13} />
            {cite?.title || '视频字幕'}
          </button>
        )}
      </>
    );
  };

  /** 渲染单条消息（用户=question 气泡+复制/编辑；AI=内嵌笔记卡片（可含同轮文字） 或 answer 文档排版+复制+citation+徽标）。 */
  const renderMsg = (m: ChatMessage, i: number) => {
    if (m.role === 'user') {
      const hasSentQuoteQuestion = hasQuoteQuestion(m.quotes);
      const displayQuestion = m.content.trim() ? m.content : formatQuoteQuestionBody(m.quotes);
      return (
        <div class="question-wrap">
          {m.stamp?.title ? (
            <span class="question-stamp" title={m.stamp.url}>
              {m.stamp.title}
            </span>
          ) : null}
          <VisualImages images={m.images} />
          {editingMsg?.index === i ? (
            <>
              <SentQuoteFollowups quotes={m.quotes} />
              <div class="edit-message" data-testid="msg-edit-box">
                <label class="sr" for={`message-edit-${i}`}>
                  编辑已发送的问题
                </label>
                <textarea
                  id={`message-edit-${i}`}
                  data-testid="msg-edit-input"
                  rows={4}
                  placeholder={hasSentQuoteQuestion ? '可补充整体问题（留空则保留上方逐段引用问题）' : undefined}
                  value={editingMsg.draft}
                  onInput={(e) =>
                    setEditingMsg({ index: i, draft: (e.target as HTMLTextAreaElement).value })
                  }
                  onKeyDown={(e) => {
                    // 同底部输入框：Enter 确认重生成（空内容不发），Shift+Enter 换行；Esc 取消回输入框
                    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      if (editingMsg.draft.trim() || hasSentQuoteQuestion) void onEditSave(i);
                    } else if (e.key === 'Escape' && !e.isComposing && e.keyCode !== 229) {
                      e.preventDefault();
                      setEditingMsg(null);
                      setTimeout(() => inputRef.current?.focus(), 0);
                    }
                  }}
                />
                <div>
                  <button class="secondary" onClick={() => setEditingMsg(null)} data-testid="msg-edit-cancel">
                    取消
                  </button>
                  <button
                    class="primary"
                    disabled={!editingMsg.draft.trim() && !hasSentQuoteQuestion}
                    onClick={() => void onEditSave(i)}
                    data-testid="msg-edit-save"
                  >
                    保存并重新生成
                  </button>
                </div>
              </div>
            </>
          ) : (
            <>
              {m.quotes?.length ? (
                <div class="question question-with-quotes">
                  <SentQuoteFollowups quotes={m.quotes} />
                  {displayQuestion && <div class="question-body">{displayQuestion}</div>}
                </div>
              ) : (
                m.content && <div class="question">{m.content}</div>
              )}
              <div class="user-message-actions">
                <button
                  title="复制这个问题"
                  aria-label="复制这个问题"
                  onClick={() => void onCopy([m.content, ...(m.images ?? []).map((image, index) => image.annotation ? `图 ${index + 1}：${image.annotation}` : ''), ...(m.quotes ?? []).map(({ text, question }) => [text, question].filter(Boolean).join('\n'))].filter(Boolean).join('\n\n'))}
                  data-testid={`btn-copy-user-${i}`}
                >
                  <Icon name="copy" size={13} />
                </button>
                {/* 流式中禁编辑：截断重生成与在途流并发写同一会话 */}
                {!streaming && (
                  <button
                    title="编辑（保存后按修改内容重新生成）"
                    aria-label="编辑这个问题"
                    onClick={() => setEditingMsg({ index: i, draft: m.content })}
                    data-testid={`btn-edit-user-${i}`}
                  >
                    <Icon name="edit" size={13} />
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      );
    }
    // C1：笔记卡片消息；模型同轮文字（content 去空白后非空）在卡片上方渲染，来源区与普通回复共用同一片段
    if (m.note && active) {
      const nKey = noteKeyOf(m, i);
      const hasText = !!m.content.trim();
      return (
        <article class="answer" data-mid={m.mid}>
          <div class="answer-head">
            <span class="answer-dot" />
            <span>书童</span>
          </div>
          <ChatProgress key={m.mid} steps={m.activity} />
          {hasText && (
            <>
              <div class="answer-content note-card-text" data-testid="note-card-text" data-quote-source="" data-source-mid={m.mid} dangerouslySetInnerHTML={{ __html: renderMarkdown(m.content) }} />
              {renderReplySources(m, replyCitations[i])}
            </>
          )}
          <NoteCard
            key={nKey}
            noteKey={nKey}
            sessionId={active.id}
            mid={m.mid}
            msgTs={m.ts}
            note={m.note}
            editing={editingNoteKey === nKey}
            highlighted={highlightedNoteKey === nKey}
            initialDraft={restoredNoteDraft?.noteKey === nKey ? restoredNoteDraft.draft : null}
            onStartEdit={() => {
              noteEditTouchedSeqRef.current += 1;
              setRestoredNoteDraft(null);
              setEditingNoteKey(nKey);
            }}
            onExitEdit={() => setEditingNoteKey((cur) => (cur === nKey ? null : cur))}
            onDraftChange={(dirty, nextDraft) =>
              handleNoteDraftChange(active.id, m.mid, nKey, dirty, nextDraft)
            }
            onDraftClear={() => handleNoteDraftClear(active.id, nKey)}
            registerCancelEdit={(fn) => {
              cancelNoteEditRef.current = fn;
            }}
            onSessionUpdated={applyUpdatedSession}
            onNoteSaved={(notePath, stalePreserved) =>
              markNoteSavedLocal(active.id, m.mid, nKey, notePath, stalePreserved)
            }
            onOpenNote={(p) => void openNote(p)}
            onScrollIntoView={(el) => scrollMessageChildIntoView(el, 'nearest')}
            showToast={showToast}
          />
          {m.incomplete && !m.error && (
            <div class={`incomplete-badge ${m.incomplete}`} data-testid={`badge-incomplete-${m.incomplete}`}>
              {incompleteBadgeText(m)}
            </div>
          )}
        </article>
      );
    }
    if (!m.content && !m.error && !m.incomplete && !safeSearchSources(m.search).length) return null;
    // 到达此分支的消息只来自当前会话渲染（msgs 非空 ⇒ active 非空）；显式收窄供错误区 props 使用
    if (!active) return null;
    const cite = replyCitations[i];
    return (
      <article class="answer">
        <div class="answer-head">
          <span class="answer-dot" />
          <span>书童</span>
        </div>
        <ChatProgress key={m.mid} steps={m.activity} />
        {m.content ? (
          <div
            class="answer-content"
            {...(!m.error ? { 'data-quote-source': '', 'data-testid': 'quote-source', 'data-source-mid': m.mid } : {})}
            dangerouslySetInnerHTML={{ __html: renderMarkdown(m.content) }}
          />
        ) : !m.error ? (
          <div class="answer-content">
            <span style="color:var(--ps-text-secondary)">（未生成内容）</span>
          </div>
        ) : null}
        {m.error && <AnswerError
          error={m.error}
          mid={m.mid}
          modelIssue={m.modelIssue}
          checkTaskBeforeRetry={m.checkTaskBeforeRetry}
          archived={!!m.archived}
          isLast={i === active.messages.length - 1}
          prevIsUser={active?.messages[i - 1]?.role === 'user'}
          streaming={streaming}
          editing={!!editingMsg}
          modelBlocked={!!modelInfo?.blocked}
          retrying={!!retryingMsg && retryingMsg.sid === active.id && retryingMsg.mid === m.mid}
          onRetry={() => void retryReply(m)}
          onEdit={() => {
            setEditingMsg({index: i - 1, draft: active.messages[i - 1].content});
            requestAnimationFrame(() => panelRef.current?.querySelector<HTMLTextAreaElement>(`#message-edit-${i - 1}`)?.focus());
          }}
          onOpenSettings={() => openModelSettings(m.modelIssue?.profileId)}
        />}
        {renderReplySources(m, cite)}
        {m.incomplete && !m.error && (
          <div class={`incomplete-badge ${m.incomplete}`} data-testid={`badge-incomplete-${m.incomplete}`}>
            {incompleteBadgeText(m)}
          </div>
        )}
        {m.content && (
          <div class="answer-actions">
            <button onClick={() => void onCopy(appendSearchSources(m.content, m.search))} data-testid="btn-copy">
              <Icon name="copy" size={14} />
              复制
            </button>
            {/* D7 归档入口已删；旧消息兼容：已归档记录仍显示徽标与「打开笔记」 */}
            {m.archived?.notePath ? (
              <>
                <span class="saved" data-testid="arch-done" title={m.archived.notePath}>
                  已归档
                </span>
                <button class="savebtn" onClick={() => openNote(m.archived!.notePath!)} data-testid="btn-open-note">
                  打开笔记
                </button>
              </>
            ) : m.archived ? (
              <button class="savebtn" data-testid="arch-pending" onClick={() => void locateTaskCard(m.archived!.taskId)}>
                查看笔记卡片
              </button>
            ) : null}
            <span class="answer-meta">{localDateTime(m.ts).slice(11)}</span>
          </div>
        )}
      </article>
    );
  };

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

  /** R3 任务「删除」：终态/就绪任务直接删；运行中任务先停（task.stopRunning）并轮询到终态
   *  （cancelled/failed/done）再删——防 processTask 在途读-改-写把已删记录复活（已知坑）。
   *  期间该任务按钮显示"停止中…"并禁用。 */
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

  /** 任务删除（A3 确认弹层，含"已写入笔记不受影响"文案；运行中=先停后删） */
  function onCardDelete(t: Task): void {
    setAskConfirm({
      title: '删除任务记录？',
      text: `删除「${t.title}」的任务记录。已经写入 Obsidian 的笔记不会被删除。`,
      onOk: () => void deleteTaskWithStop(t),
    });
  }

  /** 会话删除（A3 确认弹层） */
  function onSessionDelete(s: Session): void {
    setAskConfirm({
      title: '删除会话？',
      text: `删除会话「${s.title}」？删除后不可恢复。`,
      onOk: () => void onDeleteSession(s.id),
    });
  }

  /** 当前任务完整保留，最近完成只展示最近 30 项。
   *  D8：本次未看（快照）的任务排到所在分区最前，其余保持原排序；30 条上限先保未看项——
   *  未看的完成项比 30 条新的已完成更旧时也要可见（否则「⋯」亮着、点菜单却滚不到它）。 */
  const paneUnreadFirst = (list: Task[]): Task[] => {
    const head = list.filter((t) => paneUnreadIds.has(t.id));
    return head.length > 0 ? [...head, ...list.filter((t) => !paneUnreadIds.has(t.id))] : list;
  };
  const taskPaneList = paneUnreadFirst(tasks.filter((t) => RUNNING_STAGES.includes(t.status) || t.status === 'failed').sort((a, b) => b.createdAt - a.createdAt));
  const completedBase = tasks.filter((t) => !RUNNING_STAGES.includes(t.status) && t.status !== 'failed').sort((a, b) => b.updatedAt - a.updatedAt);
  const completedUnread = completedBase.filter((t) => paneUnreadIds.has(t.id));
  const completedTasks = [...completedUnread, ...completedBase.filter((t) => !paneUnreadIds.has(t.id)).slice(0, Math.max(0, 30 - completedUnread.length))];

  // ---- 渲染 ----

  // 引用编辑态目标条目（null = 普通提问态）：.composer-box 内两态互斥渲染
  const editQuote = quoteEditor ? allComposerQuotes.find((quote) => quote.id === quoteEditor.id) ?? null : null;

  return (
    <>
    {captureLayer}
    {pageButton}
    {quickAsk}
    <div
      class="panel"
      ref={panelRef}
      data-testid="ps-panel"
      onDragOver={e => {
        if (layer || quoteEditor || !e.dataTransfer || !e.isTrusted) return;
        if (e.dataTransfer.types.some(t => ['Files', 'text/html', 'text/uri-list'].includes(t))) {
          e.preventDefault();
          e.stopPropagation();
          e.dataTransfer.dropEffect = 'copy';
        }
      }}
      onDrop={e => {
        if (layer || quoteEditor || !e.dataTransfer || !e.isTrusted) return;
        const sources = visualSources(e.dataTransfer, true);
        if (!sources.length && !e.dataTransfer.files.length) return;
        e.preventDefault();
        e.stopPropagation();
        if (!sources.length) return setVisualError('请拖入图片文件。');
        inputRef.current?.focus({ preventScroll: true });
        void attach(sources);
      }}
      data-width={Math.round(effW)}
      style={{ width: `${Math.round(effW)}px` }}
    >
      <div
        class="resize-handle"
        data-testid="btn-resize"
        title="拖动调整面板宽度"
        onPointerDown={onResizePointerDown}
      />
      {/* A3 顶栏：会话标题（点开 history layer）+ 新对话 + 更多（状态点）+ 收起 */}
      <div
        class="conversation-bar"
        data-testid="ps-header"
        title="按住此处可拖动面板"
        onPointerDown={onHeaderPointerDown}
      >
        <button
          class="session-name"
          data-testid="btn-history"
          aria-label="查看会话历史"
          title="切换会话"
          onClick={() => openLayer('history')}
        >
          <span class="session-title">{active?.title || '新的对话'}</span>
          <Icon name="down" size={12} />
        </button>
        <div class="header-actions">
          <button
            class="icon-button"
            data-testid="btn-new-chat"
            aria-label="新对话"
            title="新对话"
            onClick={onNewChat}
          >
            <Icon name="plus" size={17} />
          </button>
          <button
            class={`icon-button more-button${hasPendingDot ? ' has-pending' : ''}`}
            ref={moreBtnRef}
            data-testid="btn-menu"
            aria-label={hasPendingDot ? `更多，有${menuTaskCount}项没看过的后台任务` : '更多'}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls="ps-menu"
            title="更多"
            onClick={() => setMenuOpen((v) => !v)}
          >
            <Icon name="dots" size={17} />
          </button>
          <button
            class="icon-button"
            data-testid="btn-collapse"
            aria-label="收起书童"
            title="收起 · Esc"
            onClick={toggle}
          >
            <Icon name="minus" size={17} />
          </button>
        </div>
      </div>

      {/* 更多菜单：后台任务 / 设置 */}
      {menuOpen && (
        <div class="more-menu" id="ps-menu" data-testid="ps-menu" role="menu" aria-label="更多操作">
          {/* D8：从菜单进入任务层时滚到第一条未读 */}
          <button
            role="menuitem"
            data-testid="btn-tasks"
            onClick={() => {
              openTasksScrollUnreadRef.current = true;
              openLayer('tasks');
            }}
          >
            <span>后台任务</span>
            {menuTaskCount > 0 && <span class="menu-count">{menuTaskCount}</span>}
          </button>
          <button
            role="menuitem"
            data-testid="btn-settings"
            onClick={() => {
              setMenuOpen(false);
              openSettings();
            }}
          >
            <span>设置</span>
          </button>
        </div>
      )}

      {quoteAction.selection && (
        <button
          type="button"
          class="quote-selection-action"
          data-testid="btn-quote-followup"
          ref={quoteAction.actionRef}
          style={{ left: `${quoteAction.selection.left}px`, top: `${quoteAction.selection.top}px` }}
          onPointerDown={(event) => event.preventDefault()}
          onClick={addQuoteFollowup}
        >
          <Icon name="message" size={15} />
          引用追问
        </button>
      )}

      <div class="workspace">
        {/* 消息区（回底悬浮钮以 msg-wrap 为定位基准，不随内容滚动） */}
        <div class="msg-wrap">
          <div
            class="messages"
            ref={scrollRef}
            data-testid="ps-messages"
            data-nb={pinned ? '1' : '0'}
            aria-live="off"
            tabindex={0}
            aria-label="对话消息"
            onScroll={(e) => {
              const el = e.target as HTMLDivElement;
              const top = el.scrollTop;
              if (programmaticRef.current) {
                // H1：程序滚动（钉底跟随/位置恢复/强制贴底）引发的 scroll 不视作用户
                // 意图——跳过钉底判定，仅更新基线（标志由 rAF 复位）
                lastScrollTopRef.current = top;
                return;
              }
              const atBottom = isAtMessagesBottom(el);
              if (top < lastScrollTopRef.current - 1) {
                setPinnedBoth(false); // 用户上滚回看上方 → 解除钉底（内容增长永不走到这里）
              } else if (atBottom) {
                setPinnedBoth(true); // 用户滚回底部附近 → 恢复钉底
              }
              if (atBottom) clearUnreadIfRead();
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
              // 由 scroll 的 away≤48 恢复）。仅消息容器（含其滚动链）上生效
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
            {/* A3 空态：Logo + 想问什么，直接说。+ 继续最近会话 chips */}
            {msgs.length === 0 && !streaming && (
              <div class="empty" data-testid="ps-empty">
                <Logo class="empty-logo" size={28} />
                <h2>想问什么，直接说。</h2>
                <p>关于眼前的内容，或刚想到的问题。</p>
                {perTab && sessions.length > 0 && (
                  <div class="continue-chips" data-testid="continue-chips">
                    <div class="recent-label">继续最近会话</div>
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
                    <button class="continue-more" data-testid="continue-more" onClick={() => openLayer('history')}>
                      更多 →
                    </button>
                  </div>
                )}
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
          {/* H2：未钉底且内容可滚 → 回底悬浮钮：点击滚到底 + 恢复钉底跟随 */}
          {bottomBtn && (
            <button
              class="jump-bottom"
              title="查看最新回答（回到底部，恢复跟随）"
              aria-label="查看最新回答"
              data-testid="btn-scroll-bottom"
              onClick={onScrollBottomClick}
            >
              <Icon name="down" size={12} />
              最新回答
            </button>
          )}
        </div>

        {/* 输入区：＋弹出层/自定义指令表单（composer 上方）+ composer-box（高度随内容自适应） */}
        <div class="composer-wrap" ref={composerWrapRef}>
          {plusOpen && (
            <div class="plus-pop" data-testid="plus-pop">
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
                    <Icon name="close" size={10} />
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
                  openLayer('sources');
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
                <button class="secondary" onClick={() => setCmdForm(false)}>
                  取消
                </button>
                <button class="primary" onClick={saveCustomCmd}>
                  保存
                </button>
              </div>
            </div>
          )}
          {modelInfo?.blocked && <div class="model-help" role="status" data-testid="model-help">
            <span>{modelHints[modelInfo.blocked]}</span>
            {modelInfo.blocked === 'choose' ?
              <button class="text-button" onClick={() => modelBtnRef.current?.click()}>选择模型 →</button>
              : <button class="text-button" onClick={() => openModelSettings(modelInfo.activeId)}>
                {modelInfo.blocked === 'missing' ? '去配置模型 →' : '去设置 →'}
              </button>}
          </div>}
          {/* 待发送条（R7）：composer-box 之外、两种输入态（普通/引用编辑）下都可见；队列空不渲染 */}
          <QueueBar
            queue={queue}
            open={queueListOpen}
            onToggleOpen={() => setQueueListOpen((v) => !v)}
            onResume={() => void resumeQueueManually()}
            onCancel={(itemId) => void cancelQueuedItem(itemId)}
            onOpenModelSettings={() => openModelSettings()}
          />
          <div class="composer-box">
            {/* 两态输入区（architecture §4）：引用编辑态只渲染来源行＋摘录＋追问输入框＋「完成」——
                不渲染主输入框、胶囊行与工具/发送行（任何时刻只有一个可编辑的问题输入框与一个输入容器，
                确认引用不等于发送）；普通提问态与现状完全一致。 */}
            {editQuote ? (
              <QuoteEditor
                quote={editQuote}
                initial={quoteEditor?.initial}
                onQuestion={(question) => {
                  onComposerInput(inputRefValue.current, quoteDraftRef.current.map((quote) => quote.id === editQuote.id ? { ...quote, question } : quote));
                }}
                onClose={() => {
                  setQuoteEditor(null);
                  // 编辑态下主输入框随编辑态卸载而重挂载，等渲染后再回焦（防焦点丢到 body 使 Esc 链断）
                  setTimeout(() => inputRef.current?.focus({ preventScroll: true }), 0);
                }}
                onDismiss={() => setQuoteEditor(null)}
              />
            ) : (<>
            <ComposerQuoteFollowups
              key={active?.id ?? BLANK_DRAFT_SESSION_ID}
              quotes={allComposerQuotes}
              onRemove={(id) => {
                onComposerInput(inputRefValue.current, quoteDraftRef.current.filter((quote) => quote.id !== id));
                if (quoteEditor?.id === id) setQuoteEditor(null);
                // B4：移除最后一条后胶囊消失、焦点回主输入框（现行）
                if (allComposerQuotes.length === 1) inputRef.current?.focus({ preventScroll: true });
              }}
              onEdit={editQuoteFollowup}
            />
            <VisualImages images={images} onChange={changeImages}
              onReturn={() => inputRef.current?.focus({ preventScroll: true })} />
            {!!images.length && imageBlocked && <span class="visual-status" role="alert">{imageUnsupported}</span>}
            {processing && <span class="visual-status" role="status">正在处理图片…</span>}
            {visualError && <div class="visual-status" role="alert">
              {visualError}
              <button class="text-button" onClick={() => setVisualError('')}>关闭</button>
            </div>}
            <label class="sr" for="ps-composer">
              向书童提问
            </label>
            <textarea
              id="ps-composer"
              ref={inputRef}
              data-testid="ps-composer"
              rows={1}
              placeholder="想问什么？"
              onPaste={e => {
                if (!e.isTrusted) return;
                const sources = e.clipboardData && visualSources(e.clipboardData, false);
                if (sources?.length) {
                  e.preventDefault();
                  e.stopPropagation();
                  void attach(sources);
                }
              }}
              title="Enter 发送 · Shift + Enter 换行"
              value={input}
              onInput={(e) => onComposerInput((e.target as HTMLTextAreaElement).value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  if (!imageRef.current.length || e.isTrusted) void send(input, true);
                }
              }}
            />
            <div class="composer-actions">
              <div class="composer-tools">
                <button
                  class={`plusbtn${plusOpen ? ' on' : ''}`}
                  data-testid="btn-plus"
                  aria-label="快捷指令与引用管理"
                  title="快捷指令 · 自定义指令 · 引用管理"
                  onClick={() => {
                    setPlusOpen((v) => !v);
                    setCmdForm(false);
                  }}
                >
                  <Icon name="plus" size={16} />
                </button>
                <button class="plusbtn" data-testid="btn-annotate" aria-label="截图注释" title="截图注释"
                  disabled={processing} onClick={e => { if (e.isTrusted) beginCapture.current(); }}>
                  <Icon name="capture" />
                </button>
                <input type="file" hidden multiple accept="image/*" ref={fileRef} data-testid="visual-files"
                  onChange={e => {
                    const files = Array.from(e.currentTarget.files ?? []);
                    e.currentTarget.value = '';
                    inputRef.current?.focus({ preventScroll: true });
                    void attach(files);
                  }} />
                <button class="plusbtn" data-testid="btn-image" aria-label="添加图片" title="添加图片 · 也可粘贴或拖入"
                  disabled={processing} onClick={() => fileRef.current?.click()}>
                  <Icon name="image" />
                </button>
                <button
                  class="source-trigger"
                  data-testid="btn-source-trigger"
                  aria-label="查看参考资料"
                  title="查看本次对话的参考资料"
                  onClick={() => openLayer('sources')}
                >
                  <Icon name={includedCount > 0 ? 'source' : 'message'} size={13} />
                  <span>{sourceLabel}</span>
                  <Icon name="down" size={10} />
                </button>
              </div>
              {/* A（状态收敛）：composer-status 已移除，流式状态文字唯一载体在正文区（DESIGN.md「状态与反馈」的
                  阶段说明由正文区状态行承担）。该位置恒为当前模型切换入口，流式期间也可查看/切换模型
                  （生成中切换只影响下一次请求，不打断本轮） */}
              <button
                class="source-trigger"
                ref={modelBtnRef}
                data-testid="btn-model-entry"
                aria-label={
                  activeModelEntry
                    ? `当前模型：${activeModelEntry.model}（配置「${activeModelEntry.name}」），点击切换`
                    : modelInfo
                      ? modelInfo.profiles.length ? '选择模型' : '点击打开模型设置'
                      : '正在读取模型配置'
                }
                aria-haspopup="menu"
                aria-expanded={modelMenuOpen}
                aria-controls="ps-model-menu"
                title={
                  activeModelEntry
                    ? `${activeModelEntry.name} · ${activeModelEntry.provider} · ${activeModelEntry.model}`
                    : modelInfo
                      ? modelInfo.profiles.length ? '选择模型' : '点击打开设置页「AI 模型」分类'
                      : '正在读取模型配置…'
                }
                style={{ maxWidth: '40%', minWidth: 0, marginRight: '2px' }}
                onClick={() => {
                  if (modelInfo && modelInfo.profiles.length === 0) {
                    openModelSettings();
                    return;
                  }
                  refreshModelInfo(); // 打开前取最新列表（设置页可能刚改过）
                  setModelMenuOpen((v) => !v);
                }}
              >
                <Icon name="message" size={12} />
                {/* 需求裁决：主文本显示模型名（用户据此知道当前用的什么模型；配置名相同的
                    区分在菜单里完成）。配置名/厂家完整信息保留在 title；旧数据模型名为空
                    时回退显示配置名 */}
                <span>{activeModelEntry ? (activeModelEntry.model || activeModelEntry.name) :
                  modelInfo ? modelInfo.legacyModel || (modelInfo.profiles.length ? '选择模型' : '未配置模型') : '当前模型…'}</span>
                <Icon name="down" size={10} />
              </button>
              {/* R8：生成中「停止＋发送」并存——停止保持可达（中性样式、不再占用主操作位），
                  发送在生成中用于提交排队（有文字或带追问的引用时可用；模型不可用时禁用）；
                  空闲只渲染发送按钮（现状外观） */}
              {streaming && (
                <button
                  class="stop-btn"
                  data-testid="btn-stop"
                  aria-label="停止生成"
                  title="停止生成（保留已生成部分）"
                  onClick={onStopStreaming}
                >
                  <Icon name="stop" size={17} />
                </button>
              )}
              <button
                class="send"
                data-testid="btn-send"
                aria-label="发送问题"
                title={streaming ? '加入待发送队列，当前回答完成后自动发送' : '发送问题'}
                disabled={processing || (!!images.length && imageBlocked) || !!modelInfo?.blocked || (!input.trim() && !images.length && !hasQuoteQuestion(allComposerQuotes))}
                onClick={e => { if (!imageRef.current.length || e.isTrusted) void send(input, true); }}
              >
                <Icon name="up" size={17} />
              </button>
            </div>
            </>)}
          </div>

          {/* 模型切换菜单（本轮）：向上展开覆盖消息区下沿，样式沿用更多菜单（弹出阴影/紧凑项），
              定位经内联样式覆盖 .more-menu 的顶栏锚点。列出全部已保存配置（配置名+厂家·模型+使用中），
              点击即切换；键盘 ↑↓/Home/End/Enter/Esc 完整，焦点返回按钮 */}
          {modelMenuOpen && modelInfo && modelInfo.profiles.length > 0 && (
            <div
              class="more-menu"
              id="ps-model-menu"
              data-testid="ps-model-menu"
              role="menu"
              aria-label="切换当前使用的模型配置"
              style={{
                top: 'auto',
                right: '16px',
                left: '16px',
                bottom: '100%',
                marginBottom: '6px',
                width: 'auto',
                maxHeight: '240px',
                overflowY: 'auto',
                overscrollBehavior: 'contain',
              }}
            >
              {modelInfo.profiles.map((p) => {
                const cur = p.id === modelInfo.activeId;
                return (
                  <button
                    key={p.id}
                    role="menuitemradio"
                    aria-checked={cur}
                    data-testid="model-menu-item"
                    data-mid={p.id}
                    title={`${p.name}（${p.provider} · ${p.model}）`}
                    style={{
                      // role=menuitemradio 不命中 .more-menu [role=menuitem] 选择器，布局内联对齐更多菜单
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: '8px',
                      width: '100%',
                      minHeight: '40px',
                      padding: '0 12px',
                      borderRadius: '6px',
                      textAlign: 'left',
                      fontSize: 'var(--ps-font-label)',
                      cursor: 'pointer',
                      ...(cur ? { background: 'var(--ps-surface-inset)', fontWeight: 500 } : {}),
                    }}
                    onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--ps-surface-inset)'; }}
                    onMouseLeave={(e) => { e.currentTarget.style.background = cur ? 'var(--ps-surface-inset)' : 'transparent'; }}
                    onClick={() => void switchModelProfile(p)}
                  >
                    <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>
                      {p.name}
                      <span style={{ color: 'var(--ps-text-secondary)', fontWeight: 400, marginLeft: '6px', fontSize: 'var(--ps-font-caption)' }}>
                        {p.provider} · {p.model}
                      </span>
                    </span>
                    {cur && (
                      <span style={{ color: 'var(--ps-status-success-strong)', fontSize: 'var(--ps-font-caption)', flex: 'none', whiteSpace: 'nowrap' }}>
                        使用中
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* ---- layers（.layer 全屏覆盖） ---- */}

        {/* history：最近会话列表（倒序、当前高亮、删除） */}
        {layer === 'history' && (
          <section
            class="layer"
            ref={layerRef}
            tabindex={-1}
            role="dialog"
            aria-label="会话历史"
            data-testid="ps-history-layer"
          >
            <div class="layer-top">
              <button class="icon-button" aria-label="返回对话" title="返回对话" onClick={() => closeLayer()}>
                <Icon name="back" size={17} />
              </button>
              <h2>会话历史</h2>
              <span class="layer-detail">{sessions.length ? `${sessions.length} 个会话` : ''}</span>
            </div>
            <div class="layer-content">
              <p class="layer-caption">接着聊，不用从头说起。</p>
              <h3>最近</h3>
              {sessions.length === 0 && <div class="compact-state">暂无会话</div>}
              {sessions.map((s) => (
                <div
                  class={`history-item${s.id === active?.id ? ' active' : ''}`}
                  key={s.id}
                  role="button"
                  tabindex={0}
                  data-testid="history-item"
                  data-sid={s.id}
                  onClick={() => void onSwitch(s.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      void onSwitch(s.id);
                    }
                  }}
                >
                  <Icon name="message" size={16} />
                  <span class="info">
                    <span class="history-name">{s.title}</span>
                    <span class="history-preview">
                      {(s.messages.filter((m) => m.role === 'user').at(-1)?.content ?? '新的对话').slice(0, 60)} ·{' '}
                      {localDateTime(s.updatedAt)}
                    </span>
                  </span>
                  <Icon name="chevron" size={13} class="chev" />
                  <button
                    class="history-del"
                    aria-label={`删除会话：${s.title}`}
                    title="删除会话"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSessionDelete(s);
                    }}
                  >
                    <Icon name="close" size={13} />
                  </button>
                </div>
              ))}
            </div>
          </section>
        )}

        {/* sources：本次会话来源（页面 stamp/字幕），每项「查看全文」「复制全文」，页面项 pin */}
        {layer === 'sources' && (
          <section
            class="layer"
            ref={layerRef}
            tabindex={-1}
            role="dialog"
            aria-label="参考资料"
            data-testid="ps-sources-drawer"
          >
            <div class="layer-top">
              <button class="icon-button" aria-label="返回对话" title="返回对话" onClick={() => closeLayer()}>
                <Icon name="back" size={17} />
              </button>
              <h2>参考资料</h2>
              <span class="layer-detail">本次对话</span>
            </div>
            <div class="layer-content">
              {sourceRows.length === 0 ? (
                <div class="compact-state" data-testid="sources-empty">
                  当前没有页面参考资料，可以直接提问。发送消息后，提问页面的正文会作为「引用」进入上下文：短文每轮带全文，长文只带简介、细节由书童按需读取原文；同一页面只保留最新一份正文。
                </div>
              ) : (
                <>
                  <p class="layer-caption">
                    本次对话可参考的内容（{includedCount}/{sourceRows.length} 进入上下文）。
                  </p>
                  {sourceRows.map(({ s, ref }, i) => (
                    <div
                      class="reference-item"
                      key={s.key}
                      data-testid="source-item"
                      data-included={s.included ? 'true' : 'false'}
                    >
                      <span class="reference-kind">
                        {s.mode === 'danmaku'
                          ? '视频弹幕'
                          : s.mode === 'comments'
                            ? '视频评论'
                            : s.mode === 'subtitle'
                          ? `视频字幕 · 已引入（${s.subtitleLang || '未知语言'}）`
                          : s.mode === 'selection'
                            ? '选中文字'
                            : s.mode === 'failed'
                              ? '页面正文 · 未提取到'
                              : s.long
                                ? '页面正文 · 长文'
                                : '页面正文'}
                      </span>
                      <h3>
                        {ref ? `【引用${ref}】` : ''}
                        {s.title}
                      </h3>
                      <p>
                        {s.feedback
                          ? s.feedback.coverage
                          : s.mode === 'subtitle'
                          ? `字幕 ${s.subtitleLines ?? 0} 条 · ${s.chars} 字符`
                          : s.mode === 'failed'
                            ? '未提取到正文'
                            : s.mode === 'selection'
                              ? `选中 ${s.chars} 字符`
                              : s.long
                                ? `长文 · ${s.chars} 字 · 每轮带简介`
                                : `${s.chars} 字符`}
                        {s.long && !s.pageSource?.outline?.length
                          ? ` · 自动概要${s.pageSource?.summaryState === 'pending' ? '生成中' : s.pageSource?.summaryState === 'ready' ? '已有' : '暂无'}`
                          : ''}
                        {s.truncated && !s.feedback ? ' · 已截断' : ''}
                        {s.included
                          ? s.long
                            ? ' · 简介进入上下文'
                            : ' · 进入上下文'
                          : s.excludeReason === 'over-budget'
                            ? ' · 超出预算，未进上下文'
                            : ' · 未进上下文'}
                      </p>
                      <div class="reference-actions">
                        {s.mode === 'subtitle' ? (
                          <>
                            <button
                              class="reference-open"
                              data-testid="btn-open-subtitle"
                              onClick={() => {
                                const sub = activeMaterials.subtitleSource;
                                if (sub) openSubtitlePreview(sub);
                              }}
                            >
                              查看全文
                              <Icon name="arrow" size={14} />
                            </button>
                            <button
                              class="reference-open muted"
                              title="复制进入上下文的字幕全文（截断版；完整版在字幕层复制）"
                              onClick={() => void onCopy(s.text)}
                              data-testid="btn-copy-subtitle-source"
                            >
                              <Icon name="copy" size={14} />
                              复制全文
                            </button>
                          </>
                        ) : (
                          <>
                            <button
                              class="reference-open"
                              disabled={!s.text}
                              onClick={() => {
                                setPagefullSrc(s.feedback ? { ...s, text: formatFeedbackRecords(s.feedback) } : s);
                                setPagefullPage(1); // 重开条目回到第 1 页
                                setLayer('pagefull');
                              }}
                              data-testid="btn-open-pagefull"
                            >
                              {s.feedback ? '查看已读取原文' : '查看全文'}
                              <Icon name="arrow" size={14} />
                            </button>
                            <button
                              class="reference-open muted"
                              disabled={!s.text}
                              onClick={() => void onCopy(s.feedback ? formatFeedbackRecords(s.feedback) : s.text)}
                              data-testid="btn-copy-source"
                            >
                              <Icon name="copy" size={14} />
                              {s.feedback ? '复制已读取原文' : '复制全文'}
                            </button>
                          </>
                        )}
                        {/* 页面项保留 pin（pinnedSources 持久化；字幕始终进入，无固定语义）。
                            选中文字条目（#selection 键）不提供固定：固定键经 normalizeSourceUrl
                            会剥掉 # 后缀、误钉到整页正文条目上 */}
                        {s.mode !== 'subtitle' && s.mode !== 'selection' && !s.feedback && (
                          <button
                            class={`reference-pin${s.pinned ? ' on' : ''}`}
                            data-pinned={s.pinned ? 'true' : 'false'}
                            title={
                              s.pinned
                                ? '已固定：正文始终进入上下文，点击取消'
                                : '固定：正文始终进入上下文，不被预算/轮次挤出'
                            }
                            onClick={() => onTogglePin(s.key, !s.pinned)}
                            data-testid={`src-pin-${i}`}
                          >
                            <Icon name="pin" size={12} />
                            {s.pinned ? '已固定' : '固定'}
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </>
              )}
            </div>
            <div class="layer-bottom">
              <button class="secondary" onClick={() => closeLayer()}>
                回到对话
              </button>
            </div>
          </section>
        )}

        {/* pagefull：页面正文全文（stamp.text，截断如实标注）；弹幕评论原文（路C）按每页
            200 条分段浏览——页首说明（coverage+warnings）固定、翻页只换记录段、复制全文
            仍是全部原文。记录不超过一页时不出现翻页控件，文字与原整段渲染逐字相同 */}
        {layer === 'pagefull' && pagefullSrc && (() => {
          const feedback = pagefullSrc.feedback;
          const heading = feedback ? [feedback.coverage, ...feedback.warnings].join('\n') : '';
          const pages: VideoFeedbackRecord[][] = [];
          if (feedback) {
            for (let i = 0; i < feedback.records.length; i += PAGEFULL_FEEDBACK_PAGE_SIZE) {
              pages.push(feedback.records.slice(i, i + PAGEFULL_FEEDBACK_PAGE_SIZE));
            }
          }
          const pageCount = Math.max(1, pages.length);
          const page = Math.min(Math.max(1, pagefullPage), pageCount);
          const gotoPage = (next: number) => {
            setPagefullPage(Math.min(Math.max(1, next), pageCount));
            // 翻页后回到内容区顶部（说明在最前，从说明重新读起）
            pagefullContentRef.current?.scrollTo({ top: 0 });
          };
          const pageText = feedback
            ? pages.length
              ? `${heading}\n\n${pages[page - 1]!.map((record) => formatFeedbackRecord(record, feedback, true)).join('\n\n')}`
              : heading
            : pagefullSrc.text || '（未提取到正文）';
          return (
            <section
              class="layer"
              ref={layerRef}
              tabindex={-1}
              role="dialog"
              aria-label={feedback ? '已读取原文' : '页面全文'}
              data-testid="ps-pagefull-layer"
            >
              <div class="layer-top">
                <button
                  class="icon-button"
                  aria-label="返回参考资料"
                  title="返回参考资料"
                  onClick={() => setLayer('sources')}
                >
                  <Icon name="back" size={17} />
                </button>
                <h2>{feedback ? '已读取原文' : '页面全文'}</h2>
                <span class="layer-detail">{pagefullSrc.mode === 'danmaku' ? '弹幕' : pagefullSrc.mode === 'comments' ? '评论' : pagefullSrc.mode === 'selection' ? '选区' : '正文'}</span>
              </div>
              <div class="layer-content" ref={pagefullContentRef}>
                <h3>{pagefullSrc.title}</h3>
                <div class="source-fulltext" data-testid="pagefull-text">
                  {pageText}
                </div>
                {pagefullSrc.truncated && !feedback && (
                  <p class="truncation-note" data-testid="pagefull-truncated">
                    正文过长，以上为截断后进入上下文的部分（原始 {pagefullSrc.chars} 字符）。
                  </p>
                )}
              </div>
              <div class="layer-bottom">
                {feedback && pageCount > 1 && (
                  <>
                    <button
                      class="secondary"
                      disabled={page <= 1}
                      onClick={() => gotoPage(page - 1)}
                      data-testid="btn-pagefull-prev"
                    >
                      上一页
                    </button>
                    <span class="layer-page-indicator" data-testid="pagefull-page-indicator">
                      第 {page} / {pageCount} 页
                    </span>
                    <button
                      class="secondary"
                      disabled={page >= pageCount}
                      onClick={() => gotoPage(page + 1)}
                      data-testid="btn-pagefull-next"
                    >
                      下一页
                    </button>
                    <span class="spacer" />
                  </>
                )}
                <button class="secondary" onClick={() => void onCopy(pagefullSrc.text)} data-testid="btn-copy-pagefull">
                  复制全文
                </button>
              </div>
            </section>
          );
        })()}

        {/* transcript：字幕逐行 [mm:ss] + 复制全部 + 存入 Obsidian（subtitle.save 原样） */}
        {layer === 'transcript' && subPreview && (
          <section
            class="layer"
            ref={layerRef}
            tabindex={-1}
            role="dialog"
            aria-label="视频字幕"
            data-testid="subtitle-preview"
          >
            <div class="layer-top">
              <button
                class="icon-button"
                aria-label="返回参考资料"
                title="返回参考资料"
                onClick={() => setLayer('sources')}
                data-testid="btn-subtitle-close"
              >
                <Icon name="back" size={17} />
              </button>
              <h2>视频字幕</h2>
              <span class="layer-detail">
                {subPreview.src.lang || '未知语言'} ·{' '}
                {subPreview.text ? subPreview.text.split('\n').length : subPreview.src.lines} 行
              </span>
            </div>
            <div class="layer-content">
              <h3>{subPreview.src.title}</h3>
              <p class="layer-caption">带时间戳的字幕，供核对、复制或保存。</p>
              {subPreview.partial && (
                <div class="sub-warn" data-testid="subtitle-partial-warn">
                  {subPreview.reason
                    ? `未能取回完整字幕（${subPreview.reason}），以下为已进入上下文的截断版（复制/保存按此内容进行）`
                    : '未能取回完整字幕，以下为已进入上下文的截断版（复制/保存按此内容进行）'}
                </div>
              )}
              <div data-testid="subtitle-lines">
                {subPreview.loading ? (
                  <div class="sub-loading">正在取回完整字幕…</div>
                ) : (
                  subPreview.text.split('\n').map((ln, i) => {
                    // 行格式与 formatSubtitleText 同款：[mm:ss] 内容（小时级视频分钟可达三位数）
                    const m = /^(\[\d{1,3}:\d{2}])\s?(.*)$/.exec(ln);
                    return (
                      <div class="transcript-row" key={i}>
                        {m && <time>{m[1]}</time>}
                        <span>{m ? m[2] : ln}</span>
                      </div>
                    );
                  })
                )}
              </div>
            </div>
            <div class="layer-bottom">
              <button
                class="secondary"
                disabled={subPreview.loading || !subPreview.text}
                onClick={() => void onCopySubtitle(subPreview.text)}
                data-testid="btn-copy-subs"
              >
                <Icon name="copy" size={15} />
                复制字幕
              </button>
              <span class="spacer" />
              <button
                class="primary"
                disabled={subSaving || subPreview.loading || !subPreview.text}
                onClick={() => void onSaveSubtitle(subPreview.src, subPreview.text)}
                data-testid="btn-save-subs"
              >
                <Icon name="save" size={15} />
                {subSaving ? '正在存入…' : '存入 Obsidian'}
              </button>
            </div>
          </section>
        )}

        {/* tasks：任务卡列表（createdAt 倒序，A3 task-card 形态）+ 全屏打开 */}
        {layer === 'tasks' && (
          <section
            class="layer"
            ref={layerRef}
            tabindex={-1}
            role="dialog"
            aria-label="后台任务"
            data-testid="ps-tasks-layer"
          >
            <div class="layer-top">
              <button class="icon-button" aria-label="返回对话" title="返回对话" onClick={() => closeLayer()}>
                <Icon name="back" size={17} />
              </button>
              <h2>后台任务</h2>
              <span class="layer-detail">{tasks.length ? `${tasks.length} 项` : ''}</span>
            </div>
            <div class="layer-content">
              <p class="layer-caption">点击卡片定位到对应会话的笔记卡片。删除只移除任务记录，已写入 Obsidian 的笔记不受影响。</p>
              {tasks.length === 0 && (
                <div class="compact-state" data-testid="tasks-empty">
                  还没有任务。
                  <br />
                  回到对话，试试「把这个视频转成笔记」。
                </div>
              )}
              {taskPaneList.length > 0 && <h3>当前任务</h3>}
              {taskPaneList.map((t) => (
                <TaskCard
                  key={t.id}
                  task={t}
                  auditOpen={auditOpen.has(t.id)}
                  onToggleAudit={() => toggleAudit(t.id)}
                  onLocate={() => void locateTaskCard(t.id)}
                  onOpenNote={(p) => void openNote(p)}
                  onRetry={(id) => void retryTask(id)}
                  onDelete={() => onCardDelete(t)}
                  onStop={(id) => void stopTask(id)}
                  stopping={stoppingIds.has(t.id)}
                  unreadMark={paneUnreadIds.has(t.id)}
                />
              ))}
              {completedTasks.length > 0 && <h3>最近完成</h3>}
              {completedTasks.map((t) => (
                <TaskCard
                  key={t.id}
                  task={t}
                  auditOpen={auditOpen.has(t.id)}
                  onToggleAudit={() => toggleAudit(t.id)}
                  onLocate={() => void locateTaskCard(t.id)}
                  onOpenNote={(p) => void openNote(p)}
                  onDelete={() => onCardDelete(t)}
                  unreadMark={paneUnreadIds.has(t.id)}
                />
              ))}
            </div>
            <div class="layer-bottom">
              <button class="secondary" onClick={openTaskConsole} data-testid="btn-tasks-fullscreen">
                全屏打开
              </button>
            </div>
          </section>
        )}

        {toast && (
          <div class={`toast ${toast.kind}`} data-testid="ps-toast">
            {toast.text}
          </div>
        )}
      </div>

      {/* 通用确认弹层（任务/会话删除） */}
      {askConfirm && (
        <div class="confirm-overlay" data-testid="ask-confirm-overlay">
          <div class="confirm-box" role="dialog" aria-modal="true" aria-label={askConfirm.title}>
            <h2>{askConfirm.title}</h2>
            <p>{askConfirm.text}</p>
            <div>
              <button
                class="secondary"
                ref={askCancelRef}
                autoFocus
                onClick={() => setAskConfirm(null)}
                data-testid="ask-confirm-cancel"
              >
                取消
              </button>
              <button
                class="primary"
                onClick={() => {
                  const a = askConfirm;
                  setAskConfirm(null);
                  a.onOk();
                }}
                data-testid="ask-confirm-ok"
              >
                确认
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 编辑丢弃确认弹层（含"不再提醒"） */}
      {editConfirm && (
        <div class="confirm-overlay" data-testid="edit-confirm-overlay">
          <div class="confirm-box" data-testid="edit-confirm" role="dialog" aria-modal="true" aria-label="从这里重新回答？">
            <h2>从这里重新回答？</h2>
            <p class="confirm-text">
              此消息之后还有 <b>{editConfirm.afterCount}</b> 条内容
              {editConfirm.archivedCount > 0 && (
                <span class="warn">
                  （含 {editConfirm.archivedCount} 条已归档回复——Obsidian 笔记不会被删，但面板将失去关联）
                </span>
              )}
              ，保存后将全部丢弃，并按修改后的问题重新生成回答。
            </p>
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
            <div>
              <button
                class="secondary"
                ref={askCancelRef}
                onClick={() => {
                  setEditConfirm(null);
                }}
                data-testid="edit-confirm-cancel"
              >
                取消
              </button>
              <button class="primary" onClick={onEditConfirmOk} data-testid="edit-confirm-ok">
                丢弃并重生成
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
    </>
  );
}

/** 存入失败提示的「内容保留」补语（BUG-02 修复）：连接类错误经 translateRestError 已自带
 *  「笔记内容已保留，可重试」，其余错误（如写入超时）没有——统一在此补齐，避免重复拼接。 */
function withRetainedHint(message: string): string {
  return message.includes('已保留') ? message : `${message}（笔记内容已保留，可重试）`;
}

interface NoteEditDraft {
  title: string;
  body: string;
  sourceUrl: string;
  sourceType: 'web' | 'bilibili';
  date: string;
  tags: string;
}

/** 从卡片数据构造原位编辑表单的 6 字段基线（旧卡片缺省日期时回退消息时间，与预览所见即所得） */
function makeNoteEditDraft(note: NoteCardData, msgTs: number): NoteEditDraft {
  return {
    title: note.title,
    body: note.body,
    sourceUrl: note.sourceUrl ?? '',
    sourceType: note.sourceType === 'bilibili' ? 'bilibili' : 'web',
    date: note.date !== undefined ? note.date.trim() : localDateTime(msgTs),
    tags: normalizeNoteTags(note.tags).join(', '),
  };
}

/** 检查编辑态 6 个字段是否有任一改动（用于取消与 Esc 提示） */
function isNoteDraftDirty(draft: NoteEditDraft, init: NoteEditDraft): boolean {
  return (
    draft.title !== init.title ||
    draft.body !== init.body ||
    draft.sourceUrl !== init.sourceUrl ||
    draft.sourceType !== init.sourceType ||
    draft.date !== init.date ||
    draft.tags !== init.tags
  );
}

/** 统一内嵌笔记卡片：聊天流内预览、原位编辑（含元信息）与存入 Obsidian 的唯一载体。
 *  视觉与交互遵循 DESIGN.md 6.1 卡片基础规格、3.2 内容排版、7.2 焦点与滚动、7.4 内容保护与反馈。 */
function NoteCard({
  noteKey,
  sessionId,
  mid,
  msgTs,
  note,
  editing,
  highlighted,
  initialDraft,
  onStartEdit,
  onExitEdit,
  onDraftChange,
  onDraftClear,
  registerCancelEdit,
  onSessionUpdated,
  onNoteSaved,
  onOpenNote,
  onScrollIntoView,
  showToast,
}: {
  noteKey: string;
  sessionId: string;
  mid?: string;
  msgTs: number;
  note: NoteCardData;
  editing: boolean;
  highlighted: boolean;
  initialDraft?: NoteEditDraftData | null;
  onStartEdit: () => void;
  onExitEdit: () => void;
  onDraftChange?: (dirty: boolean, draft: NoteEditDraftData) => void;
  onDraftClear?: () => void;
  registerCancelEdit: (fn: (() => void) | null) => void;
  onSessionUpdated: (session: Session) => void;
  onNoteSaved: (notePath?: string, stalePreserved?: boolean) => void;
  onOpenNote: (notePath: string) => void;
  onScrollIntoView: (el: HTMLElement | null) => void;
  showToast: (kind: 'ok' | 'err', text: string) => void;
}) {
  const [draft, setDraft] = useState<NoteEditDraft>(() =>
    initialDraft ? { ...initialDraft } : makeNoteEditDraft(note, msgTs),
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [editSaving, setEditSaving] = useState(false);
  const [editError, setEditError] = useState('');

  const cardRef = useRef<HTMLDivElement | null>(null);
  const titleInputRef = useRef<HTMLInputElement | null>(null);
  const editBtnRef = useRef<HTMLButtonElement | null>(null);
  const savingRef = useRef(false);
  const draftRef = useRef<NoteEditDraft>(draft);
  draftRef.current = draft;
  const editInitRef = useRef<NoteEditDraft>(makeNoteEditDraft(note, msgTs));
  const initialDraftRef = useRef<NoteEditDraftData | null | undefined>(initialDraft);
  initialDraftRef.current = initialDraft;
  const onDraftChangeRef = useRef(onDraftChange);
  onDraftChangeRef.current = onDraftChange;
  const onDraftClearRef = useRef(onDraftClear);
  onDraftClearRef.current = onDraftClear;
  const noteRef = useRef(note);
  noteRef.current = note;
  const msgTsRef = useRef(msgTs);
  msgTsRef.current = msgTs;

  function updateDraft<K extends keyof NoteEditDraft>(key: K, value: NoteEditDraft[K]): void {
    const next: NoteEditDraft = { ...draftRef.current, [key]: value };
    draftRef.current = next;
    setDraft(next);
    const dirty = isNoteDraftDirty(next, editInitRef.current);
    onDraftChangeRef.current?.(dirty, next);
  }

  // 进入编辑态：以当前最新卡片内容作为基线（恢复草稿时保留原卡片基线，展示暂存草稿），
  // 滚动到可见并聚焦首字段（DESIGN.md 7.2）。
  // 用 layout effect：首次 paint 前同步初始化，杜绝"点编辑后首帧立即输入"被异步重置的竞态
  // （BUG-01 修复）；聚焦前检查当前焦点是否已落在卡片内（Shadow DOM 用 root.activeElement），
  // 用户已自行切到其他字段输入时不再抢回标题框
  useLayoutEffect(() => {
    if (!editing) return;
    const base = makeNoteEditDraft(noteRef.current, msgTsRef.current);
    editInitRef.current = base;
    const init = initialDraftRef.current ? { ...initialDraftRef.current } : base;
    draftRef.current = init;
    setDraft(init);
    setEditError('');
    const cancelFn = () => {
      const dirty = isNoteDraftDirty(draftRef.current, editInitRef.current);
      setEditError('');
      onDraftClearRef.current?.();
      onExitEdit();
      if (dirty) showToast('ok', '已放弃未保存的修改');
      setTimeout(() => editBtnRef.current?.focus({ preventScroll: true }), 0);
    };
    registerCancelEdit(cancelFn);
    requestAnimationFrame(() => {
      onScrollIntoView(cardRef.current);
      const root = cardRef.current?.getRootNode();
      const active = root && 'activeElement' in root ? root.activeElement : document.activeElement;
      const insideCard = active instanceof Node && !!cardRef.current?.contains(active);
      if (!insideCard) titleInputRef.current?.focus({ preventScroll: true });
    });
    return () => {
      registerCancelEdit(null);
    };
  }, [editing]);

  const isSavedLocked = note.status === 'saved';

  /** 存笔记（note.save）：同步 ref 锁防同毫秒连点；已存入未改时禁用；失败持续保留错误与恢复提示，笔记内容不动 */
  async function handleSaveNote(): Promise<void> {
    if (savingRef.current || isSavedLocked) return;
    if (!mid) {
      setSaveError('未找到对应的笔记卡片，请重新打开会话后重试');
      return;
    }
    savingRef.current = true;
    setSaving(true);
    try {
      const r = (await chrome.runtime.sendMessage({
        type: 'note.save',
        sessionId,
        mid,
      })) as { ok: boolean; notePath?: string; stalePreserved?: boolean; message?: string };
      if (r?.ok) {
        setSaveError('');
        onNoteSaved(r.notePath, r.stalePreserved);
        if (r.stalePreserved === true) {
          showToast(
            'ok',
            r.notePath
              ? `旧版已存入 ${r.notePath}；卡片已保留最新编辑，可再次点击「存笔记」`
              : '旧版已存入；卡片已保留最新编辑',
          );
        } else {
          showToast('ok', r.notePath ? `已存入 Obsidian：${r.notePath}` : '已存入 Obsidian');
        }
      } else {
        setSaveError(r?.message ?? '未知错误');
      }
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  }

  /** 原位编辑保存（note.updateCard）：用返回 session 刷新本地并退回预览态 */
  async function handleSaveEdit(): Promise<void> {
    if (editSaving) return;
    const cur = draftRef.current;
    const title = cur.title.trim();
    const body = cur.body;
    if (!title || !body.trim()) return;
    if (!mid) {
      setEditError('缺少消息标识，无法更新卡片。请刷新页面后重试');
      return;
    }
    const sourceUrl = cur.sourceUrl.trim();
    const sourceType = cur.sourceType;
    const date = cur.date.trim();
    const tags = normalizeNoteTags(cur.tags);
    setEditSaving(true);
    try {
      const r = (await chrome.runtime.sendMessage({
        type: 'note.updateCard',
        sessionId,
        mid,
        title,
        body,
        sourceUrl,
        sourceType,
        date,
        tags,
      })) as { ok: boolean; session?: Session; changed?: boolean; message?: string };
      if (r?.ok) {
        setEditError('');
        onDraftClearRef.current?.();
        if (r.session) onSessionUpdated(r.session);
        onExitEdit();
        showToast('ok', r.changed === false ? '内容未修改' : '已保存修改');
        setTimeout(() => editBtnRef.current?.focus({ preventScroll: true }), 0);
      } else {
        setEditError(r?.message ?? '未知错误');
      }
    } catch (e) {
      setEditError(e instanceof Error ? e.message : String(e));
    } finally {
      setEditSaving(false);
    }
  }

  function handleCancelEdit(): void {
    const dirty = isNoteDraftDirty(draftRef.current, editInitRef.current);
    setEditError('');
    onDraftClearRef.current?.();
    onExitEdit();
    if (dirty) showToast('ok', '已放弃未保存的修改');
    setTimeout(() => editBtnRef.current?.focus({ preventScroll: true }), 0);
  }

  const titleInputId = `note-edit-title-${noteKey}`;
  const sourceInputId = `note-edit-source-${noteKey}`;
  const typeInputId = `note-edit-type-${noteKey}`;
  const dateInputId = `note-edit-date-${noteKey}`;
  const tagsInputId = `note-edit-tags-${noteKey}`;
  const bodyInputId = `note-edit-body-${noteKey}`;

  const trimmedSource = note.sourceUrl?.trim() ?? '';
  const sourceTypeLabel = note.sourceType === 'bilibili' ? 'B站视频' : '网页';
  const displayDate = note.date !== undefined ? note.date.trim() : localDateTime(msgTs);
  const displayTags = normalizeNoteTags(note.tags);

  return (
    <div
      ref={cardRef}
      class={`note-card${highlighted ? ' is-highlighted' : ''}`}
      data-testid="note-card"
      data-status={note.status}
      data-note-key={noteKey}
      data-mid={mid ?? ''}
      data-note-task-id={note.taskId ?? ''}
    >
      <div class="note-card-head">
        <span class="tag note-card-badge">{editing ? '编辑笔记' : '笔记卡片'}</span>
        {!editing && (
          <h4 class="note-card-title" title={note.title}>
            {note.title || '未命名笔记'}
          </h4>
        )}
      </div>

      {editing ? (
        <div class="note-card-edit" data-testid="note-edit-form">
          <div class="note-card-edit-field">
            <label class="note-card-field-label" for={titleInputId}>
              标题
            </label>
            <input
              ref={titleInputRef}
              id={titleInputId}
              type="text"
              class="field"
              value={draft.title}
              placeholder="输入笔记标题"
              disabled={editSaving}
              onInput={(e) => updateDraft('title', (e.target as HTMLInputElement).value)}
              data-testid="note-edit-title"
            />
          </div>
          <div class="note-card-edit-meta">
            <div class="note-card-edit-field">
              <label class="note-card-field-label" for={sourceInputId}>
                来源链接
              </label>
              <input
                id={sourceInputId}
                type="text"
                class="field"
                value={draft.sourceUrl}
                placeholder="https://..."
                disabled={editSaving}
                onInput={(e) => updateDraft('sourceUrl', (e.target as HTMLInputElement).value)}
                data-testid="note-edit-source"
              />
            </div>
            <div class="note-card-edit-row">
              <div class="note-card-edit-field is-type">
                <label class="note-card-field-label" for={typeInputId}>
                  来源类型
                </label>
                <select
                  id={typeInputId}
                  class="field"
                  value={draft.sourceType}
                  disabled={editSaving}
                  onChange={(e) =>
                    updateDraft('sourceType', (e.currentTarget as HTMLSelectElement).value === 'bilibili' ? 'bilibili' : 'web')
                  }
                  data-testid="note-edit-type"
                >
                  <option value="web">网页</option>
                  <option value="bilibili">B站视频</option>
                </select>
              </div>
              <div class="note-card-edit-field is-date">
                <label class="note-card-field-label" for={dateInputId}>
                  日期
                </label>
                <input
                  id={dateInputId}
                  type="text"
                  class="field"
                  value={draft.date}
                  placeholder="YYYY-MM-DD HH:mm"
                  disabled={editSaving}
                  onInput={(e) => updateDraft('date', (e.target as HTMLInputElement).value)}
                  data-testid="note-edit-date"
                />
              </div>
            </div>
            <div class="note-card-edit-field">
              <label class="note-card-field-label" for={tagsInputId}>
                标签
              </label>
              <input
                id={tagsInputId}
                type="text"
                class="field"
                value={draft.tags}
                placeholder="多个标签用逗号分隔，留空不打标"
                disabled={editSaving}
                onInput={(e) => updateDraft('tags', (e.target as HTMLInputElement).value)}
                data-testid="note-edit-tags"
              />
            </div>
          </div>
          <div class="note-card-edit-field">
            <label class="note-card-field-label" for={bodyInputId}>
              正文（Markdown）
            </label>
            <textarea
              id={bodyInputId}
              class="field note-card-edit-body"
              rows={10}
              value={draft.body}
              placeholder="输入 Markdown 正文"
              disabled={editSaving}
              onInput={(e) => updateDraft('body', (e.target as HTMLTextAreaElement).value)}
              data-testid="note-edit-body"
            />
          </div>
          {editError && (
            <div class="note-card-error" role="alert" data-testid="note-edit-error">
              保存修改失败：{editError}。当前编辑仍保留，可调整后重试「保存」或点「取消」返回。
            </div>
          )}
          <div class="note-card-actions">
            <button
              type="button"
              class="primary"
              disabled={editSaving || !draft.title.trim() || !draft.body.trim()}
              onClick={() => void handleSaveEdit()}
              data-testid="note-edit-save"
            >
              {editSaving ? '保存中…' : '保存'}
            </button>
            <button
              type="button"
              class="secondary"
              disabled={editSaving}
              onClick={handleCancelEdit}
              data-testid="note-edit-cancel"
            >
              取消
            </button>
          </div>
        </div>
      ) : (
        <>
          <div class="note-card-meta" data-testid="note-card-meta">
            <div class="note-meta-row">
              <span class="note-meta-label">来源</span>
              {trimmedSource ? (
                /^https?:\/\//i.test(trimmedSource) ? (
                  <a
                    class="note-meta-value note-meta-source note-meta-link"
                    href={trimmedSource}
                    target="_blank"
                    rel="noopener noreferrer"
                    title={trimmedSource}
                    data-testid="note-meta-source"
                  >
                    {trimmedSource}
                  </a>
                ) : (
                  <span class="note-meta-value note-meta-source" title={trimmedSource} data-testid="note-meta-source">
                    {trimmedSource}
                  </span>
                )
              ) : (
                <span class="note-meta-value note-meta-empty" data-testid="note-meta-source">
                  未填写
                </span>
              )}
            </div>
            <div class="note-meta-pair">
              <div class="note-meta-item">
                <span class="note-meta-label">类型</span>
                <span class="note-meta-value" data-testid="note-meta-type">
                  {sourceTypeLabel}
                </span>
              </div>
              <div class="note-meta-item">
                <span class="note-meta-label">日期</span>
                {displayDate ? (
                  <span class="note-meta-value note-meta-date" data-testid="note-meta-date">
                    {displayDate}
                  </span>
                ) : (
                  <span class="note-meta-value note-meta-empty" data-testid="note-meta-date">
                    未填写
                  </span>
                )}
              </div>
            </div>
            <div class="note-meta-row">
              <span class="note-meta-label">标签</span>
              <div class="note-meta-tags" data-testid="note-meta-tags">
                {displayTags.length > 0 ? (
                  displayTags.map((t) => (
                    <span class="tag note-meta-tag" key={t}>
                      {t}
                    </span>
                  ))
                ) : (
                  <span class="note-meta-empty">无</span>
                )}
              </div>
            </div>
          </div>
          <div
            class="note-card-body answer-content"
            data-testid="note-card-body"
            dangerouslySetInnerHTML={{
              __html: note.body ? renderMarkdown(note.body) : '<p class="note-card-empty">（正文为空）</p>',
            }}
          />
          <div
            class={`note-card-status ${isSavedLocked ? 'is-saved' : 'is-draft'}`}
            data-testid="note-card-status"
          >
            {isSavedLocked ? (
              <>
                <span class="note-card-status-tag">已存入</span>
                {note.notePath && (
                  <>
                    <span class="note-card-sep" aria-hidden="true">·</span>
                    <span class="note-card-path" title={note.notePath}>
                      {note.notePath}
                    </span>
                  </>
                )}
                {note.savedAt && (
                  <>
                    <span class="note-card-sep" aria-hidden="true">·</span>
                    <span class="note-card-time">{localDateTime(note.savedAt).slice(5, 16)}</span>
                  </>
                )}
              </>
            ) : note.notePath ? (
              <>
                <span class="note-card-status-tag">未存入（有新修改）</span>
                <span class="note-card-sep" aria-hidden="true">·</span>
                <span class="note-card-path" title={note.notePath}>
                  上次：{note.notePath}
                </span>
                {note.savedAt && (
                  <>
                    <span class="note-card-sep" aria-hidden="true">·</span>
                    <span class="note-card-time">{localDateTime(note.savedAt).slice(5, 16)}</span>
                  </>
                )}
              </>
            ) : (
              <span class="note-card-status-tag">未存入</span>
            )}
          </div>
          {saveError && (
            <div class="note-card-error" role="alert" data-testid="note-card-error">
              存入失败：{withRetainedHint(saveError)}
            </div>
          )}
          <div class="note-card-actions">
            <button
              type="button"
              class="secondary"
              ref={editBtnRef}
              disabled={saving}
              onClick={onStartEdit}
              data-testid="note-edit"
            >
              <Icon name="edit" />
              编辑
            </button>
            <button
              type="button"
              class="primary"
              disabled={saving || isSavedLocked}
              title={
                isSavedLocked
                  ? '已存入 Obsidian；编辑内容后可另存新副本，或直接发消息指令存入'
                  : note.notePath
                    ? '将最新修改另存为带时间戳的新文件，不会覆盖原文件'
                    : '存入 Obsidian'
              }
              onClick={() => void handleSaveNote()}
              data-testid="note-save"
            >
              <Icon name="save" />
              {saving ? '存入中…' : isSavedLocked ? '已存入' : '存笔记'}
            </button>
            {note.notePath && (
              <button
                type="button"
                class="text-button note-card-open"
                disabled={saving}
                title={isSavedLocked ? note.notePath : `打开上次存入的笔记：${note.notePath}`}
                onClick={() => onOpenNote(note.notePath!)}
                data-testid="note-open"
              >
                打开笔记
              </button>
            )}
          </div>
        </>
      )}
    </div>
  );
}

/** 审计轨迹列表（任务卡片展开区使用） */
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
      {(task.steps ?? []).length === 0 && <div class="step">（无轨迹记录）</div>}
    </div>
  );
}

/** R4/A3 任务卡（对话流按 D2 锚点插入 + tasks layer 列表共用）：整卡 task-open 覆盖按钮
 *  点击定位对应会话内的笔记卡片；删除右上角 32px（与停止/重新转写/打开笔记同级不嵌套）；
 *  「轨迹 ▾」可展开审计轨迹。运行中任务在所属对话与后台任务列表中均可停止。
 *  unreadMark 仅任务层传入（D8「本次未读」快照）：渲染「未读」徽标并落 data-unread 供
 *  菜单入口滚动定位；对话流里的任务卡不受影响。 */
function TaskCard({
  task,
  auditOpen,
  onToggleAudit,
  onLocate,
  onOpenNote,
  onRetry,
  onDelete,
  onStop,
  stopping = false,
  unreadMark = false,
}: {
  task: Task;
  auditOpen: boolean;
  onToggleAudit: () => void;
  onLocate: () => void;
  onOpenNote: (notePath: string) => void;
  onRetry?: (taskId: string) => void;
  onDelete: () => void;
  /** 停止运行中的任务 */
  onStop?: (taskId: string) => void;
  stopping?: boolean;
  /** D8：任务层「本次未读」标记（关层即清，由快照而非已看表驱动） */
  unreadMark?: boolean;
}) {
  const t = task;
  const running = RUNNING_STAGES.includes(t.status);
  const hint =
    t.status === 'ready' || t.status === 'review'
      ? '定位笔记卡片'
      : t.status === 'done'
        ? '定位笔记卡片'
        : '定位对应会话';
  const detail =
    t.status === 'done' && t.notePath
      ? `已存入 Obsidian · ${t.notePath}`
      : t.status === 'ready' || t.status === 'review'
        ? '笔记卡片已生成，点击定位'
        : t.status === 'cancelled'
          ? '已停止，未写入'
          : t.status === 'failed'
            ? `失败：${t.error ?? '未知原因'}`
            : taskStageDesc(t);
  return (
    <article
      class="task-card"
      data-testid="task-card"
      data-task-id={t.id}
      data-status={t.status}
      {...(unreadMark ? { 'data-unread': '1' } : {})}
    >
      <button
        class="task-open"
        aria-label={`${hint}：${t.title}`}
        title={hint}
        onClick={onLocate}
      />
      <div class="task-header">
        <span>{t.title}</span>
        {unreadMark && <span class="task-unread" data-testid="task-unread">未读</span>}
        <span class={`task-status ${t.status}`}>{TASK_STATUS_LABEL[t.status]}</span>
      </div>
      <p>
        {t.kind === 'chat' ? '对话整理' : '视频笔记'} · {detail}
      </p>
      <span class="task-hint">
        {hint}
        <Icon name="chevron" size={12} />
      </span>
      <div class="task-actions">
        {running && onStop && (
          <button
            class="text-button"
            title="停止该任务（已生成的部分会保留）"
            disabled={stopping}
            onClick={(e) => {
              e.stopPropagation();
              onStop(t.id);
            }}
            data-testid="btn-task-stop"
          >
            {stopping ? '停止中…' : '停止'}
          </button>
        )}
        {t.status === 'done' && t.notePath && (
          <button
            class="text-button"
            onClick={(e) => {
              e.stopPropagation();
              onOpenNote(t.notePath!);
            }}
            data-testid="btn-card-open-note"
          >
            打开笔记
          </button>
        )}
        {t.status === 'failed' && onRetry && (
          <button
            class="text-button"
            title="重新转写：重跑管线，只重失败步骤"
            onClick={(e) => {
              e.stopPropagation();
              onRetry(t.id);
            }}
            data-testid="btn-card-retry"
          >
            重新转写
          </button>
        )}
      </div>
      {/* 删除（A3 确认弹层；运行中=先停后删） */}
      <button
        class="task-delete"
        aria-label={`删除任务：${t.title}`}
        title={running ? '停止并删除该任务' : '删除该任务'}
        onClick={(e) => {
          e.stopPropagation();
          onDelete();
        }}
        data-testid="btn-task-delete"
      >
        <Icon name="close" size={13} />
      </button>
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
    </article>
  );
}

/** 任务运行态的阶段说明（任务卡说明与画布运行详情视图共用；waiting-rest 单列文案） */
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
