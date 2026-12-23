// 本上下文的调度者实例 id（退回修复 3）：同一文档同一隔离世界只有一个活实例，
// 队列的续启认领按「标签页 + 实例」互斥（同标签页两个实例 tabId 相同，只按标签页挡不住）。
// 生成一次随文档生命周期存在；重复注入的脚本被 content 入口的防重入挡住，不再产生实例。
import { uid } from '../shared/util';

export const INSTANCE_ID = uid('i_');
