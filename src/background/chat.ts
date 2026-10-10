// SW 端：浮窗对话流式转发（content script ⇄ Port ⇄ LLM SSE）
// 含 SW 存活心跳：流式期间定期调用扩展 API 重置 idle 计时
import type { ChatMessage, Session } from '../shared/types';
import { getSettings } from '../shared/storage';
import { streamChat, LlmConfigError, type LlmChatMessage } from '../lib/llm';
import { llmOrigin } from '../lib/origin';
import { collectSources, normalizeSourceUrl, sourceRefLabel } from '../lib/context';
import { replaceMessageByMid } from '../lib/sessions';

const SYSTEM_PROMPT = `你是「书童」（PageSquire），一个嵌入浏览器页面的 AI 阅读助手。
用户浏览过的页面正文以【引用N｜标题｜URL】引用块的形式集中在系统提示末尾（每页一份，多轮追问不重复）；
其中可能包含用户主动引入的 B 站视频字幕（标题带「视频字幕」标记，正文为 [分:秒] 时间戳逐行）——回答视频相关问题时请依据它，并可引用时间戳定位（如「约 03:20 处提到」）。
回答时请优先依据相关引用块的内容，并可自然地提及来源（如「根据引用2」）；引用块未覆盖或与问题无关时按通用知识回答并说明。
用户消息末尾可能标注「（本条提问时页面：引用N）」表示提问时所看的页面；用户可能跨页面提问、要求对比不同页面，此时请综合多条引用作答。
回答使用简体中文（除非用户使用其他语言提问），条理清晰，适度使用 Markdown。`;

export type ChatStartSession = Pick<Session, 'messages' | 'pinnedSources' | 'subtitleSource'>;

/** 组装 LLM messages（C1 引用块结构）：
 *  system = 提示词 + 按预算选出的引用块（字幕与固定页必进，其余按最近使用优先）；
 *  用户消息只含问题文本 +（提问时页面的）引用编号指针，正文不再逐条内嵌。 */
export function buildLlmMessages(session: ChatStartSession): LlmChatMessage[] {
  const sources = collectSources(
    session.messages ?? [],
    session.pinnedSources ?? [],
    session.subtitleSource,
  );
  const included = sources.filter((s) => s.included);
  const blocks = included.map(
    (s, i) => `【${sourceRefLabel(i)}｜${s.title}｜${s.url}】\n${s.text}`,
  );
  const refSection =
    included.length > 0
      ? `\n\n【引用资料】以下是用户浏览过页面的正文摘录（${included.length} 条，同页多轮提问只保留最新一份）：\n\n${blocks.join('\n\n')}`
      : '';
  const msgs: LlmChatMessage[] = [{ role: 'system', content: SYSTEM_PROMPT + refSection }];
  const keyToRef = new Map(included.map((s, i) => [s.key, sourceRefLabel(i)]));

  for (const m of session.messages ?? []) {
    if (m.role === 'user') {
      let content = m.content;
      if (m.stamp) {
        const ref = keyToRef.get(normalizeSourceUrl(m.stamp.url));
        if (ref) content = `${content}\n（本条提问时页面：${ref}）`;
        // 引用被预算挤出或该页提取失败时不加指针，避免指向不存在的引用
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
    // 代际号：同端口重复 chat.start / chat.stop 时旧流被中止，旧流的回调不得再向端口发消息
    let generation = 0;
    // 方案C 关页续答：页面断开（关闭/刷新/跳转）时 SW 不中止，继续生成并直接回写会话记录，
    // 其它标签页经 ps.s.* storage 事件自动出现完整回复；生成失败则落错误消息（兜底）。
    // 用户主动停止（chat.stop）或调用方未带会话定位时退回旧语义：中止、不落盘（由页面侧落盘）。
    let detached = false;
    let finalized = false;
    let acc = '';

    const stop = () => {
      stopKeepalive?.();
      stopKeepalive = null;
    };

    port.onDisconnect.addListener(() => {
      if (!finalized) {
        // 页面已走而流未收尾：SW 接管完成落盘（gen 不失效，回调继续有效）
        detached = true;
        return;
      }
      generation++;
      abort?.abort();
      stop();
    });

    port.onMessage.addListener((msg) => {
      if (msg?.type === 'chat.stop') {
        // 用户主动停止/切会话/新对话：页面侧自己落盘部分内容，SW 中止且不承担落盘
        finalized = true;
        generation++;
        abort?.abort();
        stop();
        return;
      }
      if (msg?.type !== 'chat.start') return;
      const { session, sessionId, mid } = msg as {
        session?: ChatStartSession;
        sessionId?: string;
        mid?: string;
      };
      const messages = buildLlmMessages(session ?? { messages: [] });

      // 本轮流的水位：页面在世→转发由页面落盘；断开后→SW 按 sid/mid 回写
      const sid = sessionId && mid ? sessionId : null;
      const streamMid = mid ?? null;
      detached = false;
      finalized = false;
      acc = '';

      abort?.abort(); // 同端口重复 start：先中止旧流
      const gen = ++generation;
      abort = new AbortController();
      stop();
      stopKeepalive = startKeepalive();
      const send = (m: unknown): void => {
        if (gen !== generation) return; // 旧流/已停止：不再发送
        try {
          port.postMessage(m);
        } catch { /* 接收端已断开 */ }
      };
      const persist = (aiMsg: Omit<ChatMessage, 'role'> & { role: 'assistant' }) => {
        if (!sid || !streamMid) return;
        void replaceMessageByMid(sid, streamMid, aiMsg).catch(() => undefined);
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
                acc += t;
                if (!detached) send({ type: 'delta', text: t });
              },
              onDone: (full, meta) => {
                if (gen !== generation) return;
                finalized = true;
                stop();
                // 截断（finish_reason=length）明确告知，页面侧标记 incomplete 徽标（R3）
                const incomplete = meta.finishReason === 'length' ? ('truncated' as const) : undefined;
                if (detached) {
                  persist({
                    role: 'assistant',
                    content: full ?? acc,
                    ts: Date.now(),
                    mid: streamMid ?? undefined,
                    ...(incomplete ? { incomplete } : {}),
                  });
                } else {
                  send({ type: 'done', full, ...(incomplete ? { incomplete } : {}) });
                }
              },
              onError: (m) => {
                if (gen !== generation) return;
                finalized = true;
                stop();
                if (detached) {
                  // 兜底：断开后续跑失败，错误也落进会话记录（页面重开可见，不静默丢失）
                  persist({ role: 'assistant', content: acc, ts: Date.now(), mid: streamMid ?? undefined, error: m });
                } else {
                  send({ type: 'error', message: m });
                }
              },
              onAbort: (partial) => {
                // 外部中止（chat.stop / 新 start 抢占）：保留已生成部分，绝不报告为完成（R1/R3）
                stop();
                send({ type: 'stopped', partial });
              },
            },
            abort.signal,
          );
        } catch (e) {
          stop();
          if (gen !== generation) return;
          finalized = true;
          const message =
            e instanceof LlmConfigError
              ? e.message
              : `请求失败：${e instanceof Error ? e.message : String(e)}`;
          if (detached) {
            persist({ role: 'assistant', content: acc, ts: Date.now(), mid: streamMid ?? undefined, error: message });
          } else {
            send({ type: 'error', message });
          }
        }
      })();
    });
  });
}
