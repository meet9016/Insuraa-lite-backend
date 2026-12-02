/**
 * Human-readable codes: customer ids (CUS-1001) and group codes (GRP-1001), unique in a company.
 *
 * - withAutoCode() adds a `code` to a schema: a new record gets the next number when it is saved,
 *   whichever service creates it. The counter is per company, so companies never share numbers.
 * - ensureCodes() gives codes to records saved before codes existed (oldest first), once per company
 *   per server run. Only a missing code is set; nothing else on the record changes.
 */
import { Connection, Model, Schema, Types } from 'mongoose';
import { getTenantId } from '../../../core/context/requestContext.js';
import { counterSchema, ICounter } from './counter.model.js';

const FIRST = 1000;
const PREFIX = { customer: 'CUS', group: 'GRP' } as const;
type CodeKind = keyof typeof PREFIX;
type Coded = { _id: Types.ObjectId; code?: string | null };
type CodedModel = Model<Coded>;

/** A code typed by hand: letters, digits and dashes, e.g. GRP-1024 or PATEL-01. */
export const CODE_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,19}$/;

const counterOf = (db: Connection): Model<ICounter> => (db.models.Counter ?? db.model('Counter', counterSchema)) as Model<ICounter>;

/** The next free code. A code already typed by hand for another record is skipped. */
const nextCode = async (model: CodedModel, kind: CodeKind, tenantId: Types.ObjectId): Promise<string> => {
  const Counter = counterOf(model.db);
  for (;;) {
    const row = await Counter.findOneAndUpdate({ tenantId, key: kind }, { $inc: { value: 1 } }, { upsert: true, returnDocument: 'after', setDefaultsOnInsert: false })
      .lean()
      .catch((e: { code?: number }) => {
        // Two first codes at the same moment: the other one created the counter; try again.
        if (e.code !== 11000) throw e;
        return null;
      });
    if (!row) continue;
    const code = `${PREFIX[kind]}-${FIRST + row.value}`;
    if (!(await model.exists({ tenantId, code } as Record<string, unknown>))) return code;
  }
};

/** Call after tenantScopePlugin, which fills tenantId first. */
export const withAutoCode = <T>(schema: Schema<T>, kind: CodeKind) => {
  (schema as unknown as Schema).add({ code: { type: String, trim: true, uppercase: true, match: CODE_PATTERN } });
  schema.index({ tenantId: 1, code: 1 }, { unique: true, partialFilterExpression: { code: { $type: 'string' } } });
  (schema as unknown as Schema).pre('validate', async function () {
    if (!this.isNew || this.get('code')) return;
    const tenantId = this.get('tenantId') as Types.ObjectId | undefined;
    if (tenantId) this.set('code', await nextCode(this.constructor as unknown as CodedModel, kind, tenantId));
  });
};

const done = new Set<string>();
const running = new Map<string, Promise<void>>();

const backfill = async (tenantId: Types.ObjectId) => {
  // Imported here: tenantModels imports the schemas, which import this file.
  const { tenantModels } = await import('../../../core/db/tenantModels.js');
  const { Customer, FamilyGroup } = tenantModels();
  const missing: Record<string, unknown> = { $or: [{ code: { $exists: false } }, { code: null }] };
  for (const [model, kind] of [[Customer, 'customer'], [FamilyGroup, 'group']] as const) {
    const m = model as unknown as CodedModel;
    const rows = await m.find(missing).select('_id').sort({ createdAt: 1, _id: 1 }).lean();
    for (const row of rows) {
      // Another server may have set it meanwhile: only a still-missing code is written.
      // timestamps: false, so old records don't look as if someone had just edited them.
      await m.updateOne({ _id: row._id, ...missing }, { $set: { code: await nextCode(m, kind, tenantId) } }, { timestamps: false });
    }
  }
  done.add(tenantId.toString());
};

/** Gives codes to this company's older customers and groups (see above). */
export const ensureCodes = async () => {
  const tenantId = getTenantId();
  const key = tenantId?.toString();
  if (!tenantId || !key || done.has(key)) return;
  const pending = running.get(key) ?? backfill(tenantId).finally(() => running.delete(key));
  running.set(key, pending);
  await pending;
};
