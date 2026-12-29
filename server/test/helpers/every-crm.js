import { describe, test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * What has to hold for each CRM alike, run by the suite of each with its own
 * stand-in: whose name is written there, and what happens to a call where the
 * answer is not the service's own.
 *
 *   connect(tenantId, settings), run(sql, ...args), jobsOf(id), tell(), send(), keysOf(id), sealKeys(keys)
 *   call(o)             a call as the suite writes one down
 *   standIn             the service: `next` is what it answers next
 *   person(name)        puts somebody with the number of `call` there
 *   entries(), people() what is there: the words of each call, the name of each person
 *   on                  the paths of { find, add, has, token }
 */
export function everyCrm({ name, connect, run, jobsOf, tell, send, keysOf, sealKeys, call, standIn, person, entries, people, on }) {
  const NAMED = 'REEVES DANA';

  /**
   * The records a real switch (22.8.2) wrote of one call, as they were:
   * [caller ID, from, to, direction, line, what became of it, seconds, the channel it reached].
   */
  const KINDS = {
    'a ring group, and somebody answered': (own, from) => [
      ['"Sofia Delgado" <1003>', '1003', '', 'internal', '1003', 'ANSWERED', 0, ''],
      [own, from, '+12165550100', 'inbound', '1001', 'NO ANSWER', 0, 'PJSIP/acme-1001-00000042'],
      [own, from, '+12165550100', 'inbound', '1003', 'ANSWERED', 2, 'PJSIP/acme-1003-00000044'],
      [own, from, '+12165550100', 'inbound', '', 'ANSWERED', 0, ''],
    ],
    'sent on to a mobile': (own, from) => [
      ['"ACME" <+12165550100>', '+12165550100', '+13105550177', 'outbound', '', 'ANSWERED', 2, 'PJSIP/trunk-1-00000047'],
      [own, from, '+12165550100', 'inbound', '', 'ANSWERED', 2, 'Local/+13105550177@fwdout-1-00000006;1'],
      [own, from, '+12165550100', 'inbound', '', 'ANSWERED', 0, ''],
    ],
    'a mobile that rang at the same time, and nobody answered': (own, from) => [
      ['"ACME" <+12165550100>', '+12165550100', '+13105550178', 'outbound', '', 'NO ANSWER', 0, ''],
      [own, from, '+12165550100', 'inbound', '', 'NO ANSWER', 0, 'Local/+13105550178@fwdout-1-00000002;1'],
      [own, from, '+12165550100', 'inbound', '', 'ANSWERED', 0, ''],
    ],
  };
  let serial = 0;
  function records(kind, from, sent) {
    const key = `1798510.${(serial += 1)}`;
    const at = new Date(Date.now() - 120_000).toISOString().slice(0, 19).replace('T', ' ');
    KINDS[kind](`"${sent}" <${from}>`, from).forEach(([clid, src, dst, direction, line, disposition, billsec, reached], i) =>
      run(
        'INSERT INTO cdrs (tenant_id, uniqueid, linkedid, calldate, clid, src, dst, direction, line_extension, disposition, duration, billsec, cdr_key) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, 8, ?, ?)',
        direction === 'inbound' ? key : `${key}${i}`, key, at, clid, src, dst, direction, line, disposition, billsec, `${key}|${at}|${i}|${reached}`,
      ));
  }

  describe(`${name}: the caller’s name is the caller’s`, () => {
    test('not a colleague’s who answered, and not the account’s own: in the words, and for somebody who is made', async () => {
      const id = await connect(1, { crm: { unknown: 'log' } });
      for (const kind of Object.keys(KINDS)) {
        records(kind, '+13105550231', NAMED);
        await tell();
        assert.match(entries().at(-1), /Caller’s name as it was sent: REEVES DANA\./, kind);
        records(kind, '+13105550231', '');
        await tell();
        assert.doesNotMatch(entries().at(-1), /name as it was sent|Delgado|ACME/, kind);
      }
      assert.equal(entries().length, 6, JSON.stringify(jobsOf(id)));
      run("UPDATE connections SET settings = json_set(settings, '$.crm.unknown', 'create')");
      let n = 40;
      for (const kind of Object.keys(KINDS)) {
        records(kind, `+13105550${(n += 1)}2`, NAMED);
        await tell();
        assert.equal(people().at(-1), NAMED, kind);
        records(kind, `+13105550${(n += 1)}2`, '');
        await tell();
        assert.equal(people().at(-1), `(310) 555-0${n}2`, kind);
      }
      assert.equal(people().length, 6);
    });
  });

  test(`${name}: and without the label the spam filter puts in front of it for the phones`, async () => {
    await connect(1, { crm: { unknown: 'create' } });
    run("INSERT OR REPLACE INTO spam_settings (tenant_id, enabled, possible_label) VALUES (1, 1, '[MAYBE] SPAM')");
    try {
      for (const [sent, made] of [['SPAM REEVES DANA', NAMED], ['SPAM', '(310) 555-0612'], ['FRAUD 13105550622', '(310) 555-0622'], ['MAYBE SPAM REEVES DANA', NAMED], ['SPAMER JO', 'SPAMER JO']]) {
        records('sent on to a mobile', `+131055506${people().length}2`, sent);
        await tell();
        assert.equal(people().at(-1), made, sent);
      }
      run('UPDATE spam_settings SET enabled = 0');
      records('sent on to a mobile', '+13105550692', 'SPAM REEVES DANA');
      await tell();
      assert.equal(people().at(-1), 'SPAM REEVES DANA', 'the filter is off, so it was sent like that');
    } finally {
      run('DELETE FROM spam_settings');
    }
  });

  const NONSENSE = ['<html>We will be back</html>', '{}', 'null', '[]', '"x"'];

  describe(`${name}: a 200 that is not its own answer`, () => {
    test('to adding the call: it is not taken for written, and is written later, once', async () => {
      const id = await connect(1);
      person('Dana');
      for (const body of NONSENSE) {
        const before = entries().length;
        call();
        standIn.next.push({ on: on.add, status: 200, body });
        await tell();
        assert.deepEqual([entries().length, jobsOf(id).at(-1).status], [before, 'pending'], body);
        await send();
        assert.deepEqual([entries().length, jobsOf(id).at(-1).status], [before + 1, 'done'], body);
      }
    });

    test('to the search: it does not mean that nobody has the number', async () => {
      person('Dana');
      for (const unknown of ['skip', 'create']) {
        for (const body of NONSENSE) {
          // A new one each time, which remembers nobody.
          run('DELETE FROM connections');
          const id = await connect(1, { crm: { unknown } });
          const before = entries().length;
          call();
          // Both ways, for a service that is asked again by how a number is written.
          standIn.next.push({ on: on.find, status: 200, body }, { on: on.find, status: 200, body });
          await tell();
          assert.deepEqual([entries().length, jobsOf(id).at(-1).status], [before, 'pending'], `${unknown} ${body}`);
          standIn.next.length = 0;
          await send();
          assert.deepEqual([entries().length, jobsOf(id).at(-1).status], [before + 1, 'done'], `${unknown} ${body}`);
        }
      }
      assert.deepEqual(people(), ['Dana']);
    });

    test('to whether it is there already: it is not written a second time', async () => {
      const id = await connect(1);
      person('Dana');
      for (const body of NONSENSE) {
        const before = entries().length;
        call();
        standIn.next.push({ on: on.add, lost: true });
        await tell();
        assert.deepEqual([entries().length, jobsOf(id).at(-1).status], [before + 1, 'pending'], body);
        standIn.next.push({ on: on.has, status: 200, body });
        await send();
        assert.equal(jobsOf(id).at(-1).status, 'pending', body);
        await send();
        assert.deepEqual([entries().length, jobsOf(id).at(-1).status], [before + 1, 'done'], body);
      }
    });

    test('to a test, which then did not work', async () => {
      const id = await connect(1);
      const { sendTest } = await import('../../src/services/connectors/jobs.js');
      for (const body of NONSENSE) {
        standIn.next.push({ status: 200, body });
        assert.equal((await sendTest({ id, tenant_id: 1, provider: name, status: 'ok' })).status, 'failed', body);
      }
    });

    test('with keys that are none: the one that works stays', async () => {
      const id = await connect(1);
      const { keyFor } = await import('../../src/services/connectors/tokens.js');
      const { refresh } = keysOf(id);
      standIn.expire();
      run('UPDATE connections SET credential = ? WHERE id = ?', sealKeys({ ...keysOf(id), until: 0 }), id);
      for (const wrong of [{ access_token: { a: 1 }, refresh_token: 'r' }, { access_token: 'a', refresh_token: ['r'] }, { access_token: 'a', refresh_token: 'r\nx' }, { access_token: 'a b', refresh_token: 'r' }, { access_token: 5 }]) {
        standIn.next.push({ on: on.token, status: 200, body: wrong });
        await assert.rejects(keyFor(id), { meaning: 'later' }, JSON.stringify(wrong));
        assert.equal(keysOf(id).refresh, refresh);
      }
      assert.ok(await keyFor(id));
    });
  });
}
