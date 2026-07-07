/* 무한매수법 매매 시트 — 토스증권 Open API 중계 워커
 * API 키는 이 워커의 시크릿(TOSS_CLIENT_ID / TOSS_CLIENT_SECRET)에만 존재한다.
 * 시세 조회(읽기)만 중계하고, 주문 등 계좌 API는 어떤 경로로도 노출하지 않는다. */
const TOSS = 'https://openapi.tossinvest.com';
const ALLOW = [
  /^https:\/\/nasc9812\.github\.io$/,
  /^http:\/\/localhost(:\d+)?$/,
  /^http:\/\/127\.0\.0\.1(:\d+)?$/,
];

function corsFor(origin) {
  const ok = origin === 'null' || ALLOW.some(re => re.test(origin));
  return {
    'Access-Control-Allow-Origin': ok ? (origin || '*') : 'https://nasc9812.github.io',
    'Access-Control-Allow-Methods': 'GET,OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Vary': 'Origin',
  };
}
const json = (o, status, cors, maxAge) => new Response(JSON.stringify(o), {
  status: status || 200,
  headers: {
    'Content-Type': 'application/json;charset=utf-8',
    'Cache-Control': maxAge ? `public, max-age=${maxAge}` : 'no-store',
    ...cors,
  },
});

/* 토큰은 클라이언트당 1개만 유효(재발급 시 기존 토큰 즉시 무효화)이므로
 * KV에 중앙 보관하고, 동시 요청이 각자 발급받아 서로 무효화하지 않게 발급을 1회로 합친다. */
let tokenInFlight = null;
async function issueToken(env) {
  const r = await fetch(TOSS + '/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials',
      client_id: env.TOSS_CLIENT_ID,
      client_secret: env.TOSS_CLIENT_SECRET,
    }),
  });
  if (!r.ok) throw new Error('token issue failed: ' + r.status);
  const j = await r.json();
  const ttl = j.expires_in || 3600;
  await env.TOKENS.put('access_token',
    JSON.stringify({ v: j.access_token, exp: Math.floor(Date.now() / 1000) + ttl }),
    { expirationTtl: Math.max(ttl - 30, 60) });
  return j.access_token;
}
async function getToken(env, force) {
  if (!force) {
    const cached = await env.TOKENS.get('access_token', 'json');
    if (cached && cached.exp > Date.now() / 1000 + 60) return cached.v;
  }
  if (!tokenInFlight) tokenInFlight = issueToken(env).finally(() => { tokenInFlight = null; });
  return tokenInFlight;
}

async function tossGet(env, path) {
  let tok = await getToken(env);
  let r = await fetch(TOSS + path, { headers: { Authorization: 'Bearer ' + tok } });
  if (r.status === 401) { // 토큰 만료/무효 → 1회 재발급 후 재시도
    tok = await getToken(env, true);
    r = await fetch(TOSS + path, { headers: { Authorization: 'Bearer ' + tok } });
  }
  if (!r.ok) throw new Error('toss ' + r.status + ' ' + path.split('?')[0]);
  return r.json();
}

/* 캔들 타임스탬프는 해당 거래일 00:00 ET. 완료 여부 = 그 거래일 16:00 ET 경과.
 * 토스 시세는 야간거래 포함이라, '종가' 계산에는 완료된 캔들만 써야 한다. */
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
    .reverse() // 토스는 최신순 → 과거→최신으로
    .map(c => ({ ...c, completed: c.date < now.date || (c.date === now.date && now.min >= 960) }));
}

async function summary(env) {
  const [pr, fx, cT, cS] = await Promise.all([
    tossGet(env, '/api/v1/prices?symbols=TQQQ,SOXL'),
    tossGet(env, '/api/v1/exchange-rate?baseCurrency=USD&quoteCurrency=KRW'),
    tossGet(env, '/api/v1/candles?symbol=TQQQ&interval=1d&count=10'),
    tossGet(env, '/api/v1/candles?symbol=SOXL&interval=1d&count=10'),
  ]);
  const prices = {};
  (pr.result || []).forEach(p => { prices[p.symbol] = { last: parseFloat(p.lastPrice), ts: p.timestamp }; });
  return {
    at: new Date().toISOString(),
    prices,
    fx: { rate: parseFloat(fx.result.rate), validUntil: fx.result.validUntil },
    candles: { TQQQ: shapeCandles(cT), SOXL: shapeCandles(cS) },
  };
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    const cors = corsFor(req.headers.get('Origin') || '');
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    if (req.method !== 'GET') return json({ error: 'method-not-allowed' }, 405, cors);
    try {
      if (url.pathname === '/v1/summary') {
        const cacheKey = new Request(url.origin + '/v1/summary');
        const hit = await caches.default.match(cacheKey);
        if (hit) {
          const h = new Headers(hit.headers);
          Object.entries(cors).forEach(([k, v]) => h.set(k, v));
          return new Response(hit.body, { status: 200, headers: h });
        }
        const res = json(await summary(env), 200, cors, 20); // 20초 캐시로 토스 요율 절약
        ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
        return res;
      }
      if (url.pathname === '/v1/health') return json({ ok: true }, 200, cors);
      return json({ error: 'not-found' }, 404, cors);
    } catch (e) {
      return json({ error: String((e && e.message) || e) }, 502, cors);
    }
  },
};
