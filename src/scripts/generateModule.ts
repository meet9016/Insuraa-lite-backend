import fs from 'fs';
import path from 'path';

// Helper to format names
const capitalize = (str: string) => str.charAt(0).toUpperCase() + str.slice(1);
const uncapitalize = (str: string) => str.charAt(0).toLowerCase() + str.slice(1);

const moduleName = process.argv[2];

if (!moduleName) {
  console.error('\n❌ Please provide a module name!');
  console.log('Usage: npm run make <module-name>');
  console.log('Example: npm run make policy\n');
  process.exit(1);
}

const rawName = moduleName.toLowerCase().trim();
const pascalName = capitalize(rawName);
const camelName = uncapitalize(rawName);

const rootDir = process.cwd();

// Paths
const modelPath = path.resolve(rootDir, `src/models/${camelName}.model.ts`);
const controllerDir = path.resolve(rootDir, `src/controllers/${camelName}`);
const controllerPath = path.resolve(controllerDir, `${camelName}.controller.ts`);
const routePath = path.resolve(rootDir, `src/routes/${camelName}.route.ts`);
const routesIndexPath = path.resolve(rootDir, 'src/routes/index.ts');

console.log(`\n🚀 Generating files for module: "${camelName}" ...`);

// 1. Generate Model
const modelTemplate = `import { Schema, model, Document, Types } from 'mongoose';

export interface I${pascalName} extends Document {
  title: string;
  description?: string;
  status: 'Active' | 'Pending' | 'Inactive';
  createdBy: Types.ObjectId;
  createdAt: Date;
  updatedAt: Date;
}

const ${camelName}Schema = new Schema<I${pascalName}>(
  {
    title: {
      type: String,
      required: [true, '${pascalName} title is required'],
      trim: true,
    },
    description: {
      type: String,
      trim: true,
    },
    status: {
      type: String,
      enum: ['Active', 'Pending', 'Inactive'],
      default: 'Active',
    },
    createdBy: {
      type: Schema.Types.ObjectId,
      ref: 'User',
      required: true,
    },
  },
  {
    timestamps: true,
    toJSON: {
      transform: (_doc, ret: Record<string, unknown>) => {
        delete ret.__v;
        return ret;
      },
    },
  }
);

${camelName}Schema.index({ title: 1 });
${camelName}Schema.index({ createdBy: 1 });

export const ${pascalName} = model<I${pascalName}>('${pascalName}', ${camelName}Schema);
`;

if (!fs.existsSync(modelPath)) {
  fs.writeFileSync(modelPath, modelTemplate, 'utf-8');
  console.log(`  ✅ Created Model: src/models/${camelName}.model.ts`);
} else {
  console.log(`  ⚠️ Model already exists: src/models/${camelName}.model.ts`);
}

// 2. Generate Controller
const controllerTemplate = `import { Request, Response } from 'express';
import { ${pascalName} } from '../../models/${camelName}.model.js';
import { ApiResponse } from '../../utils/apiResponse.js';
import { ApiError } from '../../utils/apiError.js';

export class ${pascalName}Controller {
  static create = async (req: Request, res: Response): Promise<void> => {
    if (!req.user?._id) {
      throw ApiError.unauthorized('User not authenticated');
    }

    const item = await ${pascalName}.create({
      ...req.body,
      createdBy: req.user._id,
    });

    ApiResponse.created(res, '${pascalName} created successfully', item);
  };

  static getAll = async (req: Request, res: Response): Promise<void> => {
    const page = parseInt(req.query.page as string, 10) || 1;
    const limit = parseInt(req.query.limit as string, 10) || 10;
    const search = req.query.search as string;

    const query: Record<string, unknown> = {};
    if (search) {
      query.title = { $regex: search, $options: 'i' };
    }

    const [items, total] = await Promise.all([
      ${pascalName}.find(query)
        .populate('createdBy', 'name email')
        .sort({ createdAt: -1 })
        .skip((page - 1) * limit)
        .limit(limit),
      ${pascalName}.countDocuments(query),
    ]);

    ApiResponse.success(res, '${pascalName} list retrieved successfully', items, {
      page,
      limit,
      total,
      totalPages: Math.ceil(total / limit),
    });
  };

  static getById = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const item = await ${pascalName}.findById(id).populate('createdBy', 'name email');
    if (!item) {
      throw ApiError.notFound('${pascalName} not found');
    }
    ApiResponse.success(res, '${pascalName} details retrieved', item);
  };

  static update = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const updated = await ${pascalName}.findByIdAndUpdate(
      id,
      { $set: req.body },
      { new: true, runValidators: true }
    );
    if (!updated) {
      throw ApiError.notFound('${pascalName} not found');
    }
    ApiResponse.success(res, '${pascalName} updated successfully', updated);
  };

  static delete = async (req: Request, res: Response): Promise<void> => {
    const id = String(req.params.id);
    const deleted = await ${pascalName}.findByIdAndDelete(id);
    if (!deleted) {
      throw ApiError.notFound('${pascalName} not found');
    }
    ApiResponse.success(res, '${pascalName} deleted successfully');
  };
}
`;

if (!fs.existsSync(controllerDir)) {
  fs.mkdirSync(controllerDir, { recursive: true });
}

if (!fs.existsSync(controllerPath)) {
  fs.writeFileSync(controllerPath, controllerTemplate, 'utf-8');
  console.log(`  ✅ Created Controller: src/controllers/${camelName}/${camelName}.controller.ts`);
} else {
  console.log(`  ⚠️ Controller already exists: src/controllers/${camelName}/${camelName}.controller.ts`);
}

// 3. Generate Route
const routeTemplate = `import { Router } from 'express';
import { ${pascalName}Controller } from '../controllers/${camelName}/${camelName}.controller.js';
import { authenticate } from '../middlewares/auth.middleware.js';
import { asyncHandler } from '../utils/asyncHandler.js';

const router = Router();

router.use(authenticate);

router.post('/', asyncHandler(${pascalName}Controller.create));
router.get('/', asyncHandler(${pascalName}Controller.getAll));
router.get('/:id', asyncHandler(${pascalName}Controller.getById));
router.patch('/:id', asyncHandler(${pascalName}Controller.update));
router.delete('/:id', asyncHandler(${pascalName}Controller.delete));

export const ${camelName}Routes = router;
`;

if (!fs.existsSync(routePath)) {
  fs.writeFileSync(routePath, routeTemplate, 'utf-8');
  console.log(`  ✅ Created Route: src/routes/${camelName}.route.ts`);
} else {
  console.log(`  ⚠️ Route already exists: src/routes/${camelName}.route.ts`);
}

// 4. Auto-register in src/routes/index.ts
try {
  let indexContent = fs.readFileSync(routesIndexPath, 'utf-8');
  const importStatement = `import { ${camelName}Routes } from './${camelName}.route.js';`;
  const routeMount = `router.use('/v1/${camelName}s', ${camelName}Routes);`;

  if (!indexContent.includes(importStatement)) {
    // Add import after other routes
    indexContent = `${importStatement}\n${indexContent}`;
  }

  if (!indexContent.includes(routeMount)) {
    // Add router.use before export default
    indexContent = indexContent.replace(
      'export default router;',
      `${routeMount}\n\nexport default router;`
    );
    fs.writeFileSync(routesIndexPath, indexContent, 'utf-8');
    console.log(`  ✅ Registered route in: src/routes/index.ts -> /api/v1/${camelName}s`);
  }
} catch (err) {
  console.error('  ⚠️ Could not auto-register in src/routes/index.ts:', err);
}

console.log(`\n🎉 Module "${camelName}" created successfully!`);
console.log(`   - Model:       src/models/${camelName}.model.ts`);
console.log(`   - Controller:  src/controllers/${camelName}/${camelName}.controller.ts`);
console.log(`   - Route:       src/routes/${camelName}.route.ts`);
console.log(`   - Endpoint:    /api/v1/${camelName}s\n`);

