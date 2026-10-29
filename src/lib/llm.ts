// LLM 客户端（OpenAI 兼容 /chat/completions，SSE 流式）
import type { Settings } from '../shared/types';

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  /** role='tool'：对应的工具调用 id（E5 工具结果回喂） */
  tool_call_id?: string;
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
}

/** 流式完成元信息 */
export interface StreamDoneMeta {
  /** SSE finish_reason：'stop'=完整完成；'length'=输出被 max_tokens 截断；null=流自然结束且未携带（按完成对待） */
  finishReason: 'stop' | 'length' | null;
}

export interface StreamHandlers {
  onDelta: (text: string) => void;
  /** 完整完成或输出截断（meta.finishReason 区分），或无 finish_reason 的自然结束 */
  onDone: (full: string, meta: StreamDoneMeta) => void;
  onError: (message: string) => void;
  /** 外部中止（AbortSignal 触发），partial 为已生成部分。中止不是完成，不得伪装成 onDone */
  onAbort?: (partial: string) => void;
  /** 流式 tools：累积出完整 tool_calls 时触发（onDone 仍会随后触发，调用方自行取舍） */
  onToolCalls?: (calls: LlmToolCall[]) => void;
  /** 任何网络数据块到达即触发（不管内容能否解析成 delta：正文/思考片段/心跳注释均算）。
   *  供调用方实现"空闲超时"——只要流还在出数据就说明没挂死，计时器据此重置。 */
  onActivity?: () => void;
}

export class LlmConfigError extends Error {}

function chatUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new LlmConfigError('尚未配置 LLM Base URL，请到设置页填写');
  return `${base}/chat/completions`;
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

/** 连接测试（设置页按钮）：非流式小请求，区分鉴权/限流/网络失败 */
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
  let url: string;
  try {
    url = chatUrl(settings.llmBaseUrl);
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e), latencyMs: 0 };
  }
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.llmApiKey}`,
      },
      body: JSON.stringify({
        model: settings.llmModel,
        messages: [{ role: 'user', content: 'ping' }],
        max_tokens: 8,
        stream: false,
      }),
      signal: AbortSignal.timeout(20000),
    });
    const latencyMs = Date.now() - t0;
    if (res.ok) {
      return { ok: true, message: `连接成功（${settings.llmModel}，${latencyMs}ms）`, latencyMs };
    }
    const body = await res.text().catch(() => '');
    let detail = body.slice(0, 140);
    try {
      const j = JSON.parse(body) as { error?: { message?: string; code?: string } };
      if (j.error?.message) detail = j.error.message.slice(0, 140);
    } catch { /* 保留原文 */ }
    if (res.status === 429 && /余额|资源包|1113/.test(detail)) {
      detail += `——当前模型「${settings.llmModel}」资源包不可用，可更换模型名（如 glm-4.5-flash / glm-4-flash）`;
    }
    if (res.status === 401) detail = 'API Key 无效或已过期';
    return { ok: false, message: `HTTP ${res.status}：${detail}`, latencyMs };
  } catch (e) {
    const latencyMs = Date.now() - t0;
    const aborted = e instanceof Error && /abort|timeout/i.test(e.name + e.message);
    return {
      ok: false,
      message: aborted ? '连接超时（20 秒）' : `无法连接：${e instanceof Error ? e.message : String(e)}`,
      latencyMs,
    };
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
): Promise<void> {
  if (!settings.llmApiKey) throw new LlmConfigError('尚未配置 LLM API Key，请到设置页填写');
  if (!settings.llmModel) throw new LlmConfigError('尚未配置模型名，请到设置页填写');
  const url = chatUrl(settings.llmBaseUrl); // 配置错误在 fetch 前显式抛出

  let res: Response | null = null;
  let httpStatus = 0;
  let httpDetail = '';
  try {
    for (const cap of MAX_TOKENS_LADDER) {
      const body: Record<string, unknown> = {
        model: settings.llmModel,
        messages,
        stream: true,
        // 思考级别取最低档：GLM-5.3-Flash 默认 max（三档 low/high/max），思考与正文共享
        // max_tokens 输出预算，max 档曾把 65 分钟视频的转写正文截断到 5169 字（2026-10-29）。
        // low 档实测（coding 端点流式）思考量 66→6，长笔记预算基本全让给正文；
        // 不支持的旧模型（4.x）服务端忽略未知参数不报错。
        reasoning_effort: 'low',
      };
      if (cap !== undefined) body.max_tokens = cap;
      if (tools && tools.length > 0) body.tools = tools;
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${settings.llmApiKey}`,
        },
        body: JSON.stringify(body),
        signal,
      });
      if (res.ok) break;
      httpStatus = res.status;
      httpDetail = await errDetail(res);
      // 仅当 400 且错误指名 max_tokens 时降档重试；其他错误（401/429/400 其他原因）按原路径抛出
      if (httpStatus !== 400 || !/max_tokens/i.test(httpDetail)) break;
    }
  } catch (e) {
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
    throw new Error(`LLM 返回 HTTP ${httpStatus}${detail ? `：${detail}` : ''}`);
  }

  if (!res.body) {
    // 无流 body 的兜底（理论上不该发生）
    const j = (await res.json()) as {
      choices?: { message?: { content?: string }; finish_reason?: string }[];
    };
    const full = j.choices?.[0]?.message?.content ?? '';
    const fr = j.choices?.[0]?.finish_reason;
    if (full) handlers.onDelta(full);
    handlers.onDone(full, { finishReason: fr === 'length' ? 'length' : fr === 'stop' ? 'stop' : null });
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let full = '';
  let finishReason: 'stop' | 'length' | null = null;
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
            };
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
            if (choice?.finish_reason === 'length') finishReason = 'length';
            else if (choice?.finish_reason === 'stop' && finishReason === null) finishReason = 'stop';
          } catch {
            // 忽略无法解析的片段（心跳、注释等）
          }
        }
      }
    }
    if (toolAcc.size > 0) {
      const calls = [...toolAcc.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
      if (calls.some((c) => c.function.name)) handlers.onToolCalls?.(calls);
    }
    handlers.onDone(full, { finishReason });
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      handlers.onAbort?.(full); // 中止：保留已生成部分，但绝不报告为完成
      return;
    }
    handlers.onError(`流式传输中断：${e instanceof Error ? e.message : String(e)}`);
  }
}
