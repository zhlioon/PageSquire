// R4 套件 t3：F3 配置名称上限 30 字符（F3-01~07）
// 对应 CHECKLIST：F3-01（第 31 字拒入）、F3-02（套餐 22 字不截）、F3-03（留空回退 34 字模型截 30）、
//                F3-04（留空回退短名完整）、F3-05（超长旧名不回写原名保留）、F3-06/07（卡片单行省略+徽标同行）
// 0.4.4 适配：新建态不渲染「配置名称」（自动命名）——F3-01 移到编辑态验证 maxLength；
//             F3-02 改为「保存后卡片名=套餐标签」；F3-03/04 经「添加」回到无套餐新建态（断言不变）
import * as T from './lib-r4.mjs';

const rec = T.makeRecorder('r4-t3-name-limit');
const sleep = T.sleep;

const LEN_48_NAME = T.longCnName(48); // 超 30 字旧存量名（48 字，足以观察省略与徽标行为）

const ctx = await T.launchR4();
try {
  const extId = await T.getExtId(ctx);
  const page = await T.openOptions(ctx, extId);

  // ===== 前置：跳过向导到常规页；起 mock =====
  try {
    await page.getByTestId('opt-wizard').waitFor({ timeout: 8000 });
    await page.getByTestId('btn-wizard-skip-llm').click();
    await page.getByTestId('btn-wizard-skip-rest').click();
    await page.getByTestId('btn-wizard-finish').click();
  } catch { /* 已完成向导则直接落地 */ }
  await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
  const mock = await T.startLlmMock({ mode: 'ok' });

  // ===== F3-01 名称框键入 36 字 → 第 31 字被拒（value 长度恰 30） =====
  // 0.4.4：新建态不渲染「配置名称」，先保存一份再进编辑态验证 maxLength（断言不变）
  try {
    await page.getByTestId('llm-base-url').fill(mock.url);
    await page.getByTestId('llm-api-key').fill('sk-qa-t3');
    await T.modelInput(page).fill('m-f31');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const typed = 'ab1' + '甲乙丙丁戊己庚辛壬癸'.repeat(3) + 'xyz'; // 36 字（ASCII+中文混合）
    const input = T.nameInput(page);
    await input.fill('');
    await input.click();
    await input.pressSequentially(typed, { delay: 8 });
    await sleep(200);
    const value = await input.inputValue();
    const len = [...value].length;
    rec.record(
      'F3-01 第 31 字被拒（value 长度恰 30）',
      len === 30,
      `键入=${[...typed].length}字 实际=${len}字 值尾部=${JSON.stringify(value.slice(-6))}`,
    );
    await T.shotViewport(page, 'f3-01-maxlen.png');
    // 保存消化本次输入（快照重对齐，后续「添加」不触发丢弃确认层）
    await page.getByTestId('btn-save').click();
    await sleep(900);
  } catch (e) {
    rec.record('F3-01 第 31 字被拒（value 长度恰 30）', false, String(e).slice(0, 200));
  }

  // ===== F3-02 选套餐 → 名称自动=22 字标签不截断 =====
  // 0.4.4 语义变更：新建态无名称字段、选套餐不再自动填充输入框，改为保存后卡片名=套餐标签
  try {
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(600);
    const nameCount = await page.locator('#setting-modelName').count();
    await page.locator('#model-preset').selectOption({ label: T.LONGEST_LABEL });
    await sleep(400);
    await page.getByTestId('llm-api-key').fill('sk-qa-t3');
    await T.modelInput(page).fill('m-mini');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.model === 'm-mini');
    rec.record(
      'F3-02 套餐 22 字标签自动命名不截断',
      nameCount === 0 && !!hit && hit.name === T.LONGEST_LABEL && [...hit.name].length === 22,
      `新建态名称框=${nameCount} 期望=${JSON.stringify(T.LONGEST_LABEL)}（22字） 实际=${JSON.stringify(hit?.name)}`,
    );
  } catch (e) {
    rec.record('F3-02 套餐 22 字标签自动命名不截断', false, String(e).slice(0, 200));
  }

  // ===== F3-03 无套餐（手填地址）保存 → 回退模型名（34 字）截 30 =====
  // 0.4.4 语义变更：留空名称改为「无显式套餐」新建态（「添加」即回新建态且套餐重置），断言不变
  try {
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(600);
    await page.getByTestId('llm-base-url').fill(mock.url);
    await T.modelInput(page).fill(T.MODEL_34);
    await page.getByTestId('llm-api-key').fill('sk-qa-t3');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.model === T.MODEL_34);
    const okName = !!hit && hit.name === T.MODEL_34_CUT30;
    rec.record(
      'F3-03 留空回退模型名截 30',
      okName,
      `期望=${JSON.stringify(T.MODEL_34_CUT30)} 实际=${JSON.stringify(hit?.name)}（${hit ? [...hit.name].length : 0}字）`,
    );
  } catch (e) {
    rec.record('F3-03 留空回退模型名截 30', false, String(e).slice(0, 200));
  }

  // ===== F3-04 留空名称 + 短模型名 → 回退完整不截断 =====
  try {
    await page.getByRole('button', { name: /添加模型配置/ }).click();
    await sleep(400);
    await page.getByTestId('llm-base-url').fill(mock.url);
    await T.modelInput(page).fill('m-short');
    await page.getByTestId('llm-api-key').fill('sk-qa-t3b');
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const st = await T.readModelState(page);
    const hit = st.profiles.find((p) => p.model === 'm-short');
    rec.record('F3-04 留空回退短模型名完整保留', !!hit && hit.name === 'm-short', `实际=${JSON.stringify(hit?.name)}`);
  } catch (e) {
    rec.record('F3-04 留空回退短模型名完整保留', false, String(e).slice(0, 200));
  }

  // ===== F3-05/06/07 前置：种 48 字超长名档案 N（active）=====
  await T.clearModelStorage(page);
  await T.seedWizardDone(page);
  await T.seedProfiles(
    page,
    [{ id: 'r4-longname', name: LEN_48_NAME, provider: '自定义', protocol: 'chat-completions', baseUrl: mock.url, apiKey: 'sk-qa-long', model: 'm-long' }],
    { activeId: 'r4-longname' },
  );
  await T.reloadAndWait(page);

  // ===== F3-05 编辑载入不回写 + 不改名保存原名保留 =====
  try {
    const card = T.profileCard(page, new RegExp(LEN_48_NAME.slice(0, 10)));
    await card.getByRole('button', { name: /^编辑$/ }).click();
    await sleep(400);
    const loaded = await T.nameInput(page).inputValue();
    const loadOk = loaded === LEN_48_NAME;
    // 不动名称字段直接保存
    await page.getByTestId('btn-save').click();
    await sleep(900);
    const st = await T.readModelState(page);
    const kept = st.profiles.find((p) => p.id === 'r4-longname');
    rec.record(
      'F3-05 超长旧名载入不回写 + 原名保留',
      loadOk && !!kept && kept.name === LEN_48_NAME && st.meta.activeId === 'r4-longname',
      `载入=${loadOk ? '48字原值' : JSON.stringify(loaded)} 保存后=${kept ? [...kept.name].length + '字' : '缺失'} activeId=${st.meta.activeId}`,
    );
    await T.shot(page, 'f3-05-longname-edit.png');
  } catch (e) {
    rec.record('F3-05 超长旧名载入不回写 + 原名保留', false, String(e).slice(0, 200));
  }

  // ===== F3-05b（负责人补充口径）：超长旧名「可删不可增」（HTML maxLength 原生语义，接受口径）=====
  // 当前仍是 F3-05 的编辑态，名称框含 48 字原值（保存后回填）。行为口径：
  // value 超过 30 时键入一字不进；删除到 <30 后可补键，至 30 为止。记录行为，不判缺陷。
  try {
    const input = T.nameInput(page);
    const before = [...(await input.inputValue())].length;
    await input.press('End');
    await input.pressSequentially('z');
    await sleep(150);
    const afterOneTry = [...(await input.inputValue())].length;
    // 删除 20 字 → 28 字，再键入 5 字 → 30 封顶
    for (let i = 0; i < 20; i++) await input.press('Backspace');
    await sleep(150);
    const afterDelete = [...(await input.inputValue())].length;
    await input.pressSequentially('abcde');
    await sleep(150);
    const afterType = [...(await input.inputValue())].length;
    rec.record(
      'F3-05b 超长旧名可删不可增（maxLength 原生语义）',
      before === 48 && afterOneTry === 48 && afterDelete === 28 && afterType === 30,
      `初始=${before} 超长键入后=${afterOneTry} 删20后=${afterDelete} 补5字后=${afterType}`,
    );
    // 还原为原值（fill 为 JS 设值不受 maxLength 限制），避免 dirty 影响后续 reload
    await input.fill(LEN_48_NAME);
  } catch (e) {
    rec.record('F3-05b 超长旧名可删不可增（maxLength 原生语义）', false, String(e).slice(0, 200));
  }

  // ===== F3-06 卡片名称单行省略 + title 全名 =====
  try {
    // 回空表单态避免编辑态干扰读卡片
    await page.reload();
    await page.getByTestId('llm-base-url').waitFor({ timeout: 8000 });
    await sleep(400);
    const probe = await page.evaluate((full) => {
      const cards = [...document.querySelectorAll('[data-testid="profile-card"]')];
      const card = cards.find((el) => (el.getAttribute('title') ?? '').length > 0 || el.textContent?.includes(full.slice(0, 12)));
      if (!card) return { found: false };
      // 名称元素 = 卡片内首个 <b>（或含全名前缀的内联文本元素）
      const nameEl = [...card.querySelectorAll('b, span, div')].find(
        (el) => el.children.length === 0 && full.startsWith((el.textContent ?? '').trim().slice(0, 6)),
      ) ?? card.querySelector('b');
      if (!nameEl) return { found: true, nameEl: false };
      const cs = getComputedStyle(nameEl);
      const box = nameEl.getBoundingClientRect();
      return {
        found: true,
        nameEl: true,
        title: nameEl.getAttribute('title') ?? card.getAttribute('title') ?? '',
        whiteSpace: cs.whiteSpace,
        overflow: cs.overflow,
        textOverflow: cs.textOverflow,
        height: Math.round(box.height),
        scrollOver: nameEl.scrollWidth > nameEl.clientWidth,
        text: (nameEl.textContent ?? '').trim(),
      };
    }, LEN_48_NAME);
    const ellipsisOk =
      probe.whiteSpace === 'nowrap' || probe.overflow.includes('hidden') || probe.scrollOver;
    const titleOk = probe.title === LEN_48_NAME;
    const singleLine = typeof probe.height === 'number' && probe.height > 0 && probe.height < 60; // 单行文字高度远小于 60px
    rec.record(
      'F3-06 卡片名称单行省略 + title 全名',
      probe.found && probe.nameEl && ellipsisOk && titleOk && singleLine,
      `found=${probe.found} nowrap=${probe.whiteSpace} overflow=${probe.overflow} ellipsis=${probe.textOverflow} 高=${probe.height}px title=${titleOk ? '全名' : JSON.stringify(probe.title).slice(0, 40)}`,
    );
    await T.shotViewport(page, 'f3-06-card-ellipsis.png');
  } catch (e) {
    rec.record('F3-06 卡片名称单行省略 + title 全名', false, String(e).slice(0, 200));
  }

  // ===== F3-07 「使用中」徽标不被挤到换行 =====
  try {
    const geo = await page.evaluate((full) => {
      const cards = [...document.querySelectorAll('[data-testid="profile-card"]')];
      const card = cards.find((el) => el.querySelector('[data-testid="profile-active"]'));
      if (!card) return { found: false };
      const nameEl = [...card.querySelectorAll('b, span, div')].find(
        (el) => el.children.length === 0 && full.startsWith((el.textContent ?? '').trim().slice(0, 6)),
      ) ?? card.querySelector('b');
      const badge = card.querySelector('[data-testid="profile-active"]');
      if (!nameEl || !badge) return { found: true, missing: !nameEl ? 'name' : 'badge' };
      const nb = nameEl.getBoundingClientRect();
      const bb = badge.getBoundingClientRect();
      return {
        found: true,
        sameLine: Math.abs(nb.y + nb.height / 2 - (bb.y + bb.height / 2)) < Math.max(nb.height, bb.height) / 2,
        nameCY: Math.round(nb.y + nb.height / 2),
        badgeCY: Math.round(bb.y + bb.height / 2),
      };
    }, LEN_48_NAME);
    rec.record(
      'F3-07 使用中徽标与长名同一行',
      geo.found && geo.sameLine === true,
      `found=${geo.found} 同行=${geo.sameLine} 名称中心y=${geo.nameCY} 徽标中心y=${geo.badgeCY}`,
    );
    await T.shotViewport(page, 'f3-07-badge-inline.png');
  } catch (e) {
    rec.record('F3-07 使用中徽标与长名同一行', false, String(e).slice(0, 200));
  }

  await mock.close();
} finally {
  await ctx.close().catch(() => {});
}
const ok = rec.finish();
process.exit(ok ? 0 : 1);
