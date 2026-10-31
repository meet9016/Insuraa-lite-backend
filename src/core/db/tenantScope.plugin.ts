/**
 * Mongoose plugin that isolates tenant data automatically.
 *
 * Apply to every model that holds client data (customers, policies, claims, ...).
 * Do NOT apply to platform models (users, tenants, memberships, plans, billing).
 *
 * What it covers, using the tenant from the request context (core/context/requestContext.ts):
 * - adds an immutable, required, indexed `tenantId` field
 * - query middleware: find*, count, distinct, update*, delete*, replace* get `{ tenantId }` added
 * - replace operations: the replacement document is forced to keep the current tenantId
 * - document save: fills tenantId on new docs and refuses docs of another tenant
 * - aggregate: prepends `$match: { tenantId }`
 * - insertMany: fills or checks tenantId on every document
 * - bulkWrite: scopes every operation's filter and every inserted/replaced document
 *
 * What it does NOT cover (never use these on tenant models from request code):
 * - the raw driver (`Model.collection.*`, `mongoose.connection.db`)
 * - `$lookup` / `$unionWith` stages inside an aggregate (only the first stage is scoped)
 * - `estimatedDocumentCount()` (counts the whole collection; platform use only)
 *
 * With no context at all every covered operation throws, so a forgotten context fails closed.
 * Platform context (runAsPlatform) skips filtering for super admin routes, jobs and scripts.
 */
import { Schema, Types, Query, Aggregate } from 'mongoose';
import { getContext } from '../context/requestContext.js';

const QUERY_OPS = [
  'countDocuments',
  'deleteMany',
  'deleteOne',
  'distinct',
  'find',
  'findOne',
  'findOneAndDelete',
  'findOneAndReplace',
  'findOneAndUpdate',
  'replaceOne',
  'updateMany',
  'updateOne',
] as const;

const REPLACE_OPS = ['findOneAndReplace', 'replaceOne'] as const;

/**
 * Returns the tenant to filter by, or null when running in platform context.
 * Throws when there is no context at all: a query without a tenant must never run.
 */
const resolveScope = (): Types.ObjectId | null => {
  const ctx = getContext();
  if (ctx?.tenantId) return ctx.tenantId;
  if (ctx?.platform) return null;
  throw new Error('Tenant-scoped model used without tenant context');
};

/** Fills tenantId on a plain object or document, or throws if it belongs to another tenant. */
const stampTenant = (doc: Record<string, unknown> | undefined, tenantId: Types.ObjectId): void => {
  if (!doc) return;
  const get = (doc as { get?: (k: string) => unknown }).get;
  const current = (typeof get === 'function' ? get.call(doc, 'tenantId') : doc.tenantId) as Types.ObjectId | string | undefined;
  if (current === undefined || current === null) {
    if (typeof (doc as { set?: unknown }).set === 'function') (doc as { set: (k: string, v: unknown) => void }).set('tenantId', tenantId);
    else doc.tenantId = tenantId;
    return;
  }
  if (!tenantId.equals(current)) throw new Error('Cannot write a document that belongs to another tenant');
};

export function tenantScopePlugin(schema: Schema): void {
  schema.add({
    tenantId: { type: Schema.Types.ObjectId, ref: 'Tenant', required: true, immutable: true, index: true },
  });

  for (const op of QUERY_OPS) {
    schema.pre(op, function (this: Query<unknown, unknown>) {
      const tenantId = resolveScope();
      if (tenantId) this.where({ tenantId });
    });
  }

  // A replacement document has no $set, so `immutable` does not protect tenantId there.
  for (const op of REPLACE_OPS) {
    schema.pre(op, function (this: Query<unknown, unknown>) {
      const tenantId = resolveScope();
      const replacement = this.getUpdate() as Record<string, unknown> | null;
      if (tenantId && replacement) {
        stampTenant(replacement, tenantId);
        this.setUpdate(replacement);
      }
    });
  }

  // 'validate' runs before 'save', and `required: true` would fail first otherwise.
  schema.pre('validate', function () {
    const tenantId = resolveScope();
    if (tenantId) stampTenant(this as unknown as Record<string, unknown>, tenantId);
  });

  // Repeat the check on save: save({ validateBeforeSave: false }) skips the hook above.
  schema.pre('save', function () {
    const tenantId = resolveScope();
    if (tenantId) stampTenant(this as unknown as Record<string, unknown>, tenantId);
  });

  schema.pre('aggregate', function (this: Aggregate<unknown>) {
    const tenantId = resolveScope();
    if (tenantId) this.pipeline().unshift({ $match: { tenantId } });
  });

  schema.pre('insertMany', function (docs: unknown) {
    const tenantId = resolveScope();
    if (!tenantId) return;
    const list = (Array.isArray(docs) ? docs : [docs]) as Record<string, unknown>[];
    for (const doc of list) stampTenant(doc, tenantId);
  });

  schema.pre('bulkWrite', function (ops: unknown) {
    const tenantId = resolveScope();
    if (!tenantId) return;
    for (const op of ops as Record<string, Record<string, unknown>>[]) {
      const [kind] = Object.keys(op);
      const body = op[kind];
      if (kind === 'insertOne') {
        stampTenant(body.document as Record<string, unknown>, tenantId);
      } else {
        body.filter = { ...(body.filter as object), tenantId };
        if (kind === 'replaceOne') stampTenant(body.replacement as Record<string, unknown>, tenantId);
      }
    }
  });
}
