/**
 * Super Admin infrastructure routes, mounted behind requirePlatform:
 *   /provisioning/jobs (list), /provisioning/jobs/:id/retry | review | cleanup
 *   /atlas/organizations (list with capacity warnings, register), /atlas/organizations/:id (update)
 */
import { Router } from 'express';
import { asyncHandler } from '../../../core/http/asyncHandler.js';
import { validate } from '../../../core/middlewares/validate.middleware.js';
import * as AtlasAdminController from './atlasAdmin.controller.js';
import { listJobsQuery, registerOrganizationSchema, updateOrganizationSchema } from './atlasAdmin.validation.js';

export const provisioningRoutes = Router();
provisioningRoutes.get('/jobs', validate({ query: listJobsQuery }), asyncHandler(AtlasAdminController.listJobs));
provisioningRoutes.post('/jobs/:id/retry', asyncHandler(AtlasAdminController.retry));
provisioningRoutes.post('/jobs/:id/review', asyncHandler(AtlasAdminController.review));
provisioningRoutes.post('/jobs/:id/cleanup', asyncHandler(AtlasAdminController.cleanup));

export const atlasRoutes = Router();
atlasRoutes.get('/organizations', asyncHandler(AtlasAdminController.listOrganizations));
atlasRoutes.post('/organizations', validate({ body: registerOrganizationSchema }), asyncHandler(AtlasAdminController.registerOrganization));
atlasRoutes.patch('/organizations/:id', validate({ body: updateOrganizationSchema }), asyncHandler(AtlasAdminController.updateOrganization));
