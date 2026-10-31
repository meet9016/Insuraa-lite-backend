/**
 * `npm run make <name>`: scaffolds a tenant-scoped module (model with tenantScopePlugin,
 * validation, routes) in src/modules/tenant/<name>/ and mounts it at /api/v1/app/<name>s.
 */
import fs from 'fs';
import path from 'path';

/**
 * npm run make <name>
 * Creates a TENANT-SCOPED module in src/modules/tenant/<name>/ and mounts it at /api/v1/app/<name>s.
 * The model gets tenantScopePlugin, so every query is filtered to the current client automatically.
 */
const raw = process.argv[2]?.trim();
if (!raw || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(raw)) {
  console.error('\n❌ Usage: npm run make <moduleName>   e.g. npm run make policy\n');
  process.exit(1);
}

const camel = raw.charAt(0).toLowerCase() + raw.slice(1);
const Pascal = raw.charAt(0).toUpperCase() + raw.slice(1);
const dir = path.resolve(process.cwd(), `src/modules/tenant/${camel}`);
const indexPath = path.resolve(process.cwd(), 'src/routes/index.ts');

const files: Record<string, string> = {
  [`${camel}.model.ts`]: `import { Schema, model, Types, Model } from 'mongoose';
import { tenantScopePlugin } from '../../../core/db/tenantScope.plugin.js';

export interface I${Pascal} {
  _id: Types.ObjectId;
  tenantId: Types.ObjectId;
  title: string;
  description?: string;
  status: 'Active' | 'Pending' | 'Inactive';
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ${camel}Schema = new Schema<I${Pascal}>(
  {
    title: { type: String, required: true, trim: true },
    description: { type: String, trim: true },
    status: { type: String, enum: ['Active', 'Pending', 'Inactive'], default: 'Active' },
    createdBy: { type: Schema.Types.ObjectId, ref: 'User', required: true },
  },
  { timestamps: true, toJSON: { versionKey: false } }
);

${camel}Schema.plugin(tenantScopePlugin);

// tenantId first in every index.
${camel}Schema.index({ tenantId: 1, status: 1, createdAt: -1 });

export const ${Pascal}: Model<I${Pascal}> = model<I${Pascal}>('${Pascal}', ${camel}Schema);
`,

  [`${camel}.validation.ts`]: `import { z } from 'zod';

export const create${Pascal}Schema = z.object({
  title: z.string().min(1),
  description: z.string().optional(),
  status: z.enum(['Active', 'Pending', 'Inactive']).default('Active'),
});

export const update${Pascal}Schema = create${Pascal}Schema.partial();

export const list${Pascal}Query = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  search: z.string().max(100).optional(),
});
`,

  [`${camel}.routes.ts`]: `import { Router, Request, Response } from 'express';
import { Types } from 'mongoose';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { ApiError } from '../../../core/http/apiError.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requireRole } from '../../../core/middlewares/tenantContext.middleware.js';
import { ${Pascal} } from './${camel}.model.js';
import { create${Pascal}Schema, update${Pascal}Schema, list${Pascal}Query } from './${camel}.validation.js';

const escapeRegex = (s: string) => s.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&');

/** Mounted at /api/v1/app/${camel}s behind tenantContext: queries are tenant-filtered automatically. */
const router = Router();

router.get('/', asyncHandler(async (req: Request, res: Response) => {
  const q = list${Pascal}Query.parse(req.query);
  const filter = q.search ? { title: new RegExp(escapeRegex(q.search), 'i') } : {};
  const [items, total] = await Promise.all([
    ${Pascal}.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    ${Pascal}.countDocuments(filter),
  ]);
  ApiResponse.success(res, '${Pascal} list', items, { page: q.page, limit: q.limit, total, totalPages: Math.ceil(total / q.limit) });
}));

router.get('/:id', asyncHandler(async (req: Request, res: Response) => {
  const item = await ${Pascal}.findById(req.params.id).lean();
  if (!item) throw ApiError.notFound('${Pascal} not found');
  ApiResponse.success(res, '${Pascal} details', item);
}));

router.post('/', requireRole('staff'), validate({ body: create${Pascal}Schema }), asyncHandler(async (req: Request, res: Response) => {
  const item = await ${Pascal}.create({ ...req.body, createdBy: new Types.ObjectId(req.auth!.sub) });
  ApiResponse.created(res, '${Pascal} created', item);
}));

router.patch('/:id', requireRole('staff'), validate({ body: update${Pascal}Schema }), asyncHandler(async (req: Request, res: Response) => {
  const item = await ${Pascal}.findByIdAndUpdate(req.params.id, { $set: req.body }, { returnDocument: 'after', runValidators: true }).lean();
  if (!item) throw ApiError.notFound('${Pascal} not found');
  ApiResponse.success(res, '${Pascal} updated', item);
}));

router.delete('/:id', requireRole('manager'), asyncHandler(async (req: Request, res: Response) => {
  const item = await ${Pascal}.findByIdAndDelete(req.params.id);
  if (!item) throw ApiError.notFound('${Pascal} not found');
  ApiResponse.success(res, '${Pascal} deleted');
}));

export const ${camel}Routes = router;
`,
};

fs.mkdirSync(dir, { recursive: true });
for (const [name, content] of Object.entries(files)) {
  const file = path.join(dir, name);
  if (fs.existsSync(file)) {
    console.log(`  ⚠️  exists, skipped: src/modules/tenant/${camel}/${name}`);
  } else {
    fs.writeFileSync(file, content, 'utf-8');
    console.log(`  ✅ created: src/modules/tenant/${camel}/${name}`);
  }
}

// Register under the tenant app router in routes/index.ts
let index = fs.readFileSync(indexPath, 'utf-8');
const importLine = `import { ${camel}Routes } from '../modules/tenant/${camel}/${camel}.routes.js';`;
const mountLine = `app.use('/${camel}s', ${camel}Routes);`;
if (!index.includes(importLine)) index = index.replace(/(import [^\n]+\n)(?!import)/, `$1${importLine}\n`);
if (!index.includes(mountLine)) index = index.replace("router.use('/v1/app', app);", `${mountLine}\nrouter.use('/v1/app', app);`);
fs.writeFileSync(indexPath, index, 'utf-8');

console.log(`\n🎉 Module "${camel}" ready at /api/v1/app/${camel}s (tenant-scoped)\n`);
