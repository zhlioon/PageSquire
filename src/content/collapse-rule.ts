// 浮窗面板「失焦收起」判定（0.4.3 收起规则）：纯函数，不触碰 chrome / DOM，供白盒单测直接覆盖。
// 规则来源：用户需要「看着书童面板的同时切到微信记录信息」——切到浏览器外的应用不能收起；
// 又因怕误点网页广告而习惯点浏览器顶部让面板收起——同一浏览器窗口内的浏览器界面
// （地址栏 / 浏览器菜单 / 扩展弹窗）夺焦要收起。切标签页、切另一个窗口、最小化同理不收起。

/** window.blur 后的防抖窗口：等标签切换/窗口切换的 visibility 与系统焦点状态稳定后再判定 */
export const BLUR_COLLAPSE_DEBOUNCE_MS = 200;

/** 失焦收起探测结果（background win.focusState 回执 + content 本地状态） */
export interface BlurCollapseProbe {
  /** document.visibilityState：切标签/最小化时为 hidden */
  visibilityState: string;
  /** 焦点是否进入页面内 iframe（本地判定，可靠且不依赖后台） */
  focusInPageIframe: boolean;
  /** 面板所在标签页的浏览器窗口是否仍持有系统焦点 */
  windowFocused: boolean;
  /** 面板所在标签页是否仍是所属窗口的前台标签 */
  tabActive: boolean;
  /** 后台询问失败（SW 不可达/标签已关闭等）：宁可少收起，不在切外部应用时误收 */
  probeFailed: boolean;
}

/** 网页失焦时仅两类情形收起——
 *  1) 焦点进入页面内 iframe；2) 浏览器窗口仍聚焦且本标签仍前台（地址栏/浏览器菜单/扩展弹窗夺焦）。
 *  切外部应用（窗口失焦）、切标签页（页面隐藏）、切另一个窗口、最小化一律不收起。 */
export function shouldCollapseOnBlur(p: BlurCollapseProbe): boolean {
  if (p.visibilityState !== 'visible') return false;
  if (p.focusInPageIframe) return true;
  if (p.probeFailed) return false;
  // 严格布尔：探测回执属外部消息，字符串 "true" 之类不得被当作真
  return p.windowFocused === true && p.tabActive === true;
}
