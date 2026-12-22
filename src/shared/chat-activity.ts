import type { ChatActivity } from './types';
import { TOOL_STATUS_LABELS } from './constants';

/** 只把结构化、可展示的字段放入轨迹，绝不复制工具参数、完整回执或私有思考块。 */
export interface ToolResult {
  detail: string;
  partial?: boolean;
}

export function toolActivityLabel(name: string, kind?: unknown): string {
  if (name === 'read_video_feedback') {
    if (kind === 'comments') return '读取视频评论';
    if (kind === 'danmaku') return '读取视频弹幕';
  }
  return Object.hasOwn(TOOL_STATUS_LABELS, name) ? TOOL_STATUS_LABELS[name]!.replace(/^正在/, '') : '调用工具';
}

export function finalActivity(activity: ChatActivity[]) {
  if (!activity.length) return {};
  return { activity: activity.map(step => step.state === 'running' ? { ...step, state: 'interrupted' as const } : step) };
}

/** 同一个响应中的搜索和摘要可能交替到达，按输出下标更新原步骤。 */
export function createActivityLog(publish: (index: number, step: ChatActivity) => void) {
  const steps: ChatActivity[] = [];
  const update = (index: number, step: ChatActivity) => {
    if (index >= 80) return;
    if (steps[index]?.state === step.state && steps[index]?.detail === step.detail && steps[index]?.label === step.label) return;
    steps[index] = step;
    publish(index, step);
  };
  return {
    steps,
    response() {
      const indices = new Map<number, number>();
      return (output: number, step: ChatActivity) => {
        const index = indices.get(output) ?? steps.length;
        indices.set(output, index);
        update(index, step);
      };
    },
    tool(name: string, kind: unknown) {
      const index = steps.length;
      const label = toolActivityLabel(name, kind);
      update(index, { label, state: 'running' });
      return (result?: ToolResult) => update(index, result
        ? { label, state: result.partial ? 'partial' : 'done', detail: result.detail }
        : { label, state: 'failed' });
    },
  };
}
