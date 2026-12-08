/**
 * Development-only email routes, mounted under /api/dev by routes/index.ts and NEVER when
 * APP_ENV=production:
 *
 *   GET  /api/dev/emails                         gallery page: every template, every language
 *   GET  /api/dev/emails/:template?lang=hi       one template rendered with sample data (HTML)
 *   GET  /api/dev/emails/:template.txt?lang=     the plain-text version
 *   POST /api/dev/emails/:template/send          {to, lang}: real send through the queue + SMTP
 *   GET  /api/dev/emails/jobs                    the 50 latest email jobs (no data, no body)
 *   GET  /api/dev/outbox?to=                     APP_ENV=test only: the in-memory capture
 *
 * Sending and the job list answer only requests from this machine (loopback), at most 20 test
 * emails per 10 minutes, so a development server on the LAN (phone testing) can't be used to send
 * mail. Previews contain sample data only.
 */
import { NextFunction, Request, Response, Router } from 'express';
import rateLimit from 'express-rate-limit';
import { ApiResponse } from '../../../core/http/apiResponse.js';
import { escapeHtml } from './design/blocks.js';
import { emailConfig } from './email.config.js';
import { EmailJob } from './emailJob.model.js';
import { listTemplates, parseLanguage, preview, sendTest } from './email.preview.js';
import * as EmailService from './email.service.js';
import { outbox } from './email.transport.js';

/** Headers a reverse proxy (nginx, Cloudflare, a load balancer) adds when it passes a request on. */
const PROXY_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'x-forwarded-host', 'cf-connecting-ip', 'true-client-ip'];
/**
 * Really from this machine: the connection is loopback AND it did not come through a proxy.
 * Behind nginx on a server EVERY visitor's connection is loopback (nginx connects from 127.0.0.1),
 * so the socket address alone let anyone on the internet list email jobs and send test emails.
 */
const isLoopback = (req: Request) =>
  ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress ?? '') && !PROXY_HEADERS.some((h) => req.headers[h] !== undefined);
const localOnly = (req: Request, res: Response, next: NextFunction) => {
  if (!isLoopback(req)) {
    res.status(403).json({ success: false, message: 'Only available from this computer (localhost).' });
    return;
  }
  next();
};
const sendLimit = rateLimit({ windowMs: 10 * 60_000, limit: 20, standardHeaders: true, legacyHeaders: false, message: { success: false, message: 'Too many test emails. Wait a few minutes.' } });

const gallery = () => {
  const groups = new Map<string, ReturnType<typeof listTemplates>>();
  for (const t of listTemplates()) groups.set(t.group, [...(groups.get(t.group) ?? []), t]);
  const rows = [...groups.entries()]
    .map(
      ([group, items]) =>
        `<h2>${escapeHtml(group)}</h2><table>${items
          .map(
            (t) =>
              `<tr><td><code>${escapeHtml(t.name)}</code><div class="d">${escapeHtml(t.description)}</div></td><td>${t.languages
                .map((l) => `<a href="emails/${t.name}?lang=${l}" target="frame">${l}</a> <a class="t" href="emails/${t.name}.txt?lang=${l}" target="frame">txt</a>`)
                .join(' · ')}</td></tr>`
          )
          .join('')}</table>`
    )
    .join('');
  return `<!doctype html><html><head><meta charset="utf-8"><title>Insuraa emails</title><style>
body{margin:0;font:14px system-ui,sans-serif;display:flex;height:100vh;color:#0f172a}
nav{width:430px;overflow:auto;padding:16px 20px;border-right:1px solid #e2e8f0;background:#f8fafc}
main{flex:1;display:flex;flex-direction:column;align-items:center;background:#e2e8f0}.bar{padding:8px;font-size:12px;color:#475569}.bar button{margin-left:6px;border:1px solid #cbd5e1;background:#fff;border-radius:8px;padding:4px 10px;cursor:pointer}
iframe{flex:1;border:0;width:100%;background:#fff}h1{font-size:18px}h2{font-size:12px;text-transform:uppercase;letter-spacing:1px;color:#2b439b;margin:20px 0 6px}
table{width:100%;border-collapse:collapse}td{padding:6px 4px;border-top:1px solid #e2e8f0;vertical-align:top}.d{color:#64748b;font-size:12px}a{color:#2b439b}.t{color:#94a3b8}
</style></head><body><nav><h1>Insuraa email templates</h1><p class="d">Sample data only. Images: <b>${emailConfig.assetMode}</b> mode for real emails.<br>
Send one to your inbox: <code>curl -X POST localhost:PORT/api/dev/emails/&lt;name&gt;/send -H "Content-Type: application/json" -d '{"to":"you@example.com"}'</code></p>${rows}</nav>
<main><div class="bar">Width: <button onclick="w(640)">Desktop</button><button onclick="w(375)">Phone 375</button><button onclick="w(320)">Small 320</button></div><iframe id="f" name="frame" src="emails/${listTemplates()[0].name}"></iframe></main>
<script>function w(px){document.getElementById('f').style.width=(px===640?'100%':px+'px');}</script></body></html>`;
};

export const emailDevRoutes = (): Router => {
  const router = Router();

  router.get('/emails', (_req, res) => {
    res.type('html').send(gallery());
  });

  router.get('/emails/jobs', localOnly, async (_req, res) => {
    const jobs = await EmailJob.find().sort({ createdAt: -1 }).limit(50).select('-payload').lean();
    ApiResponse.success(res, 'Email jobs', { stats: await EmailService.stats(), jobs });
  });

  router.get('/emails/:template', (req, res) => {
    const name = String(req.params.template);
    const asText = name.endsWith('.txt');
    const rendered = preview(asText ? name.slice(0, -4) : name, parseLanguage(req.query.lang), '/email-assets');
    if (!rendered) {
      res.status(404).json({ success: false, message: 'Unknown email template.' });
      return;
    }
    if (asText) res.type('text/plain; charset=utf-8').send(`Subject: ${rendered.subject}\nPreheader: ${rendered.preheader}\n\n${rendered.text}`);
    else res.type('html').send(rendered.html);
  });

  router.post('/emails/:template/send', localOnly, sendLimit, async (req, res) => {
    const to = typeof req.body?.to === 'string' ? req.body.to.trim() : '';
    if (!EmailService.isValidRecipient(to.toLowerCase())) {
      res.status(400).json({ success: false, message: 'Give a valid "to" email address.' });
      return;
    }
    const result = await sendTest(String(req.params.template), to, parseLanguage(req.body?.lang));
    if (!result) {
      res.status(404).json({ success: false, message: 'Unknown email template.' });
      return;
    }
    ApiResponse.success(res, result.accepted ? 'Test email accepted for delivery' : 'Test email was not sent', result);
  });

  return router;
};

/** APP_ENV=test only: what the in-memory capture "sent" (end-to-end tests read links from it). */
export const outboxRoute = (req: Request, res: Response) => {
  const to = typeof req.query.to === 'string' ? req.query.to.toLowerCase() : undefined;
  const messages = outbox.messages.filter((m) => !to || m.to === to).slice(-50).reverse();
  ApiResponse.success(res, 'Test outbox', messages.map(({ to: recipient, subject, text, template, sentAt }) => ({ to: recipient, subject, text, template, sentAt })));
};
