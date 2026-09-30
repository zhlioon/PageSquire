// LLM 客户端（OpenAI 兼容 /chat/completions，SSE 流式）
import type { Settings } from '../shared/types';

export interface LlmChatMessage {
  role: 'system' | 'user' | 'assistant';
  content: string;
}

export interface StreamHandlers {
  onDelta: (text: string) => void;
  onDone: (full: string) => void;
  onError: (message: string) => void;
}

export class LlmConfigError extends Error {}

function chatUrl(baseUrl: string): string {
  const base = baseUrl.trim().replace(/\/+$/, '');
  if (!base) throw new LlmConfigError('尚未配置 LLM Base URL，请到设置页填写');
  return `${base}/chat/completions`;
}

/**
 * 流式对话。思考型模型返回 reasoning_content，本函数只上抛 content。
 */
export async function streamChat(
  settings: Settings,
  messages: LlmChatMessage[],
  handlers: StreamHandlers,
  signal?: AbortSignal,
): Promise<void> {
  if (!settings.llmApiKey) throw new LlmConfigError('尚未配置 LLM API Key，请到设置页填写');
  if (!settings.llmModel) throw new LlmConfigError('尚未配置模型名，请到设置页填写');
  const url = chatUrl(settings.llmBaseUrl); // 配置错误在 fetch 前显式抛出

  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${settings.llmApiKey}`,
      },
      body: JSON.stringify({
        model: settings.llmModel,
        messages,
        stream: true,
        max_tokens: 16384,
      }),
      signal,
    });
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') return;
    throw new Error(`无法连接 LLM 服务：${e instanceof Error ? e.message : String(e)}`);
  }

  if (!res.ok) {
    const body = await res.text().catch(() => '');
    let detail = body.slice(0, 120);
    try {
      const j = JSON.parse(body) as { error?: { message?: string } };
      if (j.error?.message) detail = j.error.message.slice(0, 120);
    } catch { /* 保留原文 */ }
    throw new Error(`LLM 返回 HTTP ${res.status}${detail ? `：${detail}` : ''}`);
  }

  if (!res.body) {
    // 无流 body 的兜底（理论上不该发生）
    const j = (await res.json()) as { choices?: { message?: { content?: string } }[] };
    const full = j.choices?.[0]?.message?.content ?? '';
    handlers.onDelta(full);
    handlers.onDone(full);
    return;
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let full = '';

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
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
              choices?: { delta?: { content?: string; reasoning_content?: string } }[];
            };
            const delta = j.choices?.[0]?.delta;
            // 思考型模型：reasoning_content 不上抛，UI 只渲染 content
            if (delta?.content) {
              full += delta.content;
              handlers.onDelta(delta.content);
            }
          } catch {
            // 忽略无法解析的片段（心跳、注释等）
          }
        }
      }
    }
    handlers.onDone(full);
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      handlers.onDone(full); // 中止时保留已生成部分
      return;
    }
    handlers.onError(`流式传输中断：${e instanceof Error ? e.message : String(e)}`);
  }
}
