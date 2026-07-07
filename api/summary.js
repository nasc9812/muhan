/* 무한매수법 매매 시트 — 토스증권 Open API 중계 (Vercel Serverless, 서울 icn1 리전)
 * 토스 API는 해외 IP를 차단하므로 반드시 한국 리전에서 실행해야 한다 (vercel.json regions 참고).
 * API 키는 Vercel 환경변수(TOSS_CLIENT_ID/TOSS_CLIENT_SECRET)에만 존재한다.
 * 시세 조회(읽기)만 중계하고 주문·계좌 API는 노출하지 않는다. */
const TOSS = 'https://openapi.tossinvest.com';
const ALLOW = [
  /^https:\/\/nasc9812\.github\.io$/,
  /^http:\/\/localhost(:\d+)?$/,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/,
];

/* 토큰은 클라이언트당 1개만 유효 → 인스턴스 메모리에 캐시.
 * (개인용·단일 리전이라 보통 인스턴스 1개. 드물게 콜드스타트로 재발급되어도 401 재시도로 수습) */
let tokCache = null; // {v, exp}
let tokInFlight = null;

async function issueToken() {
  const r = await fetch(TOSS + '/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: process.env.TOSS_CLIENT_ID,
      client_secret: process.env.TOSS_CLIENT_SECRET,
    }),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    throw new Error('token issue failed: ' + r.status + ' ' + t.slice(0, 200));
  }
  const j = await r.json();
  tokCache = { v: j.access_token, exp: Date.now() / 1000 + (j.expires_in || 3600) };
  return j.access_token;
}
async function getToken(force) {
  if (!force && tokCache && tokCache.exp > Date.now() / 1000 + 60) return tokCache.v;
  if (!tokInFlight) tokInFlight = issueToken().finally(() => { tokInFlight = null; });
  return tokInFlight;
}
async function tossGet(path) {
  let tok = await getToken();
  let r = await fetch(TOSS + path, { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 401) { // 다른 인스턴스가 토큰을 재발급해 무효화된 경우 1회 재시도
    tok = await getToken(true);
    r = await fetch(TOSS + path, { headers: { Authorization: 'Bearer ' + tok } });
  }
  if (!r.ok) throw new Error('toss ' + r.status + ' ' + path.split('?')[0]);
  return r.json();
}

/* 캔들 타임스탬프 = 해당 거래일 00:00 ET. 완료 여부 = 그 거래일 16:00 ET 경과.
 * 토스 시세는 야간거래 포함이라 '종가' 계산에는 완료 캔들만 써야 한다. */
function etNow() {
  const p = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', hour12: false,
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(new Date());
  const g = t => p.find(x => x.type === t).value;
  return { date: `${g('year')}-${g('month')}-${g('day')}`, min: (parseInt(g('hour'), 10) % 24) * 60 + parseInt(g('minute'), 10) };
}
const etDate = iso => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York' }).format(new Date(iso));
function shapeCandles(raw) {
  const now = etNow();
  return ((raw.result && raw.result.candles) || [])
    .map(c => ({ date: etDate(c.timestamp), close: parseFloat(c.closePrice) }))
    .reverse()
    .map(c => ({ ...c, completed: c.date < now.date || (c.date === now.date && now.min >= 960) }));
}

let sumCache = null; // {at, data} — 20초 응답 캐시로 토스 요율 절약

export default async function handler(req, res) {
  const origin = req.headers.origin || '';
  const ok = origin === 'null' || ALLOW.some(re => re.test(origin));
  res.setHeader('Access-Control-Allow-Origin', ok ? (origin || '*') : 'https://nasc9812.github.io');
  res.setHeader('Access-Control-Allow-Methods', 'GET,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') return res.status(204).end();
  if (req.method !== 'GET') return res.status(405).json({ error: 'method-not-allowed' });
  try {
    if (sumCache && Date.now() - sumCache.at < 20000) return res.status(200).json(sumCache.data);
    const [pr, fx, cT, cS] = await Promise.all([
      tossGet('/api/v1/prices?symbols=TQQQ,SOXL'),
      tossGet('/api/v1/exchange-rate?baseCurrency=USD&quoteCurrency=KRW'),
      tossGet('/api/v1/candles?symbol=TQQQ&interval=1d&count=10'),
      tossGet('/api/v1/candles?symbol=SOXL&interval=1d&count=10'),
    ]);
    const prices = {};
    (pr.result || []).forEach(p => { prices[p.symbol] = { last: parseFloat(p.lastPrice), ts: p.timestamp }; });
    const data = {
      at: new Date().toISOString(),
      prices,
      fx: { rate: parseFloat(fx.result.rate), validUntil: fx.result.validUntil },
      candles: { TQQQ: shapeCandles(cT), SOXL: shapeCandles(cS) },
    };
    sumCache = { at: Date.now(), data };
    return res.status(200).json(data);
  } catch (e) {
    return res.status(502).json({ error: String((e && e.message) || e) });
  }
}
