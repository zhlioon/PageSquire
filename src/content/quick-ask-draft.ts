// 快捷提问小窗的草稿仓：以选中文字原文为键的纯内存 Map（无 chrome/DOM 依赖，可白盒单测）。
// 每个文档生命周期独立（内容脚本重载即重置）；不同选段互不覆盖，同一选段再次打开恢复。
// 上限 50 条，超出淘汰最久未读写的一条（Map 插入序即使用序，读写都重排到尾部）。

/** 草稿条数上限（超出淘汰最久未读写） */
export const QUICK_ASK_DRAFT_LIMIT = 50;

export interface QuickAskDrafts {
  /** 取该选段的草稿（没有则 undefined）；读取刷新最近使用序 */
  get(text: string): string | undefined;
  /** 写该选段的草稿 */
  set(text: string, value: string): void;
  /** 删除一条（提交成功/转移成功后调用） */
  clear(text: string): void;
  /** 清空全部（页面切换/卸载时 reset 调用） */
  clearAll(): void;
  readonly size: number;
}

export function createQuickAskDrafts(limit: number = QUICK_ASK_DRAFT_LIMIT): QuickAskDrafts {
  const map = new Map<string, string>();
  return {
    get(text) {
      const v = map.get(text);
      if (v !== undefined) {
        // 读取也算使用：重排到尾部，最旧的始终在 Map 头部
        map.delete(text);
        map.set(text, v);
      }
      return v;
    },
    set(text, value) {
      map.delete(text);
      map.set(text, value);
      while (map.size > limit) {
        const oldest = map.keys().next().value;
        if (oldest === undefined) break;
        map.delete(oldest);
      }
    },
    clear(text) {
      map.delete(text);
    },
    clearAll() {
      map.clear();
    },
    get size() {
      return map.size;
    },
  };
}
