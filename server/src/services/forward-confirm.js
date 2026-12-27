import { db } from '../db/index.js';
import { justCalled911 } from './protected-calls.js';

/**
 * The switch has an outside phone on the line that was rung for one of an
 * account's lines, and asks whether to have its person press 1 before the
 * caller is put through (renderForwardAsk in services/forward-dialplan.js).
 *
 * The answer is yes, except while a 911 dispatcher may be ringing somebody on
 * this account back: that call is put straight through, to whoever answers it.
 * For an hour after a 911 call that is every call on the account, because which
 * of them is the dispatcher is not something to be wrong about.
 *
 * Never rejects: this runs beside the switch's events. Left without an answer
 * the switch puts the call through, so anything going wrong here is that.
 */
export async function forwardAsked(e, driver, { now = Date.now } = {}) {
  const tenantId = Number(e?.FTenant) || 0;
  const id = String(e?.FId ?? '');
  try {
    if (!/^[A-Za-z0-9._-]{1,80}$/.test(id) || !db.prepare('SELECT 1 FROM tenants WHERE id = ?').get(tenantId)) return '';
    const answer = justCalled911(tenantId, now()) ? 'connect' : 'ask';
    const told = await driver.setForwardAskResult(tenantId, id, answer);
    if (told?.success === false) throw new Error(told.message);
    return answer;
  } catch (err) {
    console.warn(`[calls] a forwarded call was put through without asking for a key: ${err.message}`);
    return '';
  }
}
