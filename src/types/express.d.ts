import { IUser } from '../models/user.model.js';
import { ITenant } from '../models/tenant.model.js';
import { TenantModels } from '../services/tenant-connection.service.js';

declare global {
  namespace Express {
    interface Request {
      user?: IUser;
      tenant?: ITenant;
      tenantModels?: TenantModels;
    }
  }
}
