// B站字幕接口侦察：wbi 签名搜索 + 字幕可见性（匿名/try_look）
import crypto from 'node:crypto';

const H = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
  Referer: 'https://www.bilibili.com/',
};

const TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];

function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}

async function getMixinKey() {
  const r = await fetch('https://api.bilibili.com/x/web-interface/nav', { headers: H });
  const j = await r.json();
  const img = j.data?.wbi_img?.img_url ?? '';
  const sub = j.data?.wbi_img?.sub_url ?? '';
  const key = (img.split('/').pop() ?? '').split('.')[0] + (sub.split('/').pop() ?? '').split('.')[0];
  return TAB.map((i) => key[i]).join('').slice(0, 32);
}

function wbiSign(params, mixinKey) {
  const sorted = Object.keys(params)
    .sort()
    .map((k) => [k, String(params[k])]);
  const chr = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, '');
  const wts = Math.floor(Date.now() / 1000);
  const q = [...sorted, ['wts', String(wts)]].map(([k, v]) => `${chr(k)}=${chr(v)}`).join('&');
  return q + '&w_rid=' + md5(q + mixinKey);
}

const mixinKey = await getMixinKey();
console.log('mixinKey ok:', mixinKey.length === 32);

// 搜索带 CC 字幕的视频
const q = await wbiSign({ keyword: 'CC字幕', search_type: 'video', page: 1 }, mixinKey);
const r = await fetch('https://api.bilibili.com/x/web-interface/wbi/search/type?' + q, { headers: H });
const j = await r.json();
console.log('search code:', j.code, j.message ?? '');
const results = (j.data?.result ?? []).slice(0, 20).map((v) => ({
  bvid: v.bvid,
  title: v.title.replace(/<[^>]+>/g, '').slice(0, 40),
}));
console.log('results:', results.length);

// 逐个检查字幕（普通 / try_look=1）
let cc = 0;
for (const v of results) {
  try {
    const vr = await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + v.bvid, { headers: H });
    const vj = await vr.json();
    if (vj.code !== 0) continue;
    const cid = vj.data.cid;
    const dur = vj.data.duration;
    for (const mode of ['', '&try_look=1']) {
      const pr = await fetch(`https://api.bilibili.com/x/player/v2?bvid=${v.bvid}&cid=${cid}${mode}`, { headers: H });
      const pj = await pr.json();
      const subs = (pj.data?.subtitle?.subtitles ?? []).map((s) => s.lan_doc + (s.ai_type ? '(ai)' : ''));
      if (subs.length) {
        cc++;
        console.log(`CC-FOUND ${mode || 'plain'}: ${v.bvid} dur=${dur}s [${subs.join(',')}] ${v.title}`);
      }
    }
  } catch (e) {
    console.log('ERR', v.bvid, e.message);
  }
  await new Promise((res) => setTimeout(res, 300));
}
console.log('cc total:', cc);
