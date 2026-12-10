#!/usr/bin/env node
// 抓取日经225 / 韩国综合指数，写入同源 asia.json，供行情驾驶舱做兜底快照。
// 背景：东财 push2 行情接口在某些网络下会被拒（ECONNRESET），浏览器端无法直连；
// 本脚本在 GitHub Actions（境外 IP）上运行，绕开该限制，每 10 分钟更新一次。
import fs from 'node:fs';

const OUT = 'asia.json';
const TARGETS = { jpN225: '100.N225', krKOSPI: '100.KS11' };
const NAMES = { jpN225: '日经225', krKOSPI: '韩国综合' };
const UT = '7eea3edcaed734bea9cbfc24409ed989';

async function fetchText(url, headers, encoding) {
  const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  const buf = Buffer.from(await r.arrayBuffer());
  return new TextDecoder(encoding || 'utf-8').decode(buf);
}

// 源 1：东方财富批量报价
async function fromEastmoney() {
  const secids = Object.values(TARGETS).join(',');
  const url = `https://push2.eastmoney.com/api/qt/ulist.np/get?ut=${UT}&secids=${secids}` +
    '&fields=f1,f2,f3,f4,f12,f13,f14,f18';
  const txt = await fetchText(url, { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://quote.eastmoney.com/' });
  const j = JSON.parse(txt);
  const list = j && j.data && j.data.diff;
  if (!Array.isArray(list)) throw new Error('东财返回结构异常');
  const out = {};
  for (const [code, secid] of Object.entries(TARGETS)) {
    const [mk, sym] = secid.split('.');
    const it = list.find(x => String(x.f12) === sym && String(x.f13) === mk) ||
               list.find(x => String(x.f12) === sym);
    if (!it) continue;
    const dec = Number.isFinite(it.f1) ? it.f1 : 2;
    const k = Math.pow(10, dec);
    const price = it.f2 / k;
    if (!Number.isFinite(price) || price <= 0) continue;
    out[code] = {
      name: it.f14 || NAMES[code],
      price,
      preclose: Number.isFinite(it.f18) && it.f18 > 0 ? it.f18 / k : price,
      change: Number.isFinite(it.f4) ? it.f4 / k : 0,
      pct: Number.isFinite(it.f3) ? it.f3 / 100 : 0
    };
  }
  return out;
}

// 源 2：新浪（b_NKY / b_KOSPI，需带 sina 域 Referer，GBK 编码）
async function fromSina() {
  const url = `https://hq.sinajs.cn/rn=${Date.now()}&list=b_NKY,b_KOSPI`;
  const txt = await fetchText(url, { 'User-Agent': 'Mozilla/5.0', 'Referer': 'https://finance.sina.com.cn/' }, 'gbk');
  const map = { b_NKY: 'jpN225', b_KOSPI: 'krKOSPI' };
  const out = {};
  for (const line of txt.split('\n')) {
    const m = line.match(/hq_str_([A-Za-z0-9_]+)="([^"]*)"/);
    if (!m) continue;
    const code = map[m[1]];
    if (!code) continue;
    const f = m[2].split(',');
    if (f.length < 4) continue;
    const price = parseFloat(f[1]);
    const change = parseFloat(f[2]);
    const pct = parseFloat(f[3]);
    if (!Number.isFinite(price) || price <= 0) continue;
    out[code] = {
      name: NAMES[code],
      price,
      preclose: Number.isFinite(change) ? price - change : price,
      change: Number.isFinite(change) ? change : 0,
      pct: Number.isFinite(pct) ? pct : 0
    };
  }
  return out;
}

function sameAs(old, items) {
  if (!old || !old.items) return false;
  const keys = Object.keys(TARGETS);
  for (const k of keys) {
    const a = old.items[k], b = items[k];
    if (!a || !b) return false;
    if (Math.abs(a.price - b.price) > 1e-9) return false;
    if (Math.abs((a.pct || 0) - (b.pct || 0)) > 1e-9) return false;
  }
  return true;
}

(async () => {
  const sources = [['eastmoney', fromEastmoney], ['sina', fromSina]];
  for (const [name, fn] of sources) {
    try {
      const items = await fn();
      const got = Object.keys(items).length;
      if (got === 0) { console.log(`[${name}] 未取到有效数据`); continue; }
      const prev = fs.existsSync(OUT) ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
      if (sameAs(prev, items)) {
        // 价格没变（休市），不必产生新提交，避免频繁触发 Pages 构建
        console.log(`[${name}] 价格与上次相同（${prev.updated}），跳过写入`);
        return;
      }
      const payload = { updated: Date.now(), source: name, items };
      fs.writeFileSync(OUT, JSON.stringify(payload, null, 2) + '\n');
      console.log(`[${name}] 已写入 ${got} 个指数：` +
        Object.entries(items).map(([k, v]) => `${k}=${v.price}(${v.pct.toFixed(2)}%)`).join(' '));
      return;
    } catch (e) {
      console.log(`[${name}] 失败：${e.message}`);
    }
  }
  console.error('所有数据源均失败，保留旧 asia.json');
  process.exitCode = 1;
})();
