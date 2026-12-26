import type { Settings } from './types';

/** chrome.storage.local 键名（统一 ps. 前缀）
 *  会话/任务为记录级键：KEYS.sessions / KEYS.tasks 是 id 有序数组（索引），
 *  单条记录存放在 sessionKey(id) / taskKey(id)。chrome.storage 对不同键的 set 天然原子，
 *  不同标签页并发写各自记录互不覆盖（索引只在做成员变更时读改写 + 校验重试）。 */
export const KEYS = {
  settings: 'ps.settings',
  /** 会话索引（string[]，创建序）；单会话记录在 ps.s.<id>（旧版为整表 map，启动时自动迁移） */
  sessions: 'ps.sessions',
  activeSessionId: 'ps.activeSessionId',
  /** 任务索引（string[]，入队序 = 消费序）；单任务记录在 ps.t.<id>（旧版 ps.tasks 为整表 map + ps.taskOrder） */
  tasks: 'ps.tasks',
  ui: 'ps.ui',
  quickCommands: 'ps.quickCommands',
  /** 任务「已看」表（Record<taskId, number>）：提醒（面板状态点/计数、悬浮球红点、工具栏角标）
   *  的逐任务落盘——ready（转写完成）与 failed（失败）只有「进入后台任务」或在对话里读到
   *  笔记卡片才算看过（D2）；重新排队清条目（D3）。旧时间界键 ps.taskAckAt 已退役 */
  taskCardSeen: 'ps.taskCardSeen',
  /** 「已看」表口径的一次性升级标记（D4）：首次以新版运行时把当时全部 ready/failed 任务记为
   *  已看，只提醒之后新出现的。用户机器上 ps.taskCardSeen 键已存在（可能为空表），不能拿键
   *  的存在性当标记，须用本键（写 true 即迁移完成，多标签页并发写同值幂等） */
  taskSeenMigrated: 'ps.taskCardSeenMigrated',
  /** 路C 材料搬家的一次性标记：首次以新版运行时把会话记录里旧内联的 subtitleSource/videoFeedback
   *  与消息上的 search.output 搬进各自独立键（ps.sub./ps.fb./ps.srch.）。搬家没轮到也能用
   * （读取处处回落旧位置），标记只决定启动时是否还要遍历（写 true 即搬完，与数据同一原子 set） */
  materialsMigrated: 'ps.materialsMigrated',
  /** F3：连接验证状态（llm/rest 各自 {at, ok, baseUrl?, model?, apiKeyFp?}；apiKeyFp 为 key 指纹非明文），
   *  修改字段（含 API Key）后转"待重新验证" */
  verifyState: 'ps.verifyState',
  /** F1：用户已完成首次配置向导（避免无 LLM key 用户被反复拉回向导） */
  wizardDone: 'ps.wizardDone',
  /** F1：向导表单自动暂存草稿（AI 字段 + REST 字段 + 当前步骤号；含 API Key，
   *  只存本机 chrome.storage.local，不进 storage.sync）。向导完成或对应步骤测试通过后清除 */
  wizardDraft: 'ps.wizardDraft',
} as const;

/** 单会话记录键 */
export function sessionKey(id: string): string {
  return `ps.s.${id}`;
}

/** 单任务记录键 */
export function taskKey(id: string): string {
  return `ps.t.${id}`;
}

/** 空白新鲜态会话草稿 ID（对应键 ps.d.__blank__） */
export const BLANK_DRAFT_SESSION_ID = '__blank__';

/** 单会话草稿键。
 *  每个会话独立占用一个 chrome.storage.local 键（ps.d.<sessionId>），与 ps.s.<id> 同风格，
 *  不同标签页/不同会话并发写草稿天然原子隔离；空白新鲜态使用 ps.d.__blank__。 */
export function draftKey(sessionId: string): string {
  return `ps.d.${sessionId}`;
}

/** 单会话页面正文记录键（R2：整页正文不入消息，按会话一键、按归一化 URL 存最新一份）。
 *  与 ps.s.<id> 同风格独立成键：会话记录每次追加消息整体重写，大正文放会话记录会把
 *  写放大放大到每轮几百 KB；独立键只在抓到新正文时写一次，会话列表读取完全不碰它。
 *  会话删除/过期清理时级联删除（对照 deleteSessionDraft）。 */
export function pagesKey(sessionId: string): string {
  return `ps.pages.${sessionId}`;
}

/** 单会话字幕原文键（路C：字幕原文不入会话记录，与 ps.pages.<id> 同理——全文＋时间戳
 *  索引放会话记录会被每次消息追加/列表读取整键重写）。引入字幕时写、换视频覆盖、
 *  消息编辑截断或删除会话时 remove/级联删除。读取处处回落旧内联字段（未搬家的旧对话）。 */
export function subtitleKey(sessionId: string): string {
  return `ps.sub.${sessionId}`;
}

/** 单会话弹幕评论快照键（路C：快照数组整键存取，按逻辑 key 去重、新快照追加在末尾）。
 *  保存进度只写本键（不再整条会话重写）；会话删除/过期清理级联删除。 */
export function feedbackKey(sessionId: string): string {
  return `ps.fb.${sessionId}`;
}

/** 单会话搜索原始记录键（路C：Record<mid, 协议项数组>，按助手消息 mid 取该轮完整记录）。
 *  消息落盘时 output 恒置空、queries 随消息写；本键由后台在发出终态消息前写入，
 *  会话删除/过期清理/消息编辑截断级联清理。 */
export function searchTraceKey(sessionId: string): string {
  return `ps.srch.${sessionId}`;
}

/** 单会话待发送队列键（queue.op submit/dispatch 的排队状态，QueueState 整键存取）。
 *  与 ps.s.<id> 同风格独立成键：不同标签页并发提交天然原子隔离；会话删除/过期清理时
 *  级联删除（对照 deleteSessionDraft）。队列全空时删键，「没有键」与「空状态」等价。 */
export function queueKey(sessionId: string): string {
  return `ps.q.${sessionId}`;
}

/** 待发送队列上限（条）：忙时 submit 入队保持顺序，达到上限后直接拒绝（mode:'full'），
 *  不覆盖旧项、不丢用户输入（输入框草稿由界面保留） */
export const QUEUE_MAX_ITEMS = 10;

export const DEFAULT_SETTINGS: Settings = {
  /** 新建配置的 URL 与模型名初始为空，由用户/预设选择填充（占位提示在界面层） */
  llmBaseUrl: '',
  llmApiKey: '',
  llmModel: '',
  restPort: 27123,
  restApiKey: '',
  noteDir: '11_Generate/',
  sessionRetentionDays: 30,
  autoExpand: false,
  pageQuoteButton: true,
  /** 会话按页面绑定默认开：换页面（URL 变了）即新会话，避免上一个页面的上下文串进下一个页面造成污染 */
  sessionPerTab: true,
  archiveRawSubtitle: false,
  transcribePromptOverride: '',
  /** D6：任务系统通知默认全关（状态由悬浮球红点与任务 Tab 徽标呈现） */
  taskNotifications: false,
  obsidianVaultName: '',
};

/** 页面邮戳正文截断上限（字符）——保险丝：只防把整站文字抓进来的坏页面，不再是常规工作区。
 *  整页提问与用户框选共用同一上限。正文超过长文阈值（LONG_TEXT_THRESHOLD）时请求侧只带简介，
 *  全文留在页面记录（ps.pages.<sessionId>）供按需读取。 */
export const STAMP_TEXT_LIMIT = 200_000;

/** 长文阈值（字符）：≤ 此值每次提问把全文带给模型（既有行为，只是上限提高）；
 *  > 此值每次只带一份不调用模型的简介（章节大纲＋开头＋页面导语＋规模说明），细节由模型
 *  通过 read_chat_reference 按章节/关键词/游标读取原文。 */
export const LONG_TEXT_THRESHOLD = 20_000;

/** 长文简介块的字符预算（也是长文条目在引用预算里的计账字符数） */
export const BRIEF_MAX_CHARS = 3_500;
/** 简介里「正文开头」一段的字符数 */
export const BRIEF_OPENING_CHARS = 600;
/** 简介里章节目录最多列出的条数（超出写「另有 M 个小节未列出」） */
export const BRIEF_CATALOG_MAX = 60;

/** 引用块（页面正文）总字符预算。
 *  理由：GLM 系列 128k 上下文窗口下 36000 字符（约 2 万 token）兼顾长正文与首 token 延迟；
 *  免费档 TPM 分钟级限流由既有 429 退避（0/30/90/180s）兜底，不在此重复压缩。固定页不受此预算限制。 */
export const SOURCE_CONTEXT_BUDGET = 36000;


/** Local REST 不可达时的轮询间隔（ms） */
export const REST_POLL_INTERVAL = 5000;

/** 内置默认转写提示词 */
export const DEFAULT_TRANSCRIBE_PROMPT = `你是一位专业的笔记整理师。下面是一段视频的口语字幕（含时间轴）。
请将其转写为一篇结构清晰的书面笔记，要求：
1. 去除时间轴噪声、口头禅、重复语句；
2. 按内容逻辑分节，使用 Markdown 二级/三级标题组织；
3. 完整保留关键事实、数据、概念、结论与各部分的论证脉络，不得虚构内容；
4. 篇幅与字幕的信息量相称：内容充实的视频应写成完整详尽的笔记（通常不少于 1500 字），不要过度压缩成摘要；
5. 开头用 2-3 句话概括全片主旨；
6. 直接输出 Markdown 正文，不要输出代码块包裹，不要重复标题。`;

/** 快捷指令预设 */
export const QUICK_COMMANDS = [
  { id: 'summarize', label: '页面总结', prompt: '请总结这个页面的核心内容，分点输出。' },
] as const;

/** 流式回答的状态文字：书童执行工具期间，浮窗按工具名显示对应动作（未登记的工具用兜底文案） */
export const TOOL_STATUS_LABELS: Record<string, string> = {
  import_subtitle: '正在提取字幕',
  read_chat_reference: '正在查阅会话资料',
  read_video_feedback: '正在读取弹幕与评论',
  inspect_page: '正在查看页面',
  view_visual: '正在查看图片',
  refresh_page: '正在重新读取网页',
  convert_video_to_note: '正在准备转笔记',
  present_note_draft: '正在整理笔记',
  save_note: '正在存入笔记',
};
export const TOOL_STATUS_FALLBACK = '正在处理';
