/**
 * /api/shop/* : saving a shop's data to its owner's account.
 *
 * Runs in the Worker, not in the shared backend object: it asks that object who
 * is signed in, then hands the request to the one object that holds that
 * account's shop. The account comes from the session cookie only. Nothing the
 * caller sends can name another shop.
 */

/** A push is at most about 1 MB (js/cloud-outbox.js); one large record may exceed that. */
export const MAX_SHOP_BODY_BYTES = 2_500_000;

const ROUTES = {
  'GET /api/shop/status': 'status',
  'POST /api/shop/begin': 'begin',
  'POST /api/shop/push': 'push',
  'POST /api/shop/commit': 'commit',
  'POST /api/shop/join': 'join',
  'POST /api/shop/pull': 'pull',
  'POST /api/shop/dismiss': 'dismiss',
  'POST /api/shop/leave': 'leave',
  'POST /api/shop/remove': 'remove',
};

/** Writing needs an active licence. Reading or deleting your own data does not. */
const NEEDS_LICENCE = new Set(['begin', 'push', 'commit', 'join']);

function answer(status, body) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}
const refuse = (status, code) => answer(status, { ok: false, error: { code } });

export function sessionTokenFrom(cookieHeader) {
  const match = String(cookieHeader || '').match(/(?:^|;\s*)storehub_session=([^;]+)/);
  return match ? match[1] : null;
}

/**
 * @param {Request} request
 * @param {object} deps
 * @param {boolean} deps.enabled  the off switch (STOREHUB_CLOUD_SAVE)
 * @param {(token: string) => Promise<{googleSub: string, licensed: boolean}|null>} deps.identify
 * @param {(googleSub: string, operation: string, text: string) => Promise<{status: number, body: object}>} deps.run
 * @param {(googleSub: string, request: Request) => Promise<Response>} [deps.listen]
 *   opens the WebSocket that tells a device when another one changed something
 * @returns {Promise<Response>}
 */
export async function handleShopRequest(request, { enabled, identify, run, listen }) {
  const url = new URL(request.url);
  const operation = ROUTES[`${request.method} ${url.pathname}`];
  const listening = listen && request.method === 'GET' && url.pathname === '/api/shop/live';
  if (!operation && !listening) return refuse(404, 'INVALID_REQUEST');

  let text = '';
  if (listening) {
    // Browsers send Origin on every WebSocket, and cookies go with it.
    if (request.headers.get('origin') !== url.origin) return refuse(403, 'INVALID_REQUEST');
    if (request.headers.get('upgrade') !== 'websocket') return refuse(426, 'INVALID_REQUEST');
  }
  if (request.method === 'POST') {
    // The session cookie is SameSite=None, so another site could make a browser
    // post here. A JSON content type and a foreign Origin are what it cannot fake.
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return refuse(403, 'INVALID_REQUEST');
    if (!/^application\/json\b/i.test(request.headers.get('content-type') || '')) return refuse(415, 'INVALID_REQUEST');
    if (Number(request.headers.get('content-length')) > MAX_SHOP_BODY_BYTES) return refuse(413, 'INVALID_REQUEST');
  }

  const token = sessionTokenFrom(request.headers.get('cookie'));
  const who = token ? await identify(token) : null;
  if (!who) return refuse(401, 'INVALID_SESSION');

  if (listening) return enabled ? listen(who.googleSub, request) : refuse(503, 'CLOUD_OFF');

  // The device says whose shop it is holding. After signing in with another
  // account, one shop's sales must not land in the other's copy.
  const expected = request.headers.get('x-shop-account');
  if (expected && expected !== who.googleSub) return refuse(409, 'ACCOUNT_CHANGED');

  if (!enabled && NEEDS_LICENCE.has(operation)) return refuse(503, 'CLOUD_OFF');
  if (!who.licensed && NEEDS_LICENCE.has(operation)) return refuse(403, 'NOT_LICENSED');

  if (request.method === 'POST') {
    text = await request.text();
    if (text.length > MAX_SHOP_BODY_BYTES) return refuse(413, 'INVALID_REQUEST');
  }

  const result = await run(who.googleSub, operation, text);
  if (operation === 'status' && result.status === 200) {
    return answer(200, { ...result.body, account: who.googleSub, enabled, licensed: who.licensed });
  }
  return answer(result.status, result.body);
}
