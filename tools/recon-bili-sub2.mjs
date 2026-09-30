// B站字幕接口侦察 v2：带 buvid3 cookie + 降速 + try_look + wbi 签名变体
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

// 1) 从首页取 buvid3
const home = await fetch('https://www.bilibili.com/', {
  headers: { 'User-Agent': UA, 'Accept-Language': 'zh-CN,zh;q=0.9' },
});
const setCookies = home.headers.getSetCookie?.() ?? [];
const buvid3 = setCookies.find((c) => c.startsWith('buvid3='))?.split(';')[0] ?? '';
console.log('buvid3:', buvid3.slice(0, 20) + '...');
const H = {
  'User-Agent': UA,
  Referer: 'https://www.bilibili.com/',
  Cookie: buvid3,
  'Accept-Language': 'zh-CN,zh;q=0.9',
};

const TAB = [46,47,18,2,53,8,23,32,15,50,10,31,58,3,45,35,27,43,5,49,33,9,42,19,29,28,14,39,12,38,41,13,37,48,7,16,24,55,40,61,26,17,0,1,60,51,30,4,22,25,54,21,56,59,6,63,57,62,11,36,20,34,44,52];
function md5(s) {
  return crypto.createHash('md5').update(s).digest('hex');
}
async function getMixinKey() {
  const r = await fetch('https://api.bilibili.com/x/web-interface/nav', { headers: H });
  const j = await r.json();
  const img = (j.data?.wbi_img?.img_url ?? '').split('/').pop()?.split('.')[0] ?? '';
  const sub = (j.data?.wbi_img?.sub_url ?? '').split('/').pop()?.split('.')[0] ?? '';
  const key = img + sub;
  return TAB.map((i) => key[i]).join('').slice(0, 32);
}
function wbiSign(params, mixinKey) {
  const sorted = Object.keys(params).sort().map((k) => [k, String(params[k])]);
  const chr = (s) => encodeURIComponent(String(s)).replace(/[!'()*]/g, '');
  const wts = Math.floor(Date.now() / 1000);
  const q = [...sorted, ['wts', String(wts)]].map(([k, v]) => `${chr(k)}=${chr(v)}`).join('&');
  return q + '&w_rid=' + md5(q + mixinKey);
}

const mixinKey = await getMixinKey();
console.log('mixinKey:', mixinKey.length === 32);

// 搜索（wbi 签名）
const q = wbiSign({ keyword: 'CC字幕 英语 学习', search_type: 'video', page: 1 }, mixinKey);
const sr = await fetch('https://api.bilibili.com/x/web-interface/wbi/search/type?' + q, { headers: H });
const sj = await sr.json();
console.log('search:', sj.code, sj.message ?? '');
const results = (sj.data?.result ?? []).slice(0, 10).map((v) => ({ bvid: v.bvid, title: v.title.replace(/<[^>]+>/g, '').slice(0, 36) }));
console.log('results:', results.length);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const v of results) {
  await sleep(1200);
  try {
    const vr = await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + v.bvid, { headers: H });
    const vj = await vr.json();
    if (vj.code !== 0) {
      console.log('view fail', v.bvid, vj.code);
      continue;
    }
    const cid = vj.data.cid;
    const dur = vj.data.duration;
    const variants = [
      ['plain-v2', `https://api.bilibili.com/x/player/v2?bvid=${v.bvid}&cid=${cid}`],
      ['trylook-v2', `https://api.bilibili.com/x/player/v2?bvid=${v.bvid}&cid=${cid}&try_look=1`],
      ['wbi-v2', 'https://api.bilibili.com/x/player/wbi/v2?' + wbiSign({ bvid: v.bvid, cid }, mixinKey)],
    ];
    const line = [`${v.bvid} dur=${dur}s ${v.title}`];
    for (const [name, url] of variants) {
      await sleep(600);
      const pr = await fetch(url, { headers: H });
      const txt = await pr.text();
      let subs = [];
      try {
        const pj = JSON.parse(txt);
        subs = (pj.data?.subtitle?.subtitles ?? []).map((s) => s.lan_doc + (s.ai_type ? '(ai)' : ''));
      } catch {
        line.push(`${name}=HTML!`);
        continue;
      }
      if (subs.length) line.push(`${name}=[${subs.join(',')}]`);
    }
    console.log(line.join('  '));
  } catch (e) {
    console.log('ERR', v.bvid, e.message);
  }
}
