#!/usr/bin/env node
/**
 * Is this deployment actually ready to fail over?
 *
 *   node scripts/ha-check.mjs
 *
 * ---------------------------------------------------------------------------
 * Why this exists
 * ---------------------------------------------------------------------------
 *
 * Every part of a failover setup looks fine until it is used. The replication
 * is running but replicating a path nothing writes to; the floating IP moves
 * but to a node with no media; the standby comes up and both nodes sweep. None
 * of that shows up until the day the primary dies, which is the worst possible
 * day to find out.
 *
 * So this asks the questions whose answers are checkable now, on one node,
 * before there is a second one -- and says plainly which answers it cannot
 * check from here.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverDir = path.join(here, '..', 'server');

const results = [];
const ok = (what, detail = '') => results.push({ level: 'ok', what, detail });
const warn = (what, detail) => results.push({ level: 'warn', what, detail });
const bad = (what, detail) => results.push({ level: 'bad', what, detail });
const note = (what, detail) => results.push({ level: 'note', what, detail });

const env = {};
try {
  for (const line of fs.readFileSync(path.join(serverDir, '.env'), 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)$/);
    if (m) env[m[1]] = m[2].trim().replace(/^["']|["']$/g, '');
  }
} catch {
  note('server/.env', 'not readable from here -- checks below use the process environment only');
}
const get = (k, fallback = '') => process.env[k] ?? env[k] ?? fallback;

// -------------------------------------------------------------- the cluster
const clustered = String(get('CLUSTER_ENABLED')).toLowerCase() === 'true';
if (clustered) {
  ok('CLUSTER_ENABLED', 'on -- singleton work is gated on the lease');
  if (!get('CLUSTER_NODE_ID')) {
    ok('CLUSTER_NODE_ID', 'unset, so an id is generated per process -- collision-proof');
  } else {
    warn(
      'CLUSTER_NODE_ID',
      `set to "${get('CLUSTER_NODE_ID')}". Make certain the other node's is different: two nodes ` +
        'on one id both hold the lease and both sweep, with no error anywhere.',
    );
  }
} else {
  note(
    'CLUSTER_ENABLED',
    'off. Correct for one node. It must be on -- on BOTH nodes -- before a second one starts, ' +
      'or the new node runs every sweep alongside this one: double invoices, double fraud alerts.',
  );
}

// ------------------------------------------------------------------ the data
const dbPath = path.resolve(serverDir, get('DB_PATH', path.join(serverDir, 'data', 'app.db')));
if (fs.existsSync(dbPath)) {
  ok('database', dbPath);
} else {
  bad('database', `not found at ${dbPath}`);
}

// Litestream is what makes active/passive possible without the Postgres port.
let litestream = '';
try {
  litestream = execFileSync('litestream', ['version'], { encoding: 'utf8' }).trim();
} catch {
  litestream = '';
}
if (litestream) {
  ok('litestream', litestream);
  let conf = '';
  for (const p of ['/etc/litestream.yml', path.join(here, '..', 'deploy', 'ha', 'litestream.yml')]) {
    if (fs.existsSync(p)) { conf = p; break; }
  }
  if (!conf) {
    bad('litestream config', 'installed but no litestream.yml found -- nothing is being replicated');
  } else {
    const body = fs.readFileSync(conf, 'utf8');
    if (body.includes('YOUR-BUCKET')) {
      bad('litestream config', `${conf} still has the placeholder bucket -- this replicates nowhere`);
    } else if (!body.includes(path.basename(dbPath))) {
      // The failure that looks like success: replication running perfectly,
      // against a database nothing writes to.
      bad(
        'litestream config',
        `${conf} does not mention ${path.basename(dbPath)} -- it may be replicating a different file`,
      );
    } else {
      ok('litestream config', conf);
    }
  }
} else {
  warn(
    'litestream',
    'not installed. Without it the standby has no copy of the database, and a failover starts ' +
      'from whatever backup you last took by hand. See deploy/ha/litestream.yml.',
  );
}

// ----------------------------------------------------------------- the media
try {
  const mod = await import(path.join(serverDir, 'src', 'lib', 'shared-storage.js'));
  const storage = mod.sharedStorageProblems({ ...env, ...process.env });
  for (const p of storage.problems) bad('media', p);
  if (!storage.problems.length) {
    ok('media roots', storage.roots.map((r) => r.name).join(', '));
  }
  if (clustered && storage.acknowledged) {
    note(
      'MEDIA_SHARED',
      'set. That is an acknowledgement, not a measurement -- this cannot see whether the mount is ' +
        'really shared. Confirm by writing a file on one node and reading it on the other.',
    );
  }
} catch (err) {
  warn('media', `could not be checked: ${err.message}`);
}

// ------------------------------------------------------------ the floating IP
const keepalived = fs.existsSync('/etc/keepalived/keepalived.conf');
if (keepalived) {
  const body = fs.readFileSync('/etc/keepalived/keepalived.conf', 'utf8');
  if (body.includes('CHANGE-ME')) {
    bad('keepalived', 'auth_pass is still CHANGE-ME -- anything on the segment can steal the VIP');
  } else {
    ok('keepalived', 'configured');
  }
  if (!body.includes('track_script')) {
    bad(
      'keepalived',
      'no track_script. The address moves only when the host dies, so a host that is up with ' +
        'Asterisk dead keeps the VIP and answers nothing.',
    );
  }
} else {
  warn(
    'keepalived',
    'not configured. Phones and Telnyx reach an address, and neither re-resolves DNS fast enough ' +
      'to be a failover mechanism -- the address has to move. See deploy/ha/keepalived.conf.',
  );
}

// ------------------------------------------------------- what cannot be seen
note(
  'a live call',
  'cannot survive failover, on any topology. It lives in one Asterisk process. Failover gets the ' +
    'next call answered -- say that in the SLA rather than implying calls continue.',
);
note(
  'active/active',
  'needs the Postgres application port, which is not done (706 query sites, 83 files, all ' +
    'synchronous). Active/passive -- this setup -- does not. See docs/multi-node.md.',
);

// ------------------------------------------------------------------- report
const icon = { ok: '  ok  ', warn: ' warn ', bad: ' FAIL ', note: ' note ' };
console.log('');
console.log('  Failover readiness');
console.log('');
for (const r of results) {
  console.log(`  [${icon[r.level]}] ${r.what}`);
  if (r.detail) {
    for (const line of wrap(r.detail, 68)) console.log(`             ${line}`);
  }
}
const failures = results.filter((r) => r.level === 'bad').length;
const warnings = results.filter((r) => r.level === 'warn').length;
console.log('');
console.log(`  ${failures} failing, ${warnings} to look at`);
console.log('');
process.exit(failures ? 1 : 0);

function wrap(text, width) {
  const words = String(text).split(/\s+/);
  const lines = [];
  let line = '';
  for (const w of words) {
    if ((line + ' ' + w).trim().length > width) {
      lines.push(line.trim());
      line = w;
    } else line += ` ${w}`;
  }
  if (line.trim()) lines.push(line.trim());
  return lines;
}
