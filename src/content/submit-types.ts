// 统一提交入口的结果类型（architecture.md §2.6 定稿）。
// 主面板发送、快捷指令与快捷提问小窗都经同一 submit 函数，用 mode 区分落点：
// 主面板侧据 mode 清草稿/弹 toast；快捷提问小窗据 mode 决定成功动画或保留输入。
export type SubmitResult =
  | { mode: 'sent' } // 已立即发送，本标签页已开始流式
  | { mode: 'queued' } // 已入队
  | { mode: 'full' } // 队列已满，未发送（输入与引用须保留）
  | { mode: 'blocked'; hint: string } // 模型未配置/不可用（已给出引导）
  | { mode: 'error'; message: string }; // 本地提交失败（输入须保留）
