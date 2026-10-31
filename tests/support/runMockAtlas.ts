/**
 * `npm run dev:mock-atlas`: runs the mock Atlas API locally for development with
 * PROVISIONING_MODE=mock. Each "M0 cluster" is a local, auth-enabled mongod that lives as long as
 * this process. Configure the backend's .env (development only):
 *   PROVISIONING_MODE=mock
 *   ATLAS_API_BASE_URL=http://127.0.0.1:4010/api/atlas/v2
 *   ATLAS_ORG_ID / ATLAS_SERVICE_ACCOUNT_CLIENT_ID / ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET = the
 *     values passed to this script (MOCK_ATLAS_* below; made-up local values, not real ones)
 *   ATLAS_TENANT_ACCESS_CIDRS=127.0.0.1/32
 * Never point a production backend at this. It refuses to start with APP_ENV=production.
 */
import { MockAtlas } from './mockAtlasServer.js';

if (process.env.APP_ENV === 'production' || process.env.NODE_ENV === 'production') {
  console.error('The mock Atlas server is for development only.');
  process.exit(1);
}

const clientId = process.env.MOCK_ATLAS_CLIENT_ID ?? 'mdb_sa_id_localmockclient000000000000';
const clientSecret = process.env.MOCK_ATLAS_CLIENT_SECRET;
const orgId = process.env.MOCK_ATLAS_ORG_ID ?? 'aaaaaaaaaaaaaaaaaaaaaaaa';
if (!clientSecret || clientSecret.length < 16) {
  console.error('Set MOCK_ATLAS_CLIENT_SECRET (16+ characters) to the same value as ATLAS_SERVICE_ACCOUNT_CLIENT_SECRET in your development .env.');
  process.exit(1);
}

const mock = new MockAtlas({ clientId, clientSecret, orgIds: [orgId], clusterReadyAfterPolls: 2, port: Number(process.env.MOCK_ATLAS_PORT ?? 4010) });
mock.start().then((url) => {
  console.log(`Mock Atlas API listening at ${url} (organization ${orgId}, client ${clientId}).`);
});

const stop = async () => {
  await mock.stop();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
