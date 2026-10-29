import { Router } from 'express';
import { PolicyController } from './policy.controller.js';
import { validate } from '../../middlewares/validate.middleware.js';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { asyncHandler } from '../../utils/asyncHandler.js';
import { createPolicySchema, updatePolicySchema } from './policy.validation.js';

const router = Router();

router.use(authenticate);

router.post(
  '/',
  validate({ body: createPolicySchema }),
  asyncHandler(PolicyController.createPolicy)
);

router.get('/expiring', asyncHandler(PolicyController.getExpiring));
router.get('/', asyncHandler(PolicyController.getPolicies));
router.get('/:id', asyncHandler(PolicyController.getPolicyById));

router.patch(
  '/:id',
  validate({ body: updatePolicySchema }),
  asyncHandler(PolicyController.updatePolicy)
);

router.delete('/:id', asyncHandler(PolicyController.deletePolicy));

export const policyRoutes = router;

