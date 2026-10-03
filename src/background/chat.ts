// SW 端：浮窗对话流式转发（content script ⇄ Port ⇄ LLM SSE）
// 含 SW 存活心跳：流式期间定期调用扩展 API 重置 idle 计时
import type { Session } from '../shared/types';
import { getSettings } from '../shared/storage';
import { streamChat, LlmConfigError, type LlmChatMessage } from '../lib/llm';
import { llmOrigin } from '../lib/origin';

const SYSTEM_PROMPT = `你是「书童」（PageSquire），一个嵌入浏览器页面的 AI 阅读助手。
用户消息可能附带【页面邮戳】——即用户提问时所浏览网页的标题、URL 与正文摘录。
请优先依据页面邮戳内容回答；邮戳缺失或与问题无关时可按通用知识回答，并说明未基于页面内容。
用户可能跨页面提问、要求对比不同页面，此时请综合各条邮戳作答。
回答使用简体中文（除非用户使用其他语言提问），条理清晰，适度使用 Markdown。`;

/** 进入上下文的邮戳预算：仅保留最近 4 条完整邮戳，更早的以标题占位 */
const STAMP_CONTEXT_BUDGET = 4;

export function buildLlmMessages(session: Pick<Session, 'messages'>): LlmChatMessage[] {
  const msgs: LlmChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT }];
  // 带邮戳的轮次：仅最近 STAMP_CONTEXT_BUDGET 条保留全文，更早的以标题占位
  const withStamps = session.messages
    .map((m, i) => ({ m, i }))
    .filter((x) => x.m.role === 'user' && x.m.stamp);
  const keepIdx = new Set(withStamps.slice(-STAMP_CONTEXT_BUDGET).map((x) => x.i));

  for (const [i, m] of session.messages.entries()) {
    if (m.role === 'user') {
      let content = m.content;
      if (m.stamp) {
        if (keepIdx.has(i)) {
          content = `【页面邮戳｜${m.stamp.title}｜${m.stamp.url}】\n${m.stamp.text}\n\n【用户提问】\n${m.content}`;
        } else {
          content = `【页面邮戳｜${m.stamp.title}（正文已省略）】\n\n【用户提问】\n${m.content}`;
        }
      }
      msgs.push({ role: 'user', content });
    } else {
      if (m.error || !m.content.trim()) continue; // 失败/占位轮不进上下文
      msgs.push({ role: 'assistant', content: m.content });
    }
  }
  return msgs;
}

/** 每 20s 触发一次扩展 API 调用，重置 SW idle 计时 */
function startKeepalive(): () => void {
  const timer = setInterval(() => {
    void chrome.runtime.getPlatformInfo(() => void 0);
  }, 20000);
  return () => clearInterval(timer);
}

async function ensureLlmPermission(baseUrl: string): Promise<void> {
  const origin = llmOrigin(baseUrl);
  if (!origin) throw new LlmConfigError('LLM Base URL 不是合法的 http(s) 地址，请到设置页修正');
  if (origin === 'http://127.0.0.1') return; // host_permissions 已覆盖
  const granted = await chrome.permissions.contains({ origins: [origin + '/*'] });
  if (!granted) {
    throw new LlmConfigError(
      `尚未授权访问 LLM 服务（${origin}）。请打开设置页重新保存一次，在弹窗中选择「允许」`,
    );
  }
}

export function registerChatPort(): void {
  chrome.runtime.onConnect.addListener((port) => {
    if (port.name !== 'ps-chat') return;
    let abort: AbortController | null = null;
    let stopKeepalive: (() => void) | null = null;
    // 代际号：同端口重复 chat.start 时旧流被中止，旧流的回调不得再向端口发消息
    let generation = 0;

    port.onDisconnect.addListener(() => {
      generation++; // 端口断开：所有在途回调失效
      abort?.abort();
      stopKeepalive?.();
    });

    port.onMessage.addListener((msg) => {
      if (msg?.type !== 'chat.start') return;
      const session = (msg as { session?: Pick<Session, 'messages'> }).session ?? { messages: [] };
      const messages = buildLlmMessages(session);

      abort?.abort(); // 同端口重复 start：先中止旧流
      const gen = ++generation;
      abort = new AbortController();
      stopKeepalive?.();
      stopKeepalive = startKeepalive();
      const stop = () => {
        stopKeepalive?.();
        stopKeepalive = null;
      };
      const send = (m: unknown): void => {
        if (gen !== generation) return; // 旧流/已断开：不再发送
        try {
          port.postMessage(m);
        } catch { /* 接收端已断开 */ }
      };

      (async () => {
        try {
          const settings = await getSettings();
          await ensureLlmPermission(settings.llmBaseUrl);
          await streamChat(
            settings,
            messages,
            {
              onDelta: (t) => {
                if (gen !== generation) return;
                send({ type: 'delta', text: t });
              },
              onDone: (full, meta) => {
                if (gen !== generation) return;
                stop();
                // 截断（finish_reason=length）明确告知前端，前端标记 incomplete 徽标（R3）
                send({
                  type: 'done',
                  full,
                  ...(meta.finishReason === 'length' ? { incomplete: 'truncated' as const } : {}),
                });
              },
              onError: (m) => {
                if (gen !== generation) return;
                stop();
                send({ type: 'error', message: m });
              },
              onAbort: (partial) => {
                // 外部中止（新 start 抢占 / 端口即将关闭）：保留已生成部分，绝不报告为完成（R1/R3）
                stop();
                send({ type: 'stopped', partial });
              },
            },
            abort.signal,
          );
        } catch (e) {
          stop();
          if (gen !== generation) return;
          const message =
            e instanceof LlmConfigError
              ? e.message
              : `请求失败：${e instanceof Error ? e.message : String(e)}`;
          send({ type: 'error', message });
        }
      })();
    });
  });
}
