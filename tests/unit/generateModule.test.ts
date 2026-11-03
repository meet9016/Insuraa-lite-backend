/**
 * `npm run make <name>` (src/scripts/generateModule.ts), run for real on a COPY of the backend in a
 * temporary folder (the repository itself is never touched):
 * - the module's files are created in src/modules/tenant/<name>/ with the layered structure of
 *   CONVENTIONS.md: routes without database access, function-based controller and service, the
 *   service on tenantModels() only, a model with no global (platform-connection) model;
 * - the schema is registered in core/db/tenantModels.ts and really built on a tenant connection;
 * - the routes are mounted in routes/index.ts;
 * - the whole copy, generated files included, compiles under the project's tsconfig (plus the
 *   unused-code flags);
 * - a second run changes nothing; a name an existing model uses is refused and nothing is written.
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const backend = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsxCli = path.join(backend, 'node_modules', 'tsx', 'dist', 'cli.mjs');
const tscCli = path.join(backend, 'node_modules', 'typescript', 'bin', 'tsc');
let work: string;

const run = (args: string[], timeout = 120_000) => {
  const r = spawnSync(process.execPath, args, { cwd: work, encoding: 'utf-8', timeout, env: { ...process.env, NODE_ENV: 'test' } });
  return { status: r.status, out: `${r.stdout ?? ''}${r.stderr ?? ''}` };
};
const generate = (name: string) => run([tsxCli, 'src/scripts/generateModule.ts', name]);
const read = (rel: string) => fs.readFileSync(path.join(work, rel), 'utf-8').replace(/\r\n/g, '\n');
const moduleFile = (kind: string) => read(`src/modules/tenant/widget/widget.${kind}.ts`);
/** Code only: comments removed, so checks look at what the file does, not at what it says. */
const code = (text: string) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');

before(() => {
  work = fs.mkdtempSync(path.join(os.tmpdir(), 'insuraa-generator-'));
  fs.cpSync(path.join(backend, 'src'), path.join(work, 'src'), { recursive: true });
  fs.copyFileSync(path.join(backend, 'tsconfig.json'), path.join(work, 'tsconfig.json'));
  fs.copyFileSync(path.join(backend, 'package.json'), path.join(work, 'package.json'));
  fs.symlinkSync(path.join(backend, 'node_modules'), path.join(work, 'node_modules'), 'junction');
});

after(() => {
  if (!work) return;
  fs.unlinkSync(path.join(work, 'node_modules')); // the link only, never the real node_modules
  fs.rmSync(work, { recursive: true, force: true });
});

test('generates the five layered files and registers the module', () => {
  const r = generate('widget');
  assert.equal(r.status, 0, r.out);
  for (const kind of ['model', 'validation', 'service', 'controller', 'routes']) {
    assert.ok(fs.existsSync(path.join(work, `src/modules/tenant/widget/widget.${kind}.ts`)), `widget.${kind}.ts`);
  }
  const registry = read('src/core/db/tenantModels.ts');
  assert.match(registry, /^import \{ widgetSchema, IWidget \} from '\.\.\/\.\.\/modules\/tenant\/widget\/widget\.model\.js';$/m);
  assert.match(registry, /export interface TenantModels \{[^}]*\n {2}Widget: Model<IWidget>;\n\}/);
  assert.match(registry, /const SCHEMAS = \{[^}]*\n {2}Widget: widgetSchema,\n\} as const;/);
  assert.match(registry, /const models: TenantModels = \{[^}]*\n {4}Widget: build\('Widget'\),\n {2}\};/);
  const index = read('src/routes/index.ts');
  assert.ok(index.includes("import { widgetRoutes } from '../modules/tenant/widget/widget.routes.js';"));
  assert.ok(index.indexOf("app.use('/widgets', widgetRoutes);") < index.indexOf("router.use('/v1/app', app);"), 'mounted under the tenant app router');
});

test('routes only define endpoints: no database access, every handler from the controller', () => {
  const routes = code(moduleFile('routes'));
  assert.doesNotMatch(routes, /tenantModels|mongoose|\.model\.js|\.service\.js|\.(find|findById|create|countDocuments|findByIdAndUpdate|findByIdAndDelete)\(/);
  assert.ok(routes.includes("import * as WidgetController from './widget.controller.js';"));
  const lines = routes.split('\n').filter((l) => l.startsWith('router.'));
  assert.equal(lines.length, 5);
  for (const l of lines) assert.match(l, /asyncHandler\(WidgetController\.\w+\)\);$/, l);
});

test('controller and service are function-based; only the service touches data, through tenantModels()', () => {
  const controller = code(moduleFile('controller'));
  const service = code(moduleFile('service'));
  for (const [name, text] of [['controller', controller], ['service', service]] as const) {
    assert.doesNotMatch(text, /\bclass\b|\bstatic\b/, `${name}: no class or static members`);
    assert.doesNotMatch(text, /export default/, `${name}: no default export`);
  }
  assert.deepEqual([...controller.matchAll(/^export const (\w+) = async \(req: Request, res: Response\): Promise<void> =>/gm)].map((m) => m[1]), ['list', 'getById', 'create', 'update', 'remove']);
  assert.deepEqual([...service.matchAll(/^export const (\w+) = async /gm)].map((m) => m[1]), ['list', 'getById', 'create', 'update', 'remove']);
  assert.doesNotMatch(controller, /tenantModels|\.model\.js|\.(find|findById|countDocuments)\(/, 'controller: no database access');
  assert.ok(controller.includes("import * as WidgetService from './widget.service.js';"));
  assert.ok(controller.includes('validatedQuery<ListWidgetQuery>(req)'), 'controller reads the validated query');
  assert.doesNotMatch(controller, /as unknown as|as never/);
  assert.ok(service.includes("import { tenantModels } from '../../../core/db/tenantModels.js';"));
  // Only the Types helper may come from mongoose; no model file, no mongoose.model / model().
  assert.doesNotMatch(service, /\.model\.js|import mongoose|mongoose\.model|\bmodel\(/, 'service: no global model');
  assert.match(service, /^import \{ Types \} from 'mongoose';$/m);
  assert.equal([...service.matchAll(/tenantModels\(\)/g)].length, 5, 'every operation uses the tenant models');
});

test('model: tenant-scoped schema only, no global model on the platform connection', () => {
  const model = code(moduleFile('model'));
  assert.ok(model.includes('widgetSchema.plugin(tenantScopePlugin);'));
  assert.match(model, /widgetSchema\.index\(\{ tenantId: 1/);
  assert.doesNotMatch(model, /\bmodel\(|\bmodel</, 'no model() registration');
  assert.match(model, /^export const widgetSchema = new Schema<IWidget>\(/m);
});

test('the whole copy compiles, generated files included (strict, no unused code)', () => {
  const r = run([tscCli, '--noEmit', '-p', 'tsconfig.json', '--noUnusedLocals', '--noUnusedParameters'], 300_000);
  // The only accepted errors are the 3 unused imports already present in scripts/seed.ts.
  const errors = r.out.split('\n').filter((l) => /error TS\d+/.test(l) && !l.replace(/\\/g, '/').startsWith('src/scripts/seed.ts('));
  assert.deepEqual(errors, [], r.out);
});

test('at runtime the registered schema is built on a tenant connection, with the tenant filter', () => {
  const probe = path.join(work, 'probe.ts');
  fs.writeFileSync(
    probe,
    [
      "import mongoose from 'mongoose';",
      "import { modelsFor, TENANT_MODEL_NAMES } from './src/core/db/tenantModels.js';",
      'const conn = mongoose.createConnection();',
      'const models = modelsFor(conn);',
      'console.log(JSON.stringify({ names: TENANT_MODEL_NAMES, collection: models.Widget.collection.name, onThatConnection: models.Widget.db === conn, tenantId: !!models.Widget.schema.path("tenantId"), global: mongoose.modelNames().includes("Widget") }));',
      'process.exit(0);',
    ].join('\n')
  );
  const r = run([tsxCli, 'probe.ts']);
  assert.equal(r.status, 0, r.out);
  const info = JSON.parse(r.out.trim().split('\n').pop()!);
  assert.ok(info.names.includes('Widget'), 'listed for tenant database setup and migration');
  assert.equal(info.collection, 'widgets');
  assert.equal(info.onThatConnection, true, 'built on the given tenant connection');
  assert.equal(info.tenantId, true, 'tenantScopePlugin applied');
  assert.equal(info.global, false, 'no model on the global connection');
});

test('running it again changes nothing', () => {
  const before = { registry: read('src/core/db/tenantModels.ts'), index: read('src/routes/index.ts'), service: moduleFile('service') };
  const r = generate('widget');
  assert.equal(r.status, 0, r.out);
  assert.match(r.out, /exists, skipped/);
  assert.equal(read('src/core/db/tenantModels.ts'), before.registry);
  assert.equal(read('src/routes/index.ts'), before.index);
  assert.equal(moduleFile('service'), before.service);
});

test('a name an existing model uses is refused and nothing is written', () => {
  const before = { registry: read('src/core/db/tenantModels.ts'), index: read('src/routes/index.ts') };
  const r = generate('user'); // the platform User model
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /already exists/);
  assert.ok(!fs.existsSync(path.join(work, 'src/modules/tenant/user')));
  assert.equal(read('src/core/db/tenantModels.ts'), before.registry);
  assert.equal(read('src/routes/index.ts'), before.index);
  const bad = generate('9bad');
  assert.equal(bad.status, 1);
});
