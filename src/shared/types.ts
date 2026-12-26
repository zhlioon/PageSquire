// 全扩展共享类型定义
import type { PanelShortcutAction } from './shortcuts';
import type { VideoFeedbackSnapshot } from './video-feedback';

/** 球位锚点：每轴存「距较近边的距离 + 靠哪条边」。滚动条出现/消失或窗口尺寸变化时，
 *  贴边距离不变 → 球贴边不动，根治旧视口坐标记忆被逐页 clamp 夹紧并回写的单向漂移。
 *  定义在 shared 供 storage（ps.ui.ballPos 持久层）与 content/ui-layout（换算与镜像）共用 */
export interface BallAnchor {
  ax: number;            // 距参考竖边的距离
  axEdge: 'l' | 'r';     // 参考竖边：l=左缘（ax=球左缘距视口左） r=右缘（ax=视口右缘距球左缘）
  ay: number;            // 距参考横边的距离
  ayEdge: 't' | 'b';
}

export interface ModelLimits {
  contextWindow?: number;
  maxInputTokens?: number;
  maxOutputTokens?: number;
}

export interface Settings {
  /** LLM API Base URL，如 https://open.bigmodel.cn/api/paas/v4 */
  llmBaseUrl: string;
  llmApiKey: string;
  llmModel: string;
  /** 缺省为 OpenAI Chat Completions，兼容旧设置。 */
  llmProtocol?: 'chat-completions' | 'responses' | 'messages';
  /** 当前模型配置的限值覆盖。缺省值由模型目录和本地估算提供。 */
  llmLimits?: ModelLimits;
  /** Obsidian Local REST API 端口（默认 27123） */
  restPort: number;
  restApiKey: string;
  /** 笔记目标目录（vault 相对路径，默认 11_Generate/） */
  noteDir: string;
  /** 会话自动清理天数 */
  sessionRetentionDays: number;
  /** 浮窗自动展开（切页后自动重新呼出） */
  autoExpand: boolean;
  /** 网页划选后显示追问按钮（默认开启）。 */
  pageQuoteButton?: boolean;
  /** 会话按页面绑定（设置项名沿用 sessionPerTab 以兼容旧存储）——开=每个页面独立会话：换页面
   *  （含站内跳转）开新会话、同一页面刷新续原会话、返回看过的页面恢复该页会话；关=全局共享当前会话 */
  sessionPerTab: boolean;
  /** 原始字幕归档开关 */
  archiveRawSubtitle: boolean;
  /** 转写提示词覆盖（空 = 使用内置默认） */
  transcribePromptOverride: string;
  /** 任务系统通知（D6 默认关）：review 就绪/写入完成/失败/等待 Obsidian/入队回执等系统通知；
   *  关闭时任务状态由悬浮球红点与任务 Tab 徽标呈现 */
  taskNotifications: boolean;
  /** Obsidian vault 名称（用于 obsidian:// 直达笔记；空 = 打开笔记退化为复制路径） */
  obsidianVaultName?: string;
  /** 单次 LLM 请求空闲超时覆盖（ms，>0 生效）：连续这么久流上无任何输出才判超时，
   *  正在输出（哪怕很慢）不计时。缺省按用途取默认（转写 / 打标均 5 分钟）。
   *  仅供自动化测试注入故障，不在设置页暴露。 */
  llmTimeoutOverrideMs?: number;
  /** 浮窗内快捷键覆盖（动作 id → 组合键串）：未配置的动作用默认键，空串 = 禁用该动作快捷键 */
  panelShortcuts?: Partial<Record<PanelShortcutAction, string>>;
}

/** 页面邮戳提取方式 */
export type StampMode = 'page' | 'selection' | 'failed';

/** B 站观看页播放状态：captureStamp 时随邮戳采集（video 元素 + parseBiliUrl），
 *  SW 组装上下文时据此注入 system「页面状态块」；随消息持久化，天然随问题走 */
export interface BiliStampState {
  /** 当前视频标题（播放页 DOM 提取） */
  title: string;
  bvid: string;
  /** 分 P 号 */
  page: number;
  /** true=播放中，false=已暂停 */
  playing: boolean;
  /** 当前播放位置（秒） */
  position: number;
  /** 视频总时长（秒） */
  duration: number;
}

export interface PageStamp {
  title: string;
  url: string;
  /** 正文（选区优先；failed 时为空字符串，如实反映"未提取到正文"）。
   *  发送时整页提问的正文搬入页面记录（ps.pages.<sessionId>），本字段在持久化消息上置空；
   *  选区提问的文字属于提问内容，照旧保留在消息上。旧消息的 ≤12k 正文原样保留（读取路径回退兼容）。 */
  text: string;
  /** 提取方式：page=Readability/正文；selection=用户选区；failed=未能提取 */
  mode?: StampMode;
  /** 本轮网页框选同时成功采集了同页正文，记录随队列条目一起提交。 */
  selectionHasPage?: boolean;
  /** 本轮实际选区前后文。正文未直接进入上下文时用于定位选段。 */
  selectionContext?: string;
  /** 实际提取字符数（截断前的原始长度；failed=0） */
  chars?: number;
  /** 是否被 STAMP_TEXT_LIMIT 截断（当前上限 200000；旧消息为按当时 12000 上限截断） */
  truncated?: boolean;
  /** B 站观看页播放状态（非观看页/取不到播放器时不填） */
  biliState?: BiliStampState;
  /** 页面结构信息（章节大纲/页面简介，captureStamp 时提取；仅供发送时组装页面记录，
   *  不随消息持久化——记录里已有同份数据）。旧消息与选区/失败邮戳无此字段。 */
  structure?: PageStampStructure;
}

/** 章节大纲条目：start/end 为正文纯文本（邮戳/页面记录的 text 字段）中的字符区间，
 *  start 指向标题行开头（按章读取时含标题），end 为下一合格章节起点或正文末尾 */
export interface OutlineSection {
  /** 标题层级（1–6 对应 h1–h6） */
  level: number;
  /** 标题文本（去首尾空白） */
  title: string;
  start: number;
  end: number;
}

/** 页面结构信息（captureStamp 随整页正文提取；lead 识别详见 src/content/page-structure.ts） */
export interface PageStampStructure {
  /** 合格章节大纲（不足 2 个合格章节时为空数组——走"无章节结构"路径） */
  outline: OutlineSection[];
  /** 页面自带简介（导语/摘要）。识别优先级：JSON-LD 结构化描述 → 页面简介块 → 网页描述 */
  lead?: string;
  /** lead 来源：jsonld=网站结构化描述；dom=页面简介块；meta=网页描述（og/meta/excerpt） */
  leadSource?: 'jsonld' | 'dom' | 'meta';
  /** lead 与正文相同（就是正文的一部分）：简介/短文前缀里不重复输出 */
  leadInBody: boolean;
  /** 副标题（JSON-LD alternativeHeadline；可选） */
  subtitle?: string;
}

/** 页面正文记录（R2：同一会话同一网页只保留最新一份整页正文，按归一化 URL 键存于
 *  ps.pages.<sessionId>；随消息原子写入，会话删除/过期时级联清理） */
export interface PageSourceRecord {
  /** 原始 URL */
  url: string;
  /** 归一化 URL（normalizeSourceUrl），与引用集的页面键一致 */
  key: string;
  title: string;
  /** 全文（≤ STAMP_TEXT_LIMIT 截断后；章节区间以本字段为坐标系） */
  text: string;
  /** 截断前原始字符数 */
  chars: number;
  truncated: boolean;
  capturedAt: number;
  /** 章节大纲（无合格章节时缺省） */
  outline?: OutlineSection[];
  lead?: string;
  leadSource?: 'jsonld' | 'dom' | 'meta';
  leadInBody?: boolean;
  subtitle?: string;
  /** 正文哈希（SHA-256 前 16 hex，诊断用；可选） */
  bodyHash?: string;
  /** 模型概要（无章节结构长文按需生成，每篇一次、存起来复用；细节以原文为准） */
  summary?: { text: string; at: number };
  /** 概要生成状态：idle=未生成/不需要；pending=生成中；ready=可用；failed=失败（节流重试） */
  summaryState?: 'idle' | 'pending' | 'failed' | 'ready';
  /** 本次生成开始时刻（pending 僵死判定：超过 PAGE_SUMMARY_PENDING_STALE_MS 视为可重启） */
  summaryStartedAt?: number;
  /** 最近一次生成失败时刻（节流：PAGE_SUMMARY_RETRY_MS 内不重试） */
  summaryFailedAt?: number;
}

/** 联网结果的可展示信息（标题/链接/摘要片段），用于来源清单与按需回查。 */
export interface SearchSource {
  url: string;
  title?: string;
  snippet?: string;
}

export interface SearchCitation {
  url: string;
  title?: string;
  start?: number;
  end?: number;
}

export interface SearchTrace {
  /** 不含凭据、查询参数和锚点的服务地址。 */
  provider: string;
  model: string;
  sources: SearchSource[];
  citations: SearchCitation[];
  /** 原始协议项（web_search_call/reasoning/message/function_call 等）：供同轮工具衔接、
   *  read_chat_reference 按需读取完整记录及提取搜索词；不跨轮回放给模型。
   *  路 C：同轮内存照旧累积；落盘时恒为 []（原始记录搬进 ps.srch.<会话id>[mid]）。 */
  output: Array<Record<string, unknown>>;
  searched: boolean;
  /** 落盘时从 output 提取的搜索词（供每轮历史清单使用）；旧消息（未搬家）无此字段。 */
  queries?: string[];
  /** 原始记录超过保险丝（SEARCH_OUTPUT_FUSE_CHARS）未保存时为 true，回查时如实说明。 */
  outputDropped?: true;
}

export interface QuoteFollowup {
  id: string;
  text: string;
  question: string;
  sourceMid?: string;
  /** 缺省为书童回答引用。两种引用均随会话草稿保存。 */
  origin?: 'page';
  sourcePage?: { url: string; title: string };
  /** 仅供网页引用草稿保留选区位置，发送时合并为本轮邮戳的 selectionContext。 */
  nearby?: { before: string; after: string };
  /** 主动加入引用的时刻（毫秒）。 */
  at?: number;
}

export interface ChatActivity {
  label: string;
  detail?: string;
  state: 'running' | 'done' | 'failed' | 'interrupted' | 'partial';
}

export interface ChatMessage {
  images?: import('./visual').VisualRef[];
  /** 仅作临时帧的索引，页面卸载后不可用。 */
  frameKey?: string;
  /** 供用户回看，独立于正文，不参与后续提示词。 */
  activity?: ChatActivity[];
  role: 'user' | 'assistant';
  content: string;
  ts: number;
  /** 消息唯一 id（流式占位回写定位用） */
  mid?: string;
  /** 用户消息发送时的页面邮戳 */
  stamp?: PageStamp;
  /** 本轮用户主动加入的书童回答选段，依添加顺序保存。 */
  quotes?: QuoteFollowup[];
  /** 该轮助手回复失败时的错误信息 */
  error?: string;
  /** 仅在模型配置相关失败时保留原请求的配置编号，不记录服务地址和密钥。 */
  modelIssue?: { profileId?: string };
  /** 写入或转写工具已开始，断连时禁止盲重放。 */
  checkTaskBeforeRetry?: boolean;
  /** 回复不完整标志：stopped=用户主动停止（保留已生成部分）；truncated=模型输出被 max_tokens 截断；
   *  interrupted=服务端流式异常结束（sensitive/network_error 等，原始取值见 incompleteDetail，保留已生成部分） */
  incomplete?: 'stopped' | 'truncated' | 'interrupted';
  /** 流式异常结束时的服务端原始 finish_reason（仅 incomplete='interrupted' 时携带） */
  incompleteDetail?: string;
  /** 本轮联网来源与原始搜索记录（供同轮工具衔接、历史清单与 read_chat_reference 按需回查；不跨轮回放）。旧消息没有此字段。 */
  search?: SearchTrace;
  /** 已归档到 Obsidian：taskId 在入队时写入，notePath 在任务台确认写入成功后回填 */
  archived?: { taskId: string; notePath?: string };
  /** 统一笔记卡片：存在时本条消息在气泡内渲染为内嵌笔记预览卡（content 为空串，
   *  卡片文字一律以 note 为准）。旧消息没有此字段。 */
  note?: NoteCardData;
}

/** 统一笔记卡片（2026-12 收口）：聊天内嵌预览、原位编辑（含元信息）、自然语言修改与存入 Obsidian
 *  共用此唯一载体，替代旧的「任务草稿确认写入 / 对话回复直接存入」双轨。
 *  B 站转写完成后同样落成卡片进会话（全文字幕转写能力保留，连接 Obsidian 推迟到存入时刻）。 */
export interface NoteCardData {
  /** 笔记标题（纯文本，不含 #） */
  title: string;
  /** Markdown 正文（不含 H1 标题行；写入时由 composeNote 统一补标题） */
  body: string;
  /** 元信息：来源页面 URL（对应 frontmatter source） */
  sourceUrl?: string;
  /** 元信息：来源类型（对应 frontmatter source_type） */
  sourceType?: 'bilibili' | 'web';
  /** 元信息：笔记日期（YYYY-MM-DD HH:mm，对应 frontmatter date；缺省时预览取消息时间、写入取当前时间） */
  date?: string;
  /** 元信息：手动标签列表（默认空、不自动打标；仅用户手动填写时写入 frontmatter tags） */
  tags?: string[];
  /** 关联的 B 站转写任务 id（存入成功后回填任务 done + notePath；无任务关联时不填） */
  taskId?: string;
  /** draft=未存入；saved=已写入 Obsidian。同一卡片再次存入按「永不覆盖」另存时间戳新文件 */
  status: 'draft' | 'saved';
  /** 最近一次写入的 vault 相对路径（status=saved 时有值） */
  notePath?: string;
  /** 最近一次存入时间 */
  savedAt?: number;
  /** 最近一次手动编辑保存时间。「默认目标卡片」= 全部卡片中 editedAt ?? savedAt ?? 消息 ts 最大者 */
  editedAt?: number;
}

export interface Session {
  id: string;
  /** 自动命名：来源页面标题 + 时间 */
  title: string;
  createdAt: number;
  updatedAt: number;
  messages: ChatMessage[];
  /** 固定来源（C2）：归一化 URL 列表，固定页正文始终进入上下文（不被预算与轮次挤出） */
  pinnedSources?: string[];
}

/** 会话原材料（路C）：字幕原文与弹幕评论快照各自存独立键（ps.sub./ps.fb.），不再落进
 *  会话记录——它们体积大且更新频繁，放记录里会把写放大带到每条消息追加与会话列表读取。
 *  本类型只是内存态装载形状（后台 chat.start 装载、浮窗 materials 状态），旧对话未搬家时
 *  读取函数回落记录里的旧内联字段。 */
export interface SessionMaterials {
  subtitleSource?: SessionSubtitleSource;
  videoFeedback?: VideoFeedbackSnapshot[];
}

/** 会话缓存的 B 站 CC 字幕。旧会话可能只有开头。 */
export interface SessionSubtitleSource {
  /** 视频页原始 URL */
  url: string;
  bvid: string;
  cid?: number;
  page?: number;
  durationSec?: number;
  /** 视频标题 */
  title: string;
  /** 字幕语言显示名（lan_doc，如"中文（自动生成）"） */
  lang: string;
  /** 带时间戳的字幕原文（[mm:ss] 内容），供参考资料预览和按需读取。 */
  text: string;
  /** 每条字幕在 text 中的起始字符位置与时间范围。旧会话按 text 内时间戳定位。 */
  cueIndex?: [offset: number, from: number, to: number][];
  /** B 站视频章节边界（若接口提供）。旧会话缓存无此字段。 */
  chapters?: Array<{ from: number; to?: number; title: string }>;
  /** 字幕行数 */
  lines: number;
  /** 截断前原始字符数 */
  chars: number;
  truncated: boolean;
  fetchedAt: number;
}

// ===================== 消息排队引擎（queue.op，architecture §2.1） =====================

/** 队列暂停原因（paused 非空时后台 dispatch 一律拒绝；见暂停与恢复总表）。
 *  'refresh' 已移除（2026-12-24 用户决定：取消单纯刷新网页导致的暂停——提交时已存页面
 *  快照，刷新后照提交时的内容继续；读到旧数据残留的 refresh 时直接丢弃） */
export type QueuePauseReason = 'stopped' | 'failed' | 'page' | 'model' | 'session' | 'uncertain';

/** 待发送队列条目（忙时入队；内容在提交时冻结，I6） */
export interface QueueItem {
  /** 内容脚本生成：uid('q_')；提交重试沿用同一个 id（幂等键，I3） */
  id: string;
  sessionId: string;
  /** 提交时间 */
  createdAt: number;
  /** 主面板 / 快捷提问小窗 */
  source: 'panel' | 'quick';
  /** 提交时所在网页的 pageKey（去 hash 的 URL），用于「切到其他网页即暂停」 */
  pageKey: string;
  /** 提交页的标签页 id（queue.op submit 由后台注入 sender.tab.id；扩展页等无标签上下文、
   *  升级前的旧数据缺省）。R1/R2 的「提交页在岗」询问与 R3 归属转移都按这个标签身份判断，
   *  不按网址——同网址的第二页刷新不能替提交页登记暂停 */
  fromTabId?: number;
  /** 完整的用户消息（含 stamp；网页选段与追问在 quotes）——与立即发送写入的完全同形 */
  msg: ChatMessage;
  /** 整页提问时的页面正文记录（与 appendUserMessageWithPageSource 的 record 同口径） */
  record?: PageSourceRecord;
}

/** 在途项：已写入对话历史、尚未收尾（或结果未明）的那一条 */
export interface QueueInflight {
  itemId: string;
  /** 该条对应的助手占位 mid */
  mid: string;
  /** 该条用户消息的 ts（续启核对定位用） */
  userTs: number;
  /** 该条用户消息的 stamp（续启时给 pageCtx 用） */
  stamp?: PageStamp;
  source: 'panel' | 'quick';
  /** 发起提交/分发的标签页（续启归属判定；无标签页上下文时缺省）。
   *  R3 接管续启成功后改记为接管方标签页 */
  tabId?: number;
  /** 续启认领（互斥，退回修复 1/3）：resume-check → started 的续启（原负责页自己续启、
   *  手动「继续」、R3 接管）在会话锁内写入并落盘——同一在途项同一时间只有一个调度者
   *  （标签页 + 实例 id）拿到 started；别的标签页/同标签页的别的实例在认领宽限内
   *  dispatch 按 foreign 处理。收尾/退回清 inflight 时随整个对象消失，认领方完成一轮后
   *  不留残留 */
  claim?: { tabId?: number; instanceId?: string; at: number; id: string };
  at: number;
}

/** 单会话队列状态（整键存于 queueKey(sessionId)；读取一律经 readQueueState 归一化） */
export interface QueueState {
  /** 待发送，按提交顺序 */
  items: QueueItem[];
  /** 空 = 可自动执行 */
  paused: QueuePauseReason[];
  inflight?: QueueInflight;
  updatedAt: number;
}

export type TaskStatus =
  | 'queued' // 排队中
  | 'fetching' // 抓字幕
  | 'transcribing' // 转写中
  | 'tagging' // 打标中（旧管线遗留状态，仅旧任务记录可能出现，新管线不再产生）
  | 'review' // 旧版已生成卡片，读取时归一为 ready
  | 'ready' // 转写完成，笔记卡片已落入会话
  | 'writing' // 写入 Obsidian（旧管线遗留状态，仅旧任务记录可能出现）
  | 'waiting-rest' // Local REST 不可达（旧管线遗留状态，仅旧任务记录可能出现）
  | 'done'
  | 'failed'
  | 'cancelled'; // 用户放弃

export interface SubtitleLine {
  from: number;
  to: number;
  content: string;
}

/**
 * B 站视频定位：普通视频用 bvid/aid，番剧用 epId/seasonId。
 * 覆盖 /video/BV、/video/av、/bangumi/play/ep|ss、/festival/…?bvid= 等入口形态，
 * 管线 fetching 阶段统一归一化为 bvid+cid 后走既有链路。
 */
export interface BiliRef {
  bvid?: string;
  aid?: number;
  epId?: number;
  seasonId?: number;
}

export interface Task {
  id: string;
  /** 任务类型：bili=B站字幕转笔记（缺省，兼容旧数据）；chat=网页回复归档 */
  kind?: 'bili' | 'chat';
  bvid: string;
  /** av 号入口（归一化后回填 bvid，保留作诊断） */
  aid?: number;
  /** 番剧入口（归一化后回填 bvid） */
  epId?: number;
  seasonId?: number;
  /** 触发时的页面地址（番剧/活动页笔记保留原始来源链接，不拼接 /video/BV） */
  pageUrl?: string;
  /** chat 任务的来源页面 URL（写入笔记的 source；bili 任务用 pageUrl/视频 URL） */
  sourceUrl?: string;
  /** chat 任务反查会话消息：确认写入成功后回填消息 archived.notePath；
   *  会话指令入队的任务（含 bili）也记入队会话——任务卡片出生会话的持久化回退依据 */
  sessionId?: string;
  mid?: string;
  /** 分 P 号，默认 1 */
  page: number;
  title: string;
  status: TaskStatus;
  createdAt: number;
  updatedAt: number;
  attempts: number;
  error?: string;
  /** 成功后笔记落盘的 vault 相对路径 */
  notePath?: string;
  /** 抓取到的字幕（关页续跑期间暂存） */
  subtitle?: SubtitleLine[];
  subtitleLang?: string;
  /** 转写后的笔记正文（管线中间产物，用于断点续跑；review 态即预览编辑对象） */
  noteBody?: string;
  /** 预览态暂存的打标结果（用户确认后随正文一起写入） */
  draftTags?: string[];
  draftLinks?: string[];
  /** 打标降级原因（打标失败但笔记已照常写入时记录） */
  tagWarn?: string;
  /** 生成超时等情况下保留的部分结果（非成功产物，不写入笔记；重试时供参考） */
  partialBody?: string;
  /** 任务产物不完整标志：timeout=生成超时（见 partialBody）；truncated=模型输出被截断（正文已产出）；stopped=被中止 */
  incomplete?: 'timeout' | 'truncated' | 'stopped';
  /** 审计轨迹（任务卡片展开区）：管线各状态转移点追加，旧任务无此字段须容错 */
  steps?: Array<{ at: number; event: string; detail?: string }>;
  /** 卡片出生登记（D2/D3 持久化）：卡片首次进入对话流时的会话与消息数。
   *  面板内存登记随重载丢失——据此重播"出生会话===当前会话"的卡片并钉回原锚点；
   *  无任何出生信息的任务不进对话流（只走任务 Tab 角标），杜绝重载后窜卡/钉底 */
  cardBirthSessionId?: string | null;
  cardAnchor?: number;
}

/** 任务「已看」表（ps.taskCardSeen）：taskId → 看到的时刻（ms）。条目缺失 = 没看过。
 *  ready（转写完成）与 failed（失败）的提醒逐任务真源：进入后台任务（面板任务层 /
 *  全屏任务页 / 工具栏任务窗口）或在对话里读到笔记卡片才落盘（D2），重新排队清条目（D3）。
 *  面板状态点/计数、悬浮球红点与工具栏角标共用本表（详见 src/content/task-reminder.ts）。 */
export type TaskCardSeenRecord = Record<string, number>;

export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  queued: '排队中',
  fetching: '抓字幕',
  transcribing: '转写中',
  tagging: '打标中',
  review: '笔记卡片已生成',
  ready: '笔记卡片已生成',
  writing: '写入中',
  'waiting-rest': '等待 Obsidian',
  done: '已存入',
  failed: '失败',
  cancelled: '已放弃',
};
