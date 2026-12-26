#!/usr/bin/env node
// يصنع فيديو YouTube لدرس واحد من تفسير السعدي في «درجات»:
// صوت الدرس + توقيتاته (marks) + نص التفسير + خط المصحف  →  فيديو 1080p، وفصول، وترجمة SRT، ووصف.
//
// الاستعمال:
//   node build.mjs --lesson sd106b --record sd106b.json --blobs ./blobs --books ./app \
//                  --fonts ./fonts --out ./out [--link https://app.darajaat.de/]
//
// lesson : معرّف الدرس كما في التطبيق: sd<صفحة> أو sd<صفحة>b / c للسورة الثانية والثالثة في الصفحة
// record : سجل audio/<lesson> من قاعدة البيانات: {parts:[{asset, sec, marks}]}
//   marks: [ثانية, سورة, آية]            ← تلاوة آية
//          [ثانية, 0, n, "بداية الفقرة"]  ← فقرة من شرح السعدي (n ترتيبها داخل الجزء)
//   لكل جزء ملف صوتي مستقل، وأزمنة marks تبدأ من صفر في كل جزء.
// blobs  : مجلد ملفات الصوت باسم asset (كما في /data/blobs على الخادم)؛ أو --audio ملف1,ملف2 بترتيب الأجزاء
// books  : مجلد ملفات bundle-sd*.js (أو --book ملف واحد)

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)('playwright');   // يعمل أيضًا مع Playwright المثبّت عامًّا

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => {
  if (v.startsWith('--')) a.push([v.slice(2), all[i + 1]]); return a; }, []));
for (const k of ['lesson', 'record', 'fonts', 'out'])
  if (!args[k]) { console.error('missing --' + k); process.exit(1); }
if (!args.audio && !args.blobs) { console.error('missing --blobs or --audio'); process.exit(1); }
if (!args.book && !args.books) { console.error('missing --books or --book'); process.exit(1); }
const LESSON = args.lesson, PAGE = +LESSON.match(/^sd(\d+)[a-z]?$/)[1];
const OUT = path.resolve(args.out), FONTS = path.resolve(args.fonts);
const LINK = args.link || 'https://app.darajaat.de/';
fs.mkdirSync(path.join(OUT, 'frames'), { recursive: true });

const SURA = ["الفاتحة","البقرة","آل عمران","النساء","المائدة","الأنعام","الأعراف","الأنفال","التوبة","يونس","هود","يوسف","الرعد","إبراهيم","الحجر","النحل","الإسراء","الكهف","مريم","طه","الأنبياء","الحج","المؤمنون","النور","الفرقان","الشعراء","النمل","القصص","العنكبوت","الروم","لقمان","السجدة","الأحزاب","سبأ","فاطر","يس","الصافات","ص","الزمر","غافر","فصلت","الشورى","الزخرف","الدخان","الجاثية","الأحقاف","محمد","الفتح","الحجرات","ق","الذاريات","الطور","النجم","القمر","الرحمن","الواقعة","الحديد","المجادلة","الحشر","الممتحنة","الصف","الجمعة","المنافقون","التغابن","الطلاق","التحريم","الملك","القلم","الحاقة","المعارج","نوح","الجن","المزمل","المدثر","القيامة","الإنسان","المرسلات","النبأ","النازعات","عبس","التكوير","الانفطار","المطففين","الانشقاق","البروج","الطارق","الأعلى","الغاشية","الفجر","البلد","الشمس","الليل","الضحى","الشرح","التين","العلق","القدر","البينة","الزلزلة","العاديات","التكاثر","العصر","الهمزة","الفيل","قريش","الماعون","الكوثر","الكافرون","النصر","المسد","الإخلاص","الفلق","الناس"];
const ar = n => String(n).replace(/\d/g, d => '٠١٢٣٤٥٦٧٨٩'[d]);
const fromAr = s => +String(s).replace(/[٠-٩]/g, d => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// التطبيع نفسه الذي كُتبت به بدايات الفقرات في marks
const norm = s => String(s).replace(/[\u064B-\u065F\u0670\u06D6-\u06ED\u0640]/g, '')
  .replace(/[أإآٱ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه').replace(/[^\u0621-\u064A]/g, '');

// ---------- النص: آيات الصفحة وفقرات التفسير ----------
// كل درس في الملف سطر مستقل: BOOK.<lesson>=[...];
const tag = 'BOOK.' + LESSON + '=';
const bookFile = args.book || fs.readdirSync(args.books).filter(f => /^bundle-sd\d+\.js$/.test(f))
  .map(f => path.join(args.books, f)).find(f => fs.readFileSync(f, 'utf8').includes(tag));
if (!bookFile) throw new Error(tag + ' not found');
const src = fs.readFileSync(bookFile, 'utf8'), at = src.indexOf(tag);
if (at < 0) throw new Error(tag + ' not in ' + bookFile);
const tail = src.slice(at + tag.length), stop = tail.search(/\n(window\.|[A-Z]+\.)/);
const book = JSON.parse((stop < 0 ? tail : tail.slice(0, stop)).trim().replace(/;$/, ''));
const qi = book.findIndex(e => e.q && e.q.mp === PAGE);
if (qi < 0) throw new Error('page ' + PAGE + ' not in ' + bookFile);
const q = book[qi].q;
const texts = [];
for (let i = qi + 1; i < book.length && !book[i].q; i++) texts.push(book[i]);

const ayat = {};      // "sura:ayah" → نص عثماني
let sura = q.s || null;   // رقم السورة إن لم يكن في الصفحة عنوان سورة؛ وإلا 'null' ويُطابق برقم الآية وحده
{ let buf = '', last = 0;
  for (const l of q.lines) {
    if (l.h) { sura = l.h; buf = ''; last = 0; continue; }
    if (!l.t) continue;     // {b:1} سطر البسملة
    buf += ' ' + l.t;
    let m; const re = /^\s*(.*?)\s*۝([٠-٩]+)/s;
    while ((m = buf.match(re))) { last = fromAr(m[2]); ayat[sura + ':' + last] = m[1].trim(); buf = buf.slice(m[0].length); }
  }
  // آية تبدأ في آخر الصفحة وتكمل في التالية: نعرض جزأها الموجود هنا
  if (buf.trim() && last) ayat[sura + ':' + (last + 1)] = buf.trim() + ' …';
}

// الفقرات بالترتيب؛ والمطابقة تتقدّم ولا ترجع، فالفقرة المكررة لا تُخلط
const paras = texts.flatMap(t => t.t.split('\n')).map(s => s.trim()).filter(s => s && !s.startsWith('•'));
const NP = paras.map(norm);
let pIdx = 0;
const findPara = pre => {
  const P = norm(pre || '');
  const tries = P ? [i => NP[i].startsWith(P), i => NP[i].includes(P), i => NP[i].includes(P.slice(0, 12))] : [];
  for (const ok of tries) for (let i = pIdx; i < NP.length; i++) if (ok(i)) { pIdx = i + 1; return paras[i]; }
  for (const ok of tries) for (let i = 0; i < pIdx; i++) if (ok(i)) return paras[i];
  return pIdx < paras.length ? paras[pIdx++] : '';
};

// ---------- الصوت: أجزاء الدرس في ملف واحد، وأزمنة marks مُزاحة بمدة ما قبلها ----------
const rec = JSON.parse(fs.readFileSync(args.record, 'utf8'));
const partFiles = args.audio ? args.audio.split(',') : rec.parts.map(p => path.join(args.blobs, p.asset));
if (partFiles.length !== rec.parts.length) throw new Error('parts: ' + rec.parts.length + ' audio files: ' + partFiles.length);
const probe = f => +execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', f]).toString().trim();
const marks = []; let offset = 0;
rec.parts.forEach((p, k) => {
  const d = probe(partFiles[k]);
  for (const m of (p.marks || []).map(m => Array.isArray(m) ? m : [m.t, m.ayah?.[0] || 0, m.ayah?.[1] || 0]))
    marks.push([m[0] + offset, ...m.slice(1)]);
  offset += d;
});
const dur = offset;
const AUDIO = path.join(OUT, 'audio.m4a');
fs.writeFileSync(path.join(OUT, 'parts.txt'), partFiles.map(f => `file '${path.resolve(f)}'`).join('\n'));
execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(OUT, 'parts.txt'),
  '-vn', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', AUDIO]);
marks.sort((a, b) => a[0] - b[0]);
let cur = null; const segs = [];
marks.forEach((m, i) => {
  const st = m[0], en = i + 1 < marks.length ? marks[i + 1][0] : dur;
  if (m[1] > 0) { cur = [m[1], m[2]]; segs.push({ st, en, kind: 'ayah', s: m[1], a: m[2], text: ayat[m[1] + ':' + m[2]] || ayat['null:' + m[2]] || '' }); }
  else segs.push({ st, en, kind: 'tafsir', s: cur?.[0], a: cur?.[1], text: findPara(m[3]) });
});
const noText = segs.filter(s => s.kind === 'ayah' && !s.text).map(s => s.s + ':' + s.a);
if (noText.length) throw new Error('ayah text missing: ' + noText.join(' '));
const suras = [...new Set(segs.filter(s => s.kind === 'ayah').map(s => s.s))];
const ayRange = s => { const a = segs.filter(x => x.kind === 'ayah' && x.s === s).map(x => x.a); return [Math.min(...a), Math.max(...a)]; };

// ---------- الإطارات ----------
// شعار اختياري: --logo ملف.png --logo-pos tr (أعلى يمين) | br (أسفل يمين)
const LOGO = args.logo ? path.resolve(args.logo) : '';
const LOGO_POS = args['logo-pos'] === 'br' ? 'br' : 'tr';
const fontUrl = f => 'file://' + path.join(FONTS, f);
const html = `<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><style>
@font-face{font-family:Amiri;src:url(${fontUrl('f0.woff2')})}
@font-face{font-family:Amiri;font-weight:700;src:url(${fontUrl('f3.woff2')})}
@font-face{font-family:Hafs;src:url(${fontUrl('uthmanic-hafs.ttf')})}
*{box-sizing:border-box;margin:0}
html,body{width:1920px;height:1080px;overflow:hidden}
body{background:radial-gradient(1200px 700px at 50% 45%,#fffdf6,#f4ecd8);color:#2a2418;font-family:Amiri,serif;position:relative}
.frame{position:absolute;inset:34px;border:2px solid #d8c48f;border-radius:28px}
.frame:after{content:"";position:absolute;inset:10px;border:1px solid #e6d7ae;border-radius:20px}
header{position:absolute;top:70px;right:110px;left:110px;display:flex;justify-content:space-between;align-items:center;font-size:34px;color:#7a5a1c}
header b{color:#0B6E5F;font-weight:700}
.brand{display:flex;align-items:center;gap:14px;color:#0B6E5F;font-weight:700;font-size:36px}
.brand i{width:46px;height:46px;border-radius:13px;background:#0B6E5F;display:grid;place-items:center;color:#fffbf1;font-style:normal;font-size:30px}
.logo{position:absolute;height:96px;width:auto}
.logo.tr{top:58px;right:90px}.logo.br{bottom:52px;right:90px}
body.tr header{right:200px}body.br footer{right:200px}
main{position:absolute;top:170px;bottom:120px;right:150px;left:150px;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center}
.ay{font-family:Hafs;font-size:86px;line-height:1.9;color:#1d1a12}
.ay .n{color:#0B6E5F}
.tag{font-size:32px;color:#9a6e14;margin-bottom:26px;letter-spacing:0}
.ctx{font-family:Hafs;font-size:40px;color:#6a5a3a;margin-bottom:30px;max-width:1500px;line-height:1.8}
.tx{font-size:var(--fs,50px);line-height:1.95;text-align:justify;text-align-last:center;max-width:1560px}
.tx q{quotes:none;color:#0B6E5F;font-weight:700}
footer{position:absolute;bottom:62px;right:110px;left:110px;display:flex;justify-content:space-between;font-size:28px;color:#9a8a66}
</style></head><body class="${LOGO ? LOGO_POS : ''}"><div class="frame"></div>
${LOGO ? `<img class="logo ${LOGO_POS}" src="file://${LOGO}">` : ''}
<header><div id="h1"></div>${LOGO ? '' : '<div class="brand"><i>د</i>درجات</div>'}</header>
<main id="m"></main>
<footer><span id="f1"></span><span>darajaat.de</span></footer></body></html>`;
const tpl = path.join(OUT, 'frame.html'); fs.writeFileSync(tpl, html);

const quoteMark = s => esc(s).replace(/﴿([^﴾]*)﴾/g, '<q>﴿$1﴾</q>');
const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1920, height: 1080 }, deviceScaleFactor: 1 });
await page.goto('file://' + tpl);
await page.evaluate(() => document.fonts.ready);
// الفقرة الطويلة تُقسم على عدة شاشات بخط لا يقل عن MIN_FS بدل تصغيره؛ وتُوزّع مدتها بنسبة طول كل جزء
const MIN_FS = +(process.env.MIN_FS || 42);
{
  const fits = async (txt, a) => page.evaluate(([b, fs]) => {
    const m = document.getElementById('m'); m.innerHTML = b;
    m.querySelector('.tx').style.setProperty('--fs', fs + 'px');
    return m.scrollHeight <= m.clientHeight + 2;
  }, [`${a ? '<div class="tag">x</div>' : ''}<div class="tx">${quoteMark(txt)}</div>`, MIN_FS]);
  const out = [];
  for (const g of segs) {
    if (g.kind !== 'tafsir' || !g.text || await fits(g.text, g.a)) { out.push(g); continue; }
    const w = g.text.split(/\s+/);
    // مواضع القطع المفضّلة: بعد علامة ترقيم، وخارج ﴿﴾
    const ok = []; let q = 0;
    w.forEach((x, i) => { q += (x.match(/﴿/g) || []).length - (x.match(/﴾/g) || []).length; ok[i] = q <= 0 && /[.،؛:!؟]$/.test(x); });
    const parts = []; let i0 = 0;
    while (i0 < w.length) {
      let lo = i0 + 1, hi = w.length;           // أكبر عدد كلمات يتسع
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (await fits(w.slice(i0, mid).join(' '), g.a)) lo = mid; else hi = mid - 1; }
      let end = lo;
      if (end < w.length) { for (let k = end - 1; k >= i0 + Math.ceil((end - i0) * 0.5); k--) if (ok[k]) { end = k + 1; break; } }
      parts.push(w.slice(i0, end).join(' ')); i0 = end;
    }
    const tot = parts.reduce((n, x) => n + x.length, 0); let t = g.st;
    parts.forEach((x, k) => { const d = (g.en - g.st) * x.length / tot;
      out.push({ ...g, st: t, en: k === parts.length - 1 ? g.en : t + d, text: x, part: [k + 1, parts.length] }); t += d; });
  }
  segs.splice(0, segs.length, ...out);
}
const shots = [];
for (let i = 0; i < segs.length; i++) {
  const g = segs[i];
  const sname = g.s ? 'سورة ' + SURA[g.s - 1] : '';
  const head = `تفسير السعدي · <b>${esc(sname)}</b>${g.a ? ' · الآية ' + ar(g.a) : ''}`;
  let body;
  if (g.kind === 'ayah') body = `<div class="tag">تلاوة</div><div class="ay">${esc(g.text)} <span class="n">۝${ar(g.a)}</span></div>`;
  else body = `${g.a ? `<div class="tag">تفسير الآية ${ar(g.a)}${g.part ? ` · ${ar(g.part[0])} من ${ar(g.part[1])}` : ''}</div>` : ''}<div class="tx">${quoteMark(g.text)}</div>`;
  await page.evaluate(([h, b, f]) => {
    document.getElementById('h1').innerHTML = h; document.getElementById('m').innerHTML = b;
    document.getElementById('f1').textContent = f;
    // تصغير الخط حتى يتسع النص في الإطار
    const m = document.getElementById('m'), t = m.querySelector('.tx,.ay');
    let fs = t.classList.contains('ay') ? 86 : 50; t.style.setProperty('--fs', fs + 'px'); if (t.classList.contains('ay')) t.style.fontSize = fs + 'px';
    while (m.scrollHeight > m.clientHeight + 2 && fs > 26) { fs -= 2; if (t.classList.contains('ay')) t.style.fontSize = fs + 'px'; else t.style.setProperty('--fs', fs + 'px'); }
  }, [head, body, 'صفحة ' + ar(PAGE) + ' من المصحف']);
  const f = path.join(OUT, 'frames', String(i).padStart(4, '0') + '.png');
  await page.screenshot({ path: f });
  shots.push(f);
}
await browser.close();
if (process.env.FRAMES_ONLY) process.exit(0);

// ---------- الفيديو ----------
// صور ثابتة: 10 إطارات/ث تكفي لشريط التقدّم، والترميز أسرع ~2.4×
const FPS = +(process.env.FPS || 10);
const list = segs.map((g, i) => `file '${shots[i]}'\nduration ${(g.en - g.st).toFixed(3)}`).join('\n') + `\nfile '${shots.at(-1)}'\n`;
fs.writeFileSync(path.join(OUT, 'frames.txt'), list);
const video = path.join(OUT, `saadi-${LESSON.replace(/^sd(\d+)/, (_, n) => 'p' + n.padStart(3, '0'))}.mp4`);
// nice + عدد خيوط محدود: الخادم يشغّل التطبيق أيضاً، فلا نستهلك ذاكرته كلها
execFileSync('nice', ['-n', '15', 'ffmpeg', '-y', '-hide_banner', '-loglevel', 'error', '-filter_complex_threads', '1',
  // ‎-t قبل ‎-i: بدونه يولّد ffmpeg صوراً مكررة بلا حد في آخر المقطع فتنفد الذاكرة (~6GB)
  '-f', 'concat', '-safe', '0', '-t', dur.toFixed(3), '-i', path.join(OUT, 'frames.txt'),
  '-i', AUDIO,
  '-f', 'lavfi', '-i', `color=c=0x0B6E5F:s=1920x8:r=${FPS}:d=${dur.toFixed(3)}`,
  '-filter_complex', `[0:v]fps=${FPS},format=yuv420p[b];[b][2:v]overlay=x='W-W*t/${dur.toFixed(3)}':y=H-8:eval=frame[v]`,
  '-map', '[v]', '-map', '1:a', '-c:v', 'libx264', '-preset', 'medium', '-crf', '18', '-tune', 'stillimage',
  '-threads', String(process.env.FF_THREADS || 2), '-x264-params', 'rc-lookahead=10',
  '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', '-movflags', '+faststart', '-shortest', '-t', dur.toFixed(3), video]);

// ---------- الفصول والترجمة والوصف ----------
const ts = s => { s = Math.floor(s); const h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
  return (h ? h + ':' + String(m).padStart(2, '0') : String(m).padStart(2, '0')) + ':' + String(x).padStart(2, '0'); };
let ch = segs.filter(g => g.kind === 'ayah').map(g => ({ t: g.st, s: g.s, a0: g.a, a1: g.a }));
if (ch.length) ch[0].t = 0;
for (let i = 0; i < ch.length - 1;) {            // YouTube: الفصل لا يقل عن 10 ثوانٍ
  if (ch[i + 1].t - ch[i].t < 10 && ch[i + 1].s === ch[i].s) { ch[i].a1 = ch[i + 1].a1; ch.splice(i + 1, 1); } else i++;
}
if (ch.length > 1 && dur - ch.at(-1).t < 10) { ch.at(-2).a1 = ch.at(-1).a1; ch.pop(); }
const chLabel = c => (suras.length > 1 ? 'سورة ' + SURA[c.s - 1] + ' · ' : '') +
  (c.a0 === c.a1 ? 'الآية ' + ar(c.a0) : (c.a1 - c.a0 === 1 ? 'الآيتان ' : 'الآيات ') + ar(c.a0) + '–' + ar(c.a1));
const chapters = ch.map(c => ts(c.t) + ' ' + chLabel(c)).join('\n');

const srtT = s => { const ms = Math.round(s * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms % 3600000 / 60000), x = Math.floor(ms % 60000 / 1000);
  return [h, m, x].map(v => String(v).padStart(2, '0')).join(':') + ',' + String(ms % 1000).padStart(3, '0'); };
const cues = [];
for (const g of segs) {
  const t = (g.kind === 'ayah' ? g.text + ' ۝' + ar(g.a) : g.text).replace(/\s+/g, ' ').trim(); if (!t) continue;
  const words = t.split(' '), chunks = []; let c = [];
  for (const w of words) { c.push(w); if (c.join(' ').length > 70 || /[.،؛:]$/.test(w) && c.join(' ').length > 40) { chunks.push(c.join(' ')); c = []; } }
  if (c.length) chunks.push(c.join(' '));
  const total = chunks.reduce((a, x) => a + x.length, 0); let st = g.st;
  for (const x of chunks) { const en = st + (g.en - g.st) * x.length / total; cues.push([st, en, x]); st = en; }
}
fs.writeFileSync(video.replace(/\.mp4$/, '.ar.srt'), cues.map((c, i) => `${i + 1}\n${srtT(c[0])} --> ${srtT(c[1])}\n${c[2]}\n`).join('\n'));

const range = suras.map(s => { const [a, b] = ayRange(s); return 'سورة ' + SURA[s - 1] + ' (' + (a === b ? ar(a) : ar(a) + '–' + ar(b)) + ')'; }).join(' و');
const title = `تفسير السعدي | ${range} | صفحة ${ar(PAGE)}`;
const desc = `${title}

شرح «تيسير الكريم الرحمن في تفسير كلام المنان» للشيخ عبد الرحمن بن ناصر السعدي رحمه الله، صفحة ${ar(PAGE)} من المصحف، مع عرض الآيات ونص التفسير.

الفصول:
${chapters}

تابع الدرس واختبر فهمك في تطبيق «درجات»:
${LINK}

#تفسير_السعدي #تفسير_القرآن #درجات`;
fs.writeFileSync(video.replace(/\.mp4$/, '.txt'), desc);
fs.writeFileSync(video.replace(/\.mp4$/, '.json'), JSON.stringify({ title, page: PAGE, duration: dur, chapters: ch, segments: segs.length }, null, 1));
console.log(JSON.stringify({ video, title, duration: Math.round(dur), frames: segs.length, chapters: ch.length, cues: cues.length }));
