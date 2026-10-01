import type { Settings } from './types';

/** chrome.storage.local 键名（统一 ps. 前缀） */
export const KEYS = {
  settings: 'ps.settings',
  sessions: 'ps.sessions',
  activeSessionId: 'ps.activeSessionId',
  tasks: 'ps.tasks',
  taskOrder: 'ps.taskOrder',
  ui: 'ps.ui',
  quickCommands: 'ps.quickCommands',
  /** 用户最近一次查看任务台的时间（角标"新完成 ✓"以此为界） */
  taskAckAt: 'ps.taskAckAt',
} as const;

export const DEFAULT_SETTINGS: Settings = {
  llmBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
  llmApiKey: '',
  llmModel: 'glm-5.3-flash',
  restPort: 27123,
  restApiKey: '',
  noteDir: '11_Generate/',
  tagRulesPath: '',
  sessionRetentionDays: 30,
  autoExpand: false,
  archiveRawSubtitle: false,
  transcribePromptOverride: '',
  previewBeforeWrite: true,
};

/** 页面邮戳正文截断上限（字符） */
export const STAMP_TEXT_LIMIT = 12000;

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
