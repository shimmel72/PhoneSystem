#!/usr/bin/env node
/**
 * Cuts Telnyx's published OpenAPI document down to the requests this product
 * sends, and writes server/test/fixtures/telnyx-openapi.json.
 *
 * The whole document is ten megabytes. What the tests need is the shape of
 * each request and answer we use: names, types, which are required, and the
 * allowed values. Descriptions and examples are dropped.
 *
 * To check this product against a newer version of the document:
 *
 *   curl -sSLo /tmp/spec3.json \
 *     https://raw.githubusercontent.com/team-telnyx/openapi/master/openapi/spec3.json
 *   node server/test/helpers/trim-telnyx-spec.mjs /tmp/spec3.json
 *   cd server && node --test test/telnyx-contract.test.js
 */
import fs from 'node:fs';
import path from 'node:path';

/** Every request sent to Telnyx, by method and the path as Telnyx writes it. */
const USED = [
  // porting
  ['post', '/portability_checks'], ['get', '/porting_orders'], ['post', '/porting_orders'],
  ['get', '/porting_orders/{id}'], ['patch', '/porting_orders/{id}'], ['delete', '/porting_orders/{id}'],
  ['post', '/porting_orders/{id}/actions/confirm'], ['post', '/porting_orders/{id}/actions/cancel'],
  ['get', '/porting_orders/{id}/loa_template'], ['get', '/porting_orders/{id}/allowed_foc_windows'],
  ['post', '/documents'],
  // numbers
  ['get', '/available_phone_numbers'], ['post', '/number_orders'], ['get', '/number_orders/{number_order_id}'],
  ['get', '/phone_numbers'], ['patch', '/phone_numbers/{id}'], ['delete', '/phone_numbers/{id}'],
  ['get', '/phone_numbers/{id}/voice'], ['patch', '/phone_numbers/{id}/voice'],
  ['get', '/inbound_channels'], ['patch', '/inbound_channels'],
  // connections and SIP credentials
  ['post', '/fqdn_connections'], ['delete', '/fqdn_connections/{id}'], ['post', '/fqdns'],
  ['get', '/credential_connections'], ['post', '/credential_connections'],
  ['get', '/credential_connections/{id}'], ['patch', '/credential_connections/{id}'],
  ['delete', '/credential_connections/{id}'], ['delete', '/ip_connections/{id}'],
  ['get', '/connections/{id}'], ['get', '/outbound_voice_profiles'],
  // 911 addresses
  ['post', '/addresses/actions/validate'],
  ['post', '/dynamic_emergency_addresses'], ['get', '/dynamic_emergency_addresses/{id}'],
  ['delete', '/dynamic_emergency_addresses/{id}'],
  ['post', '/dynamic_emergency_endpoints'], ['get', '/dynamic_emergency_endpoints/{id}'],
  ['delete', '/dynamic_emergency_endpoints/{id}'],
  // messaging and 10DLC
  ['post', '/messages'], ['get', '/messaging_optouts'], ['get', '/messaging_profiles'],
  ['get', '/messaging_profiles/{id}'],
  ['get', '/phone_numbers/{id}/messaging'], ['patch', '/phone_numbers/{id}/messaging'],
  ['post', '/10dlc/brand'], ['get', '/10dlc/brand/{brandId}'], ['put', '/10dlc/brand/{brandId}'],
  ['post', '/10dlc/brand/{brandId}/smsOtp'], ['put', '/10dlc/brand/{brandId}/smsOtp'],
  ['post', '/10dlc/campaignBuilder'], ['get', '/10dlc/campaign/{campaignId}'],
  ['post', '/10dlc/phone_number_campaigns'], ['get', '/10dlc/phone_number_campaigns/{phoneNumber}'],
  ['get', '/messaging_tollfree/verification/requests'], ['post', '/messaging_tollfree/verification/requests'],
  ['get', '/messaging_tollfree/verification/requests/{id}'], ['patch', '/messaging_tollfree/verification/requests/{id}'],
  ['delete', '/messaging_tollfree/verification/requests/{id}'],
  // fax and transcription
  ['get', '/faxes'], ['post', '/faxes'], ['get', '/faxes/{id}'], ['get', '/fax_applications/{id}'],
  ['post', '/ai/audio/transcriptions'],
  // email
  ['post', '/email_messages'], ['get', '/email_domains'], ['post', '/email_domains'],
  ['get', '/email_domains/{id}'], ['post', '/email_domains/{domain_id}/verify'],
  // AI receptionist: only the one with a small body. An assistant's own
  // schema is larger than everything else here together, and was checked by
  // hand against the document instead.
  ['get', '/texml_applications/{id}'], ['patch', '/texml_applications/{id}'],
];

const KEEP = ['type', 'format', 'enum', 'required', 'nullable', 'readOnly', 'pattern', 'minLength', 'maxLength', 'minimum', 'maximum', 'minItems', 'maxItems', 'additionalProperties'];

const [source] = process.argv.slice(2);
if (!source) {
  console.error('Usage: node server/test/helpers/trim-telnyx-spec.mjs <spec3.json>');
  process.exit(2);
}
const spec = JSON.parse(fs.readFileSync(source, 'utf8'));

function resolve(node, seen = []) {
  if (!node || typeof node !== 'object') return node;
  if (node.$ref) {
    if (seen.includes(node.$ref)) return {};
    const target = node.$ref.slice(2).split('/').reduce((o, k) => o[k.replaceAll('~1', '/').replaceAll('~0', '~')], spec);
    return { ...resolve(target, [...seen, node.$ref]) };
  }
  return Array.isArray(node) ? node.map((n) => resolve(n, seen)) : Object.fromEntries(Object.entries(node).map(([k, v]) => [k, resolve(v, seen)]));
}

function trim(schema) {
  if (!schema || typeof schema !== 'object') return schema;
  const out = {};
  for (const k of KEEP) {
    if (schema[k] !== undefined) out[k] = k === 'additionalProperties' && typeof schema[k] === 'object' ? trim(schema[k]) : schema[k];
  }
  if (schema.properties) out.properties = Object.fromEntries(Object.entries(schema.properties).map(([k, v]) => [k, trim(v)]));
  if (schema.items) out.items = trim(schema.items);
  for (const k of ['allOf', 'oneOf', 'anyOf']) if (schema[k]) out[k] = schema[k].map(trim);
  return out;
}

const operations = {};
for (const [method, route] of USED) {
  const raw = spec.paths[route]?.[method];
  if (!raw) throw new Error(`${method.toUpperCase()} ${route} is not in this document: Telnyx has renamed or removed it`);
  const op = resolve(raw);
  const shared = resolve(spec.paths[route].parameters ?? []);
  const success = Object.entries(op.responses ?? {}).find(([code]) => /^2/.test(code));
  operations[`${method.toUpperCase()} ${route}`] = {
    parameters: [...shared, ...(op.parameters ?? [])].map((p) => ({ name: p.name, in: p.in, required: p.required || undefined, schema: trim(p.schema) })),
    ...(op.requestBody
      ? {
          bodyRequired: op.requestBody.required || undefined,
          body: Object.fromEntries(Object.entries(op.requestBody.content ?? {}).map(([type, c]) => [type, trim(c.schema)])),
        }
      : {}),
    success: success ? Number(success[0]) || 200 : 200,
    response: trim(success?.[1]?.content?.['application/json']?.schema),
  };
}

const out = path.join(import.meta.dirname, '..', 'fixtures', 'telnyx-openapi.json');
// One operation to a line: small in the repository, and a change of the
// document shows as the lines it touched.
fs.writeFileSync(
  out,
  `{"source":"https://github.com/team-telnyx/openapi openapi/spec3.json","version":${JSON.stringify(spec.info.version)},"operations":{\n${Object.entries(operations)
    .map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`)
    .join(',\n')}\n}}\n`,
);
console.log(`${Object.keys(operations).length} operations written to ${out} (${fs.statSync(out).size} bytes)`);
