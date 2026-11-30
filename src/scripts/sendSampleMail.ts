/**
 * Direct sample test email script.
 * Sends the `smtp_test` sample template to the given email address.
 *
 * Usage:
 *   npm run email:sample -- your_email@example.com
 *   or:
 *   npx tsx src/scripts/sendSampleMail.ts your_email@example.com
 */
import { env } from '../config/env.js';
import { emailConfig } from '../modules/platform/email/email.config.js';
import { renderEmail } from '../modules/platform/email/email.registry.js';
import { smtpTransport } from '../modules/platform/email/email.transport.js';

const to = process.argv[2];

if (!to || !to.includes('@')) {
  console.error('❌ Please provide a valid recipient email address.');
  console.error('Usage: npm run email:sample -- your_email@example.com');
  console.error('   or: npx tsx src/scripts/sendSampleMail.ts your_email@example.com');
  process.exit(1);
}

const main = async () => {
  console.log(`Connecting to SMTP: ${env.SMTP_HOST}:${env.SMTP_PORT} (${env.SMTP_SECURE ? 'TLS' : 'STARTTLS'})`);
  console.log(`Sender: ${emailConfig.from().name} <${emailConfig.from().address}>`);
  console.log(`Recipient: ${to}`);

  const check = await smtpTransport.verify();
  if (!check.ok) {
    throw new Error(`SMTP authentication check failed: ${check.category}. Verify SMTP_HOST, user, and password in .env.`);
  }
  console.log('✓ SMTP authentication: OK');

  const rendered = renderEmail('smtp_test', {
    sentAt: new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }),
  });

  console.log('Sending sample test email...');
  const receipt = await smtpTransport.send({
    to,
    subject: rendered.subject,
    html: rendered.html,
    text: rendered.text,
    template: 'smtp_test',
    inlineAssets: rendered.assets,
    messageId: `<test-${Date.now()}@insuraa.in>`,
  });

  console.log(`✅ Sample email successfully delivered to ${to}!`);
  if (receipt.messageId) console.log(`   Message ID: ${receipt.messageId}`);
  if (receipt.response) console.log(`   Server Response: ${receipt.response}`);

  smtpTransport.close();
};

main().catch((err) => {
  console.error(`❌ Send failed: ${(err as Error).message}`);
  smtpTransport.close();
  process.exit(1);
});
