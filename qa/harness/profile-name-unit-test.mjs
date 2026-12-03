// 0.4.4 模型配置自动命名白盒单元测试（只测不改产品代码）
// 被测对象：src/options/profile-name.ts
//   - autoProfileName(input)  自动命名纯函数（下拉所示套餐 → 套餐标签；否则 → 模型名；截断 30）
//   - PROFILE_NAME_MAX        配置名称上限常量
// 套路沿用 collapse-rule-unit-test.mjs：项目内置 esbuild 把目标 TS 打包到 qa/tmp/profile-name-unit/
// 后由 Node 直接 import；被测模块为纯函数，不触碰 chrome / DOM。
// 规则来源（用户需求 0.4.4「添加模型自动命名」，以 0.4.3 向导建卡口径为基准，两处完全一致）：
//   - 卡片名 =「厂家／套餐」下拉当前所示套餐标签；下拉为自定义/未选 → 模型名；
//   - 不看 planSource：手填地址被识别出的套餐与下拉所选套餐在下拉中显示相同，命名必须相同；
//   - 换选套餐即按最后所选命名（不会停留在旧套餐）；上限 30 字符。
// 运行：node qa/harness/profile-name-unit-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT_DIR = path.join(ROOT, 'qa', 'tmp', 'profile-name-unit');
const RESULT_PATH = path.join(ROOT, 'qa', 'shots', 'profile-name-unit-results.json');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });

const require = createRequire(path.join(ROOT, 'package.json'));
const esbuild = require('esbuild');

const outfile = path.join(OUT_DIR, 'profile-name.bundle.mjs');
await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/options/profile-name.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  logLevel: 'silent',
});
const { autoProfileName, PROFILE_NAME_MAX } = await import(pathToFileURL(outfile).href + `?t=${Date.now()}`);

const results = [];
let pass = 0;
let fail = 0;
function check(group, name, cond, detail = '') {
  const ok = Boolean(cond);
  if (ok) {
    pass++;
    console.log(`PASS [${group}] ${name}`);
  } else {
    fail++;
    console.log(`FAIL [${group}] ${name}${detail ? ` -> ${detail}` : ''}`);
  }
  results.push({ group, name, ok, detail: ok ? '' : String(detail) });
}

/** 输入构造：套餐对象快捷方式 */
const plan = (provider, label) => ({ provider, label });

// ---------- R 下拉所示套餐 → 套餐标签 ----------
check('规则', '下拉选套餐 → 套餐标签', autoProfileName({ planSel: plan('DeepSeek', 'DeepSeek（官方）'), model: 'deepseek-chat' }) === 'DeepSeek（官方）');
check('规则', '下拉选套餐且已填模型名 → 仍用套餐标签（套餐优先）', autoProfileName({ planSel: plan('智谱 AI', '智谱（国内版）'), model: 'glm-5.3' }) === '智谱（国内版）');
check('规则', '换选套餐（B 覆盖 A）→ 按传入的最后所选命名（不依赖旧状态）', autoProfileName({ planSel: plan('智谱 AI', '智谱（国内版）'), model: 'glm-5.3' }) !== 'DeepSeek（官方）');
check('规则', '手填地址识别出的套餐（下拉显示该套餐）→ 同样取套餐标签（与下拉所选同口径）', autoProfileName({ planSel: plan('DeepSeek', 'DeepSeek（官方）'), model: 'deepseek-reasoner' }) === 'DeepSeek（官方）');

// ---------- R 下拉为自定义/未选 → 模型名 ----------
check('规则', '未选套餐（planSel=null）→ 模型名', autoProfileName({ planSel: null, model: 'qa-mock-model' }) === 'qa-mock-model');
check('规则', '套餐标签为空白 → 回退模型名（防御）', autoProfileName({ planSel: plan('X', '   '), model: 'm-fallback' }) === 'm-fallback');

// ---------- T 截断与空白处理（上限 30）----------
check('截断', 'PROFILE_NAME_MAX 为 30', PROFILE_NAME_MAX === 30, `got=${PROFILE_NAME_MAX}`);
check('截断', '22 字套餐标签不截断', autoProfileName({ planSel: plan('MiniMax', 'MiniMax（国内版·Coding 套餐）'), model: 'm' }) === 'MiniMax（国内版·Coding 套餐）');
const label34 = '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四';
check('截断', `${[...label34].length} 字套餐标签截到 30`, autoProfileName({ planSel: plan('X', label34), model: 'm' }).length === 30 && autoProfileName({ planSel: plan('X', label34), model: 'm' }) === label34.slice(0, 30));
const model34 = 'siliconflow/deepseek-v3.1-terminus';
check('截断', `${model34.length} 字模型名截到 30（R4 F3-03 同基准）`, autoProfileName({ planSel: null, model: model34 }) === model34.slice(0, 30));
check('截断', '恰好 30 字模型名不截断', autoProfileName({ planSel: null, model: model34.slice(0, 30) }) === model34.slice(0, 30));
check('截断', '31 字模型名截到 30', autoProfileName({ planSel: null, model: 'a'.repeat(31) }) === 'a'.repeat(30));
check('截断', '模型名两端空白先裁剪再截断', autoProfileName({ planSel: null, model: '  m-space  ' }) === 'm-space');
check('截断', '全空白模型名 → 空串（保存路径已校验非空，此为纯函数防御）', autoProfileName({ planSel: null, model: '   ' }) === '');
check('截断', '空模型名 → 空串', autoProfileName({ planSel: null, model: '' }) === '');
check('截断', 'model 缺省（undefined）→ 空串（防御）', autoProfileName({ planSel: null }) === '');

// ---------- I 穷举不变量：标签非空 → 标签前 30；否则 → 模型名裁剪截 30；输出长度永不超上限 ----------
const MODELS = ['', 'm', '短名', model34, 'a'.repeat(31), 'x'.repeat(100), '  padded  '];
const LABELS = [undefined, '', '   ', 'DeepSeek（官方）', label34, 'y'.repeat(60)];
let combos = 0;
let overLimit = 0;
let badLabel = 0;
let badModel = 0;
for (const model of MODELS) {
  for (const label of LABELS) {
    const planSel = label === undefined ? null : plan('P', label);
    const got = autoProfileName({ planSel, model });
    combos++;
    if ([...got].length > PROFILE_NAME_MAX) overLimit++;
    // I2 标签非空（trim 后）→ 必为标签前 30（不论套餐来自下拉选择还是手填识别）
    if ((label ?? '').trim() && got !== label.slice(0, 30)) badLabel++;
    // I3 标签为空/无 planSel → 模型名裁剪截 30
    if (!((label ?? '').trim()) && got !== (model ?? '').trim().slice(0, 30)) badModel++;
  }
}
check('穷举', `组合数 = ${combos}`, combos === MODELS.length * LABELS.length, `combos=${combos}`);
check('穷举', 'I1 输出长度永不超 30', overLimit === 0, `违例=${overLimit}`);
check('穷举', 'I2 标签非空 → 标签前 30', badLabel === 0, `违例=${badLabel}`);
check('穷举', 'I3 标签为空/无 planSel → 模型名裁剪截 30', badModel === 0, `违例=${badModel}`);

const byGroup = {};
for (const r of results) {
  byGroup[r.group] ??= { total: 0, pass: 0 };
  byGroup[r.group].total++;
  if (r.ok) byGroup[r.group].pass++;
}
const summary = {
  suite: 'profile-name-unit',
  timestamp: new Date().toISOString(),
  total: pass + fail,
  pass,
  fail,
  byGroup,
  cases: results,
};
fs.writeFileSync(RESULT_PATH, JSON.stringify(summary, null, 2), 'utf8');
console.log(`\nSUMMARY: total=${summary.total} pass=${pass} fail=${fail}`);
console.log(`JSON written to ${RESULT_PATH}`);
process.exit(fail > 0 ? 1 : 0);
