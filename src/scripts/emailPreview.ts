/**
 * Writes every email template (every language) to tmp/email-previews/ as HTML and text files,
 * plus an index.html, for review in a browser. Sample data only; no database, no SMTP.
 *
 *   npm run email:preview
 */
import fs from 'node:fs';
import path from 'node:path';

process.env.EMAIL_QUEUE_ENABLED ??= 'false';

const main = async () => {
  const { listTemplates, preview } = await import('../modules/platform/email/email.preview.js');
  const { EMAIL_ASSET_DIR } = await import('../modules/platform/email/email.config.js');
  const out = path.resolve(process.cwd(), 'tmp/email-previews');
  fs.mkdirSync(out, { recursive: true });
  const assetBase = path.relative(out, EMAIL_ASSET_DIR).split(path.sep).join('/');
  const links: string[] = [];
  for (const t of listTemplates()) {
    for (const lang of t.languages) {
      const rendered = preview(t.name, lang, assetBase)!;
      const file = `${t.name}${lang === 'en' ? '' : `.${lang}`}`;
      fs.writeFileSync(path.join(out, `${file}.html`), rendered.html);
      fs.writeFileSync(path.join(out, `${file}.txt`), `Subject: ${rendered.subject}\nPreheader: ${rendered.preheader}\n\n${rendered.text}`);
      links.push(`<li><a href="${file}.html">${file}</a> <small>(<a href="${file}.txt">text</a>) ${rendered.subject.replace(/</g, '&lt;')}</small></li>`);
    }
  }
  fs.writeFileSync(path.join(out, 'index.html'), `<!doctype html><meta charset="utf-8"><title>Insuraa emails</title><body style="font:14px system-ui;padding:24px"><h1>Insuraa emails</h1><ul>${links.join('')}</ul>`);
  console.log(`Wrote ${links.length} previews to ${out}${path.sep}index.html`);
};

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
