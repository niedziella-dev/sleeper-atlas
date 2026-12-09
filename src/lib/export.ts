// Export of a trip plan: print sheet (print/PDF), plain text (e-mail, clipboard) and a calendar file (.ics).
// app.ts turns a planned trip into the neutral ExportPlan below; everything here only formats it.
import qrcode from 'qrcode-generator';

export type ExportLink = { label: string; url: string };
export type ExportTrain = {
  kind: 'night' | 'day';
  train: string; // train name and number as in the timetable data, e.g. "NJ 491"; day trains: "Day train ICE 1234"
  operators: string[];
  fromCity: string; toCity: string;
  fromStation: string; toStation: string;
  depIso: string; depTime: string; // local date and time at the departure station
  arrIso: string; arrTime: string; // local date and time at the arrival station
  depLabel: string; arrLabel: string; // formatted dates, e.g. "Sat 10 Apr"
  fromTz: string; toTz: string; // IANA time zones of the two stations
  approx: boolean; // times estimated from the frequency, not exact
  duration: string;
  status: string; // e.g. "Runs", "Guess: old timetable repeated"
  guess: boolean;
  classes: string[];
  notes: string[]; // station notes, run days, track works, guesses
  links: ExportLink[]; // booking (night trains) or the operator's journey planner (day trains)
};
export type ExportLeg = {
  title: string; // "København → Wien"
  kind: string; // "Night train", "Day + night · Hamburg", ...
  trains: ExportTrain[];
  gap: string[]; // between the two trains of a connection: change time, change of station
  missing?: string; // no train found for this leg
};
export type ExportStop = { city: string; when: string; stay: string };
export type ExportPlan = {
  title: string;
  dates: string;
  summary: string;
  url: string;
  stops: ExportStop[];
  legs: ExportLeg[];
  caveats: string[];
  booking: { operator: string; url: string; trains: string[] }[];
};
type T = (key: string, vars?: Record<string, string | number>) => string;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// ---------- QR codes ----------
export function qrSvg(text: string, label: string) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 2, margin: 2, scalable: true }).replace('<svg ', `<svg role="img" aria-label="${esc(label)}" `);
}

// ---------- plain text (e-mail body, clipboard) ----------
export function trainText(x: ExportTrain, t: T, full = true) {
  const ca = x.approx ? `${t('conn.approx')} ` : '';
  const lines = [
    `${x.train}${x.operators.length ? ` (${x.operators.join(' · ')})` : ''}${x.guess ? ` [${t('guess.short').toUpperCase()}]` : ''}`,
    `${x.depLabel} ${ca}${x.depTime} ${x.fromStation} → ${x.arrLabel} ${ca}${x.arrTime} ${x.toStation} (${x.duration})`,
  ];
  if (full) {
    if (x.classes.length) lines.push(`${t('route.classes')}: ${x.classes.join(', ')}`);
    for (const n of x.notes) lines.push(`! ${n}`);
    for (const l of x.links) lines.push(`${l.label}: ${l.url}`);
  }
  return lines;
}
export function legText(leg: ExportLeg, t: T, full = true) {
  const out: string[] = [];
  if (leg.missing) return [leg.missing];
  leg.trains.forEach((x, i) => {
    if (i > 0) for (const g of leg.gap) out.push(`-- ${g}`);
    out.push(...trainText(x, t, full));
  });
  return out;
}
export function planText(p: ExportPlan, t: T, level: 0 | 1 | 2 = 0) {
  // level 0: everything; 1: trains and one booking list, without notes and caveats; 2: only the trains and the link
  const out = [p.title, p.dates];
  if (p.summary && level < 2) out.push(p.summary);
  out.push('');
  p.legs.forEach((leg, i) => {
    out.push(`${i + 1}. ${leg.title}${leg.kind ? ` · ${leg.kind}` : ''}`);
    out.push(...legText(leg, t, level === 0).map((l) => `   ${l}`));
    out.push('');
  });
  if (level === 0 && p.caveats.length) {
    out.push(`${t('trip.caveats')}:`);
    for (const c of p.caveats) out.push(`- ${c}`);
    out.push('');
  }
  if (level === 1 && p.booking.length) {
    out.push(`${t('export.bookTitle')}:`);
    for (const b of p.booking) out.push(`- ${b.operator}: ${b.url}`);
    out.push('');
  }
  out.push(`${t('export.linkLine')}: ${p.url}`);
  return out.join('\n');
}

// Many mail programs cut mailto links somewhere above 2,000 characters (Outlook on Windows), so the
// body gets shorter until the link fits; the full plan is always behind the link in the body.
const MAILTO_MAX = 1900;
export function mailtoHref(p: ExportPlan, t: T) {
  const make = (body: string) =>
    `mailto:?subject=${encodeURIComponent(p.title)}&body=${encodeURIComponent(body.replace(/\n/g, '\r\n'))}`;
  for (const level of [0, 1, 2] as const) {
    const href = make(planText(p, t, level));
    if (href.length <= MAILTO_MAX) return href;
  }
  return make(`${p.title}\n${p.dates}\n\n${t('export.linkLine')}: ${p.url}`);
}

// ---------- calendar (.ics, RFC 5545) ----------
// Offset of a time zone at a UTC instant, in ms (positive east of Greenwich)
function tzOffset(tz: string, utcMs: number) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const v = (type: string) => +parts.find((x) => x.type === type)!.value;
  return Date.UTC(v('year'), v('month') - 1, v('day'), v('hour'), v('minute'), v('second')) - utcMs;
}
// Local wall-clock time in a time zone -> UTC ms (daylight saving time included)
export function zonedToUtc(iso: string, hhmm: string, tz: string) {
  const [y, m, d] = iso.split('-').map(Number);
  const local = Date.UTC(y, m - 1, d, +hhmm.slice(0, 2), +hhmm.slice(3, 5));
  let utc = local - tzOffset(tz, local);
  utc = local - tzOffset(tz, utc);
  return utc;
}
const icsDate = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
const icsText = (s: string) => s.replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
// Lines longer than 75 octets are folded (RFC 5545 3.1), without splitting a UTF-8 character
function fold(line: string) {
  const enc = new TextEncoder();
  const out: string[] = [];
  let cur = '', size = 0;
  for (const ch of line) {
    const n = enc.encode(ch).length;
    if (size + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = '';
      size = 0;
    }
    cur += ch;
    size += n;
  }
  out.push(cur);
  return out.join('\r\n ');
}
async function uid(s: string) {
  const buf = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].slice(0, 12).map((b) => b.toString(16).padStart(2, '0')).join('') + '@sleeper-atlas';
}
export async function buildIcs(p: ExportPlan, t: T, now = new Date()) {
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Sleeper Atlas//Trip plan//EN', 'CALSCALE:GREGORIAN', 'METHOD:PUBLISH', `X-WR-CALNAME:${icsText(p.title)}`];
  for (const leg of p.legs)
    for (const x of leg.trains) {
      const start = zonedToUtc(x.depIso, x.depTime, x.fromTz);
      let end = zonedToUtc(x.arrIso, x.arrTime, x.toTz);
      if (end <= start) end = start + 30 * 60000; // never an event that ends before it starts
      const desc = [...trainText(x, t), '', `${t('export.linkLine')}: ${p.url}`].join('\n');
      const summary = `${x.guess ? `[${t('guess.short')}] ` : ''}${x.approx ? `${t('conn.approx')} ` : ''}${x.train}: ${x.fromCity} → ${x.toCity}`;
      lines.push(
        'BEGIN:VEVENT',
        `UID:${await uid(`${x.train}|${x.depIso}|${x.depTime}|${x.fromStation}`)}`,
        `DTSTAMP:${icsDate(now.getTime())}`,
        `DTSTART:${icsDate(start)}`,
        `DTEND:${icsDate(end)}`,
        `SUMMARY:${icsText(summary)}`,
        `LOCATION:${icsText(x.fromStation)}`,
        `DESCRIPTION:${icsText(desc)}`,
        `URL:${p.url}`,
        'TRANSP:OPAQUE',
        'END:VEVENT'
      );
    }
  lines.push('END:VCALENDAR');
  return lines.map(fold).join('\r\n') + '\r\n';
}

// ---------- print sheet ----------
function trainHtml(x: ExportTrain, t: T) {
  const ca = x.approx ? `${t('conn.approx')} ` : '';
  return `<div class="ps-train${x.guess ? ' ps-guess' : ''}">
    <div class="ps-train-head"><strong>${esc(x.train)}</strong>${x.operators.length ? ` · ${esc(x.operators.join(' · '))}` : ''}${x.guess ? ` <span class="ps-tag">${esc(t('guess.short').toUpperCase())}</span>` : ''}<span class="ps-status">${esc(x.status)}</span></div>
    <table class="ps-times"><tbody>
      <tr><td>${esc(x.depLabel)}</td><td class="ps-t">${esc(ca + x.depTime)}</td><td>${esc(x.fromStation)}</td></tr>
      <tr><td>${esc(x.arrLabel)}</td><td class="ps-t">${esc(ca + x.arrTime)}</td><td>${esc(x.toStation)}</td></tr>
    </tbody></table>
    <div class="ps-meta">${esc(x.duration)}${x.classes.length ? ` · ${esc(x.classes.join(', '))}` : ''}</div>
    ${x.notes.map((n) => `<div class="ps-note">${esc(n)}</div>`).join('')}
    ${x.links.map((l) => `<div class="ps-link">${esc(l.label)}: <span class="ps-url">${esc(l.url)}</span></div>`).join('')}
  </div>`;
}
export function printHtml(p: ExportPlan, t: T) {
  const legs = p.legs
    .map(
      (leg, i) => `<section class="ps-leg">
      <h2><span class="ps-num">${i + 1}</span> ${esc(leg.title)}${leg.kind ? ` <small>${esc(leg.kind)}</small>` : ''}</h2>
      ${leg.missing ? `<div class="ps-note">${esc(leg.missing)}</div>` : leg.trains.map((x, j) => (j > 0 && leg.gap.length ? `<div class="ps-gap">${leg.gap.map(esc).join('<br>')}</div>` : '') + trainHtml(x, t)).join('')}
    </section>`
    )
    .join('');
  const stops = p.stops.map((s, i) => `<tr><td>${i + 1}</td><td><strong>${esc(s.city)}</strong></td><td>${esc(s.when)}</td><td>${esc(s.stay)}</td></tr>`).join('');
  const booking = p.booking
    .map(
      (b) => `<div class="ps-book">
      ${qrSvg(b.url, b.operator)}
      <div><strong>${esc(b.operator)}</strong><br><span class="ps-url">${esc(b.url)}</span><br><span class="ps-meta">${esc(b.trains.join(', '))}</span></div>
    </div>`
    )
    .join('');
  return `<header class="ps-head">
      <div>
        <div class="ps-brand">Sleeper Atlas</div>
        <h1>${esc(p.title)}</h1>
        <div>${esc(p.dates)}</div>
        ${p.summary ? `<div class="ps-meta">${esc(p.summary)}</div>` : ''}
      </div>
      <div class="ps-qr">${qrSvg(p.url, t('export.qrPlan'))}<div>${esc(t('export.qrPlan'))}</div></div>
    </header>
    <table class="ps-stops"><thead><tr><th></th><th>${esc(t('export.city'))}</th><th>${esc(t('export.when'))}</th><th>${esc(t('export.stay'))}</th></tr></thead><tbody>${stops}</tbody></table>
    ${p.caveats.length ? `<section class="ps-caveats"><h3>${esc(t('trip.caveats'))}</h3><ul>${p.caveats.map((c) => `<li>${esc(c)}</li>`).join('')}</ul></section>` : ''}
    ${legs}
    ${booking ? `<section class="ps-booking"><h3>${esc(t('export.bookTitle'))}</h3><p class="ps-meta">${esc(t('route.bookHint'))}</p>${booking}</section>` : ''}
    <footer class="ps-foot">${esc(t('export.printFoot', { date: new Date().toLocaleDateString(document.documentElement.lang || undefined) }))}<br><span class="ps-url">${esc(p.url)}</span></footer>`;
}

// ---------- browser helpers ----------
export function download(name: string, text: string, type: string) {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
export async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    // older browsers, or a page that is not on https
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.append(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  }
}
