// LLM 客户端（OpenAI 兼容 /chat/completions，SSE 流式）
import type { Settings, SearchTrace, SearchSource, SearchCitation } from '../shared/types';
import { fitsChatBudget, type ChatBudget } from './chat-budget';
import { fusedSearchOutput } from './chat-sources';

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** 仅在发给模型时为 user 消息附加本地图片，不进入文本历史。 */
  images?: string[];
  /** role='tool'：对应的工具调用 id（E5 工具结果回喂） */
  tool_call_id?: string;
  /** Anthropic 思考块原样回传，仅存在于单次工具循环内。 */
  anthropicThinking?: Array<Record<string, unknown>>;
  responsesReasoning?: Array<Record<string, unknown>>;
  /** Responses 原生工具输出：仅同一轮工具循环内原样回传；跨轮历史改为「联网搜索结果清单」，不回放。 */
  responsesOutput?: Array<Record<string, unknown>>;
  /** role='assistant'：模型本轮发起的工具调用（回喂轮原样带回，供模型衔接） */
  tool_calls?: Array<{
    id?: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

/** OpenAI function 格式工具定义（请求体 tools 字段） */
export interface LlmToolDef {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters?: Record<string, unknown>;
  };
}

/** 流中累积完成的工具调用（SSE 按 index 分片增量拼合后的完整形态） */
export interface LlmToolCall {
  id?: string;
  function: { name: string; arguments: string };
  anthropicThinking?: Array<Record<string, unknown>>;
  responsesReasoning?: Array<Record<string, unknown>>;
  responsesOutput?: Array<Record<string, unknown>>;
}

/** 服务端用量（被动采集）：仅当响应携带时返回，各字段可缺席。
 *  不主动向请求体添加 stream_options 等开启统计的字段，兼容不支持该参数的旧网关。 */
export interface StreamUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/** 流式完成元信息 */
export interface StreamDoneMeta {
  /** SSE finish_reason（classifyFinishReason 归类）：'stop'=完整完成；'length'=输出被上限截断；
   *  'abnormal'=服务端异常结束（sensitive／content_filter／network_error 等异常取值与未知取值，
   *  原始字符串见 finishDetail）；null=无 finish_reason／空值／tool_calls 类工具结束
   *  （按完成对待或以工具路径为准，部分服务不回该字段不得误报） */
  finishReason: 'stop' | 'length' | 'abnormal' | null;
  /** finish_reason 的原始取值（仅 'abnormal' 时携带，如 'sensitive'、'network_error'） */
  finishDetail?: string;
  search?: SearchTrace;
  responsesOutput?: Array<Record<string, unknown>>;
  /** 本次调用的服务端用量（若服务端返回） */
  usage?: StreamUsage;
  /** 本次最终成功那次请求实际发出的输出上限：服务端 400 指名 max_tokens/max_output_tokens
   *  降档重试后为降档值；末档省略上限参数时不带该字段 */
  outputCap?: number;
}

/** finish_reason 归类（chat-completions 兼容层共用：流式 SSE 与无流兜底同口径）。
 *  预设覆盖 35 个 chat-completions 服务商，兼容层对 finish_reason 的写法不统一
 *  （大小写混杂、截断有 length/max_tokens 等同义写法），按大小写不敏感＋认同义写法归类：
 *  - 'stop'：正常完成（stop／end_turn／stop_sequence）；
 *  - 'length'：输出截断（length／max_tokens／max_output_tokens）；
 *  - 'abnormal'：异常结束（sensitive／network_error／content_filter／safety 等与未知值），
 *    finishDetail 保存原始字符串（不转小写，落盘供界面按原因分档）；
 *  - null：tool_calls／function_call（不改变完成判定，工具调用经 onToolCalls 走），
 *    以及空串／非字符串／null——维持现状按无 finish_reason 处理（部分服务不回该字段，不得误报）。
 *  调用方的合并优先级不受本函数影响：abnormal 优先且不被其后 stop/length 覆盖、length 覆盖 stop。 */
export function classifyFinishReason(raw: unknown): { finishReason: StreamDoneMeta['finishReason']; finishDetail?: string } {
  if (typeof raw !== 'string') return { finishReason: null };
  const key = raw.trim().toLowerCase();
  if (!key) return { finishReason: null };
  if (key === 'tool_calls' || key === 'function_call') return { finishReason: null };
  if (key === 'stop' || key === 'end_turn' || key === 'stop_sequence') return { finishReason: 'stop' };
  if (key === 'length' || key === 'max_tokens' || key === 'max_output_tokens') return { finishReason: 'length' };
  return { finishReason: 'abnormal', finishDetail: raw };
}

export interface StreamHandlers {
  /** Responses 的公开思考摘要及联网搜索，不包含推理原文、签名或加密数据。 */
  onProgress?: (outputIndex: number, step: import('../shared/types').ChatActivity) => void;
  onDelta: (text: string) => void;
  /** 完整完成或输出截断（meta.finishReason 区分），或无 finish_reason 的自然结束 */
  onDone: (full: string, meta: StreamDoneMeta) => void;
  onError: (message: string) => void;
  /** 外部中止（AbortSignal 触发），partial 为已生成部分。中止不是完成，不得伪装成 onDone */
  onAbort?: (partial: string) => void;
  /** 流式 tools：累积出完整 tool_calls 时触发（onDone 仍会随后触发，调用方自行取舍） */
  onToolCalls?: (calls: LlmToolCall[]) => void;
  onSearchStatus?: (stage: 'search' | 'read', state: 'running' | 'done' | 'failed') => void;
  onSearchMeta?: (search: SearchTrace) => void;
  /** 明确拒绝搜索声明，已降级到不带搜索的请求。 */
  onSearchUnavailable?: () => void;
  /** 任何网络数据块到达即触发（不管内容能否解析成 delta：正文/思考片段/心跳注释均算）。
   *  供调用方实现"空闲超时"——只要流还在出数据就说明没挂死，计时器据此重置。 */
  onActivity?: () => void;
}

export class LlmConfigError extends Error {}
export class LlmInputBudgetError extends Error {}

// 超长拒收的保守关键词（A5）。刻意不收裸「token」：max_tokens 降档类 400 的原文常含
// max_tokens / completion tokens，那类失败与窗口估算无关，误加窗口提示会误导用户；
// 真正的超长拒收几乎总带 context/上下文/token 超限等明确词，匹配不到就不追加。
const CONTEXT_OVERFLOW_HINT_RE = /context[ _-]?length|context[ _-]?window|maximum context|上下文|输入过长|输入太长|too many tokens|tokens?\s+exceed|token\s+limit|exceeds\s+(?:the\s+)?(?:maximum|context|allowed)|超长|超出[^.\n]{0,16}(?:上下文|token|长度)/i;
const CONTEXT_OVERFLOW_HINT = '（本次按 128K 估算上下文窗口；若该模型窗口更小，请在设置页填写『上下文总窗口』）';

/** 仅当本次预算按估算（自定义/中转地址且用户未填上下文总窗口）、服务端以 HTTP 400 拒收、
 *  且原文命中超长关键词时，在错误原文后追加设置引导；其他错误一律原样返回。 */
function withContextOverflowHint(detail: string, status: number, budget?: ChatBudget): string {
  return status === 400 && budget?.source === 'estimated' && CONTEXT_OVERFLOW_HINT_RE.test(detail)
    ? detail + CONTEXT_OVERFLOW_HINT
    : detail;
}

interface StreamOptions {
  webSearch?: boolean;
  budget?: ChatBudget;
}

function chatUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new LlmConfigError('尚未配置 LLM Base URL，请到设置页填写');
  return `${base}/chat/completions`;
}

type LlmProtocol = 'chat-completions' | 'responses' | 'messages';
export function isDeepSeekFlashResponses(settings: Settings): boolean {
  try {
    return protocolOf(settings) === 'responses' && new URL(settings.llmBaseUrl).hostname.toLowerCase() === 'api.deepseek.com'
      && /^(deepseek-flash|deepseek-v4(?:\.1)?-flash(?:-.*)?)$/i.test(settings.llmModel);
  } catch { return false; }
}

/** 已实测应带低思考档的 Responses 端点白名单：仅智谱国内 open.bigmodel.cn 且路径
 *  /api/v1（去末尾斜杠）。2026-12-08 事故：该端点 Responses 协议不带思考参数时服务端
 *  默认按最高档思考，且思考计入 max_output_tokens，glm-5.3-flash 把 4,096 输出上限
 *  全部用于思考、正文 0 字；2026-12-09 实测带 reasoning:{effort:'low'} 后 139,288 token
 *  输入仅思考 9 个 token 即出完整总结（官方文档称 low 映射 high，实测思考量已接近 0）。
 *  海外 api.z.ai 同名接口及 MiniMax、DeepSeek、Kimi 等其他厂家的 Responses 接口是否
 *  接受该字段未核实，一律不带。是否 responses 协议由调用处判断；入参为空串或不合法
 *  URL 时返回 false，不抛异常。 */
export function isVerifiedResponsesLowEffort(baseUrl: string): boolean {
  try {
    const url = new URL(baseUrl.trim());
    return url.hostname.toLowerCase() === 'open.bigmodel.cn' && url.pathname.replace(/\/+$/, '') === '/api/v1';
  } catch { return false; }
}
function protocolOf(settings: Settings): LlmProtocol {
  const protocol = (settings as Settings & { llmProtocol?: string }).llmProtocol ?? 'chat-completions';
  if (protocol !== 'chat-completions' && protocol !== 'responses' && protocol !== 'messages') {
    throw new LlmConfigError('不支持的模型接口协议，请到设置页检查');
  }
  return protocol;
}

function protocolUrl(baseUrl: string, protocol: LlmProtocol): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new LlmConfigError('尚未配置 LLM Base URL，请到设置页填写');
  return `${base}/${protocol === 'messages' ? 'messages' : protocol === 'responses' ? 'responses' : 'chat/completions'}`;
}

function jsonArgs(args: string): unknown {
  try { return JSON.parse(args || '{}'); } catch { throw new LlmConfigError('工具调用参数不是有效 JSON'); }
}

function intField(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) ? value : undefined;
}

/** 由服务端用量字段构建 usage；全部缺席时返回 undefined（不产生空对象）。 */
function buildUsage(input?: number, output?: number, total?: number): StreamUsage | undefined {
  const usage: StreamUsage = {
    ...(input === undefined ? {} : { inputTokens: input }),
    ...(output === undefined ? {} : { outputTokens: output }),
    ...(total === undefined ? {} : { totalTokens: total }),
  };
  return Object.keys(usage).length ? usage : undefined;
}

function imageBlocks(message: LlmChatMessage, protocol: LlmProtocol) {
  if (message.role !== 'user') return [];
  return (message.images ?? []).map(url => {
    const prefix = /^data:(image\/(?:png|jpeg|webp|gif));base64,/.exec(url);
    if (!prefix || prefix[0].length === url.length) throw new LlmConfigError('图片格式无效，请重新添加图片');
    if (protocol === 'messages') return {
      type: 'image', source: { type: 'base64', media_type: prefix[1], data: url.slice(prefix[0].length) },
    };
    if (protocol === 'responses') return { type: 'input_image', image_url: url };
    return { type: 'image_url', image_url: { url } };
  });
}

function openAiContent(message: LlmChatMessage, protocol: 'responses' | 'chat-completions') {
  const blocks = imageBlocks(message, protocol);
  if (!blocks.length) return message.content;
  const type = protocol === 'responses' ? 'input_text' : 'text';
  return [...(message.content ? [{ type, text: message.content }] : []), ...blocks];
}

/** 将内部消息格式转换为不同协议，回传工具调用与结果。 */
function protocolPayload(settings: Settings, messages: LlmChatMessage[], protocol: Exclude<LlmProtocol, 'chat-completions'>, tools?: LlmToolDef[], maxTokens = 32768, webSearch = false): Record<string, unknown> {
  if (protocol === 'responses') {
    const input: Record<string, unknown>[] = [];
    for (const message of messages) {
      if (message.role === 'tool') {
        input.push({ type: 'function_call_output', call_id: message.tool_call_id, output: message.content });
      } else if (message.responsesOutput?.length) {
        input.push(...message.responsesOutput);
      } else {
        input.push(...(message.responsesReasoning ?? []));
        if (message.content || !message.tool_calls?.length) input.push({ role: message.role, content: openAiContent(message, protocol) });
        for (const call of message.tool_calls ?? []) input.push({ type: 'function_call', call_id: call.id, name: call.function.name, arguments: call.function.arguments });
      }
    }
    const functions = tools?.map(t => ({ type: 'function', name: t.function.name, description: t.function.description, parameters: t.function.parameters ?? { type: 'object', properties: {} }, strict: false })) ?? [];
    const deepseekFlash = isDeepSeekFlashResponses(settings);
    const searchTools = webSearch ? (deepseekFlash ? [{ type: 'deepseek_web_search' }, { type: 'deepseek_read_url' }] : [{ type: 'web_search' }]) : [];
    return { model: settings.llmModel, input, stream: true, max_output_tokens: maxTokens, store: false,
      ...(new URL(settings.llmBaseUrl).hostname === 'api.openai.com' ? { include: ['reasoning.encrypted_content'] } : {}),
      // 白名单端点必须显式压低思考档（依据见 isVerifiedResponsesLowEffort）；放在
      // protocolPayload 内，使实际发送与 fitsLlmRequest 预算校验用同一份请求体。
      ...(isVerifiedResponsesLowEffort(settings.llmBaseUrl) ? { reasoning: { effort: 'low' } } : {}),
      ...(functions.length || searchTools.length ? { tools: [...functions, ...searchTools], tool_choice: 'auto' } : {}) };
  }
  const system = messages.filter(m => m.role === 'system').map(m => m.content).join('\n\n');
  const converted: Array<{ role: 'user' | 'assistant'; content: Array<Record<string, unknown>> }> = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const blocks: Array<Record<string, unknown>> = m.role === 'tool'
      ? [{ type: 'tool_result', tool_use_id: m.tool_call_id, content: m.content }]
      : [ ...(m.anthropicThinking ?? []), ...(m.content ? [{ type: 'text', text: m.content }] : []), ...(m.tool_calls ?? []).map(t => ({ type: 'tool_use', id: t.id, name: t.function.name, input: jsonArgs(t.function.arguments) })) ];
    blocks.push(...imageBlocks(m, protocol));
    if (!blocks.length) blocks.push({ type: 'text', text: '' });
    const last = converted[converted.length - 1];
    if (last?.role === role) last.content.push(...blocks); else converted.push({ role, content: blocks });
  }
  return { model: settings.llmModel, messages: converted, max_tokens: maxTokens, stream: true, ...(system ? { system } : {}),
    ...(tools?.length ? { tools: tools.map(t => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters ?? { type: 'object', properties: {} } })) } : {}) };
}

function searchProvider(settings: Settings): string {
  const url = new URL(settings.llmBaseUrl);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}
function searchRejection(detail: string): boolean {
  return /(?:web[_ -]?search|deepseek_web_search)/i.test(detail) && /(?:unsupported|not supported|not available|invalid tool|unrecognized|unknown tool|不支持|暂不支持|无效的?工具)/i.test(detail);
}

/** cap 字段名：'max_completion_tokens' 比 'max_tokens' 长 11 字符。
 *  部分服务端拒绝 max_tokens 并指名要求 max_completion_tokens（见 streamChat 降级重试），
 *  预算校验必须对两种字段名的最终序列化形态都放行，避免降级重试时被 serializeRequest 拦下。 */
type CapField = 'max_tokens' | 'max_completion_tokens';

function chatCompletionsPayload(settings: Settings, messages: LlmChatMessage[], tools?: LlmToolDef[], cap?: number, capField: CapField = 'max_tokens'): Record<string, unknown> {
  return {
    model: settings.llmModel,
    messages: messages.map(message => {
      if (!message.images) return message;
      const { images: _images, ...rest } = message;
      return { ...rest, content: openAiContent(message, 'chat-completions') };
    }),
    stream: true,
    reasoning_effort: 'low',
    ...(cap === undefined ? {} : { [capField]: cap }),
    ...(tools?.length ? { tools } : {}),
  };
}

// 图片用量随供应商与尺寸变化，按每张 1536 token 预留。只替换协议图片块，
// 正文和工具结果中的任何字符串仍按原文计入。预检和实际请求共用此路径。
function fitsPayload(budget: ChatBudget, body: Record<string, unknown>): boolean {
  const field = 'input' in body ? 'input' : 'messages';
  const rows = body[field] as { role?: string; content?: unknown }[];
  let imageTokens = 0;
  const projected = rows.map(row => {
    if (row.role !== 'user' || !Array.isArray(row.content)) return row;
    const content = row.content.map(block => {
      if (!['image', 'image_url', 'input_image'].includes(block.type)) return block;
      imageTokens += 1536;
      return { type: block.type };
    });
    return { ...row, content };
  });
  if (!imageTokens) return fitsChatBudget(budget, body);
  return fitsChatBudget({ ...budget, inputTokens: budget.inputTokens - imageTokens }, { ...body, [field]: projected });
}

export function fitsLlmRequest(settings: Settings, messages: LlmChatMessage[], tools: LlmToolDef[] | undefined, options: StreamOptions & { budget: ChatBudget }): boolean {
  const protocol = protocolOf(settings);
  const cap = options.budget.outputTokens;
  if (protocol === 'chat-completions') {
    // 两种 cap 字段名都须通过：服务端要求降级到 max_completion_tokens 时字段名更长，
    // 若只按 max_tokens 放行，重试请求会在边界处被 serializeRequest 拒绝。
    return fitsPayload(options.budget, chatCompletionsPayload(settings, messages, tools, cap, 'max_tokens'))
      && fitsPayload(options.budget, chatCompletionsPayload(settings, messages, tools, cap, 'max_completion_tokens'));
  }
  const search = protocol === 'responses' && !!options.webSearch;
  return fitsPayload(options.budget, protocolPayload(settings, messages, protocol, tools, cap, search))
    && (!search || fitsPayload(options.budget, protocolPayload(settings, [NO_SEARCH_MESSAGE, ...messages], protocol, tools, cap)));
}

function serializeRequest(body: Record<string, unknown>, budget?: ChatBudget): string {
  if (budget && !fitsPayload(budget, body)) {
    throw new LlmInputBudgetError('本次请求超过模型的输入预算。请缩小提问范围，或在模型设置中核对 Token 上限。');
  }
  return JSON.stringify(body);
}

const NO_SEARCH_MESSAGE: LlmChatMessage = { role: 'system', content: '当前模型的联网搜索不可用。如果用户要求联网搜索或需要实时信息，请明确说明无法联网核实，不要假称已搜索；其他问题正常回答。' };

async function streamOtherProtocol(settings: Settings, messages: LlmChatMessage[], handlers: StreamHandlers, protocol: Exclude<LlmProtocol, 'chat-completions'>, signal?: AbortSignal, tools?: LlmToolDef[], options?: StreamOptions): Promise<void> {
  const url = protocolUrl(settings.llmBaseUrl, protocol);
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (protocol === 'messages') { headers['x-api-key'] = settings.llmApiKey; headers['anthropic-version'] = '2023-06-01'; }
  else headers.Authorization = `Bearer ${settings.llmApiKey}`;
  let res: Response | null = null;
  let failureDetail = '';
  // 最终成功那次请求实际发出的输出上限（400 指名上限被拒降档后为降档值），经 onDone 带出
  let outputCap: number | undefined;
  const provider = searchProvider(settings);
  let webSearch = protocol === 'responses' && !!options?.webSearch;
  let searchUnavailable = false;
  let actualMessages = messages;
  const caps = options?.budget
    ? [...new Set([options.budget.outputTokens, Math.min(options.budget.outputTokens, 1024)])]
    : [32768, 8192, 1024];
  try {
    for (const maxTokens of caps) {
      res = await fetch(url, { method: 'POST', headers, body: serializeRequest(protocolPayload(settings, actualMessages, protocol, tools, maxTokens, webSearch), options?.budget), signal });
      if (res.ok) { outputCap = maxTokens; break; }
      failureDetail = await errDetail(res);
      if (res.status === 400 && webSearch && searchRejection(failureDetail)) {
        webSearch = false;
        searchUnavailable = true;
        actualMessages = [NO_SEARCH_MESSAGE, ...messages];
        // 搜索被拒后改发不带搜索的请求：仍在同一档上限内，outputCap 不变
        res = await fetch(url, { method: 'POST', headers, body: serializeRequest(protocolPayload(settings, actualMessages, protocol, tools, maxTokens, false), options?.budget), signal });
        if (res.ok) { outputCap = maxTokens; break; }
        failureDetail = await errDetail(res);
      }
      if (res.status !== 400 || !/max_tokens|max_output_tokens/i.test(failureDetail)) break;
    }
  } catch (e) {
    if (e instanceof LlmInputBudgetError) throw e;
    if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) { handlers.onAbort?.(''); return; }
    throw new Error(`无法连接 LLM 服务：${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res || !res.ok) throw new Error(`LLM 返回 HTTP ${res?.status ?? 0}：${withContextOverflowHint(failureDetail, res?.status ?? 0, options?.budget)}`);
  if (!res.body) throw new Error('模型未返回可读取的响应流');
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', full = '';
  // 明确拒绝搜索时，展示确定的状态，不依赖模型遵循提示词。
  if (searchUnavailable) {
    handlers.onSearchUnavailable?.();
    full = '当前模型不支持联网搜索，以下回答未联网核实。\n\n';
    handlers.onDelta(full);
  }
  let finishReason: StreamDoneMeta['finishReason'] = null;
  // 异常结束时的原始 stop_reason（messages 协议 refusal/pause_turn，2026-12）
  let finishDetail: string | undefined;
  let terminal = false;
  // 被动采集服务端用量（响应携带才有，请求体不做任何开启统计的改动）
  let usage: StreamUsage | undefined;
  const calls = new Map<number, LlmToolCall>();
  const thinking = new Map<number, Record<string, unknown>>();
  const reasoning = new Map<number, Record<string, unknown>>();
  const responseItems = new Map<number, Record<string, unknown>>();
  const activeSearchItems = new Map<number, 'search' | 'read'>();
  const summaries = new Map<number, string>();
  const summaryLimit = 4096;
  function progressItem(index: number, item: any, running = false) {
    if (!handlers.onProgress || !Number.isInteger(index)) return;
    if (item?.type === 'reasoning') {
      // 只接收协议明确标出的可展示摘要，忽略 content / encrypted_content。
      const parts = Array.isArray(item.summary) ? item.summary : [];
      const summary = parts.filter((p: any) => p?.type === 'summary_text' && typeof p.text === 'string')
        .map((p: any) => p.text).join('\n').trim() || summaries.get(index);
      if (summary) handlers.onProgress(index, {
        label: '思考摘要', state: running ? 'running' : item.status === 'incomplete' ? 'partial' : 'done',
        detail: summary.length > summaryLimit ? summary.slice(0, summaryLimit) + '…（摘要截断）' : summary,
      });
      if (!running) summaries.delete(index);
    } else if (item?.type === 'web_search_call') {
      const read = item.action?.type === 'open_page' || item.action?.type === 'find_in_page';
      const query = item.action?.query;
      handlers.onProgress(index, {
        label: read ? '读取网页' : '联网搜索',
        state: running ? 'running' : item.status === 'failed' ? 'failed' : item.status === 'completed' ? 'done' : 'partial',
        ...(!read && typeof query === 'string' ? { detail: query.length > 160 ? query.slice(0, 160) + '…' : query } : {}),
      });
    }
  }
  const trace: SearchTrace = { provider, model: settings.llmModel, sources: [], citations: [], output: [], searched: false };
  let sawSearch = false;
  const snapshot = (): SearchTrace => {
    const output = [...responseItems.entries()].sort((a,b)=>a[0]-b[0]).map(([,item])=>item);
    // 协议项本身不截断；超过保险丝（路C，SEARCH_OUTPUT_FUSE_CHARS）时不保存原始记录——
    // output 清空、outputDropped 如实标注，搜索词仍提取出来供每轮历史清单使用。
    return { ...trace, sources: trace.sources.slice(0,50), citations: trace.citations.slice(0,100), ...fusedSearchOutput(output) };
  };
  function addSource(value: any): void {
    const url = typeof value?.url === 'string' ? value.url : typeof value?.link === 'string' ? value.link : '';
    if (!/^https?:\/\//i.test(url)) return;
    const source: SearchSource = { url, ...(typeof value.title === 'string' && value.title ? {title:value.title} : {}), ...(typeof value.snippet === 'string' && value.snippet ? {snippet:value.snippet.slice(0, 2000)} : {}) };
    const existing = trace.sources.findIndex(x => x.url === url);
    if (existing < 0) trace.sources.push(source);
    else trace.sources[existing] = { ...trace.sources[existing], ...source };
  }
  function addCitation(annotation: any): void {
    const v = annotation?.url_citation ?? annotation;
    if (annotation?.type !== 'url_citation' || typeof v?.url !== 'string' || !/^https?:\/\//i.test(v.url)) return;
    const citation: SearchCitation = { url:v.url, ...(typeof v.title === 'string' && v.title ? {title:v.title} : {}), ...(typeof v.start_index === 'number' ? {start:v.start_index} : {}), ...(typeof v.end_index === 'number' ? {end:v.end_index} : {}) };
    if (!trace.citations.some(c=>c.url===citation.url && c.start===citation.start && c.end===citation.end)) trace.citations.push(citation);
    addSource(v);
  }
  function inspectItem(item: any): void {
    if (item?.type === 'web_search_call') {
      sawSearch = true;
      if (item.status === 'completed' && (!item.action?.type || item.action.type === 'search')) trace.searched = true;
      for (const s of [...(Array.isArray(item.action?.sources) ? item.action.sources : []), ...(Array.isArray(item.sources) ? item.sources : []), ...(Array.isArray(item.action?.results) ? item.action.results : []), ...(Array.isArray(item.results) ? item.results : [])]) addSource(s);
      if (item.page) addSource(item.page);
    }
    if (item?.type === 'message' && Array.isArray(item.content)) for (const c of item.content) for (const a of Array.isArray(c.annotations) ? c.annotations : []) addCitation(a);
  }
  let streamError: string | null = null;
  function processEvent(event: string) {
    const payload = event.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n');
    if (!payload || payload === '[DONE]') return;
    let v: any;
    try { v = JSON.parse(payload); } catch { return; }
    if (v.type === 'error' || v.type === 'response.failed') { streamError = v.error?.message ?? v.response?.error?.message ?? '模型返回流式错误'; return; }
    if (protocol === 'messages') {
      if (v.type === 'message_stop') terminal = true;
      // message_start 带输入用量（message.usage.input_tokens）与初始输出；message_delta 带累计输出
      if (v.type === 'message_start') usage = buildUsage(intField(v.message?.usage?.input_tokens), intField(v.message?.usage?.output_tokens)) ?? usage;
      if (v.type === 'content_block_start' && v.content_block?.type === 'thinking') thinking.set(v.index, { type: 'thinking', thinking: v.content_block.thinking ?? '', signature: v.content_block.signature ?? '' });
      if (v.type === 'content_block_start' && v.content_block?.type === 'redacted_thinking') thinking.set(v.index, { type: 'redacted_thinking', data: v.content_block.data });
      if (v.type === 'content_block_start' && v.content_block?.type === 'tool_use') calls.set(v.index, { id: v.content_block.id, function: { name: v.content_block.name ?? '', arguments: v.content_block.input && Object.keys(v.content_block.input).length ? JSON.stringify(v.content_block.input) : '' } });
      if (v.type === 'content_block_delta') {
        if (v.delta?.type === 'text_delta' && typeof v.delta.text === 'string') { full += v.delta.text; handlers.onDelta(v.delta.text); }
        if (v.delta?.type === 'input_json_delta') { const call = calls.get(v.index); if (call) call.function.arguments += v.delta.partial_json ?? ''; }
        const block = thinking.get(v.index);
        if (block && v.delta?.type === 'thinking_delta') block.thinking = String(block.thinking ?? '') + String(v.delta.thinking ?? '');
        if (block && v.delta?.type === 'signature_delta') block.signature = String(block.signature ?? '') + String(v.delta.signature ?? '');
      }
      if (v.type === 'message_delta') {
        // stop_reason 归类（2026-12 流异常收尾）：max_tokens=截断、refusal=安全拒绝、
        // pause_turn=模型暂停内容未完——后两者是异常结束（半截内容），不得伪装成完成；
        // end_turn/stop_sequence/tool_use 等其余取值维持现状按 stop
        if (v.delta?.stop_reason === 'max_tokens') finishReason = 'length';
        else if (v.delta?.stop_reason === 'refusal' || v.delta?.stop_reason === 'pause_turn') {
          finishReason = 'abnormal';
          finishDetail = v.delta.stop_reason;
        } else if (v.delta?.stop_reason) finishReason = 'stop';
        const outTokens = intField(v.usage?.output_tokens);
        if (outTokens !== undefined) usage = { ...usage, outputTokens: outTokens };
      }
    } else {
      if (handlers.onProgress && v.type === 'response.reasoning_summary_text.delta' && typeof v.delta === 'string' && Number.isInteger(v.output_index)) {
        const old = summaries.get(v.output_index) ?? '';
        if (old.length <= summaryLimit) {
          const next = (old + v.delta).slice(0, summaryLimit + 1);
          summaries.set(v.output_index, next);
          if (!old || (next.length >> 5) !== (old.length >> 5)) progressItem(v.output_index, { type: 'reasoning' }, true);
        }
      }
      if (handlers.onProgress && v.type === 'response.reasoning_summary_text.done' && typeof v.text === 'string' && Number.isInteger(v.output_index)) {
        if (!summaries.has(v.output_index)) summaries.set(v.output_index, v.text.slice(0, summaryLimit + 1));
        progressItem(v.output_index, { type: 'reasoning' }, true);
      }
      if (v.type === 'response.output_item.added' && v.item?.type === 'web_search_call') {
        progressItem(v.output_index, v.item, true);
        sawSearch = true;
        const stage = v.item.action?.type === 'open_page' || v.item.action?.type === 'find_in_page' ? 'read' : 'search';
        if (typeof v.output_index === 'number') activeSearchItems.set(v.output_index, stage);
        handlers.onSearchStatus?.(stage, 'running');
      }
      if (v.type === 'response.output_item.done' && v.item && typeof v.output_index === 'number') {
        responseItems.set(v.output_index, v.item);
        inspectItem(v.item);
        progressItem(v.output_index, v.item);
        if (v.item.type === 'web_search_call') {
          const stage = activeSearchItems.get(v.output_index) ?? (v.item.action?.type === 'open_page' || v.item.action?.type === 'find_in_page' ? 'read' : 'search');
          activeSearchItems.delete(v.output_index);
          const pending = [...activeSearchItems.values()].at(-1);
          handlers.onSearchStatus?.(pending ?? stage, pending ? 'running' : v.item.status === 'failed' ? 'failed' : 'done');
        }
        if (sawSearch) handlers.onSearchMeta?.(snapshot());
      }
      if (v.type === 'response.output_text.annotation.added') { addCitation(v.annotation); if (sawSearch) handlers.onSearchMeta?.(snapshot()); }
      if (v.type === 'response.output_item.done' && v.item?.type === 'reasoning') reasoning.set(v.output_index, v.item);
      if (v.type === 'response.output_text.delta' && typeof v.delta === 'string') { full += v.delta; handlers.onDelta(v.delta); }
      if (v.type === 'response.output_item.added' && v.item?.type === 'function_call') calls.set(v.output_index, { id: v.item.call_id, function: { name: v.item.name ?? '', arguments: v.item.arguments ?? '' } });
      if (v.type === 'response.function_call_arguments.delta') { const call = calls.get(v.output_index); if (call) call.function.arguments += v.delta ?? ''; }
      if (v.type === 'response.output_item.done' && v.item?.type === 'function_call') calls.set(v.output_index, { id: v.item.call_id, function: { name: v.item.name ?? '', arguments: v.item.arguments ?? '' } });
      if (v.type === 'response.incomplete') {
        terminal = true;
        if (v.response?.incomplete_details?.reason === 'max_output_tokens') finishReason = 'length';
        else streamError = `模型响应未完成${v.response?.incomplete_details?.reason ? `：${v.response.incomplete_details.reason}` : ''}`;
        usage = buildUsage(intField(v.response?.usage?.input_tokens), intField(v.response?.usage?.output_tokens), intField(v.response?.usage?.total_tokens)) ?? usage;
      } else if (v.type === 'response.completed') {
        terminal = true;
        finishReason = 'stop';
        usage = buildUsage(intField(v.response?.usage?.input_tokens), intField(v.response?.usage?.output_tokens), intField(v.response?.usage?.total_tokens)) ?? usage;
      }
      if ((v.type === 'response.completed' || v.type === 'response.incomplete') && Array.isArray(v.response?.output)) {
        v.response.output.forEach((item: any, index: number) => {
          responseItems.set(index,item);
          inspectItem(item);
          progressItem(index, item);
          if (item.type === 'function_call') calls.set(index, { id:item.call_id, function:{name:item.name ?? '',arguments:item.arguments ?? ''} });
          if (item.type === 'reasoning') reasoning.set(index,item);
        });
        if (sawSearch) handlers.onSearchMeta?.(snapshot());
      }
    }
  }
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value?.length) handlers.onActivity?.();
      buffer += decoder.decode(value, { stream: true });
      const events = buffer.split(/\r?\n\r?\n/); buffer = events.pop() ?? '';
      for (const event of events) processEvent(event);
      if (streamError) throw new Error(streamError);
    }
    buffer += decoder.decode();
    if (buffer.trim()) processEvent(buffer);
    if (streamError) throw new Error(streamError);
    if (!terminal) throw new Error('模型响应流提前结束，未收到完成事件');
    // 部分兼容端点仅发送摘要增量和终态事件，没有 output_item.done。
    for (const index of summaries.keys()) progressItem(index, { type: 'reasoning', status: finishReason === 'length' ? 'incomplete' : 'completed' });
    const toolCalls = [...calls.entries()].sort((a,b) => a[0]-b[0]).map(([,v]) => ({ ...v, function: { ...v.function, arguments: v.function.arguments || '{}' } }));
    if (protocol === 'messages' && toolCalls.length && thinking.size) toolCalls[0].anthropicThinking = [...thinking.entries()].sort((a,b)=>a[0]-b[0]).map(([,v])=>v);
    if (protocol === 'responses' && toolCalls.length && reasoning.size) toolCalls[0].responsesReasoning = [...reasoning.entries()].sort((a,b)=>a[0]-b[0]).map(([,v])=>v);
    const orderedOutput = [...responseItems.entries()].sort((a,b)=>a[0]-b[0]).map(([,item])=>item);
    if (protocol === 'responses' && toolCalls.length && toolCalls.every(c => orderedOutput.some(i => i.type === 'function_call' && i.call_id === c.id))) toolCalls[0].responsesOutput = orderedOutput;
    if (toolCalls.some(c => c.function.name)) handlers.onToolCalls?.(toolCalls);
    handlers.onDone(full, { finishReason, ...(finishDetail ? { finishDetail } : {}), ...(orderedOutput.length ? {responsesOutput:orderedOutput} : {}), ...(sawSearch ? {search:snapshot()} : {}), ...(usage ? {usage} : {}), ...(outputCap === undefined ? {} : { outputCap }) });
  } catch (e) {
    if (signal?.aborted || (e instanceof Error && e.name === 'AbortError')) handlers.onAbort?.(full);
    else handlers.onError(`流式传输中断：${e instanceof Error ? e.message : String(e)}`);
  }
}

/** streamChat 的 max_tokens 降级阶梯：32768 → 8192 → 省略参数。
 *  思考模型（glm-5.3 系等）的推理与正文共享输出预算，8192 会截断长笔记；但部分模型/
 *  网关的上限更低，且超限时智谱等服务端直接 400（code 1210）而非钳制，故 400 且错误
 *  指名 max_tokens 时逐档降级，末档省略参数交服务端默认兜底。
 *  max_tokens 只是上限、按实际生成量计费，取大不产生额外成本。 */
const MAX_TOKENS_LADDER: (number | undefined)[] = [32768, 8192, undefined];

/** 从错误响应提取可读信息（error.message 优先，原文截断兜底） */
async function errDetail(res: Response): Promise<string> {
  const body = await res.text().catch(() => '');
  try {
    const j = JSON.parse(body) as { error?: { message?: string } };
    if (j.error?.message) return j.error.message.slice(0, 120);
  } catch { /* 保留原文 */ }
  return body.slice(0, 120);
}

/** 连接测试使用与问答相同的流式路径，拒绝空响应和未正常结束的流。 */
export async function testLlm(
  settings: Settings,
): Promise<{ ok: boolean; message: string; latencyMs: number }> {
  const t0 = Date.now();
  if (!settings.llmApiKey) {
    return { ok: false, message: '尚未配置 API Key，请先填写', latencyMs: 0 };
  }
  if (!settings.llmModel) {
    return { ok: false, message: '尚未配置模型名，请先填写', latencyMs: 0 };
  }
  let protocol: LlmProtocol;
  try { protocol = protocolOf(settings); }
  catch (e) { return { ok: false, message: e instanceof Error ? e.message : String(e), latencyMs: 0 }; }
  if (protocol !== 'chat-completions') {
    let failure = '';
    let completed = false;
    try {
      await streamOtherProtocol(settings, [{ role: 'user', content: 'ping' }], {
        onDelta: () => {}, onDone: full => { completed = !!full.trim(); }, onError: m => { failure = m; },
        onAbort: () => { failure = '连接超时（20 秒）'; },
      }, protocol, AbortSignal.timeout(20000));
      const latencyMs = Date.now() - t0;
      return completed && !failure ? { ok: true, message: `连接成功（${settings.llmModel}，${latencyMs}ms）`, latencyMs }
        : { ok: false, message: failure || '模型未返回可显示的文本', latencyMs };
    } catch (e) { return { ok: false, message: e instanceof Error ? e.message : String(e), latencyMs: Date.now() - t0 }; }
  }
  let failure = '';
  let completed = false;
  const timeout = AbortSignal.timeout(20000);
  try {
    await streamChat(settings, [{ role: 'user', content: 'ping' }], {
      onDelta: () => {},
      // 探活以完整结束为准：异常结束（abnormal，2026-12）同样视为未通过——修复前此类取值落 null 已按失败处理，口径不变
      onDone: (full, meta) => { completed = !!full.trim() && meta.finishReason !== null && meta.finishReason !== 'abnormal'; },
      onError: m => { failure = m; },
      onAbort: () => { failure = '连接超时（20 秒）'; },
    }, timeout);
    const latencyMs = Date.now() - t0;
    if (timeout.aborted) return { ok: false, message: '连接超时（20 秒）', latencyMs };
    return completed && !failure
      ? { ok: true, message: `连接成功（${settings.llmModel}，${latencyMs}ms）`, latencyMs }
      : { ok: false, message: failure || '模型未返回完整的流式文本', latencyMs };
  } catch (e) {
    return { ok: false, message: timeout.aborted ? '连接超时（20 秒）' : e instanceof Error ? e.message : String(e), latencyMs: Date.now() - t0 };
  }
}

/**
 * 流式对话。思考型模型返回 reasoning_content，本函数只上抛 content。
 * tools（可选）：OpenAI function 工具定义；模型走工具路径时增量 tool_calls 片段被
 * 按 index 累积，流结束经 onToolCalls 上抛完整调用列表——同流的 delta.content 路径不受影响。
 */
export async function streamChat(
  settings: Settings,
  messages: LlmChatMessage[],
  handlers: StreamHandlers,
  signal?: AbortSignal,
  tools?: LlmToolDef[],
  options?: StreamOptions,
): Promise<void> {
  if (!settings.llmApiKey) throw new LlmConfigError('尚未配置 LLM API Key，请到设置页填写');
  if (!settings.llmModel) throw new LlmConfigError('尚未配置模型名，请到设置页填写');
  const protocol = protocolOf(settings);
  if (protocol !== 'chat-completions') return streamOtherProtocol(settings, messages, handlers, protocol, signal, tools, options);
  const url = chatUrl(settings.llmBaseUrl); // 配置错误在 fetch 前显式抛出

  let res: Response | null = null;
  let httpStatus = 0;
  let httpDetail = '';
  // 最终成功那次请求实际发出的输出上限（400 指名上限被拒降档后为降档值；末档省略参数时为 undefined），经 onDone 带出
  let outputCap: number | undefined;
  try {
    const caps = options?.budget
      ? [...new Set([options.budget.outputTokens, Math.min(options.budget.outputTokens, 1024)])]
      : MAX_TOKENS_LADDER;
    let capField: CapField = 'max_tokens';
    for (let index = 0; index < caps.length; index++) {
      const cap = caps[index];
      const body = chatCompletionsPayload(settings, messages, tools, cap, capField);
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${settings.llmApiKey}`,
        },
        body: serializeRequest(body, options?.budget),
        signal,
      });
      if (res.ok) { outputCap = cap; break; }
      httpStatus = res.status;
      httpDetail = await errDetail(res);
      if (options?.budget && httpStatus === 400 && capField === 'max_tokens' && /max_completion_tokens/i.test(httpDetail)) {
        capField = 'max_completion_tokens';
        index--;
        continue;
      }
      // 仅当 400 且错误指名 max_tokens 时降档重试；其他错误（401/429/400 其他原因）按原路径抛出
      if (httpStatus !== 400 || !/max_tokens|max_completion_tokens/i.test(httpDetail)) break;
    }
  } catch (e) {
    if (e instanceof LlmInputBudgetError) throw e;
    if (e instanceof Error && e.name === 'AbortError') {
      handlers.onAbort?.(''); // 请求尚未发出即被中止
      return;
    }
    throw new Error(`无法连接 LLM 服务：${e instanceof Error ? e.message : String(e)}`);
  }

  if (!res || !res.ok) {
    let detail = httpDetail;
    if (httpStatus === 429 && /余额|资源包|1113/.test(detail)) {
      detail += `（当前模型「${settings.llmModel}」的资源包不可用：请到设置页更换模型名后重试）`;
    }
    detail = withContextOverflowHint(detail, httpStatus, options?.budget);
    throw new Error(`LLM 返回 HTTP ${httpStatus}${detail ? `：${detail}` : ''}`);
  }

  if (!res.body) {
    // 无流 body 的兜底（理论上不该发生）；顺带读取非流式响应可能携带的 usage
    const j = (await res.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
      usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
    };
    const full = j.choices?.[0]?.message?.content ?? '';
    // 与流式同口径归类（2026-12）：异常取值不再落 null 被当成完成
    const fr = classifyFinishReason(j.choices?.[0]?.finish_reason);
    if (full) handlers.onDelta(full);
    const usage = buildUsage(intField(j.usage?.prompt_tokens), intField(j.usage?.completion_tokens), intField(j.usage?.total_tokens));
    handlers.onDone(full, { finishReason: fr.finishReason, ...(fr.finishDetail ? { finishDetail: fr.finishDetail } : {}), ...(usage ? { usage } : {}), ...(outputCap === undefined ? {} : { outputCap }) });
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let full = '';
  let finishReason: StreamDoneMeta['finishReason'] = null;
  // 异常结束时的原始 finish_reason（sensitive/network_error 等及未知取值）
  let finishDetail: string | undefined;
  let streamError = '';
  // 被动采集服务端用量：部分服务商在末尾 chunk 或独立 chunk 中返回 usage（不请求开启）
  let usage: StreamUsage | undefined;
  // 流式 tools：按 index 累积的增量片段（name/arguments 均为字符串拼接）
  const toolAcc = new Map<number, LlmToolCall>();

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      // 空闲超时依据：任何字节到达都算"流还活着"（含思考片段/心跳等解析不出 delta 的块）
      if (value && value.byteLength > 0) handlers.onActivity?.();
      buf += decoder.decode(value, { stream: true });
      // SSE 事件以空行分隔
      const events = buf.split(/\r?\n\r?\n/);
      buf = events.pop() ?? '';
      for (const evt of events) {
        for (const line of evt.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          try {
            const j = JSON.parse(data) as {
              error?: { message?: string };
              choices?: {
                delta?: {
                  content?: string;
                  reasoning_content?: string;
                  tool_calls?: Array<{
                    index?: number;
                    id?: string;
                    function?: { name?: string; arguments?: string };
                  }>;
                };
                finish_reason?: string | null;
              }[];
              usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
            };
            if (j.error) { streamError = j.error.message || '模型返回流式错误'; continue; }
            if (j.usage && typeof j.usage === 'object') {
              usage = buildUsage(intField(j.usage.prompt_tokens), intField(j.usage.completion_tokens), intField(j.usage.total_tokens)) ?? usage;
            }
            const choice = j.choices?.[0];
            // 思考型模型：reasoning_content 不上抛，UI 只渲染 content
            if (choice?.delta?.content) {
              full += choice.delta.content;
              handlers.onDelta(choice.delta.content);
            }
            // 工具调用增量：同 index 的 name/arguments 分片逐段拼接成完整调用
            for (const tc of choice?.delta?.tool_calls ?? []) {
              const idx = tc.index ?? 0;
              const cur = toolAcc.get(idx) ?? { function: { name: '', arguments: '' } };
              if (tc.id) cur.id = tc.id;
              if (tc.function?.name) cur.function.name += tc.function.name;
              if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
              toolAcc.set(idx, cur);
            }
            // finish_reason 归并（2026-12 流异常收尾）：归类统一走 classifyFinishReason
            // （大小写不敏感＋认同义写法）；stop/length 维持既有优先级（length 无条件覆盖、
            // stop 仅在尚未记录时生效）；工具调用不改变完成判定（有工具调用走 onToolCalls，
            // 最终回答的完成情况以最后一次非工具结束为准）；异常结束（sensitive/network_error/
            // content_filter 等与未知值）优先级最高，不被其后的 stop/length 覆盖——
            // 半截回答不得伪装成完整回答
            const fr = classifyFinishReason(choice?.finish_reason);
            if (fr.finishReason === 'abnormal') {
              finishReason = 'abnormal';
              finishDetail = fr.finishDetail;
            } else if (fr.finishReason === 'length' && finishReason !== 'abnormal') finishReason = 'length';
            else if (fr.finishReason === 'stop' && finishReason === null) finishReason = 'stop';
          } catch {
            // 忽略无法解析的片段（心跳、注释等）
          }
        }
        if (streamError) throw new Error(streamError);
      }
    }
    if (toolAcc.size > 0) {
      const calls = [...toolAcc.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
      if (calls.some((c) => c.function.name)) handlers.onToolCalls?.(calls);
    }
    handlers.onDone(full, { finishReason, ...(finishDetail ? { finishDetail } : {}), ...(usage ? { usage } : {}), ...(outputCap === undefined ? {} : { outputCap }) });
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      handlers.onAbort?.(full); // 中止：保留已生成部分，但绝不报告为完成
      return;
    }
    handlers.onError(`流式传输中断：${e instanceof Error ? e.message : String(e)}`);
  }
}
