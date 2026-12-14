// 页面结构提取单测（真浏览器 DOM）：extractPageStructure 的大纲偏移、章节判定四规则、
// lead 三级来源与排除规则、副标题。esbuild 打包后注入页面直接调用（与验收同口径）。
// 不加载扩展、不联网：playwright-core 直启系统 Edge，页面用 setContent 注入。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { chromium } from 'playwright-core';

const root = path.resolve(import.meta.dirname, '..', '..');
const rootNorm = root.replace(/\\/g, '/');
if (
  !fs.existsSync(path.join(root, 'package.json'))
  || !fs.existsSync(path.join(root, 'src', 'content', 'page-structure.ts'))
  || !fs.existsSync(path.join(root, 'qa', 'harness', 'page-structure-unit-test.mjs'))
) {
  throw new Error(`项目根解析错误：${rootNorm}（应在项目检出目录的 qa/harness 下运行本套件）`);
}

const bundle = await build({
  stdin: {
    contents: `export { extractPageStructure } from './src/content/page-structure';`,
    resolveDir: root,
    loader: 'ts',
  },
  bundle: true,
  write: false,
  platform: 'browser',
  format: 'esm',
  target: 'es2022',
});
const extractSrc = bundle.outputFiles[0].text;

const browser = await chromium.launch({ channel: 'msedge', headless: true });
const page = await browser.newPage();

const results = [];
const rec = (id, pass, detail = '') => {
  results.push({ id, pass, detail });
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${id}${detail ? '  -- ' + detail : ''}`);
};

/**
 * 在真实 DOM 里运行 extractPageStructure。
 * - docHtml：整页 HTML（含 h1、简介块、JSON-LD、正文 <p>——结构提取的真实工作环境）
 * - contentHtml：模拟 Readability 的 article.content（标题后的正文 HTML 片段）
 * textContent 由页面按同一 HTML 计算（= captureStamp 存正文的口径：trim 后字符串）。
 */
async function run(docHtml, contentHtml, articleTitle, excerpt) {
  await page.setContent(docHtml);
  return page.evaluate(
    ({ src, content, text, title, ex }) => {
      const mod = `data:text/javascript;base64,${btoa(unescape(encodeURIComponent(src)))}`;
      return import(mod).then(({ extractPageStructure }) => {
        const probe = document.createElement('div');
        probe.innerHTML = content;
        const article = { title, content, textContent: probe.textContent.trim(), ...(ex ? { excerpt: ex } : {}) };
        return { article, result: extractPageStructure(document, article) };
      });
    },
    { src: extractSrc, content: contentHtml, text: null, title: articleTitle, ex: excerpt ?? null },
  );
}

const para = (text) => `<p>${text}</p>`;
const P1 = '正文第一段：这是一段足够长的段落，用来占据正文的起始位置并参与各种区间判定，字符数稳定可控。'.padEnd(220, '甲');
const P2 = '正文第二段：继续补充内容篇幅，覆盖主题背景与方法细节，保证章节正文长度超过一百五十字的判定线。'.padEnd(220, '补');
const P3 = '正文第三段：结论与展望部分，同样保持足够的长度以通过章节正文最少字符数的验证逻辑。'.padEnd(220, '补');

// ---------- 1. 大纲偏移精确 + 层级 ----------
{
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>偏移测试</title></head><body>
<h1>偏移测试</h1>${para(P1)}<h2>第一章 方法</h2>${para(P2)}<h3>第二章 结论</h3>${para(P3)}</body></html>`;
  const content = `${para(P1)}<h2>第一章 方法</h2>${para(P2)}<h3>第二章 结论</h3>${para(P3)}`;
  const { article, result } = await run(doc, content, '偏移测试');
  const o = result.outline;
  const head0ok = o[0] && article.textContent.slice(o[0].start, o[0].start + o[0].title.length) === o[0].title;
  const head1ok = o[1] && article.textContent.slice(o[1].start, o[1].start + o[1].title.length) === o[1].title;
  rec('outline-offsets-exact',
    o.length === 2 && head0ok && head1ok && o[0].level === 2 && o[1].level === 3
      && o[0].end === o[1].start && o[1].end === article.textContent.length,
    JSON.stringify({ n: o.length, head0ok, head1ok, levels: o.map((s) => s.level) }));
}

// ---------- 2. 章节判定：垃圾词 / 短章节链式并入 / 少于 2 章 → 空 ----------
{
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>垃圾词</title></head><body>
<h1>垃圾词</h1>${para(P1)}<h2>有效章节甲</h2>${para(P2)}<h2>发现更多</h2><p>短内容。</p><h2>有效章节乙</h2>${para(P3)}</body></html>`;
  const content = `${para(P1)}<h2>有效章节甲</h2>${para(P2)}<h2>发现更多</h2><p>短内容。</p><h2>有效章节乙</h2>${para(P3)}`;
  const { result } = await run(doc, content, '垃圾词');
  rec('outline-junk-heading-excluded',
    result.outline.length === 2 && result.outline.every((s) => !/发现更多/.test(s.title)),
    JSON.stringify({ titles: result.outline.map((s) => s.title) }));

  // 与文章标题互含的标题不算章节
  const doc2 = `<!doctype html><html><head><meta charset="utf-8"><title>互含标题测试</title></head><body>
<h1>互含标题测试</h1>${para(P1)}<h2>互含标题测试（续）</h2>${para(P2)}<h2>合格章节乙</h2>${para(P2)}<h2>合格章节丙</h2>${para(P3)}</body></html>`;
  const content2 = `${para(P1)}<h2>互含标题测试（续）</h2>${para(P2)}<h2>合格章节乙</h2>${para(P2)}<h2>合格章节丙</h2>${para(P3)}`;
  const { result: r2 } = await run(doc2, content2, '互含标题测试');
  rec('outline-title-containment-excluded',
    r2.outline.length === 2 && r2.outline.every((x) => x.title !== '互含标题测试（续）'),
    JSON.stringify({ titles: r2.outline.map((s) => s.title) }));

  // 全部标题都不合格 → outline 为空
  const doc3 = `<!doctype html><html><head><meta charset="utf-8"><title>无章节</title></head><body>
<h1>无章节</h1>${para(P1)}<h2>相关推荐</h2>${para(P2)}<h2>责任编辑</h2>${para(P3)}</body></html>`;
  const { result: r3 } = await run(doc3, para(P1) + '<h2>相关推荐</h2>' + para(P2) + '<h2>责任编辑</h2>' + para(P3), '无章节');
  rec('outline-empty-when-no-valid-chapters',
    r3.outline.length === 0,
    JSON.stringify({ n: r3.outline.length }));
}

// ---------- 3. lead 来源 1)：JSON-LD（abstract 优先；描述=正文第一段 → leadInBody） ----------
{
  const ld = (obj) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>结构化描述页</title></head><body>
${ld({ '@graph': [{ '@type': 'NewsArticle', headline: '结构化描述页', abstract: '编辑撰写的文章摘要内容，足够长并且不在正文里出现。' }, { '@type': 'Person', name: '某人' }] })}
<h1>结构化描述页</h1>${para(P1)}${para(P2)}</body></html>`;
  const { result } = await run(doc, para(P1) + para(P2), '结构化描述页');
  rec('lead-jsonld-abstract-first',
    result.lead === '编辑撰写的文章摘要内容，足够长并且不在正文里出现。' && result.leadSource === 'jsonld' && result.leadInBody === false,
    JSON.stringify({ lead: result.lead?.slice(0, 12), source: result.leadSource, inBody: result.leadInBody }));

  // 澎湃/腾讯新闻式：JSON-LD description 等于正文第一段 → leadInBody=true
  const doc2 = `<!doctype html><html><head><meta charset="utf-8"><title>正文内描述页</title></head><body>
${ld({ '@type': 'NewsArticle', headline: '正文内描述页', description: P1.slice(0, 40) })}
<h1>正文内描述页</h1>${para(P1)}${para(P2)}</body></html>`;
  const { result: r2 } = await run(doc2, para(P1) + para(P2), '正文内描述页');
  rec('lead-jsonld-description-in-body-flagged',
    !!r2.lead && r2.leadSource === 'jsonld' && r2.leadInBody === true,
    JSON.stringify({ lead: r2.lead?.slice(0, 12), inBody: r2.leadInBody }));
}

// ---------- 4. lead 来源 2)：页面简介块（36氪式关键词块；新京报式无关键词 p） ----------
{
  // 36氪式：h1 与正文第一段之间有 div.summary（不在正文里）
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>简介块页</title></head><body>
<h1>简介块页</h1><div class="summary">这是页面自带的导语块，概括全文要点，不会出现在正文文本里。</div>
${para(P1)}${para(P2)}</body></html>`;
  const { result } = await run(doc, para(P1) + para(P2), '简介块页');
  rec('lead-dom-summary-block',
    !!result.lead && result.lead.includes('导语块') && result.leadSource === 'dom' && result.leadInBody === false,
    JSON.stringify({ lead: result.lead?.slice(0, 12), source: result.leadSource }));

  // 新京报式：无关键词命名，取正文第一段之前最近的合格块；其 meta description 是站点口号（应排除）
  const doc2 = `<!doctype html><html><head><meta charset="utf-8"><title>无命名块页</title>
<meta name="description" content="某某新闻网官方网站，为您提供全方位新闻资讯服务。"></head><body>
<h1>无命名块页</h1>
<p>这是一行作者署名信息 作者 张三 责编 李四。</p>
<p>位于标题与正文之间的副标题说明文字，长度足够并且不是署名信息也不在正文文本之中。</p>
${para(P1)}${para(P2)}</body></html>`;
  const { result: r2 } = await run(doc2, para(P1) + para(P2), '无命名块页', '某某新闻网官方网站，为您提供全方位新闻资讯服务。');
  rec('lead-dom-unnamed-nearest-block-and-slogan-excluded',
    !!r2.lead && r2.lead.includes('副标题说明文字') && r2.leadSource === 'dom',
    JSON.stringify({ lead: r2.lead?.slice(0, 12), source: r2.leadSource }));
}

// ---------- 5. lead 来源 3)：网页描述（excerpt/og）+ 排除规则 ----------
{
  // 少数派式口号 og:description（关键词堆砌 + 口号词）→ 排除后无 lead
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>口号页</title></head><body>
<meta property="og:description" content="少数派 - 高品质数字消费指南、工具、技巧、清单、测评。">
<h1>口号页</h1>${para(P1)}${para(P2)}</body></html>`;
  const { result } = await run(doc, para(P1) + para(P2), '口号页', '少数派 - 高品质数字消费指南、工具、技巧、清单、测评。');
  rec('lead-slogan-excluded',
    result.lead === undefined,
    JSON.stringify({ lead: result.lead }));

  // 上观/第一财经式：简介块在正文里 → 来源 3 命中 excerpt 且 leadInBody=true
  const doc2 = `<!doctype html><html><head><meta charset="utf-8"><title>正文内简介页</title></head><body>
<h1>正文内简介页</h1><div class="intro">这是位于正文开头的导语段落，它同时被 Readability 收进正文文本里。</div>
${para(P1)}${para(P2)}</body></html>`;
  const inBodyLead = '这是位于正文开头的导语段落，它同时被 Readability 收进正文文本里。';
  const content2 = `<div class="intro">${inBodyLead}</div>` + para(P1) + para(P2);
  const { result: r2 } = await run(doc2, content2, '正文内简介页', inBodyLead);
  rec('lead-inbody-via-excerpt-flagged',
    !!r2.lead && r2.leadSource === 'meta' && r2.leadInBody === true,
    JSON.stringify({ lead: r2.lead?.slice(0, 12), source: r2.leadSource, inBody: r2.leadInBody }));

  // 新华网式：og:description 等于「标题-站名」→ 与标题互含 → 排除
  const doc3 = `<!doctype html><html><head><meta charset="utf-8"><title>标题互含页</title></head><body>
<meta property="og:description" content="标题互含页-某某在线">
<h1>标题互含页</h1>${para(P1)}${para(P2)}</body></html>`;
  const { result: r3 } = await run(doc3, para(P1) + para(P2), '标题互含页', '标题互含页-某某在线');
  rec('lead-title-containment-excluded', r3.lead === undefined, JSON.stringify({ lead: r3.lead }));
}

// ---------- 6. 副标题：alternativeHeadline；与正文重复则不带 ----------
{
  const ld = (obj) => `<script type="application/ld+json">${JSON.stringify(obj)}</script>`;
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>副标题页</title></head><body>
${ld({ '@type': 'NewsArticle', headline: '副标题页', alternativeHeadline: '这是报道的副标题，交代更具体的新闻背景与范围。', description: '编辑撰写的文章摘要，不在正文文本中出现即可通过。' })}
<h1>副标题页</h1>${para(P1)}${para(P2)}</body></html>`;
  const { result } = await run(doc, para(P1) + para(P2), '副标题页');
  rec('subtitle-from-alternative-headline',
    !!result.subtitle && result.subtitle.includes('副标题') && !!result.lead,
    JSON.stringify({ subtitle: result.subtitle?.slice(0, 12), hasLead: !!result.lead }));

  // alternativeHeadline 就在正文里（展示型副标题）→ 不重复带
  const inBodySub = P1.slice(0, 30);
  const doc2 = `<!doctype html><html><head><meta charset="utf-8"><title>正文内副标题页</title></head><body>
${ld({ '@type': 'NewsArticle', headline: '正文内副标题页', alternativeHeadline: inBodySub })}
<h1>正文内副标题页</h1>${para(P1)}${para(P2)}</body></html>`;
  const { result: r2 } = await run(doc2, para(P1) + para(P2), '正文内副标题页');
  rec('subtitle-in-body-dropped', r2.subtitle === undefined, JSON.stringify({ subtitle: r2.subtitle }));
}

// ---------- 7. 章节链式剔除：短小节并入前章 ----------
{
  const doc = `<!doctype html><html><head><meta charset="utf-8"><title>链式剔除</title></head><body>
<h1>链式剔除</h1>${para(P1)}<h2>大章标题</h2>${para(P2)}<h3>小节标题</h3><p>太短。</p><h2>另一大章标题</h2>${para(P3)}</body></html>`;
  const content = `${para(P1)}<h2>大章标题</h2>${para(P2)}<h3>小节标题</h3><p>太短。</p><h2>另一大章标题</h2>${para(P3)}`;
  const { result } = await run(doc, content, '链式剔除');
  rec('outline-short-section-chained-out',
    result.outline.length === 2 && result.outline.every((s) => s.title !== '小节标题')
      && result.outline[0].title === '大章标题' && result.outline[1].title === '另一大章标题',
    JSON.stringify({ titles: result.outline.map((s) => s.title) }));
}

  // ---------- B1：真实网站结构回归（36氪：日期行是噪声，真简介块 class=summary 且含「来源」） ----------
  {
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>斗鱼转型观察</title></head><body>
<h1>斗鱼转型观察</h1>
<div class="article-title-icon"><a class="title-icon-item item-a">游氪哩哩</a><span class="title-icon-item item-time">·2026年12月11日 10:44</span></div>
<div class="summary">从“单一游戏直播”到“多元兴趣生态”，从结构性缺失的收入来源到多条腿走路的平稳发展，斗鱼正在展现新面貌。</div>
${para(P1)}${para(P2)}</body></html>`;
    const summary = '从“单一游戏直播”到“多元兴趣生态”，从结构性缺失的收入来源到多条腿走路的平稳发展，斗鱼正在展现新面貌。';
    const { result } = await run(doc, para(P1) + para(P2), '斗鱼转型观察');
    rec('lead-36kr-summary-not-date-line',
      result.lead === summary && result.leadSource === 'dom' && result.leadInBody === false,
      JSON.stringify({ lead: result.lead?.slice(0, 16), source: result.leadSource }));
  }

  // ---------- B1：第一财经（广告词/日期行被拒，真导语在正文里 → 回落网页描述并记 leadInBody） ----------
  {
    const caiFang = '蔡昉提醒，要警惕企业理性决策的“合成谬误”风险，政策需要更加注重协调与预期管理。';
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>一财报道页</title>
<meta name="description" content="${caiFang}"></head><body>
<h1>一财报道页</h1>
<p class="f-cb">第一财经 12小时前28107 听新闻</p>
<p class="names">作者 张三</p>
<div class="aisd">AI帮你提炼, 10秒看完要点</div>
<div class="aijd">智能挖掘相关板块, 定位投资机会</div>
<div class="intro">${caiFang}</div>
${para(caiFang + '正文第一段展开论述。')}${para(P2)}</body></html>`;
    const content = `${para(caiFang + '正文第一段展开论述。')}${para(P2)}`;
    const { result } = await run(doc, content, '一财报道页', caiFang);
    rec('lead-yicai-meta-not-ad-or-date',
      !!result.lead && result.lead.includes('蔡昉') && result.leadSource === 'meta' && result.leadInBody === true,
      JSON.stringify({ lead: result.lead?.slice(0, 12), source: result.leadSource, inBody: result.leadInBody }));
  }

  // ---------- B1 专项：长文本含「来源」不被作者行排除 ----------
  {
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>含来源长导语</title></head><body>
<h1>含来源长导语</h1>
<div class="summary">本文梳理了政策资金来源与使用口径的变化脉络，并评估其对下一阶段基建投资的实际拉动效果与潜在约束。</div>
${para(P1)}${para(P2)}</body></html>`;
    const { result } = await run(doc, para(P1) + para(P2), '含来源长导语');
    rec('lead-long-text-with-source-kept',
      !!result.lead && result.lead.includes('资金来源') && result.leadSource === 'dom',
      JSON.stringify({ lead: result.lead?.slice(0, 14), source: result.leadSource }));
  }

  // ---------- B1 专项：日期/时间行被排除（关键词与无关键词路径都适用） ----------
  {
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>日期行页</title></head><body>
<h1>日期行页</h1>
<div class="pubtime">·2026年12月11日 10:44</div>
<p class="lead-text">这是真正的导语段落，交代文章的核心结论与背景信息，长度足够像一句话。</p>
${para(P1)}${para(P2)}</body></html>`;
    const { result } = await run(doc, para(P1) + para(P2), '日期行页');
    rec('lead-date-line-excluded',
      !!result.lead && result.lead.includes('核心结论') && !/\d{4}年/.test(result.lead),
      JSON.stringify({ lead: result.lead?.slice(0, 14) }));
  }

  // ---------- B1 专项：无句号短广告词不被取 ----------
  {
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>短广告词页</title>
<meta name="description" content="这是一段真正的网页描述，概括了文章的核心内容与结论，长度与完整性都符合简介要求。"></head><body>
<h1>短广告词页</h1>
<div class="aijd">智能挖掘相关板块, 定位投资机会</div>
${para(P1)}${para(P2)}</body></html>`;
    const { result } = await run(doc, para(P1) + para(P2), '短广告词页', '这是一段真正的网页描述，概括了文章的核心内容与结论，长度与完整性都符合简介要求。');
    rec('lead-short-ad-without-period-rejected',
      !!result.lead && result.lead.includes('网页描述') && !result.lead.includes('智能挖掘'),
      JSON.stringify({ lead: result.lead?.slice(0, 14) }));
  }

  // ---------- B2：新浪式截断描述（末尾带 ...）→ leadInBody=true；BBC 式不同文字 → false ----------
  {
    const bodyHead = '外地游客向飞机扔硬币到底有什么危害？机场警方与民航专家给出了权威解释，扔硬币祈福可能危及数百人生命安全，涉事游客也将面临法律的处罚与航空公司的追偿。';
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>扔硬币事件页</title></head><body>
<h1>扔硬币事件页</h1>
${para(bodyHead + '后续段落继续补充细节与各方回应，篇幅充足且语义完整。')}${para(P2)}</body></html>`;
    // 新浪式：正文首段被截断、末尾带「...」的网站结构化描述
    const truncatedDesc = `${bodyHead.slice(0, 120)}...`;
    const { result } = await run(doc, para(bodyHead + '后续段落继续补充细节与各方回应，篇幅充足且语义完整。') + para(P2), '扔硬币事件页', truncatedDesc);
    rec('lead-truncated-description-inbody',
      !!result.lead && result.leadSource === 'meta' && result.leadInBody === true,
      JSON.stringify({ lead: result.lead?.slice(0, 14), inBody: result.leadInBody }));

    // BBC 中文式：结构化描述与正文是完全不同的文字 → 仍为 false
    const bbcDesc = 'BBC 中文驻北京记者走访了三座城市，试图还原这场跨区域政策调整背后的博弈过程与各方立场。';
    const doc2 = `<!doctype html><html><head><meta charset="utf-8"><title>扔硬币事件页</title></head><body>
<h1>扔硬币事件页</h1>
${para(bodyHead + '后续段落继续补充细节与各方回应，篇幅充足且语义完整。')}${para(P2)}</body></html>`;
    const { result: r2 } = await run(doc2, para(bodyHead + '后续段落继续补充细节与各方回应，篇幅充足且语义完整。') + para(P2), '扔硬币事件页', bbcDesc);
    rec('lead-different-description-still-not-inbody',
      !!r2.lead && r2.leadSource === 'meta' && r2.leadInBody === false,
      JSON.stringify({ lead: r2.lead?.slice(0, 14), inBody: r2.leadInBody }));
  }

  // ---------- R2-1：dom 来源只做严格逐字包含（前 40 字相同但结尾不同 → 不算在正文里） ----------
  {
    const head40 = '从“单一游戏直播”到“多元兴趣生态”，从结构性缺失的收入来源到多条腿走路的平稳发展';
    const summary = `${head40}，斗鱼正在展现新面貌。`;
    const doc = `<!doctype html><html><head><meta charset="utf-8"><title>斗鱼转型观察</title></head><body>
<h1>斗鱼转型观察</h1>
<div class="summary">${summary}</div>
${para(`${head40}，但资本市场给出了与内容完全不同的估值逻辑和监管约束。`)}${para(P2)}</body></html>`;
    const content = `${para(`${head40}，但资本市场给出了与内容完全不同的估值逻辑和监管约束。`)}${para(P2)}`;
    const { result } = await run(doc, content, '斗鱼转型观察');
    rec('lead-dom-strict-containment-not-lenient',
      result.lead === summary && result.leadSource === 'dom' && result.leadInBody === false,
      JSON.stringify({ lead: result.lead?.slice(0, 16), source: result.leadSource, inBody: result.leadInBody }));
  }

await browser.close();
const failedCount = results.filter((r) => !r.pass).length;
console.log(`\n=== page-structure-unit: ${results.length - failedCount}/${results.length} passed ===`);
process.exit(failedCount === 0 ? 0 : 1);
