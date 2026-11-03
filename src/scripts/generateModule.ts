/**
 * `npm run make <name>`: scaffolds a TENANT-SCOPED module in src/modules/tenant/<name>/ and mounts
 * it at /api/v1/app/<name>s, following CONVENTIONS.md:
 *
 *   <name>.model.ts       interface + schema (tenantScopePlugin, tenantId-first index). No global
 *                         model: the schema is registered per tenant database in
 *                         core/db/tenantModels.ts, so data lives in each client's own database.
 *   <name>.validation.ts  Zod schemas and their inferred types
 *   <name>.service.ts     business logic, named function exports, tenantModels().<Name> only
 *   <name>.controller.ts  HTTP handlers, named function exports, calls the service
 *   <name>.routes.ts      endpoints, role checks and validation only
 *
 * It also registers the schema in core/db/tenantModels.ts (TenantModels, SCHEMAS, modelsFor) and
 * mounts the routes in routes/index.ts. Every change is computed first: if anything cannot be done
 * (name already used by a model, an expected anchor missing), nothing is written. Running it again
 * for the same name changes nothing (existing files are skipped, registrations are not repeated).
 * Paths are relative to the current directory (the backend root).
 */
import fs from 'fs';
import path from 'path';

const raw = process.argv[2]?.trim();
if (!raw || !/^[a-zA-Z][a-zA-Z0-9]*$/.test(raw)) {
  console.error('\n❌ Usage: npm run make <moduleName>   e.g. npm run make policy\n');
  process.exit(1);
}

const camel = raw.charAt(0).toLowerCase() + raw.slice(1);
const Pascal = raw.charAt(0).toUpperCase() + raw.slice(1);
const root = process.cwd();
const dir = path.resolve(root, `src/modules/tenant/${camel}`);
const indexPath = path.resolve(root, 'src/routes/index.ts');
const registryPath = path.resolve(root, 'src/core/db/tenantModels.ts');

const fail = (message: string): never => {
  console.error(`\n❌ ${message}\nNothing was written.\n`);
  process.exit(1);
};

/** Reads a file as LF text and remembers its line ending, so a patched file keeps it. */
const readText = (file: string) => {
  const text = fs.readFileSync(file, 'utf-8');
  return { eol: text.includes('\r\n') ? '\r\n' : '\n', text: text.replace(/\r\n/g, '\n') };
};

// ---- The generated files -------------------------------------------------------------------

const files: Record<string, string> = {
  [`${camel}.model.ts`]: `/**
 * ${Pascal} schema (tenant business data).
 *
 * \`${camel}Schema\` is registered per tenant database connection by core/db/tenantModels.ts;
 * services get the model for the current request with tenantModels().${Pascal}.
 * tenantScopePlugin adds tenantId and filters every query to the current tenant.
 */
import { Schema, Types } from 'mongoose';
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

export const ${camel}Schema = new Schema<I${Pascal}>(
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
`,

  [`${camel}.validation.ts`]: `/**
 * Request schemas for ${camel}s (/api/v1/app/${camel}s).
 */
import { z } from 'zod';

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

export type Create${Pascal}Input = z.infer<typeof create${Pascal}Schema>;
export type Update${Pascal}Input = z.infer<typeof update${Pascal}Schema>;
export type List${Pascal}Query = z.infer<typeof list${Pascal}Query>;
`,

  [`${camel}.service.ts`]: `/**
 * ${Pascal} business logic for the current tenant. Models come from tenantModels(): the tenant's
 * own database, chosen by tenantContext from the verified token and membership. There is no
 * tenantId parameter on purpose: the context decides.
 */
import { Types } from 'mongoose';
import { ApiError } from '../../../core/http/apiError.js';
import { tenantModels } from '../../../core/db/tenantModels.js';
import { escapeRegex } from '../../../core/validation/common.js';
import { Create${Pascal}Input, List${Pascal}Query, Update${Pascal}Input } from './${camel}.validation.js';

const assertId = (id: string) => {
  if (!Types.ObjectId.isValid(id)) throw ApiError.badRequest('Invalid ${camel} id.');
};

export const list = async (q: List${Pascal}Query) => {
  const { ${Pascal} } = tenantModels();
  const filter = q.search ? { title: new RegExp(escapeRegex(q.search.trim()), 'i') } : {};
  const [items, total] = await Promise.all([
    ${Pascal}.find(filter).sort({ createdAt: -1 }).skip((q.page - 1) * q.limit).limit(q.limit).lean(),
    ${Pascal}.countDocuments(filter),
  ]);
  return { items, total, page: q.page, limit: q.limit, totalPages: Math.ceil(total / q.limit) };
};

export const getById = async (id: string) => {
  assertId(id);
  const item = await tenantModels().${Pascal}.findById(id).lean();
  if (!item) throw ApiError.notFound('${Pascal} not found');
  return item;
};

export const create = async (input: Create${Pascal}Input, userId: Types.ObjectId) => {
  const item = await tenantModels().${Pascal}.create({ ...input, createdBy: userId });
  return item.toJSON();
};

export const update = async (id: string, input: Update${Pascal}Input) => {
  assertId(id);
  const item = await tenantModels().${Pascal}.findByIdAndUpdate(id, { $set: input }, { returnDocument: 'after', runValidators: true }).lean();
  if (!item) throw ApiError.notFound('${Pascal} not found');
  return item;
};

export const remove = async (id: string): Promise<void> => {
  assertId(id);
  const item = await tenantModels().${Pascal}.findByIdAndDelete(id);
  if (!item) throw ApiError.notFound('${Pascal} not found');
};
`,

  [`${camel}.controller.ts`]: `/**
 * HTTP handlers for ${camel}s (/api/v1/app/${camel}s). Tenant and actor come from tenantContext;
 * rules live in ${Pascal}Service.
 */
import { Request, Response } from 'express';
import { Types } from 'mongoose';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { validatedQuery } from '../../../core/http/validatedRequest.js';
import * as ${Pascal}Service from './${camel}.service.js';
import { List${Pascal}Query } from './${camel}.validation.js';

export const list = async (req: Request, res: Response): Promise<void> => {
  const r = await ${Pascal}Service.list(validatedQuery<List${Pascal}Query>(req));
  ApiResponse.success(res, '${Pascal} list', r.items, { page: r.page, limit: r.limit, total: r.total, totalPages: r.totalPages });
};

export const getById = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, '${Pascal} details', await ${Pascal}Service.getById(String(req.params.id)));
};

export const create = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.created(res, '${Pascal} created', await ${Pascal}Service.create(req.body, new Types.ObjectId(req.auth!.sub)));
};

export const update = async (req: Request, res: Response): Promise<void> => {
  ApiResponse.success(res, '${Pascal} updated', await ${Pascal}Service.update(String(req.params.id), req.body));
};

export const remove = async (req: Request, res: Response): Promise<void> => {
  await ${Pascal}Service.remove(String(req.params.id));
  ApiResponse.success(res, '${Pascal} deleted');
};
`,

  [`${camel}.routes.ts`]: `/**
 * Routes for ${camel}s, mounted at /api/v1/app/${camel}s behind tenantContext (routes/index.ts).
 * Endpoints, role checks and validation only; handlers are in ${camel}.controller.ts.
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import { requireRole } from '../../../core/middlewares/tenantContext.middleware.js';
import * as ${Pascal}Controller from './${camel}.controller.js';
import { create${Pascal}Schema, update${Pascal}Schema, list${Pascal}Query } from './${camel}.validation.js';

const router = Router();

router.get('/', validate({ query: list${Pascal}Query }), asyncHandler(${Pascal}Controller.list));
router.get('/:id', asyncHandler(${Pascal}Controller.getById));
router.post('/', requireRole('staff'), validate({ body: create${Pascal}Schema }), asyncHandler(${Pascal}Controller.create));
router.patch('/:id', requireRole('staff'), validate({ body: update${Pascal}Schema }), asyncHandler(${Pascal}Controller.update));
router.delete('/:id', requireRole('manager'), asyncHandler(${Pascal}Controller.remove));

export const ${camel}Routes = router;
`,
};

// ---- Checks and registrations (computed before anything is written) -------------------------

if (!fs.existsSync(indexPath) || !fs.existsSync(registryPath)) fail('Run this from the backend root (src/routes/index.ts and src/core/db/tenantModels.ts not found).');

const registry = readText(registryPath);
const index = readText(indexPath);

// A model name is global in Mongoose: refuse a name any platform model or tenant schema already uses.
const usedModelNames = new Set<string>();
const walk = (d: string) => {
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p);
    else if (p.endsWith('.ts')) for (const m of fs.readFileSync(p, 'utf-8').matchAll(/model(?:<[^>]+>)?\('(\w+)'/g)) usedModelNames.add(m[1]);
  }
};
walk(path.resolve(root, 'src'));
const schemasBlock = registry.text.match(/const SCHEMAS = \{\n([\s\S]*?)\} as const;/);
if (!schemasBlock) fail('core/db/tenantModels.ts: the SCHEMAS map was not found.');
for (const m of schemasBlock![1].matchAll(/^ {2}(\w+):/gm)) usedModelNames.add(m[1]);

const registryImport = `import { ${camel}Schema, I${Pascal} } from '../../modules/tenant/${camel}/${camel}.model.js';`;
const alreadyRegistered = registry.text.includes(registryImport);
if (!alreadyRegistered && usedModelNames.has(Pascal)) fail(`A model named "${Pascal}" already exists. Choose another module name.`);

let nextRegistry = registry.text;
if (!alreadyRegistered) {
  const steps: [string, RegExp, string][] = [
    ['tenant model imports', /((?:^import [^\n]+ from '\.\.\/\.\.\/modules\/tenant\/[^']+\.model\.js';\n)+)/m, `$1${registryImport}\n`],
    ['interface TenantModels', /(export interface TenantModels \{\n(?: {2}[^\n]+\n)*)\}/, `$1  ${Pascal}: Model<I${Pascal}>;\n}`],
    ['the SCHEMAS map', /(const SCHEMAS = \{\n(?: {2}[^\n]+\n)*)\} as const;/, `$1  ${Pascal}: ${camel}Schema,\n} as const;`],
    ['the models built in modelsFor()', /( {2}const models: TenantModels = \{\n(?: {4}[^\n]+\n)*) {2}\};/, `$1    ${Pascal}: build('${Pascal}'),\n  };`],
  ];
  for (const [what, pattern, replacement] of steps) {
    if (!pattern.test(nextRegistry)) fail(`core/db/tenantModels.ts: ${what} not found where expected.`);
    nextRegistry = nextRegistry.replace(pattern, replacement);
  }
}

const importLine = `import { ${camel}Routes } from '../modules/tenant/${camel}/${camel}.routes.js';`;
const mountLine = `app.use('/${camel}s', ${camel}Routes);`;
let nextIndex = index.text;
if (!nextIndex.includes(importLine)) {
  if (!/(import [^\n]+\n)(?!import)/.test(nextIndex)) fail('routes/index.ts: the import block was not found.');
  nextIndex = nextIndex.replace(/(import [^\n]+\n)(?!import)/, `$1${importLine}\n`);
}
if (!nextIndex.includes(mountLine)) {
  if (!nextIndex.includes("router.use('/v1/app', app);")) fail("routes/index.ts: router.use('/v1/app', app) was not found.");
  nextIndex = nextIndex.replace("router.use('/v1/app', app);", `${mountLine}\nrouter.use('/v1/app', app);`);
}

// ---- Write ------------------------------------------------------------------------------------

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
if (nextRegistry !== registry.text) {
  fs.writeFileSync(registryPath, nextRegistry.replace(/\n/g, registry.eol), 'utf-8');
  console.log(`  ✅ registered ${Pascal} in src/core/db/tenantModels.ts`);
}
if (nextIndex !== index.text) {
  fs.writeFileSync(indexPath, nextIndex.replace(/\n/g, index.eol), 'utf-8');
  console.log('  ✅ mounted in src/routes/index.ts');
}

console.log(`\n🎉 Module "${camel}" ready at /api/v1/app/${camel}s (tenant-scoped)\n`);
