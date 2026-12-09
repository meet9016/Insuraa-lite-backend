/**
 * Super Admin "create client" body (createTenantSchema): the company phone must be a 10-digit
 * Indian mobile and the GST number a valid GSTIN, or left empty. Free text (e.g. "solar") is refused.
 */
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

let createTenantSchema: typeof import('../../src/modules/platform/tenants/tenant.validation.js').createTenantSchema;

before(async () => {
  Object.assign(process.env, {
    NODE_ENV: 'test',
    APP_ENV: 'test',
    PLATFORM_MONGODB_URI: 'mongodb://127.0.0.1:1/insuraa_tenantvalidation_test',
    CREDENTIAL_ENCRYPTION_KEY: crypto.randomBytes(32).toString('base64'),
  });
  ({ createTenantSchema } = await import('../../src/modules/platform/tenants/tenant.validation.js'));
});

const body = (over: Record<string, unknown> = {}) => ({ companyName: 'Acme Insurance', owner: { email: 'owner@acme.test' }, ...over });

test('company phone: a valid mobile is stored as 10 digits; empty is no phone; text is refused', () => {
  assert.equal(createTenantSchema.parse(body({ phone: '+91 98765 43210' })).phone, '9876543210');
  assert.equal(createTenantSchema.parse(body({ phone: '' })).phone, undefined);
  assert.equal(createTenantSchema.parse(body()).phone, undefined);
  for (const bad of ['solar', '12345', '5876543210', '98765432100']) assert.equal(createTenantSchema.safeParse(body({ phone: bad })).success, false, bad);
});

test('GST number: a valid GSTIN (upper-cased) or empty; anything else is refused', () => {
  assert.equal(createTenantSchema.parse(body({ gstNumber: '27aapfu0939f1zv' })).gstNumber, '27AAPFU0939F1ZV');
  assert.equal(createTenantSchema.parse(body({ gstNumber: '' })).gstNumber, undefined);
  assert.equal(createTenantSchema.safeParse(body({ gstNumber: 'solar' })).success, false);
});
