/**
 * Content blocks of an Insuraa email (v2). A template is a hero plus sections; every section is a
 * list of these blocks. Each block renders to email-safe HTML (nested tables, inline styles, no
 * JavaScript, no flex/grid, no positioning; a few classes only for the mobile media query) AND to
 * plain text, so both versions always say the same thing.
 *
 * Safety: every value is escaped here (escapeHtml); templates never build HTML. Links must be
 * absolute http(s) URLs (safeUrl); anything else is dropped, never rendered.
 */
import { color, font, IconName, indexTones, Tone, tones } from './tokens.js';

export type Block =
  | { type: 'paragraph'; text: string; muted?: boolean; align?: 'left' | 'center' }
  | { type: 'button'; label: string; url: string; align?: 'left' | 'center' }
  | { type: 'otp'; code: string; caption: string }
  | { type: 'code'; label: string; value: string }
  | { type: 'details'; rows: Array<[label: string, value: string]> }
  | { type: 'facts'; items: Array<{ label: string; value: string }> }
  | { type: 'pass'; name: string; subtitle: string; facts: Array<{ label: string; value: string }> }
  | { type: 'notice'; tone: Tone; title?: string; text: string; icon?: IconName }
  | { type: 'steps'; items: Array<{ title: string; text: string; icon?: IconName }> }
  | { type: 'stat'; value: string; label: string; tone: Tone }
  | { type: 'timeline'; items: Array<{ label: string; value: string; state: 'done' | 'current' | 'next' }> }
  | { type: 'linkFallback'; label: string; url: string }
  | { type: 'index'; items: string[] }
  | { type: 'divider' };

export interface BlockContext {
  /** URL (hosted or cid:) of a file in public/email-assets. */
  asset(file: string): string;
}

export const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

/** The URL when it is an absolute http(s) URL without whitespace; otherwise null. */
export const safeUrl = (value: string): string | null => {
  if (typeof value !== 'string' || /\s/.test(value)) return null;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.toString() : null;
  } catch {
    return null;
  }
};

/** Inline style for a text element. */
export const t = (size: number, line: number, col: string, extra = '') => `margin:0;font-family:${font.sans};font-size:${size}px;line-height:${line}px;color:${col};${extra}`;
const label = (col: string = color.muted) => t(11, 16, col, 'font-weight:600;letter-spacing:1.2px;text-transform:uppercase;');
const T = 'role="presentation" cellpadding="0" cellspacing="0" border="0"';

/** A tinted square with a line icon (used by hero, steps and notices). */
export const iconTile = (ctx: BlockContext, icon: IconName, tone: Tone, size = 48) =>
  `<table ${T} width="${size}" style="width:${size}px;"><tr><td width="${size}" height="${size}" align="center" valign="middle" bgcolor="${tones[tone].tile}" style="width:${size}px;height:${size}px;border-radius:${Math.round(size * 0.3)}px;background:${tones[tone].tile};"><img src="${escapeHtml(ctx.asset(`icon-${icon}.png`))}" width="${Math.round(size * 0.58)}" height="${Math.round(size * 0.58)}" alt="" style="display:block;border:0;"></td></tr></table>`;

/** The pill button. */
export const buttonHtml = (labelText: string, url: string, align: 'left' | 'center' = 'left') => {
  const href = safeUrl(url);
  if (!href) return '';
  const h = escapeHtml(href);
  return `<table ${T} class="btn" align="${align}" style="${align === 'center' ? 'margin:0 auto;' : ''}"><tr>
<td align="center" bgcolor="${color.navy}" style="border-radius:999px;background:${color.navy};mso-padding-alt:15px 30px;">
<a href="${h}" target="_blank" rel="noopener" style="display:inline-block;padding:15px 30px;font-family:${font.sans};font-size:15px;line-height:20px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:999px;">${escapeHtml(labelText)}&nbsp;&nbsp;&rarr;</a>
</td></tr></table>`;
};

const row = (inner: string, pad = '0 0 20px 0') => `<tr><td style="padding:${pad};">${inner}</td></tr>`;

const initials = (name: string) =>
  name
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
    .split(/\s+/)
    .slice(0, 2)
    .map((w) => w[0]?.toUpperCase() ?? '')
    .join('') || 'I';

const factsHtml = (items: Array<{ label: string; value: string }>, divided = true) => {
  const shown = items.filter((i) => i.value !== '');
  const w = Math.floor(100 / Math.max(1, shown.length));
  return `<table ${T} width="100%"><tr>${shown
    .map(
      (i, n) =>
        `<td class="col fact" width="${w}%" valign="top" style="width:${w}%;padding:0 ${n < shown.length - 1 ? 16 : 0}px 0 ${n && divided ? 16 : 0}px;${n && divided ? `border-left:1px solid ${color.border};` : ''}"><p style="${label()}">${escapeHtml(i.label)}</p><p style="${t(15, 22, color.ink, 'font-weight:600;margin-top:4px;')}">${escapeHtml(i.value)}</p></td>`
    )
    .join('')}</tr></table>`;
};

export const blockHtml = (b: Block, ctx: BlockContext): string => {
  switch (b.type) {
    case 'paragraph':
      return row(`<p style="${t(b.muted ? 13 : 15, b.muted ? 20 : 24, b.muted ? color.muted : color.body, b.align === 'center' ? 'text-align:center;' : '')}">${escapeHtml(b.text)}</p>`, '0 0 16px 0');
    case 'button': {
      const html = buttonHtml(b.label, b.url, b.align);
      return html ? row(html, '8px 0 24px 0') : '';
    }
    case 'otp': {
      const digits = [...b.code.replace(/\s/g, '')];
      const cells = digits
        .map((d) => `<td class="otp-cell" width="52" height="64" align="center" valign="middle" bgcolor="#FFFFFF" style="width:52px;height:64px;border:1px solid ${color.navySoft};border-radius:14px;background:#FFFFFF;font-family:${font.mono};font-size:32px;line-height:40px;font-weight:700;color:${color.navyDark};">${escapeHtml(d)}</td>`)
        .join('<td width="8" style="width:8px;font-size:0;line-height:0;">&nbsp;</td>');
      return row(
        `<table ${T} width="100%" bgcolor="${tones.brand.tint}" style="background:${tones.brand.tint};border-radius:20px;"><tr><td align="center" style="padding:28px 12px 22px 12px;">
<table ${T} align="center" style="margin:0 auto;"><tr>${cells}</tr></table>
<p style="${t(13, 20, color.muted, 'margin-top:14px;text-align:center;')}">${escapeHtml(b.caption)}</p>
</td></tr></table>`,
        '4px 0 24px 0'
      );
    }
    case 'code':
      return row(
        `<table ${T} width="100%" style="border:1px dashed ${color.dotted};border-radius:16px;"><tr><td style="padding:16px 20px;"><p style="${label()}">${escapeHtml(b.label)}</p><p style="margin:6px 0 0 0;font-family:${font.mono};font-size:24px;line-height:30px;font-weight:700;letter-spacing:4px;color:${color.ink};">${escapeHtml(b.value)}</p></td></tr></table>`
      );
    case 'details': {
      const rows = b.rows.filter(([, v]) => v !== '');
      if (!rows.length) return '';
      return row(
        `<table ${T} width="100%">${rows
          .map(
            ([l, v], i) =>
              `<tr><td class="dl" valign="top" style="padding:12px 0;${i ? `border-top:1px dashed ${color.dotted};` : ''}width:44%;"><p style="${t(14, 20, color.muted)}">${escapeHtml(l)}</p></td><td class="dv" valign="top" align="right" style="padding:12px 0;${i ? `border-top:1px dashed ${color.dotted};` : ''}"><p style="${t(14, 20, color.ink, 'font-weight:600;text-align:right;')}">${escapeHtml(v)}</p></td></tr>`
          )
          .join('')}</table>`,
        '0 0 20px 0'
      );
    }
    case 'facts':
      return row(factsHtml(b.items), '4px 0 24px 0');
    case 'pass':
      return row(
        `<table ${T} width="100%" style="border:1px solid ${color.border};border-radius:20px;"><tr><td style="padding:22px 24px;">
<table ${T} width="100%"><tr>
<td width="60" valign="middle" style="width:60px;"><table ${T}><tr><td width="56" height="56" align="center" valign="middle" bgcolor="${color.navy}" style="width:56px;height:56px;border-radius:16px;background:${color.navy};font-family:${font.sans};font-size:20px;line-height:24px;font-weight:700;color:#FFFFFF;letter-spacing:0.5px;">${escapeHtml(initials(b.name))}</td></tr></table></td>
<td valign="middle" style="padding-left:14px;"><p style="${t(17, 24, color.ink, 'font-weight:700;')}">${escapeHtml(b.name)}</p><p style="${t(13, 20, color.muted, 'margin-top:2px;')}">${escapeHtml(b.subtitle)}</p></td>
</tr></table>
${b.facts.some((f) => f.value !== '') ? `<div style="height:1px;line-height:1px;font-size:0;border-top:1px dashed ${color.dotted};margin:20px 0 18px 0;">&nbsp;</div>${factsHtml(b.facts)}` : ''}
</td></tr></table>`,
        '0 0 24px 0'
      );
    case 'notice': {
      const tn = tones[b.tone];
      return row(
        `<table ${T} width="100%" bgcolor="${tn.tint}" style="background:${tn.tint};border-radius:18px;"><tr>
${b.icon ? `<td width="56" valign="top" style="width:56px;padding:18px 0 18px 18px;">${iconTile(ctx, b.icon, b.tone, 40)}</td>` : ''}
<td valign="top" style="padding:18px 20px 18px ${b.icon ? 14 : 20}px;">${b.title ? `<p style="${t(14, 20, tn.text, 'font-weight:700;')}">${escapeHtml(b.title)}</p>` : ''}<p style="${t(14, 21, color.body, b.title ? 'margin-top:4px;' : '')}">${escapeHtml(b.text)}</p></td>
</tr></table>`
      );
    }
    case 'steps':
      return row(
        `<table ${T} width="100%">${b.items
          .map(
            (s, i) => `<tr>
<td width="${s.icon ? 60 : 44}" valign="top" style="width:${s.icon ? 60 : 44}px;padding:16px 0;${i ? `border-top:1px dashed ${color.dotted};` : ''}">${
              s.icon
                ? iconTile(ctx, s.icon, 'brand', 44)
                : `<p style="margin:0;width:30px;font-family:${font.sans};font-size:12px;line-height:26px;font-weight:700;text-align:center;color:${color.navy};background:${tones.brand.tile};border-radius:999px;">${String(i + 1).padStart(2, '0')}</p>`
            }</td>
<td valign="top" style="padding:16px 0 16px 6px;${i ? `border-top:1px dashed ${color.dotted};` : ''}"><p style="${t(12, 16, color.navy, 'font-weight:700;letter-spacing:0.6px;')}">${String(i + 1).padStart(2, '0')}</p><p style="${t(16, 22, color.ink, 'font-weight:700;margin-top:2px;')}">${escapeHtml(s.title)}</p><p style="${t(14, 21, color.muted, 'margin-top:4px;')}">${escapeHtml(s.text)}</p></td>
</tr>`
          )
          .join('')}</table>`,
        '0 0 12px 0'
      );
    case 'stat': {
      const tn = tones[b.tone];
      return row(
        `<p class="stat" style="margin:0;font-family:${font.sans};font-size:64px;line-height:68px;font-weight:700;letter-spacing:-2px;color:${tn.text};">${escapeHtml(b.value)}</p><p style="${t(15, 22, color.body, 'margin-top:4px;font-weight:600;')}">${escapeHtml(b.label)}</p>`,
        '0 0 24px 0'
      );
    }
    case 'timeline':
      return row(
        `<table ${T} width="100%">${b.items
          .map((it, i) => {
            const last = i === b.items.length - 1;
            const dot = it.state === 'done' ? color.green : it.state === 'current' ? color.navy : '#FFFFFF';
            const border = it.state === 'next' ? `2px solid ${color.dotted}` : `2px solid ${dot}`;
            return `<tr>
<td width="28" valign="top" style="width:28px;"><table ${T} width="28"><tr><td align="center" style="padding-top:4px;"><div style="width:14px;height:14px;border-radius:14px;background:${dot};border:${border};font-size:0;line-height:0;">&nbsp;</div></td></tr>${last ? '' : `<tr><td align="center"><div style="width:2px;height:40px;background:${color.border};font-size:0;line-height:0;">&nbsp;</div></td></tr>`}</table></td>
<td valign="top" style="padding:0 0 ${last ? 0 : 12}px 10px;"><p style="${t(15, 22, it.state === 'next' ? color.muted : color.ink, 'font-weight:600;')}">${escapeHtml(it.label)}</p><p style="${t(13, 20, color.muted)}">${escapeHtml(it.value)}</p></td>
</tr>`;
          })
          .join('')}</table>`,
        '4px 0 24px 0'
      );
    case 'linkFallback': {
      const url = safeUrl(b.url);
      if (!url) return '';
      const h = escapeHtml(url);
      return row(`<p style="${t(12, 18, color.muted)}">${escapeHtml(b.label)}</p><p style="${t(12, 18, color.navy, 'word-break:break-all;margin-top:2px;')}"><a href="${h}" target="_blank" rel="noopener" style="color:${color.navy};text-decoration:underline;">${h}</a></p>`, '0 0 4px 0');
    }
    case 'index':
      return row(
        `<table ${T} width="100%">${b.items
          .map((item, i) => {
            const tn = tones[indexTones[i % indexTones.length]];
            return `<tr><td width="40" valign="middle" style="width:40px;padding:9px 0;border-bottom:1px dashed ${color.dotted};"><p style="margin:0;width:30px;font-family:${font.sans};font-size:12px;line-height:22px;font-weight:700;text-align:center;color:${tn.text};background:${tn.tile};border-radius:999px;">${String(i + 1).padStart(2, '0')}</p></td><td valign="middle" style="padding:9px 0 9px 4px;border-bottom:1px dashed ${color.dotted};"><p style="${t(15, 22, color.ink, 'font-weight:600;')}">${escapeHtml(item)}</p></td></tr>`;
          })
          .join('')}</table>`,
        '6px 0 18px 0'
      );
    case 'divider':
      return row(`<div style="height:1px;line-height:1px;font-size:0;border-top:1px dashed ${color.dotted};">&nbsp;</div>`, '4px 0 24px 0');
  }
};

/** Plain-text version of a block ('' when it has nothing to say in text). */
export const blockText = (b: Block): string => {
  switch (b.type) {
    case 'paragraph':
      return b.text;
    case 'button': {
      const url = safeUrl(b.url);
      return url ? `${b.label}:\n${url}` : '';
    }
    case 'otp':
      return `${b.code}\n(${b.caption})`;
    case 'code':
      return `${b.label}: ${b.value}`;
    case 'details':
      return b.rows
        .filter(([, v]) => v !== '')
        .map(([l, v]) => `${l}: ${v}`)
        .join('\n');
    case 'facts':
      return b.items
        .filter((i) => i.value !== '')
        .map((i) => `${i.label}: ${i.value}`)
        .join('\n');
    case 'pass':
      return [b.name, b.subtitle, ...b.facts.filter((i) => i.value !== '').map((i) => `${i.label}: ${i.value}`)].join('\n');
    case 'notice':
      return b.title ? `${b.title}\n${b.text}` : b.text;
    case 'steps':
      return b.items.map((s, i) => `${i + 1}. ${s.title}\n   ${s.text}`).join('\n');
    case 'stat':
      return `${b.value} — ${b.label}`;
    case 'timeline':
      return b.items.map((i) => `${i.state === 'done' ? '✓' : i.state === 'current' ? '●' : '○'} ${i.label}: ${i.value}`).join('\n');
    case 'linkFallback':
      return ''; // the button already printed the link
    case 'index':
      return b.items.map((item, i) => `${String(i + 1).padStart(2, '0')}  ${item}`).join('\n');
    case 'divider':
      return '----';
  }
};
