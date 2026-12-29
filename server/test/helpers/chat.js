import assert from 'node:assert/strict';
import http from 'node:http';
import { ADMIN, SUPER, USER, demoPortal } from './demo.js';

/**
 * A portal with people who can chat, for the suites about it.
 *
 *   ann    administrator of the account          bo    another administrator of it
 *   pat    an ordinary person with a web page    dee   another
 *   eli    an ordinary person with the app only
 *   shop   administrator of another account
 *   staff  the platform's administrator, and `twin`, a member of staff whose
 *          number is ann's
 *   seller administrator of the reseller the account is with
 */
export async function chatPortal({ prefix = 'chat-', env = {}, on = true } = {}) {
  const portal = await demoPortal({ prefix, env: { LOGIN_ACCOUNT_RATE_LIMIT: '1000', IDLE_MINUTES: '0', CHAT_MIN_FREE_MB: '1', ...env } });
  const ids = portal.inDb(`
    const ann = db.prepare("SELECT * FROM users WHERE email = '${ADMIN}'").get();
    const pat = db.prepare("SELECT * FROM users WHERE email = '${USER}'").get();
    const add = (email, name, role, kind) => Number(db.prepare(
      "INSERT INTO users (email, name, password_hash, role, account_kind, tenant_id, reseller_id, portal_password_at) VALUES (?, ?, ?, ?, ?, ?, ?, datetime('now'))",
    ).run(email, name, ann.password_hash, role, kind, ann.tenant_id, ann.reseller_id).lastInsertRowid);
    const bo = add('bo@acme.demo.com', 'Bo Baker', 'customer_admin', 'portal');
    const dee = add('dee@acme.demo.com', 'Dee Dunn', 'customer_user', 'phone');
    const eli = add('eli@acme.demo.com', 'Eli East', 'customer_user', 'phone');
    db.prepare("UPDATE users SET name = 'Ann Ames' WHERE id = ?").run(ann.id);
    db.prepare("UPDATE users SET name = 'Pat Page', portal_password_at = datetime('now') WHERE id = ?").run(pat.id);
    db.prepare('UPDATE users SET personal_portal = 1 WHERE id IN (?, ?)').run(pat.id, dee);
    const shop = db.prepare("SELECT id, email, tenant_id FROM users WHERE role = 'customer_admin' AND tenant_id != ? AND status = 'active'").get(ann.tenant_id);
    const { password_hash: h } = db.prepare("SELECT password_hash FROM staff WHERE email = '${SUPER}'").get() ?? ann;
    db.prepare('DELETE FROM staff WHERE id = ? AND email != ?').run(ann.id, '${SUPER}');
    const there = db.prepare('SELECT 1 FROM staff WHERE id = ?').get(ann.id);
    if (!there) db.prepare("INSERT INTO staff (id, email, name, password_hash, role) VALUES (?, 'twin@platform.demo.com', 'Twin', ?, 'super_admin')").run(ann.id, h);
    const seller = db.prepare("SELECT email FROM staff WHERE role = 'reseller_admin' AND reseller_id = ?").get(ann.reseller_id)
      ?? db.prepare("SELECT email FROM users WHERE role = 'reseller_admin' AND reseller_id = ?").get(ann.reseller_id);
    db.prepare('UPDATE tenants SET chat_allowed = ?, chat_enabled = ? WHERE id IN (?, ?)').run(${Number(on)}, ${Number(on)}, ann.tenant_id, shop.tenant_id);
    return { tenant: ann.tenant_id, elsewhere: shop.tenant_id, ann: ann.id, bo, pat: pat.id, dee, eli, shop: shop.id, shopEmail: shop.email,
             twin: there ? '${SUPER}' : 'twin@platform.demo.com', seller: seller?.email };`);
  const tokens = {
    ann: await portal.login(ADMIN),
    bo: await portal.login('bo@acme.demo.com'),
    pat: await portal.login(USER),
    dee: await portal.login('dee@acme.demo.com'),
    eli: await portal.login('eli@acme.demo.com'),
    shop: await portal.login(ids.shopEmail),
    staff: await portal.login(SUPER),
    twin: await portal.login(ids.twin),
    ...(ids.seller ? { seller: await portal.login(ids.seller) } : {}),
  };
  /** One request as one of them: as('ann', 'POST', '/conversations', {...}). */
  const as = (who, method, path, body, options = {}) => portal.call(`/chat${path}`, { method, token: tokens[who] ?? who, body, ...options });
  /** The same, which has to work, as what it answered. */
  const ok = async (...args) => {
    const res = await as(...args);
    assert.ok(res.status < 300, `${args.slice(0, 3).join(' ')}: ${res.status} ${res.text}`);
    return res.body.data;
  };
  /** A file as a page sends it, up to and including the last word of it. Answers the first refusal, or what was stored. */
  const upload = async (who, conversation, name, bytes) => {
    const begun = await as(who, 'POST', `/conversations/${conversation}/files`, { name, bytes: bytes.length });
    if (begun.status !== 201) return begun;
    const { id, parts, part_bytes: each } = begun.body.data;
    for (let n = 0; n < parts; n += 1) {
      const res = await part(who, id, n, bytes.subarray(n * each, (n + 1) * each));
      if (res.status !== 200) return res;
    }
    return as(who, 'POST', `/files/${id}/done`);
  };
  const part = (who, id, n, bytes) =>
    portal.call(`/chat/files/${id}/parts/${n}`, { method: 'PUT', token: tokens[who] ?? who, rawBody: bytes, headers: { 'content-type': 'application/octet-stream' } });
  /** The bytes of one, as somebody is given them. */
  const fetchFile = async (who, id) => {
    const res = await fetch(`${portal.base}/chat/files/${id}`, { headers: { authorization: `Bearer ${tokens[who] ?? who}` } });
    return { status: res.status, headers: res.headers, bytes: Buffer.from(await res.arrayBuffer()) };
  };
  const open = new Set();
  return {
    ...portal,
    ids,
    tokens,
    as,
    ok,
    upload,
    part,
    fetchFile,
    send: (who, conversation, text, more = {}) => ok(who, 'POST', `/conversations/${conversation}/messages`, { text, ...more }),
    listen: async (who) => {
      const s = await listenTo(portal.base, tokens[who] ?? who);
      open.add(s);
      await until('the first word', () => s.said.some((x) => x.event === 'hello'));
      return s;
    },
    stop: () => {
      for (const s of open) s.close();
      return portal.stop();
    },
  };
}

function listenTo(base, token) {
  return new Promise((resolve, reject) => {
    const req = http.get(`${base}/live/stream`, { agent: false, headers: { authorization: `Bearer ${token}` } });
    req.on('error', reject);
    req.on('response', (res) => {
      const s = { status: res.statusCode, said: [], raw: '', close: () => req.destroy() };
      s.chat = () => s.said.filter((x) => x.event === 'chat').map((x) => x.data);
      let text = '';
      res.on('error', () => {});
      res.on('data', (d) => {
        s.raw += d;
        text += d;
        for (let at = text.indexOf('\n\n'); at >= 0; at = text.indexOf('\n\n')) {
          const [, event, data] = /^event: (.*)\ndata: (.*)$/s.exec(text.slice(0, at)) ?? [];
          if (event) s.said.push({ event, data: JSON.parse(data) });
          text = text.slice(at + 2);
        }
      });
      resolve(s);
    });
  });
}

export const wait = (ms) => new Promise((r) => setTimeout(r, ms));
export async function until(what, done, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await done())) {
    assert.ok(Date.now() < end, `gave up waiting for ${what}`);
    await wait(10);
  }
}
