import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Whose name goes on an email.
 *
 * The platform's, unless the customer belongs to a wholesale reseller. The
 * terms decide it, not the brand name field: a revenue-share reseller is
 * introducing customers to the platform, which is their provider, and
 * typing a brand name does not change who the contract is with.
 */
describe('email branding follows the reseller agreement', () => {
  let db;
  let branding;
  let layout;

  before(async () => {
    process.env.DB_PATH = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'phonesys-brand-')), 'test.db');
    const mod = await import('../src/db/index.js');
    db = mod.db;
    mod.migrate();
    branding = await import('../src/services/branding.js');
    layout = await import('../src/lib/email-layout.js');

    const plan = (model) => db.prepare('SELECT id FROM reseller_plans WHERE model = ?').get(model).id;
    const mk = db.prepare(
      'INSERT INTO resellers (id,name,slug,brand_name,brand_color,support_email,reseller_plan_id) VALUES (?,?,?,?,?,?,?)',
    );
    mk.run(1, 'Northwind Communications', 'nw', 'Northwind Voice', '#0f766e', 'help@nw.example', plan('markup'));
    mk.run(2, 'Beacon Telecom', 'bc', 'Beacon Cloud PBX', '#b45309', 'help@bc.example', plan('revshare'));
    mk.run(3, 'Quiet Partners', 'qp', '', '', '', plan('markup'));
    // No agreement at all: read as the legacy wholesale discount terms.
    db.prepare('INSERT INTO resellers (id,name,slug) VALUES (4,\'Old Hand\',\'oh\')').run();
    const t = db.prepare('INSERT INTO tenants (id,reseller_id,name,slug,sip_domain) VALUES (?,?,?,?,?)');
    t.run(1, 1, 'Acme', 'acme', 'a.x');
    t.run(2, 2, 'Orion', 'orion', 'o.x');
    t.run(3, 3, 'Vertex', 'vertex', 'v.x');
    t.run(4, 4, 'Lakeshore', 'lake', 'l.x');
  });

  test("a wholesale reseller's customer hears from the reseller", () => {
    const { brand, tenant } = branding.brandForTenant(1);
    assert.equal(brand.name, 'Northwind Voice');
    assert.equal(brand.color, '#0f766e');
    assert.equal(brand.support_email, 'help@nw.example');
    assert.equal(brand.platform, false);
    assert.equal(tenant.name, 'Acme');
  });

  test("a revenue-share reseller's customer hears from the platform, brand name or not", () => {
    const { brand } = branding.brandForTenant(2);
    assert.equal(brand, layout.PLATFORM_BRAND);
  });

  test('a wholesale reseller with no brand name goes out under its company name', () => {
    const { brand } = branding.brandForTenant(3);
    assert.equal(brand.name, 'Quiet Partners');
    assert.equal(brand.platform, false);
  });

  test('a reseller on no agreement is on the legacy wholesale terms, so theirs', () => {
    assert.equal(branding.brandForTenant(4).brand.name, 'Old Hand');
  });

  test("a reseller's own staff see the same thing their customers do", () => {
    assert.equal(branding.brandForReseller(1).name, 'Northwind Voice');
    assert.equal(branding.brandForReseller(2), layout.PLATFORM_BRAND);
    assert.equal(branding.brandForReseller(null), layout.PLATFORM_BRAND);
  });

  test('an account that does not exist is the platform', () => {
    assert.equal(branding.brandForTenant(999).brand, layout.PLATFORM_BRAND);
    assert.equal(branding.brandForTenant(null).brand, layout.PLATFORM_BRAND);
  });
});
