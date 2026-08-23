import { db } from '../db/index.js';

/**
 * What the audio was actually like.
 *
 * Asterisk has known this all along and never told anybody: res_rtp_asterisk
 * keeps RTCP statistics for every stream, and `CHANNEL(rtpqos,audio,all)`
 * hands them over at hangup as a string of key=value pairs. Nothing was
 * reading it, so "the calls are choppy" was a support conversation with no
 * evidence on either side -- and the answer is nearly always a network
 * somebody can fix, if only they knew which one.
 */

/**
 * The rtpqos string, as numbers.
 *
 * Parsed generically rather than against a fixed list of keys, because the set
 * differs by Asterisk version -- 16 has no MOS, 18 does, and a parser that
 * insists on a fixed shape reads nothing at all on the version it was not
 * written for.
 */
export function parseQos(raw) {
  const out = {};
  for (const part of String(raw ?? '').trim().split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq < 1) continue;
    const key = part.slice(0, eq).toLowerCase();
    const value = Number(part.slice(eq + 1));
    if (Number.isFinite(value)) out[key] = value;
  }
  return out;
}

/**
 * A mean opinion score, when the switch does not report one.
 *
 * The ITU E-model, cut down to the three things RTCP actually gives us: loss,
 * jitter and round trip. It is an approximation and is flagged as one wherever
 * it is shown -- a number somebody might quote at their carrier should not be
 * silently ours.
 *
 * Jitter counts twice over: once as itself, and once because a jitter buffer
 * absorbing it adds the same delay to the round trip. That is not
 * double-counting, it is the two ways jitter is heard -- as warble, and as the
 * pause before somebody answers.
 */
export function deriveMos({ rx_jitter, rx_lost, rx_count, rtt }) {
  const jitter = Number(rx_jitter) || 0;
  const packets = Number(rx_count) || 0;
  const lost = Number(rx_lost) || 0;
  const latency = (Number(rtt) || 0) / 2 + jitter * 2 + 10; // one-way, plus buffer, plus codec

  // No packets means no call to score. Returning 5 would put a leg that never
  // carried audio at the top of a "best quality" list.
  if (packets <= 0) return null;

  const lossPct = Math.min(100, (lost / (packets + lost)) * 100);

  // Effective latency, then the E-model R factor.
  let r = 93.2;
  r -= latency < 160 ? latency / 40 : (latency - 120) / 10;
  // 2.5 per percent is the usual constant for a codec without packet loss
  // concealment; most deployments here are ulaw, which has none.
  r -= lossPct * 2.5;

  if (r < 0) return 1;
  if (r > 100) return 4.5;

  const mos = 1 + 0.035 * r + r * (r - 60) * (100 - r) * 7e-6;
  return Math.round(Math.min(4.5, Math.max(1, mos)) * 100) / 100;
}

/** One leg, recorded. Returns the row id, or null when there is nothing to record. */
export function recordQuality({ tenantId, uniqueid, linkedid, channel, endpoint, direction, qos }) {
  const q = parseQos(qos);
  // No counters means no media ever flowed -- a call that was never answered,
  // or one the switch bridged natively so it saw no RTP. Neither is a quality
  // measurement, and storing zeros would drag every average down.
  if (!q.rxcount && !q.txcount) return null;

  const row = {
    rx_jitter: q.rxjitter != null ? q.rxjitter * 1000 : null, // Asterisk reports seconds
    tx_jitter: q.txjitter != null ? q.txjitter * 1000 : null,
    rx_lost: q.lp ?? null,
    tx_lost: q.rlp ?? null,
    rx_count: q.rxcount ?? null,
    tx_count: q.txcount ?? null,
    rtt: q.rtt != null ? q.rtt * 1000 : null,
  };

  // The switch's own MOS when it has one -- Asterisk 18 and later report
  // rxmos. Ours only when it does not.
  const reported = q.rxmos ?? null;
  const mos = reported ?? deriveMos(row);

  const info = db
    .prepare(
      `INSERT INTO call_quality (tenant_id, uniqueid, linkedid, channel, endpoint, direction,
                                 rx_jitter, tx_jitter, rx_lost, tx_lost, rx_count, tx_count, rtt,
                                 mos, mos_derived)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      tenantId ?? null,
      uniqueid ?? '',
      linkedid ?? '',
      channel ?? '',
      endpoint ?? '',
      direction ?? '',
      row.rx_jitter,
      row.tx_jitter,
      row.rx_lost,
      row.tx_lost,
      row.rx_count,
      row.tx_count,
      row.rtt,
      mos,
      reported == null ? 1 : 0,
    );
  return info.lastInsertRowid;
}

/** Anything at or below this is worth somebody looking at. */
export const POOR_MOS = 3.6;

/**
 * The report.
 *
 * Grouped by endpoint rather than by call, because the question a quality
 * report exists to answer is "which phone" -- one bad handset on a bad
 * network drags an account's average down and looks like a platform problem
 * until you split it out.
 */
export function qualityReport({ tenantId, days = 7 }) {
  const since = `-${Math.max(1, Math.min(90, Number(days) || 7))} days`;

  const overall = db
    .prepare(
      `SELECT count(*) AS legs, avg(mos) AS mos, avg(rx_jitter) AS jitter, avg(rtt) AS rtt,
              sum(rx_lost) AS lost, sum(rx_count) AS packets,
              sum(CASE WHEN mos <= ? THEN 1 ELSE 0 END) AS poor
         FROM call_quality
        WHERE (? IS NULL OR tenant_id = ?) AND created_at >= datetime('now', ?)`,
    )
    .get(POOR_MOS, tenantId ?? null, tenantId ?? null, since);

  const byEndpoint = db
    .prepare(
      `SELECT q.endpoint, count(*) AS legs, avg(q.mos) AS mos, avg(q.rx_jitter) AS jitter,
              avg(q.rtt) AS rtt, sum(q.rx_lost) AS lost, sum(q.rx_count) AS packets,
              sum(CASE WHEN q.mos <= ? THEN 1 ELSE 0 END) AS poor,
              d.label AS device_label, e.number AS extension, e.display_name AS extension_name
         FROM call_quality q
         LEFT JOIN devices d ON d.sip_username = q.endpoint
         LEFT JOIN extensions e ON e.id = d.extension_id
        WHERE (? IS NULL OR q.tenant_id = ?) AND q.created_at >= datetime('now', ?)
          AND q.endpoint != ''
        GROUP BY q.endpoint
        ORDER BY mos ASC, legs DESC
        LIMIT 100`,
    )
    .all(POOR_MOS, tenantId ?? null, tenantId ?? null, since);

  // Day by day, so somebody can tell "it has always been like this" from
  // "it started on Tuesday" -- which is the difference between a phone and an
  // outage, and they are fixed by different people.
  const daily = db
    .prepare(
      `SELECT date(created_at) AS day, count(*) AS legs, avg(mos) AS mos,
              sum(CASE WHEN mos <= ? THEN 1 ELSE 0 END) AS poor
         FROM call_quality
        WHERE (? IS NULL OR tenant_id = ?) AND created_at >= datetime('now', ?)
        GROUP BY day ORDER BY day`,
    )
    .all(POOR_MOS, tenantId ?? null, tenantId ?? null, since);

  const worst = db
    .prepare(
      `SELECT q.*, d.label AS device_label, e.number AS extension
         FROM call_quality q
         LEFT JOIN devices d ON d.sip_username = q.endpoint
         LEFT JOIN extensions e ON e.id = d.extension_id
        WHERE (? IS NULL OR q.tenant_id = ?) AND q.created_at >= datetime('now', ?)
          AND q.mos IS NOT NULL
        ORDER BY q.mos ASC LIMIT 25`,
    )
    .all(tenantId ?? null, tenantId ?? null, since);

  return { overall, by_endpoint: byEndpoint, daily, worst, poor_below: POOR_MOS, days: Number(days) || 7 };
}
