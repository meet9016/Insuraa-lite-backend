/**
 * Sends real test emails through the configured SMTP server, using the same pipeline as the app
 * (job record, encryption, rendering, SMTP, retry classification) with sample data.
 *
 *   npm run email:test -- --to you@example.com                    every template (English)
 *   npm run email:test -- --to you@example.com --template otp     templates whose name contains "otp"
 *   npm run email:test -- --to you@example.com --template customer_invitation --lang gu
 *   npm run email:test -- --verify                                only check the SMTP connection/login
 *
 * Reads .env like the server (needs PLATFORM_MONGODB_URI: every email is recorded as a job).
 * Emails are sent one by one while you wait (queue disabled for this script).
 */
process.env.EMAIL_QUEUE_ENABLED = 'false';

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > -1 ? process.argv[i + 1] : undefined;
};

const main = async () => {
  const { env } = await import('../config/env.js');
  const { smtpTransport } = await import('../modules/platform/email/email.transport.js');
  const { emailConfig } = await import('../modules/platform/email/email.config.js');

  if (emailConfig.delivery !== 'smtp') throw new Error('APP_ENV=test never sends real email. Run this with your development .env.');
  if (!emailConfig.smtpConfigured) throw new Error('SMTP is not configured: set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASSWORD and SMTP_FROM_EMAIL in .env.');
  console.log(`SMTP ${env.SMTP_HOST}:${env.SMTP_PORT} (${env.SMTP_SECURE ? 'TLS' : 'STARTTLS'}), from ${emailConfig.from().name} <${emailConfig.from().address}>, images: ${emailConfig.assetMode}`);
  const check = await smtpTransport.verify();
  if (!check.ok) throw new Error(`SMTP check failed: ${check.category}. Check host, port, SMTP_SECURE, user and password (Gmail: an App Password).`);
  console.log('SMTP connection and login: OK');
  if (process.argv.includes('--verify')) return smtpTransport.close();

  const to = arg('to');
  if (!to) throw new Error('Give a recipient: --to you@example.com');
  const filter = arg('template');
  const { parseLanguage, listTemplates, sendTest } = await import('../modules/platform/email/email.preview.js');
  const lang = parseLanguage(arg('lang'));
  const templates = listTemplates().filter((t) => !filter || t.name.includes(filter));
  if (!templates.length) throw new Error(`No template matches "${filter}".`);

  const { connectDatabase, disconnectDatabase } = await import('../config/database.js');
  await connectDatabase();
  let ok = 0;
  for (const t of templates) {
    const language = t.languages.includes(lang) ? lang : 'en';
    const result = await sendTest(t.name, to, language);
    const line = `${result?.outcome.padEnd(9)} ${t.name}${language === 'en' ? '' : ` (${language})`}${result?.errorCategory ? ` ${result.errorCategory}` : ''}`;
    console.log(line);
    if (result?.delivered) ok++;
  }
  console.log(`${ok}/${templates.length} accepted by the SMTP server. Check ${to} (and its spam folder).`);
  smtpTransport.close();
  await disconnectDatabase();
};

main().catch((error) => {
  console.error(`✖ ${(error as Error).message}`);
  process.exit(1);
});
