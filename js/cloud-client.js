/** The /api/shop calls. Every failure is a CloudError with a `code`. */
import { resolveClientBase } from './api-config.js';

export class CloudError extends Error {
  constructor(code) {
    super(code);
    this.name = 'CloudError';
    this.code = code;
  }
}

const TIMEOUT_MS = 30_000;

async function call(operation, { body, account } = {}) {
  let res;
  try {
    res = await fetch(`${resolveClientBase('shop')}/${operation}`, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(account ? { 'x-shop-account': account } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch {
    throw new CloudError('OFFLINE');
  }
  const answer = await res.json().catch(() => null);
  if (!res.ok || !answer?.ok) throw new CloudError(answer?.error?.code || 'SERVER_ERROR');
  return answer;
}

export const cloudClient = {
  status: () => call('status'),
  begin: (body, account) => call('begin', { body, account }),
  push: (body, account) => call('push', { body, account }),
  commit: (body, account) => call('commit', { body, account }),
  pull: (body, account) => call('pull', { body, account }),
  join: (body, account) => call('join', { body, account }),
  dismiss: (body, account) => call('dismiss', { body, account }),
  leave: (body, account) => call('leave', { body, account }),
  /** @returns {WebSocket} */
  listen: () => new WebSocket(new URL(`${resolveClientBase('shop')}/live`, location.href).href.replace(/^http/, 'ws')),
  remove: (account) => call('remove', { body: {}, account }),
};
