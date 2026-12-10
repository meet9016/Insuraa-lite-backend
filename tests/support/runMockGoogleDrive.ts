/**
 * `npm run dev:mock-drive`: serves the fake Google (mockGoogleDrive.ts) over HTTP on localhost, so the
 * whole Google Drive flow can be tried in a browser with made-up data only. Backend .env (development):
 *   GOOGLE_DRIVE_STORAGE_MODE=mock
 *   GOOGLE_DRIVE_API_BASE_URL=http://127.0.0.1:4455
 *   GOOGLE_OAUTH_CLIENT_ID=insuraa-test.apps.googleusercontent.com
 *   GOOGLE_OAUTH_CLIENT_SECRET=local-mock-secret-not-real
 *   GOOGLE_DRIVE_OAUTH_REDIRECT_URI=http://localhost:5000/api/v1/storage/google-drive/callback
 * "Connect Google Drive" then lands straight back on Settings (the fake consent screen allows at once).
 * Never point a production backend at this. It refuses to start with APP_ENV=production.
 */
import http from 'node:http';
import { MockGoogleDrive } from './mockGoogleDrive.js';

if (process.env.APP_ENV === 'production' || process.env.NODE_ENV === 'production') {
  console.error('The mock Google Drive is for development only.');
  process.exit(1);
}

/** Serves a MockGoogleDrive over HTTP on 127.0.0.1 (also used by tests). */
export const serveMockGoogleDrive = async (port = 0) => {
  let drive!: MockGoogleDrive;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
    const body = chunks.length ? Buffer.concat(chunks) : undefined;
    const r = await drive.fetch(`${drive.base}${req.url}`, { method: req.method, headers, body });
    res.statusCode = r.status;
    r.headers.forEach((v, k) => res.setHeader(k, v));
    res.end(Buffer.from(await r.arrayBuffer()));
  });
  await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  const address = server.address() as { port: number };
  drive = new MockGoogleDrive(`http://127.0.0.1:${address.port}`);
  return { drive, server, url: drive.base, close: () => new Promise<void>((r) => server.close(() => r())) };
};

if (process.argv[1] && /runMockGoogleDrive\.ts$/.test(process.argv[1])) {
  serveMockGoogleDrive(Number(process.env.MOCK_DRIVE_PORT ?? 4455)).then(({ url }) => console.log(`Mock Google Drive listening at ${url} (made-up data only).`));
}
