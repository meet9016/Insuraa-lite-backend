/**
 * Google Drive storage collections on the platform connection (schemas: googleDrive/storageSchemas.ts):
 * storageaccounts (one connected Google account per tenant), storagefolders (Drive folder ids by
 * logical key, per account) and oauthstates (pending connections, 10 minutes, single use).
 * All three are queried with an explicit tenantId / accountId, never across tenants.
 */
import { Model, model, models } from 'mongoose';
import { IOAuthState, IStorageAccount, IStorageFolder, oauthStateSchema, storageAccountSchema, storageFolderSchema } from './googleDrive/storageSchemas.js';

export const StorageAccount: Model<IStorageAccount> = (models.StorageAccount as Model<IStorageAccount>) ?? model<IStorageAccount>('StorageAccount', storageAccountSchema);
export const StorageFolder: Model<IStorageFolder> = (models.StorageFolder as Model<IStorageFolder>) ?? model<IStorageFolder>('StorageFolder', storageFolderSchema);
export const OAuthState: Model<IOAuthState> = (models.OAuthState as Model<IOAuthState>) ?? model<IOAuthState>('OAuthState', oauthStateSchema);
