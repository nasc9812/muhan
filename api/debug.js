/* 임시 진단: 더미 자격증명으로 토스 응답 확인 (실제 키 미사용) — 확인 후 삭제 예정 */
export default async function handler(req, res) {
  const r = await fetch('https://openapi.tossinvest.com/oauth2/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'client_credentials', client_id: 'dummy', client_secret: 'dummy' }),
  });
  const t = await r.text();
  res.status(200).json({
    tossStatus: r.status,
    tossBody: t.slice(0, 300),
    region: process.env.VERCEL_REGION || null,
  });
}
