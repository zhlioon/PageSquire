// MediaWiki 章节编辑控件回归（真浏览器 DOM）：未登录的维基百科等 MediaWiki 站点每个
// 标题旁挂着「[编辑]」链接（新版 .mw-editsection 在 h2 外的 div.mw-heading 包裹层里、
// 旧版 .editsection 在 h2 内），Readability 清理可疑短块时会把「标题文字短 + 带链接」
// 的块判定为低权重，连同标题一起删掉——wiki 类长文因此大纲为空、正文丢章节标题。
// 修复口径：解析前的克隆文档里定点移除这两类编辑控件（不动标题里的普通链接）。
// esbuild 打包 stamp.ts 的 pageBodyFromDocClone（pageBodyCapture 主体）注入页面直接调用，
// 与生产 pageBodyCapture 同口径（克隆文档解析 + 原始文档结构提取）。
// 不加载扩展、不联网：playwright-core 直启系统 Edge，页面用 setContent 注入。
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const root = path.resolve(import.meta.dirname, '..', '..');
const rootNorm = root.replace(/\\/g, '/');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'content', 'stamp.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'wiki-heading-editlink-test.mjs'))
) {
  throw new Error(`项目根解析错误：${rootNorm}（应在项目检出目录的 qa/harness 下运行本套件）`);
}

const bundle = await build({
  stdin: {
    // namespace 导入再整体带出：修复前的 stamp.ts 没有 pageBodyFromDocClone 导出也能打包
    // 成功，页面里按导出缺失判定，让旧代码产出明确的用例失败而不是套件崩溃
    contents: `import * as stamp from './src/content/stamp'; export const driver = stamp;`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const captureSrc = bundle.outputFiles[0].text;

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage();

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

/**
 * 在真实 DOM 里以生产 pageBodyCapture 同口径运行一个用例：克隆文档交给
 * pageBodyFromDocClone（克隆剔除/Readability/结构提取都在其中），原始活动文档作
 * 结构提取用文档。产品代码未导出 pageBodyFromDocClone（修复前旧代码）时记失败。
 */
async function caseRun(id, docHtml, check) {
  await page.setContent(docHtml);
  const r = await page.evaluate(
    ({ src }) => {
      const mod = `data:text/javascript;base64,${btoa(unescape(encodeURIComponent(src)))}`;
      return import(mod).then((m) => {
        const capture = m.driver?.pageBodyFromDocClone;
        if (typeof capture !== 'function') return { missingExport: true };
        return capture(document.cloneNode(true), document);
      });
    },
    { src: captureSrc },
  );
  if (r && r.missingExport) {
    rec(id, false, '产品代码未导出 pageBodyFromDocClone（修复前代码无法以同口径驱动，预期修复后通过）');
    return;
  }
  const { pass, detail } = check(r ?? {});
  rec(id, pass, detail);
}

const para = (text) => `<p>${text}</p>`;
// 章节正文统一 padEnd 到 220 字（≥150 字章节判定线），沿用 page-structure-unit-test 的构造方式
const P_A = '本节梳理该词的早期文献出处与语义流变，收录各时期字书的释义差异与典型用例，保证章节正文长度超过一百五十字的判定线。'.padEnd(220, '甲');
const P_B = '这一段交代概念在不同历史阶段的含义迁移与制度背景，覆盖主题背景与方法细节，确保章节正文的字符数稳定可控。'.padEnd(220, '乙');
const P_C = '此处补充具体史料与时间线细节，逐条说明记载差异及其成因，让小节正文同样满足章节正文最少字符数的验证逻辑。'.padEnd(220, '丙');
const P_D = '结尾部分讨论当代语境下的用法分布与语义扩展，给出代表性语料与统计口径，篇幅与前文各章节保持一致的水平。'.padEnd(220, '丁');

// MediaWiki 新版皮肤的编辑控件（真实结构：brackets + 编辑链接；首段另带 divider + 「编辑链接」）
const wikiEditSection = (title, withEditLink = false) => {
  const edit = `<span class="mw-editsection"><span class="mw-editsection-bracket">[</span>`
    + `<a href="/w/index.php?title=%E8%AF%8D%E8%AF%AD%E8%80%83%E6%8D%AE&amp;action=edit&amp;section=1" title="编辑段落：${title}">编辑</a>`
    + `<span class="mw-editsection-bracket">]</span></span>`;
  if (!withEditLink) return edit;
  return `<span class="mw-editsection"><span class="mw-editsection-bracket">[</span>`
    + `<a href="/w/index.php?title=%E8%AF%8D%E8%AF%AD%E8%80%83%E6%8D%AE&amp;action=edit&amp;section=0" title="编辑段落：${title}">编辑</a>`
    + `<span class="mw-editsection-bracket">]</span>`
    + `<span class="mw-editsection-divider"> | </span>`
    + `<a href="/w/index.php?title=%E8%AF%8D%E8%AF%AD%E8%80%83%E6%8D%AE&amp;veaction=editsource" title="编辑段落：${title}">编辑链接</a></span>`;
};
// 新版包裹层：h2/h3 与编辑控件一起包在 div.mw-heading 里（zh.wikipedia 实测结构）
const wikiHeading = (level, id, title, controls) =>
  `<div class="mw-heading mw-heading${level}"><h${level} id="${id}">${title}</h${level}>${controls}</div>`;

// 旧版皮肤（MonoBook/Vector 2010）：标题与编辑控件同在 h* 内部，控件类名为 editsection
const legacyHeading = (level, id, title) =>
  `<h${level} id="${id}"><span class="mw-headline" id="${id}">${title}</span>`
  + `<span class="editsection">[<a href="/w/index.php?title=X&amp;action=edit&amp;section=1">编辑</a>]</span></h${level}>`;

// ---------- 1. 新版 MediaWiki（zh.wikipedia 式）：带编辑控件的长文能认出章节、标题与正文干净 ----------
{
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>词语考据</title></head><body>
<h1>词语考据</h1>
<div class="mw-parser-output">
${para('这是一段不开设章节的导言正文，用来撑起页面的主体判定材料，字符数与真实词条的首段相当，避免解析器因篇幅不足走偏。'.padEnd(220, '导'))}
${wikiHeading(2, '名词起源', '名词起源', wikiEditSection('名词起源', true))}${para(P_A)}
${wikiHeading(2, '历史沿革', '历史沿革', wikiEditSection('历史沿革'))}${para(P_B)}
${wikiHeading(3, '早期记录', '早期记录', wikiEditSection('早期记录'))}${para(P_C)}
${wikiHeading(2, '现代用法', '现代用法', wikiEditSection('现代用法'))}${para(P_D)}
</div>
</body></html>`;
  await caseRun('wiki-editsection-outline-and-clean-text', doc, (r) => {
    const outline = r?.structure?.outline ?? [];
    const titles = outline.map((s) => s.title);
    const outlineOk = outline.length >= 2
      && titles.includes('名词起源') && titles.includes('历史沿革')
      && titles.includes('早期记录') && titles.includes('现代用法');
    const titlesClean = titles.every((t) => !/[编辑\[\]]/.test(t));
    const text = r?.text ?? '';
    const textOk = !/\[编辑\]/.test(text) && !text.includes('编辑链接')
      && text.includes('名词起源') && text.includes('历史沿革')
      && text.includes('早期记录') && text.includes('现代用法');
    return {
      pass: outlineOk && titlesClean && textOk,
      detail: JSON.stringify({ outline: outline.length, titles, textHasEdit: /\[编辑\]|编辑链接/.test(text) }),
    };
  });
}

// ---------- 2. 旧版皮肤（.editsection 在标题内部）：控件文字不混进大纲标题 ----------
{
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>旧版词条</title></head><body>
<h1>旧版词条</h1>${para('导言段落，交代词条主题与范围，长度与真实旧版页面的首段相当，保证解析器有足够的主体判定材料可用。'.padEnd(220, '导'))}
${legacyHeading(2, '词形变化', '词形变化')}${para(P_A)}
${legacyHeading(2, '地域差异', '地域差异')}${para(P_B)}
${legacyHeading(3, '南方用例', '南方用例')}${para(P_C)}
</body></html>`;
  await caseRun('legacy-editsection-titles-clean', doc, (r) => {
    const outline = r?.structure?.outline ?? [];
    const titles = outline.map((s) => s.title);
    const text = r?.text ?? '';
    return {
      pass: outline.length >= 2
        && titles.includes('词形变化') && titles.includes('地域差异')
        && titles.every((t) => !/[编辑\[\]]/.test(t))
        && !/\[编辑\]/.test(text) && text.includes('词形变化'),
      detail: JSON.stringify({ outline: outline.length, titles, textHasEdit: /\[编辑\]/.test(text) }),
    };
  });
}

// ---------- 3. 普通页面（标题无链接）：行为与修复前完全一致 ----------
{
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>普通文章页</title></head><body>
<h1>普通文章页</h1>${para(P_A)}<h2>甲章概述</h2>${para(P_B)}<h2>乙章分析</h2>${para(P_C)}<h2>丙章结论</h2>${para(P_D)}
</body></html>`;
  await caseRun('plain-no-editsection-unchanged', doc, (r) => {
    const outline = r?.structure?.outline ?? [];
    return {
      pass: outline.length === 3
        && outline[0]?.title === '甲章概述' && outline[1]?.title === '乙章分析' && outline[2]?.title === '丙章结论',
      detail: JSON.stringify({ outline: outline.length, titles: outline.map((s) => s.title) }),
    };
  });
}

// ---------- 4. 标题里是普通锚点链接（MDN 式）：链接不是编辑控件，识别不受影响 ----------
{
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>接口参考页</title></head><body>
<h1>接口参考页</h1>${para(P_A)}<h2 id="语法要点"><a href="#语法要点">语法要点</a></h2>${para(P_B)}<h3 id="参数说明"><a href="#参数说明">参数说明</a></h3>${para(P_C)}
</body></html>`;
  await caseRun('anchor-link-heading-unchanged', doc, (r) => {
    const outline = r?.structure?.outline ?? [];
    return {
      pass: outline.length === 2
        && outline[0]?.title === '语法要点' && outline[1]?.title === '参数说明',
      detail: JSON.stringify({ outline: outline.length, titles: outline.map((s) => s.title) }),
    };
  });
}

await browser.close();
const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== wiki-heading-editlink: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
