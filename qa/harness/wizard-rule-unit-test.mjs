// 0.4.3 首次配置向导「进入判定 / 步骤恢复」白盒单元测试（只测不改产品代码）
// 被测对象：src/options/wizard-rule.ts
//   - entersWizard(done, hasConfiguredKey, draft)   打开设置页是否进入向导
//   - wizardStepFromDraft(draft)                    回到草稿记录的步骤
// 套路沿用 ui-fixes-unit-test.mjs：项目内置 esbuild 打包到 qa/tmp/wizard-rule-unit/ 后由 Node 直接 import。
// 运行：node qa/harness/wizard-rule-unit-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const OUT_DIR = path.join(ROOT, 'qa', 'tmp', 'wizard-rule-unit');
const RESULT_PATH = path.join(ROOT, 'qa', 'shots', 'wizard-rule-unit-results.json');

fs.mkdirSync(OUT_DIR, { recursive: true });
fs.mkdirSync(path.dirname(RESULT_PATH), { recursive: true });

const require = createRequire(path.join(ROOT, 'package.json'));
const esbuild = require('esbuild');

const outfile = path.join(OUT_DIR, 'wizard-rule.bundle.mjs');
await esbuild.build({
  entryPoints: [path.join(ROOT, 'src/options/wizard-rule.ts')],
  outfile,
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  logLevel: 'silent',
});
const { entersWizard, wizardStepFromDraft } = await import(pathToFileURL(outfile).href + `?t=${Date.now()}`);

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

const draftLlm = { step: 1, llm: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'k', model: 'm', protocol: 'chat-completions', planSource: 'none', urlSource: 'manual' } };
const draftRest = { step: 2, rest: { port: 27123, apiKey: '' } };

// ---------- E 进入判定 ----------
check('进入判定', '全新安装（未完成、无密钥、无草稿）→ 进向导', entersWizard(false, false, null) === true);
check('进入判定', '全新安装 + 有第①步草稿 → 进向导', entersWizard(false, false, draftLlm) === true);
check('进入判定', '老用户（未标记完成但已配好模型密钥、无草稿）→ 不进向导', entersWizard(false, true, null) === false);
check('进入判定', '第①步通过后重开（已建卡有密钥、留有步骤草稿）→ 回向导继续', entersWizard(false, true, draftRest) === true);
check('进入判定', '第①步通过后重开（已建卡有密钥、仅步骤号草稿）→ 回向导继续', entersWizard(false, true, { step: 2 }) === true);
check('进入判定', '已走完向导（done）→ 一律不进向导（即使有遗留草稿）', entersWizard(true, false, draftLlm) === false && entersWizard(true, true, draftLlm) === false && entersWizard(true, true, null) === false);
check('进入判定', '未完成 + 无密钥 + 草稿为 null → 进向导（与草稿存在性无关）', entersWizard(false, false, null) === true);
check('进入判定', '8 组布尔穷举 = !done && (!hasKey || !!draft)', [true, false].every((done) => [true, false].every((hasKey) => [null, draftLlm].every((d) => entersWizard(done, hasKey, d) === (!done && (!hasKey || !!d))))));

// ---------- S 步骤恢复 ----------
check('步骤恢复', '无草稿 → 第①步', wizardStepFromDraft(null) === 1);
check('步骤恢复', '草稿 step=1 → 第①步', wizardStepFromDraft(draftLlm) === 1);
check('步骤恢复', '草稿 step=2（第①步已通过）→ 第②步', wizardStepFromDraft(draftRest) === 2);
check('步骤恢复', '草稿 step=3（第②步已通过或跳过）→ 第③步', wizardStepFromDraft({ step: 3 }) === 3);
check('步骤恢复', '草稿 step=3 且第①步填写仍在（跳过路径）→ 第③步', wizardStepFromDraft({ step: 3, llm: draftLlm.llm }) === 3);
check('步骤恢复', '异常值 step=0 → 第①步', wizardStepFromDraft({ step: 0 }) === 1);
check('步骤恢复', '异常值 step=4 → 第①步', wizardStepFromDraft({ step: 4 }) === 1);
check('步骤恢复', '异常值 step=NaN → 第①步', wizardStepFromDraft({ step: NaN }) === 1);
check('步骤恢复', '异常值 step="2"（字符串）→ 第①步', wizardStepFromDraft({ step: '2' }) === 1);
check('步骤恢复', '异常值 step 缺失 → 第①步', wizardStepFromDraft({}) === 1);
check('步骤恢复', '返回值仅取 1/2/3', [null, { step: 1 }, { step: 2 }, { step: 3 }, { step: 99 }].every((d) => [1, 2, 3].includes(wizardStepFromDraft(d))));

const byGroup = {};
for (const r of results) {
  byGroup[r.group] ??= { total: 0, pass: 0 };
  byGroup[r.group].total++;
  if (r.ok) byGroup[r.group].pass++;
}
const summary = {
  suite: 'wizard-rule-unit',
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
