// 预览确认编辑器共用逻辑（任务台 TaskRow 与浮窗审阅抽屉同源，防两处漂移）：
// 草稿初始化/重置、400ms 防抖落盘到任务记录（记录级写，跨入口接力；1f F5 卸载时先落盘再清）、
// 确认写入、放弃。
import { useEffect, useRef, useState } from 'preact/hooks';
import type { Task } from './types';
import { updateTask } from './storage';

/** 标签/双链输入按逗号/换行拆分为数组 */
export function splitList(s: string): string[] {
  return s
    .split(/[,，\n]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function useNoteDraft(task: Task) {
  const [draftBody, setDraftBody] = useState(task.noteBody ?? '');
  const [draftTags, setDraftTags] = useState((task.draftTags ?? []).join(', '));
  const [draftLinks, setDraftLinks] = useState((task.draftLinks ?? []).join(', '));
  const [busy, setBusy] = useState(false);
  /** 写入失败信息（R4：失败不丢弃编辑态，就地提示可重试） */
  const [writeError, setWriteError] = useState('');
  const draftTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 最新草稿值（超时回调读取，规避闭包过期）与最新任务记录 */
  const cur = useRef({ body: draftBody, tags: draftTags, links: draftLinks });
  cur.current = { body: draftBody, tags: draftTags, links: draftLinks };
  const taskRef = useRef(task);
  taskRef.current = task;

  useEffect(() => {
    return () => {
      // 1f F5：卸载时若有未到期的防抖落盘，立即执行（先落盘再清）——切 Tab/关画布不再丢最后
      // 400ms 的编辑内容；重开画布从任务记录恢复时内容完整
      if (draftTimer.current) {
        clearTimeout(draftTimer.current);
        draftTimer.current = null;
        const t = taskRef.current;
        const { body, tags, links } = cur.current;
        void updateTask(t.id, {
          noteBody: body.trim() || t.noteBody,
          draftTags: splitList(tags),
          draftLinks: splitList(links),
        }).catch(() => undefined);
      }
    };
  }, []);

  /** 草稿防抖 400ms 落盘到任务记录（编辑中断/重开入口从记录恢复） */
  function schedulePersist() {
    if (draftTimer.current) clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => {
      const t = taskRef.current;
      const { body, tags, links } = cur.current;
      void updateTask(t.id, {
        noteBody: body.trim() || t.noteBody,
        draftTags: splitList(tags),
        draftLinks: splitList(links),
      }).catch(() => undefined);
    }, 400);
  }

  function setBody(v: string) {
    setDraftBody(v);
    schedulePersist();
  }
  function setTags(v: string) {
    setDraftTags(v);
    schedulePersist();
  }
  function setLinks(v: string) {
    setDraftLinks(v);
    schedulePersist();
  }

  /** 从任务记录重置草稿（任务台每次"预览并确认"进入时调用，沿用记录中已落盘的编辑） */
  function resetFromTask() {
    if (draftTimer.current) clearTimeout(draftTimer.current);
    const t = taskRef.current;
    setDraftBody(t.noteBody ?? '');
    setDraftTags((t.draftTags ?? []).join(', '));
    setDraftLinks((t.draftLinks ?? []).join(', '));
    setWriteError('');
  }

  /** 确认写入：成功返回 true；失败保留编辑态并记录 writeError */
  async function confirmWrite(): Promise<boolean> {
    if (draftTimer.current) clearTimeout(draftTimer.current); // 先停防抖，避免落盘与确认竞态
    setBusy(true);
    let r: { ok: boolean; message?: string } | null = null;
    try {
      r = (await chrome.runtime.sendMessage({
        type: 'task.confirm',
        taskId: taskRef.current.id,
        body: cur.current.body.trim() || taskRef.current.noteBody,
        tags: splitList(cur.current.tags),
        links: splitList(cur.current.links),
      })) as { ok: boolean; message?: string };
    } catch (e) {
      // SW 中途被回收等导致消息端口关闭：视为失败但保留编辑态（自愈 alarm 会复位任务为可重试）
      r = {
        ok: false,
        message: `连接扩展服务中断（${e instanceof Error ? e.message.slice(0, 60) : String(e).slice(0, 60)}），请重试`,
      };
    }
    setBusy(false);
    if (!r?.ok) {
      setWriteError(r?.message ?? '未知错误');
      return false;
    }
    setWriteError('');
    return true;
  }

  /** 放弃笔记（确认弹窗取消则返回 false，不改动任何状态） */
  async function discard(): Promise<boolean> {
    if (!confirm(`放弃《${taskRef.current.title}》的笔记？放弃后不会写入 Obsidian。`)) return false;
    setBusy(true);
    await chrome.runtime.sendMessage({ type: 'task.cancel', taskId: taskRef.current.id }).catch(() => undefined);
    setBusy(false);
    return true;
  }

  return {
    draftBody,
    draftTags,
    draftLinks,
    busy,
    writeError,
    setBody,
    setTags,
    setLinks,
    resetFromTask,
    confirmWrite,
    discard,
  };
}
