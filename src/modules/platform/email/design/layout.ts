/**
 * The Insuraa email layout (v2): a composition of rounded sections on a soft canvas, not one card.
 *
 *   hero      the opening section: the Insuraa logo (inside the composition, not floating above
 *             it), an optional label pill, icon tile or status pill, eyebrow, display headline,
 *             introduction, primary button, and optionally a product graphic in a second column.
 *             Tinted (onboarding, invitations, status) or white (security, codes, admin).
 *   sections  further rounded cards: an "01 / Label" kicker, a section headline, blocks.
 *   footer    centred: why the reader got it, help, the Insuraa name and line, copyright.
 *
 * Email-client safety: nested tables, inline styles, bgcolor attributes for Outlook, fixed image
 * sizes, alt text, no JavaScript / CSS animation / web fonts. A <style> block only adds mobile
 * rules (stacking columns, smaller type); clients that drop it still get a fluid layout. Max width
 * 640 px; on phones every column stacks and nothing overflows.
 */
import { Block, BlockContext, blockHtml, blockText, buttonHtml, escapeHtml, iconTile, t } from './blocks.js';
import { color, DemoName, demoFile, font, IconName, Tone, tones, visualFile, VisualName } from './tokens.js';

export type EmailLanguage = 'en' | 'hi' | 'gu';
export type Audience = 'workspace' | 'customer' | 'platform';

export interface Hero {
  /** tint (default): tone-coloured section; white: plain surface (security, codes, admin). */
  surface?: 'tint' | 'white';
  tone: Tone;
  align?: 'left' | 'center';
  /** Small pill next to the logo, e.g. "Team invitation", "Super Admin". */
  badge?: string;
  icon?: IconName;
  status?: { tone: Tone; label: string };
  eyebrow?: string;
  title: string;
  intro?: string[];
  /** Blocks inside the hero (e.g. the one-time code), before the button. */
  blocks?: Block[];
  cta?: { label: string; url: string };
  /** Small line under the button. */
  note?: string;
  visual?: { name: VisualName; alt: string };
}

/**
 * A feature split (the reference's product sections): a tinted text card beside a framed product
 * demo, sides alternating with `mediaFirst`. Always on a white section with a centred kicker/title.
 */
export interface Feature {
  tone: Tone;
  text: string[];
  cta?: { label: string; url: string };
  media: DemoName;
  alt: string;
  mediaFirst?: boolean;
}

export interface Section {
  tone?: Tone;
  /** "01 / What happens next" */
  kicker?: string;
  title?: string;
  align?: 'left' | 'center';
  blocks: Block[];
  feature?: Feature;
}

/** Everything a template decides. The layout adds the frame. */
export interface EmailContent {
  subject: string;
  /** Inbox preview line (hidden in the body). Never contains a code or a token. */
  preheader: string;
  hero: Hero;
  sections: Section[];
  audience: Audience;
  language?: EmailLanguage;
  /** Why the reader got this email (footer). Default per audience. */
  reason?: string;
}

export interface LayoutContext extends BlockContext {
  appUrl: string;
  supportContact?: string;
  /** SMTP_REPLY_TO is set: replies reach someone, so the footer must not say they are not read. */
  replyable?: boolean;
  year: number;
}

const CHROME: Record<EmailLanguage, { reason: Record<Audience, string>; help: (c: string) => string; automated: string; replyable: string; rights: (y: number) => string; tagline: string; open: string }> = {
  en: {
    reason: {
      workspace: 'You are receiving this email because of activity on your Insuraa account.',
      customer: 'You are receiving this email because your insurance agency uses Insuraa.',
      platform: 'You are receiving this email as an Insuraa Super Admin.',
    },
    help: (c) => `Need help? Contact ${c}.`,
    automated: 'This is an automated message about your account; replies to it are not read.',
    replyable: 'You can reply to this email if you need help.',
    rights: (y) => `© ${y} Insuraa. All rights reserved.`,
    tagline: 'Insurance agency management, simplified.',
    open: 'Open Insuraa',
  },
  hi: {
    reason: {
      workspace: 'आपको यह ईमेल आपके Insuraa खाते की गतिविधि के कारण मिला है।',
      customer: 'आपको यह ईमेल इसलिए मिला है क्योंकि आपकी बीमा एजेंसी Insuraa का उपयोग करती है।',
      platform: 'आपको यह ईमेल Insuraa Super Admin के रूप में मिला है।',
    },
    help: (c) => `मदद चाहिए? ${c} से संपर्क करें।`,
    automated: 'यह आपके खाते के बारे में एक स्वचालित संदेश है; इसके जवाब पढ़े नहीं जाते।',
    replyable: 'मदद चाहिए तो आप इस ईमेल का जवाब दे सकते हैं।',
    rights: (y) => `© ${y} Insuraa. सर्वाधिकार सुरक्षित।`,
    tagline: 'बीमा एजेंसी प्रबंधन, आसान।',
    open: 'Insuraa खोलें',
  },
  gu: {
    reason: {
      workspace: 'તમને આ ઈમેલ તમારા Insuraa એકાઉન્ટની પ્રવૃત્તિને કારણે મળ્યો છે.',
      customer: 'તમને આ ઈમેલ એટલા માટે મળ્યો છે કારણ કે તમારી વીમા એજન્સી Insuraa નો ઉપયોગ કરે છે.',
      platform: 'તમને આ ઈમેલ Insuraa Super Admin તરીકે મળ્યો છે.',
    },
    help: (c) => `મદદ જોઈએ છે? ${c} નો સંપર્ક કરો.`,
    automated: 'આ તમારા એકાઉન્ટ વિશેનો સ્વચાલિત સંદેશ છે; તેના જવાબ વાંચવામાં આવતા નથી.',
    replyable: 'મદદ જોઈએ તો તમે આ ઈમેલનો જવાબ આપી શકો છો.',
    rights: (y) => `© ${y} Insuraa. સર્વાધિકાર સુરક્ષિત.`,
    tagline: 'વીમા એજન્સી સંચાલન, સરળ.',
    open: 'Insuraa ખોલો',
  },
};

const T = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';

const STYLE = `
  body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;}
  table,td{mso-table-lspace:0pt;mso-table-rspace:0pt;}
  img{-ms-interpolation-mode:bicubic;border:0;outline:none;text-decoration:none;}
  a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important;}
  u + #body a{color:inherit;text-decoration:none;}
  @media only screen and (max-width:660px){
    .wrap{width:100%!important;}
    .card{padding-left:22px!important;padding-right:22px!important;border-radius:24px!important;}
    .col{display:block!important;width:100%!important;}
    .visual{padding:24px 0 0 0!important;}
    .visual img{width:220px!important;height:auto!important;margin:0 auto!important;}
    .fact{padding:0 0 14px 0!important;border-left:0!important;}
    .h1{font-size:27px!important;line-height:34px!important;}
    .h2{font-size:21px!important;line-height:28px!important;}
    .stat{font-size:52px!important;line-height:56px!important;}
    .btn{width:100%!important;}
    .btn a{display:block!important;text-align:center!important;padding-left:12px!important;padding-right:12px!important;}
    .otp-cell{width:40px!important;height:52px!important;font-size:24px!important;}
    .dl,.dv{display:block!important;width:auto!important;}
    .dv{border-top:0!important;padding-top:0!important;}
    .dv p{text-align:left!important;}
    .hide-sm{display:none!important;}
    .feature-media{padding-top:14px!important;}
    .feature-media img{width:100%!important;max-width:320px!important;height:auto!important;}
  }`;

const preheaderHtml = (p: string) =>
  `<div style="display:none;font-size:1px;color:${color.canvas};line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all;">${escapeHtml(p)}${'&#847;&zwnj;&nbsp;'.repeat(60)}</div>`;

/** A rounded section. Blocks carry their own bottom spacing, so sections pad less at the bottom. */
const card = (inner: string, bg: string, extra = '', pad = '40px 44px') =>
  `<tr><td class="card" bgcolor="${bg}" style="background:${bg};border-radius:32px;padding:${pad};${extra}">${inner}</td></tr>`;
const gap = (h = 12) => `<tr><td height="${h}" style="height:${h}px;font-size:0;line-height:0;">&nbsp;</td></tr>`;

const heroHtml = (h: Hero, ctx: LayoutContext): string => {
  const tn = tones[h.tone];
  const white = h.surface === 'white';
  const bg = white ? '#FFFFFF' : tn.tint;
  const center = h.align === 'center';
  const ta = center ? 'text-align:center;' : '';
  const logo = `<a href="${escapeHtml(ctx.appUrl)}" target="_blank" rel="noopener" style="text-decoration:none;"><img src="${escapeHtml(ctx.asset('logo.png'))}" width="118" height="30" alt="Insuraa" style="display:${center ? 'inline-block' : 'block'};width:118px;height:auto;border:0;font-family:${font.sans};font-size:20px;font-weight:700;color:${color.navy};"></a>`;
  const badge = h.badge
    ? `<span style="display:inline-block;padding:6px 12px;border-radius:999px;background:${white ? tn.tint : '#FFFFFF'};font-family:${font.sans};font-size:12px;line-height:16px;font-weight:600;color:${tn.text};">${escapeHtml(h.badge)}</span>`
    : '';
  const top = center
    ? `<table ${T} width="100%"><tr><td align="center" style="padding:0 0 ${h.badge ? 12 : 28}px 0;">${logo}</td></tr>${h.badge ? `<tr><td align="center" style="padding:0 0 28px 0;">${badge}</td></tr>` : ''}</table>`
    : `<table ${T} width="100%"><tr><td valign="middle" style="padding:0 0 32px 0;">${logo}</td>${h.badge ? `<td valign="middle" align="right" style="padding:0 0 32px 0;">${badge}</td>` : ''}</tr></table>`;

  const parts: string[] = [];
  if (h.icon) parts.push(`<tr><td ${center ? 'align="center"' : ''} style="padding:0 0 20px 0;">${center ? `<table ${T} align="center" style="margin:0 auto;"><tr><td>${iconTile(ctx, h.icon, h.tone, 56)}</td></tr></table>` : iconTile(ctx, h.icon, h.tone, 56)}</td></tr>`);
  if (h.status) {
    const st = tones[h.status.tone];
    parts.push(`<tr><td ${center ? 'align="center"' : ''} style="padding:0 0 16px 0;"><span style="display:inline-block;padding:6px 12px 6px 10px;border-radius:999px;background:${white ? st.tint : '#FFFFFF'};font-family:${font.sans};font-size:13px;line-height:16px;font-weight:600;color:${st.text};"><span style="color:${st.accent};">&#9679;</span>&nbsp; ${escapeHtml(h.status.label)}</span></td></tr>`);
  }
  if (h.eyebrow) parts.push(`<tr><td style="padding:0 0 12px 0;"><p style="${t(12, 16, tn.text, `font-weight:700;letter-spacing:1.4px;text-transform:uppercase;${ta}`)}">${escapeHtml(h.eyebrow)}</p></td></tr>`);
  parts.push(`<tr><td style="padding:0 0 16px 0;"><h1 class="h1" style="margin:0;font-family:${font.sans};font-size:34px;line-height:42px;font-weight:700;letter-spacing:-0.6px;color:${color.ink};${ta}">${escapeHtml(h.title)}</h1></td></tr>`);
  for (const p of h.intro ?? []) parts.push(`<tr><td style="padding:0 0 14px 0;"><p style="${t(17, 27, color.body, ta)}">${escapeHtml(p)}</p></td></tr>`);
  if (h.blocks?.length) parts.push(`<tr><td style="padding:10px 0 0 0;"><table ${T} width="100%">${h.blocks.map((b) => blockHtml(b, ctx)).join('')}</table></td></tr>`);
  if (h.cta) {
    const btn = buttonHtml(h.cta.label, h.cta.url, center ? 'center' : 'left');
    if (btn) parts.push(`<tr><td style="padding:14px 0 0 0;">${btn}</td></tr>`);
  }
  if (h.note) parts.push(`<tr><td style="padding:16px 0 0 0;"><p style="${t(13, 20, color.muted, ta)}">${escapeHtml(h.note)}</p></td></tr>`);
  const text = `<table ${T} width="100%">${parts.join('')}</table>`;

  const body = h.visual
    ? `<table ${T} width="100%"><tr>
<td class="col" width="56%" valign="middle" style="width:56%;padding-right:12px;">${text}</td>
<td class="col visual" width="44%" valign="middle" align="center" style="width:44%;"><img src="${escapeHtml(ctx.asset(visualFile(h.visual.name)))}" width="240" height="240" alt="${escapeHtml(h.visual.alt)}" style="display:block;width:240px;max-width:100%;height:auto;border:0;"></td>
</tr></table>`
    : text;
  return card(top + body, bg, white ? `border:1px solid ${color.border};` : '');
};

const featureHtml = (f: Feature, ctx: LayoutContext): string => {
  const tn = tones[f.tone];
  const text = `<table ${T} width="100%" bgcolor="${tn.tint}" style="background:${tn.tint};border-radius:24px;"><tr><td valign="top" style="padding:24px 22px 22px 22px;">${f.text
    .map((p, i) => `<p style="${t(15, 23, color.body, i ? 'margin-top:12px;' : '')}">${escapeHtml(p)}</p>`)
    .join('')}${f.cta ? `<div style="height:18px;line-height:18px;font-size:0;">&nbsp;</div>${buttonHtml(f.cta.label, f.cta.url)}` : ''}</td></tr></table>`;
  const media = `<img src="${escapeHtml(ctx.asset(demoFile(f.media)))}" width="268" height="268" alt="${escapeHtml(f.alt)}" style="display:block;width:268px;max-width:100%;height:auto;border:0;border-radius:24px;">`;
  const textTd = `<td class="col" width="268" valign="top" style="width:268px;">${text}</td>`;
  const mediaTd = `<td class="col feature-media" width="268" valign="top" align="center" style="width:268px;">${media}</td>`;
  const gutter = `<td class="hide-sm" width="16" style="width:16px;font-size:0;line-height:0;">&nbsp;</td>`;
  return `<tr><td style="padding:4px 0 24px 0;"><table ${T} width="100%"><tr>${f.mediaFirst ? mediaTd + gutter + textTd : textTd + gutter + mediaTd}</tr></table></td></tr>`;
};

const sectionHtml = (s: Section, ctx: LayoutContext): string => {
  if (s.feature) s = { ...s, align: 'center' };
  const tn = s.tone ? tones[s.tone] : null;
  const center = s.align === 'center';
  const ta = center ? 'text-align:center;' : '';
  const head: string[] = [];
  if (s.kicker) {
    const [num, ...rest] = s.kicker.split(' / ');
    const textK = rest.length ? `${num} / ${rest.join(' / ')}` : num;
    head.push(`<tr><td ${center ? 'align="center"' : ''} style="padding:0 0 12px 0;"><span style="display:inline-block;padding-bottom:4px;border-bottom:2px solid ${tn ? tn.accent : color.green};font-family:${font.sans};font-size:13px;line-height:18px;font-weight:600;color:${color.ink};">${escapeHtml(textK)}</span></td></tr>`);
  }
  if (s.title) head.push(`<tr><td style="padding:0 0 20px 0;"><h2 class="h2" style="margin:0;font-family:${font.sans};font-size:24px;line-height:32px;font-weight:700;letter-spacing:-0.3px;color:${color.ink};${ta}">${escapeHtml(s.title)}</h2></td></tr>`);
  const feature = s.feature ? featureHtml(s.feature, ctx) : '';
  return card(`<table ${T} width="100%">${head.join('')}${feature}${s.blocks.map((b) => blockHtml(b, ctx)).join('')}</table>`, tn ? tn.tint : '#FFFFFF', tn ? '' : `border:1px solid ${color.border};`, '36px 44px 16px 44px');
};

export const renderLayout = (content: EmailContent, ctx: LayoutContext): { html: string; text: string } => {
  const lang = content.language ?? 'en';
  const chrome = CHROME[lang];
  const reason = content.reason ?? chrome.reason[content.audience];
  const automated = ctx.replyable ? chrome.replyable : chrome.automated;
  const appUrl = escapeHtml(ctx.appUrl);

  const footer = `<tr><td align="center" style="padding:28px 28px 8px 28px;">
<p style="${t(12, 19, color.muted, 'text-align:center;')}">${escapeHtml(reason)} ${escapeHtml(automated)}</p>
${ctx.supportContact ? `<p style="${t(12, 19, color.muted, 'text-align:center;margin-top:6px;')}">${escapeHtml(chrome.help(ctx.supportContact))}</p>` : ''}
<p style="${t(12, 19, color.faint, 'text-align:center;margin-top:16px;')}"><a href="${appUrl}" target="_blank" rel="noopener" style="color:${color.navy};font-weight:600;text-decoration:none;">${escapeHtml(chrome.open)}</a> &nbsp;&middot;&nbsp; ${escapeHtml(chrome.tagline)}</p>
<p style="${t(11, 18, color.faint, 'text-align:center;margin-top:6px;')}">${escapeHtml(chrome.rights(ctx.year))}</p>
</td></tr>`;

  const html = `<!DOCTYPE html>
<html lang="${lang}" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no,address=no,email=no,date=no,url=no">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${escapeHtml(content.subject)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>${STYLE}</style>
</head>
<body id="body" style="margin:0;padding:0;width:100%;background:${color.canvas};">
${preheaderHtml(content.preheader)}
<table ${T} width="100%" bgcolor="${color.canvas}" style="background:${color.canvas};">
<tr><td align="center" style="padding:24px 10px 32px 10px;">
<!--[if mso]><table ${T} width="640"><tr><td><![endif]-->
<table ${T} class="wrap" width="640" style="width:640px;max-width:640px;">
${heroHtml(content.hero, ctx)}
${content.sections.map((s) => gap() + sectionHtml(s, ctx)).join('\n')}
${footer}
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;

  const h = content.hero;
  const lines: string[] = [];
  if (h.status) lines.push(`[${h.status.label}]`);
  if (h.eyebrow) lines.push(h.eyebrow.toUpperCase());
  lines.push(h.title, ...(h.intro ?? []), ...(h.blocks ?? []).map(blockText).filter(Boolean));
  if (h.cta) lines.push(blockText({ type: 'button', label: h.cta.label, url: h.cta.url }));
  if (h.note) lines.push(h.note);
  for (const s of content.sections) {
    lines.push('————————————————');
    if (s.kicker) lines.push(s.kicker.toUpperCase());
    if (s.title) lines.push(s.title);
    if (s.feature) {
      lines.push(...s.feature.text);
      if (s.feature.cta) lines.push(blockText({ type: 'button', label: s.feature.cta.label, url: s.feature.cta.url }));
    }
    lines.push(...s.blocks.map(blockText).filter(Boolean));
  }
  const foot = ['—', `${reason} ${automated}`, ctx.supportContact ? chrome.help(ctx.supportContact) : '', `Insuraa · ${chrome.tagline}`].filter(Boolean);
  return { html, text: `${lines.filter(Boolean).join('\n\n')}\n\n${foot.join('\n')}\n` };
};
