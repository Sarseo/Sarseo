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
import { fileURLToPath } from 'node:url';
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
// --mode video (افتراضي) | thumb: الصورة المصغّرة فقط | shorts: مقاطع قصيرة عمودية، مقطع لكل آية وتفسيرها
const MODE = args.mode || 'video';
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
const bundles = args.book ? [args.book] : fs.readdirSync(args.books).filter(f => /^bundle-sd\d+\.js$/.test(f)).map(f => path.join(args.books, f));
const srcCache = new Map(), readSrc = f => srcCache.get(f) ?? (srcCache.set(f, fs.readFileSync(f, 'utf8')), srcCache.get(f));
const loadBook = id => {
  const tag = 'BOOK.' + id + '=';
  for (const f of bundles) { const src = readSrc(f), at = src.indexOf(tag); if (at < 0) continue;
    const tail = src.slice(at + tag.length), stop = tail.search(/\n(window\.|[A-Z]+\.)/);
    return JSON.parse((stop < 0 ? tail : tail.slice(0, stop)).trim().replace(/;$/, '')); }
  return null;
};
const book = loadBook(LESSON);
if (!book) throw new Error('BOOK.' + LESSON + ' not found');
const qi = book.findIndex(e => e.q && e.q.mp === PAGE);
if (qi < 0) throw new Error('page ' + PAGE + ' not in book ' + LESSON);
const q = book[qi].q;
const texts = [];
for (let i = qi + 1; i < book.length && !book[i].q; i++) texts.push(book[i]);

// آيات صفحة: "sura:ayah" → نص عثماني. ‎first: أول آية في الصفحة قبل أي عنوان سورة (قد تكون بقية آية من الصفحة السابقة)
const parsePage = q => {
  const out = {}; let sura = q.s || (q.sura ? SURA.indexOf(String(q.sura).replace(/^سورة\s*/, '')) + 1 : 0) || null;
  let buf = '', last = 0, first = null, seenHeader = false;
  for (const l of q.lines) {
    if (l.h) { seenHeader = true; sura = l.h; buf = ''; last = 0; continue; }
    if (!l.t) continue;     // {b:1} سطر البسملة
    buf += ' ' + l.t;
    let m; const re = /^\s*(.*?)\s*۝([٠-٩]+)/s;
    while ((m = buf.match(re))) {
      const n = fromAr(m[2]); if (first === null && !seenHeader) first = sura + ':' + n;
      out[sura + ':' + n] = m[1].trim(); last = n; buf = buf.slice(m[0].length);
    }
  }
  // آية تبدأ في آخر الصفحة وتكمل في التالية
  const end = buf.trim() && last ? sura + ':' + (last + 1) : null;
  if (end) out[end] = buf.trim();
  return { out, first, end };
};
const pg0 = parsePage(q), ayat = { ...pg0.out };
const partial = new Set([pg0.end, pg0.first].filter(Boolean));   // قد تكون ناقصة
const pgCache = new Map();
const pageOf = d => { if (pgCache.has(d)) return pgCache.get(d); const r = pageOf0(d); pgCache.set(d, r); return r; };
const pageOf0 = d => { const b = loadBook('sd' + (PAGE + d)); const nq = b?.find(e => e.q)?.q; return nq ? parsePage(nq) : null; };
// آية ناقصة تُكمل من الصفحة المجاورة، وآية سُجّلت في الدرس وهي في صفحة مجاورة تُؤخذ منها
const fillFrom = keys => {
  const prev = pageOf(-1), next = pageOf(1);
  if (pg0.first && prev?.end === pg0.first) { ayat[pg0.first] = prev.out[pg0.first] + ' ' + ayat[pg0.first]; partial.delete(pg0.first); }
  if (pg0.end && next?.first === pg0.end) { ayat[pg0.end] += ' ' + next.out[pg0.end]; partial.delete(pg0.end); }
  for (const k of keys) {
    if (ayat[k]) continue;
    // بعض الدروس تمتد عدة صفحات قبل صفحتها أو بعدها
    for (const pg of [next, prev, ...[2, -2, 3, -3, 4, 5].map(pageOf)]) {
      if (!pg?.out[k]) continue;
      if (pg === next && next.end === k) { const n2 = pageOf(2); ayat[k] = next.out[k] + (n2?.first === k ? ' ' + n2.out[k] : ' …'); }
      else ayat[k] = pg.out[k];
      break;
    }
  }
  for (const k of partial) if (ayat[k] && !ayat[k].endsWith(' …') && k === pg0.end) ayat[k] += ' …';
};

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
if (MODE !== 'thumb') execFileSync('ffmpeg', ['-y', '-hide_banner', '-loglevel', 'error', '-f', 'concat', '-safe', '0', '-i', path.join(OUT, 'parts.txt'),
  '-vn', '-c:a', 'aac', '-b:a', '160k', '-ar', '48000', AUDIO]);
marks.sort((a, b) => a[0] - b[0]);
// --mode dump: ما يحتاجه align.py لمطابقة النص مع الصوت
if (MODE === 'dump') {
  fs.writeFileSync(path.join(OUT, 'dump.json'), JSON.stringify({ lesson: LESSON, dur, audio: AUDIO, paras,
    ayat: marks.filter(m => m[1] > 0).map(m => [m[0], m[1], m[2]]), taps: marks.filter(m => !(m[1] > 0)).map(m => m[0]) }));
  console.log(JSON.stringify({ dump: path.join(OUT, 'dump.json'), paras: paras.length })); process.exit(0);
}
let cur = null; const segs = [];
// --align ملف من align.py: بدايات الفقرات من مطابقة النص مع الصوت، بدل تسميات النقرات (قد تتأخر فقرة)
const ALIGN = args.align ? JSON.parse(fs.readFileSync(args.align, 'utf8')) : null;
if (ALIGN) {
  const ev = [...marks.filter(m => m[1] > 0).map(m => ({ st: m[0], kind: 'ayah', s: m[1], a: m[2] })),
    ...ALIGN.paras.map(p => ({ st: p.st, kind: 'tafsir', text: paras[p.i], wt: p.wt }))]
    .sort((a, b) => a.st - b.st || (a.kind === 'ayah' ? -1 : 1));
  ev.forEach((e, i) => {
    e.en = i + 1 < ev.length ? ev[i + 1].st : dur;
    if (e.kind === 'ayah') { cur = [e.s, e.a]; e.text = ayat[e.s + ':' + e.a] || ayat['null:' + e.a] || ''; }
    else { e.s = cur?.[0]; e.a = cur?.[1]; }
    if (e.en - e.st > 0.05) segs.push(e);
  });
} else marks.forEach((m, i) => {
  const st = m[0], en = i + 1 < marks.length ? marks[i + 1][0] : dur;
  if (m[1] > 0) { cur = [m[1], m[2]]; segs.push({ st, en, kind: 'ayah', s: m[1], a: m[2], text: ayat[m[1] + ':' + m[2]] || ayat['null:' + m[2]] || '' }); }
  else segs.push({ st, en, kind: 'tafsir', s: cur?.[0], a: cur?.[1], text: findPara(m[3]) });
});
// بداية كل جزء من فقرة مقسومة: من أوقات الكلمات إن وُجدت، وإلا بنسبة الطول
const partTimes = (g, parts, idx) => {
  const n = g.text.split(/\s+/).length, ok = g.wt && g.wt.length === n;
  const tot = parts.reduce((a, x) => a + x.length, 0) || 1; let t = g.st;
  return parts.map((x, k) => { const st = k === 0 ? g.st : ok ? Math.min(Math.max(g.wt[idx[k]], g.st), g.en) : t; t += (g.en - g.st) * x.length / tot; return st; })
    .map((st, k, all) => [st, k + 1 < all.length ? Math.max(all[k + 1], st) : g.en]);
};
fillFrom(segs.filter(g => g.kind === 'ayah').map(g => g.s + ':' + g.a));
for (const g of segs) if (g.kind === 'ayah') g.text = ayat[g.s + ':' + g.a] || ayat['null:' + g.a] || g.text;
const noText = segs.filter(s => s.kind === 'ayah' && !s.text).map(s => s.s + ':' + s.a);
if (process.env.DUMP_SEGS) { console.log(JSON.stringify(segs.filter(g => g.kind === 'ayah').map(g => [g.s + ':' + g.a, g.text]), null, 1)); process.exit(0); }
if (noText.length && process.env.DEBUG_PAGES) {
  for (const d of [-1, 0, 1, 2]) { const id = 'sd' + (PAGE + d), b = loadBook(id), nq = b?.find(e => e.q)?.q;
    console.log(id, nq ? `mp=${nq.mp} sura=${nq.sura} headers=${nq.lines.filter(l => l.h).map(l => l.h)} ayat=${Object.keys(parsePage(nq).out).join(' ')}` : 'NOT FOUND'); }
  console.log('marks:', segs.filter(g => g.kind === 'ayah').map(g => g.s + ':' + g.a).join(' '));
}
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
.tx q{quotes:none;color:#1b7a5c;font-weight:700}
footer{position:absolute;bottom:62px;right:110px;left:110px;display:flex;justify-content:space-between;font-size:28px;color:#9a8a66}
</style></head><body class="${LOGO ? LOGO_POS : ''}"><div class="frame"></div>
${LOGO ? `<img class="logo ${LOGO_POS}" src="file://${LOGO}">` : ''}
<header><div id="h1"></div>${LOGO ? '' : '<div class="brand"><i>د</i>درجات</div>'}</header>
<main id="m"></main>
<footer><span id="f1"></span><span>darajaat.de</span></footer></body></html>`;
const tpl = path.join(OUT, 'frame.html'); fs.writeFileSync(tpl, html);

const quoteMark = s => esc(s).replace(/﴿([^﴾]*)﴾/g, '<q>﴿$1﴾</q>');

const LESSON_TAG = LESSON.replace(/^sd(\d+)/, (_, n) => 'p' + n.padStart(3, '0'));
const rangeOf = () => suras.map(s => { const [a, b] = ayRange(s); return 'سورة ' + SURA[s - 1] + ' (' + (a === b ? ar(a) : ar(a) + '–' + ar(b)) + ')'; }).join(' و');
const FONT_CSS = `@font-face{font-family:Amiri;src:url(${fontUrl('f0.woff2')})}
@font-face{font-family:Amiri;font-weight:700;src:url(${fontUrl('f3.woff2')})}
@font-face{font-family:Hafs;src:url(${fontUrl('uthmanic-hafs.ttf')})}
@font-face{font-family:Kufi;font-weight:700;src:url(file://${path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets/fonts/reemkufi-700.woff2')})}
@font-face{font-family:AQ;src:url(file://${path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets/fonts/amiriquran.woff2')})}*{box-sizing:border-box;margin:0}`;
// جملة تحفّز على الفتح: سطران، الثاني بالذهبي. تتبدل بحسب رقم الصفحة فلا تتكرر متجاورة
const HOOKS = [['هل فهمت', 'ما تقرأ؟'], ['آيات تقرؤها..', 'فهل تدبّرتها؟'], ['ما معنى', 'هذه الآيات؟'], ['قف مع', 'هذه الآيات'], ['لا تقرأها', 'دون أن تفهمها'],
  ['دقائق تفهم بها', 'صفحة كاملة'], ['ماذا يقول الله', 'لك هنا؟'], ['معانٍ تمرّ عليها', 'ولا تنتبه لها'], ['افهم القرآن', 'صفحةً صفحة'], ['تدبّر', 'قبل أن تحفظ']];
const HOOKS_S = ['ما معنى هذه الآية؟', 'هل تعرف تفسيرها؟', 'تحفظها.. فهل تفهمها؟', 'قف مع هذه الآية', 'معنى لا تنتبه له', 'تدبّرها في دقيقة'];
const SKY = (() => { const mn = (x, w, h) => `<path d="M${x} 720V${720 - h}h${w}V720M${x - 8} ${720 - h}h${w + 16}v-14h-${w + 16}zM${x + 4} ${706 - h}V${640 - h}h${w - 8}V${706 - h}M${x - 4} ${640 - h}h${w + 8}v-12h-${w + 8}zM${x + 8} ${628 - h}V${590 - h}h${w - 16}V${628 - h}M${x + 8} ${590 - h}L${x + w / 2} ${520 - h}L${x + w - 8} ${590 - h}M${x + w / 2} ${520 - h}v-34"/>`;
  const dome = (cx, r, base, fill) => `<path ${fill ? 'fill="#8fd3ae" fill-opacity=".55"' : ''} d="M${cx - r} ${base}C${cx - r * 1.25} ${base - r * 1.1} ${cx - r * .5} ${base - r * 1.75} ${cx} ${base - r * 1.95}C${cx + r * .5} ${base - r * 1.75} ${cx + r * 1.25} ${base - r * 1.1} ${cx + r} ${base}z"/><path d="M${cx} ${base - r * 1.95}v-46M${cx - r - 14} ${base}h${2 * r + 28}v22h-${2 * r + 28}z"/>`;
  const arcs = (x0, n, w, y) => Array.from({ length: n }, (_, k) => `<path d="M${x0 + k * w} ${y}v-46a${w / 2 - 4} ${w / 2 - 4} 0 0 1 ${w - 8} 0v46"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" preserveAspectRatio="xMidYMax slice"><g fill="none" stroke="#3f9f7c" stroke-width="2.2" stroke-linejoin="round">
${mn(318, 60, 300)}${mn(880, 64, 360)}${mn(1120, 50, 220)}${dome(160, 108, 600, 1)}${dome(640, 74, 640)}${dome(1010, 60, 650)}
<path d="M0 600h1280M0 640h1280M40 600v120M280 600v120M560 640v80M740 640v80"/>${arcs(60, 5, 44, 716)}${arcs(420, 3, 44, 716)}${arcs(760, 2, 44, 716)}${arcs(960, 3, 44, 716)}${arcs(1190, 2, 44, 716)}</g></svg>`; })();
// خلفية مسجد واقعية إن وُجدت: assets/bg-thumb.jpg (16:9) و assets/bg-short.jpg (9:16)؛ وإلا فالرسم الخطي
const bgFile = n => { const f = path.join(path.dirname(fileURLToPath(import.meta.url)), 'assets', n); return fs.existsSync(f) ? f : null; };
const BG_T = bgFile('bg-thumb.jpg'), BG_S = bgFile('bg-short.jpg');
const SKYURL = `url("data:image/svg+xml,${encodeURIComponent(SKY)}")`;
const STAR = (c, w = 5) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 200"><g fill="none" stroke="${c}" stroke-width="${w}"><rect x="34" y="34" width="132" height="132"/><rect x="34" y="34" width="132" height="132" transform="rotate(45 100 100)"/></g></svg>`;
const LIGHT_BG = 'background:radial-gradient(520px 300px at 22% 62%,#ffffffd9,transparent 70%),radial-gradient(620px 320px at 78% 70%,#ffffffcc,transparent 70%),radial-gradient(900px 500px at 50% 20%,#f4faf5,transparent 75%),linear-gradient(180deg,#e9f3ec 0,#dcebe1 55%,#cfe3d6 100%)';
const words = (t, n) => { const w = t.replace(/\s+/g, ' ').trim().split(' '); return w.length > n ? w.slice(0, n).join(' ') + ' …' : w.join(' '); };

// ---------- الصورة المصغّرة 1280×720 ----------
if (MODE === 'thumb') {
  const b = await chromium.launch(), pg = await b.newPage({ viewport: { width: 1280, height: 720 } });
  const setContent = async h => { const f = path.join(OUT, 'thumb.html'); fs.writeFileSync(f, h); await pg.goto('file://' + f); };
  const first = segs.find(g => g.kind === 'ayah');
  const main = suras.map(x => 'سورة ' + SURA[x - 1]).join(' · ');
  const sub = suras.map(x => { const [a, c] = ayRange(x); return a === c ? 'الآية ' + ar(a) : (c - a === 1 ? 'الآيتان ' : 'الآيات ') + ar(a) + '–' + ar(c); }).join(' · ');
  const hook = HOOKS[PAGE % HOOKS.length];
  const ayT = segs.filter(g => g.kind === 'ayah' && g.text).slice(0, 6).map(g => `${esc(g.text)} ${ar(g.a)}`).join(' ').split(' ').map((w, i, all) => i < 22 ? w : i === 22 && all.length > 22 ? '…' : '').join(' ').trim();
  await setContent(`<!doctype html><html><head><meta charset="utf-8"><style>${FONT_CSS}
html{overflow:hidden}body{width:1280px;height:720px;overflow:hidden;position:relative;color:#1b7a5c;${LIGHT_BG}}
.sk{position:absolute;inset:0;${BG_T ? `background:url(file://${BG_T}) center bottom/cover` : `background:${SKYURL} center bottom/cover;opacity:.34`}}
.fog{position:absolute;inset:0;background:${BG_T ? 'linear-gradient(180deg,#f3f9f4f2 0,#f3f9f4e6 52%,#f3f9f480 74%,#f3f9f426 100%)' : 'radial-gradient(760px 300px at 50% 46%,#ffffffe6,#ffffff99 55%,transparent 80%),linear-gradient(180deg,transparent 60%,#ffffffb3 100%)'}}
.s{position:absolute;inset:0;direction:rtl}
.st{position:absolute;top:44px;left:150px;width:270px;height:270px}.st svg{position:absolute;inset:0}
.st div{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;font-family:Kufi;font-weight:700}
.st small{font-size:34px;color:#a8874a;line-height:1.1}.st b{font-size:92px;line-height:1.05;color:#1b7a5c}
.k{position:absolute;top:62px;right:120px;font-family:Kufi;font-weight:700;font-size:54px;color:#a8874a;line-height:1.3}
.m{position:absolute;top:128px;right:116px;width:660px;font-family:Kufi;font-weight:700;font-size:128px;line-height:1.25;color:#1b8a66;white-space:nowrap;text-shadow:0 3px 0 #fff,0 8px 18px #1b7a5c33}
.r{position:absolute;top:296px;right:122px;font-family:Kufi;font-weight:700;font-size:44px;color:#a8874a;line-height:1.3}
.hk{position:absolute;left:60px;right:60px;top:372px;text-align:center;font-family:AQ,Amiri;font-size:92px;line-height:1.5;color:#8c6a28;-webkit-text-stroke:1.6px #8c6a28;white-space:nowrap;text-shadow:0 2px 0 #fff,0 0 18px #fff}
.hk b{font-weight:400;color:#1b7a5c;-webkit-text-stroke:1.6px #1b7a5c}
.ay{position:absolute;left:150px;right:150px;bottom:34px;text-align:center;font-family:Hafs;font-size:48px;line-height:1.7;color:#5d4a1f;white-space:nowrap;overflow:hidden;text-shadow:0 0 14px #fff,0 0 14px #fff}
.ln{position:absolute;left:340px;right:340px;bottom:128px;height:2px;background:linear-gradient(90deg,transparent,#a8874a,transparent)}
.lg{position:absolute;left:34px;bottom:26px;height:96px;opacity:.85;filter:invert(34%) sepia(40%) saturate(900%) hue-rotate(115deg) brightness(.85)}
</style></head><body><div class="sk"></div><div class="fog"></div><div class="s">
<div class="st">${STAR('#b9a06a')}<div><small>صفحة</small><b>${ar(PAGE)}</b></div></div>
<div class="k">تفسير السعدي</div><div class="m">${esc(main)}</div><div class="r">${esc(sub)}</div>
<div class="hk">${esc(hook[0])} <b>${esc(hook[1])}</b></div>
<div class="ln"></div><div class="ay">﴿${esc(words(first?.text || '', 8))}﴾</div>
${LOGO ? `<img class="lg" src="file://${LOGO}">` : ''}</div></body></html>`);
  await pg.evaluate(async () => { await document.fonts.ready;
    const shrink = (sel, max, min) => { const el = document.querySelector(sel); let f = parseFloat(getComputedStyle(el).fontSize); el.style.width = 'max-content'; while (el.offsetWidth > max && f > min) { f -= 2; el.style.fontSize = f + 'px'; } el.style.width = ''; };
    shrink('.m', 700, 54); const hk = document.querySelector('.hk'); hk.style.left = 'auto'; hk.style.right = 'auto'; shrink('.hk', 1140, 50); hk.style.left = '60px'; hk.style.right = '60px';
    const ay = document.querySelector('.ay'); let a = 48; while (ay.scrollWidth > ay.clientWidth + 1 && a > 28) { a -= 2; ay.style.fontSize = a + 'px'; }
    const b = document.querySelector('.st b'); if (b.textContent.length > 2) b.style.fontSize = '70px'; });
  await pg.screenshot({ path: path.join(OUT, `saadi-${LESSON_TAG}.jpg`), type: 'jpeg', quality: 88 });
  // عنوان الفيديو بجانب الصورة، ليجد upload.mjs thumbs الفيديو المقابل في القناة
  fs.writeFileSync(path.join(OUT, `saadi-${LESSON_TAG}.title`), `تفسير السعدي | ${rangeOf()} | صفحة ${ar(PAGE)}`);
  await b.close(); console.log(JSON.stringify({ thumb: `saadi-${LESSON_TAG}.jpg` })); process.exit(0);
}

// ---------- المقاطع القصيرة 1080×1920 ----------
if (MODE === 'shorts') {
  const MAXD = +(args['max-sec'] || 178), MIND = 8;
  // مجموعة = آية أو أكثر متتالية، ثم فقرات تفسيرها
  const groups = []; let g = null;
  for (const x of segs) {
    if (x.kind === 'ayah') { if (!g || g.taf.length) { g = { ay: [], taf: [] }; groups.push(g); } g.ay.push(x); }
    else if (g) g.taf.push(x);
  }
  const b = await chromium.launch(), pg = await b.newPage({ viewport: { width: 1080, height: 1920 } });
  const setContent = async h => { const f = path.join(OUT, 'short.html'); fs.writeFileSync(f, h); await pg.goto('file://' + f); };
  await setContent(`<!doctype html><html dir="rtl"><head><meta charset="utf-8"><style>${FONT_CSS}
body{width:1080px;height:1920px;overflow:hidden;font-family:Amiri,serif;color:#1f2a22;position:relative;${BG_S ? `background:linear-gradient(180deg,#f3f9f4f7 0,#f3f9f4f2 60%,#f3f9f4b3 76%,#f3f9f433 90%,#f3f9f400 100%),url(file://${BG_S}) center bottom/cover` : LIGHT_BG}}
.fr{position:absolute;inset:26px;border:2px solid #b9a06a99;border-radius:30px}
.logo{position:absolute;top:190px;left:80px;height:120px;filter:invert(34%) sepia(40%) saturate(900%) hue-rotate(115deg) brightness(.85)}
.hd{position:absolute;top:196px;right:90px;font-family:Kufi;font-weight:700;font-size:38px;line-height:1.35;color:#a8874a}.hd b{color:#1b8a66;display:block;font-size:54px;text-shadow:0 2px 0 #fff}
#m{position:absolute;top:390px;bottom:470px;right:175px;left:70px;display:flex;flex-direction:column;justify-content:center;text-align:center}#m>*{flex-shrink:0}
.ay{font-family:Hafs;font-size:var(--af,80px);line-height:1.9;color:#1d1a12}.ay .n{color:#1b8a66}
.ays{font-family:Hafs;font-size:var(--af,44px);line-height:1.8;color:#4a4326;border-bottom:2px solid #b9a06a;padding-bottom:22px;margin-bottom:30px;max-height:520px;overflow:hidden}
.tg{font-size:36px;color:#a8874a;margin-bottom:14px}
.tx{font-size:var(--fs,56px);line-height:1.85;text-align:justify;text-align-last:center}
.tx q{quotes:none;color:#0B6E5F;font-weight:700}
.ft{position:absolute;bottom:400px;right:90px;left:90px;text-align:center;font-size:34px;color:#6d6444;text-shadow:0 0 10px #fff,0 0 10px #fff}
.cv{position:absolute;inset:0;z-index:9;display:none;direction:rtl;color:#1b7a5c;${LIGHT_BG}}
.cv.on{display:block}.cv .pt{position:absolute;inset:0;${BG_S ? `background:linear-gradient(180deg,#f3f9f4f2 0,#f3f9f4e0 58%,#f3f9f44d 78%,#f3f9f400 100%),url(file://${BG_S}) center bottom/cover` : `background:${SKYURL} center bottom/auto 720px no-repeat,linear-gradient(180deg,transparent 70%,#ffffff99);opacity:.34;bottom:330px`}}
.cv .st{position:absolute;top:186px;left:0;right:105px;margin:auto;width:250px;height:250px}.cv .st svg{position:absolute;inset:0}
.cv .st img{position:absolute;inset:52px;width:146px;height:146px;object-fit:contain;filter:invert(34%) sepia(40%) saturate(900%) hue-rotate(115deg) brightness(.85)}
.cv .tag{position:absolute;top:452px;right:175px;left:70px;text-align:center;font-family:Kufi;font-weight:700;font-size:50px;color:#a8874a;line-height:1.3}
.cv .sr{position:absolute;top:516px;right:175px;left:70px;text-align:center;font-family:Kufi;font-weight:700;font-size:92px;line-height:1.3;color:#1b8a66;white-space:nowrap;text-shadow:0 3px 0 #fff}.cv .sr i{font-style:normal;display:block;font-size:46px;color:#a8874a}
.cv .hk{position:absolute;top:740px;right:175px;left:70px;text-align:center;font-family:AQ,Amiri;font-size:84px;line-height:1.5;color:#8c6a28;-webkit-text-stroke:1.6px #8c6a28;white-space:nowrap;text-shadow:0 2px 0 #fff,0 0 18px #fff}.cv .hk b{font-weight:400;color:#1b7a5c;-webkit-text-stroke:1.6px #1b7a5c}
.cv .cd{position:absolute;top:900px;right:175px;left:70px;height:440px;display:flex;align-items:center;justify-content:center;text-align:center;color:#3d3214;font-family:Hafs;font-size:var(--cf,84px);line-height:1.8;overflow:hidden;border-top:2px solid #b9a06a;border-bottom:2px solid #b9a06a;background:#ffffff8c;padding:10px 24px 26px}
</style></head><body><div class="fr"></div>${LOGO ? `<img class="logo" src="file://${LOGO}">` : ''}
<div class="hd" id="h"></div><div id="m"></div><div class="ft">التفسير كاملاً على القناة · darajaat.de</div>
<div class="cv" id="cv"><div class="pt"></div><div class="st">${STAR('#b9a06a')}${LOGO ? `<img src="file://${LOGO}">` : ''}</div><div class="tag">تفسير السعدي</div><div class="sr" id="cs"></div><div class="hk" id="ch"></div><div class="cd" id="cd"></div></div></body></html>`);
  await pg.evaluate(() => document.fonts.ready);
  // يضع المحتوى ويصغّر الخط حتى يتسع؛ يرجع هل اتسع بخط لا يقل عن الحد الأدنى
  const put = (h, m) => pg.evaluate(([h, m]) => {
    document.getElementById('h').innerHTML = h; const M = document.getElementById('m'); M.innerHTML = m;
    const fit = () => M.scrollHeight <= M.clientHeight + 2;
    const ay = M.querySelector('.ay,.ays'), tx = M.querySelector('.tx');
    if (ay) { let f = ay.classList.contains('ay') ? 80 : 44; ay.style.setProperty('--af', f + 'px');
      const lim = ay.classList.contains('ay') ? 46 : 32;
      while ((ay.classList.contains('ays') ? ay.scrollHeight > ay.clientHeight + 2 : !fit()) && f > lim) { f -= 2; ay.style.setProperty('--af', f + 'px'); } }
    if (tx) { let f = 56; tx.style.setProperty('--fs', f + 'px'); while (!fit() && f > 46) { f -= 2; tx.style.setProperty('--fs', f + 'px'); } }
    return fit();
  }, [h, m]);
  const made = []; let k = 0;
  for (const G of groups) {
    // المقطع يبدأ بتلاوة الآية ثم الشرح. --no-recite: يبدأ من الشرح دون صوت التلاوة (الآية تبقى مكتوبة)
    if (!G.taf.length) continue;
    const RECITE = !args['no-recite'];
    const st = RECITE ? G.ay[0].st : G.taf[0].st, en = G.taf.at(-1).en, d = en - st;
    if (!G.taf.length || d < MIND || d > MAXD || G.ay.some(a => !a.text)) continue;
    const s0 = G.ay[0].s, a0 = G.ay[0].a, a1 = G.ay.at(-1).a;
    const ayLbl = a0 === a1 ? 'الآية ' + ar(a0) : (a1 - a0 === 1 ? 'الآيتان ' : 'الآيات ') + ar(a0) + '–' + ar(a1);
    const head = `تفسير السعدي<b>سورة ${esc(SURA[s0 - 1])} · ${ayLbl}</b>`;
    const ayHtml = G.ay.map(a => `${esc(a.text)} <span class="n">۝${ar(a.a)}</span>`).join(' ');
    const dir = path.join(OUT, 'sf' + k); fs.mkdirSync(dir, { recursive: true });
    const fr = []; const shot = async (dur) => { const f = path.join(dir, fr.length + '.png'); await pg.screenshot({ path: f }); fr.push([f, dur]); };
    // الغلاف: أول 0.8 ثانية من المقطع، وهو الصورة التي تظهر في القناة والبحث
    const hk = HOOKS_S[(PAGE + k) % HOOKS_S.length].split(/(?<=\.\.|[؟]) | (?=هذه)/);
    await pg.evaluate(([h, c, sr]) => { document.getElementById('ch').innerHTML = h; const d = document.getElementById('cd'); d.innerHTML = c; document.getElementById('cs').innerHTML = sr;
      document.getElementById('cv').classList.add('on'); let f = 110; d.style.setProperty('--cf', f + 'px'); while (d.scrollHeight > d.clientHeight + 2 && f > 40) { f -= 2; d.style.setProperty('--cf', f + 'px'); } },
      [hk.length > 1 ? `${esc(hk[0])} <b>${esc(hk.slice(1).join(' '))}</b>` : `<b>${esc(hk[0])}</b>`, `<div>﴿${esc(words(G.ay.map(a => a.text).join(' '), 16))}﴾</div>`, `سورة ${esc(SURA[s0 - 1])}<i>${ayLbl}</i>`]);
    await shot(0.8); await pg.evaluate(() => document.getElementById('cv').classList.remove('on'));
    if (RECITE && G.taf[0].st - st > 0.05) { await put(head, `<div class="ay">${ayHtml}</div>`); await shot(G.taf[0].st - st); }
    for (const t of G.taf) {
      // الفقرة الطويلة تُقسم على عدة شاشات عند علامات الترقيم، والمدة بنسبة الطول
      const w = t.text.split(/\s+/), parts = [], idx = []; let i0 = 0;
      const mk = x => `<div class="ays">${ayHtml}</div><div class="tx">${quoteMark(x)}</div>`;
      while (i0 < w.length) {
        let lo = i0 + 1, hi = w.length;
        while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (await put(head, mk(w.slice(i0, mid).join(' ')))) lo = mid; else hi = mid - 1; }
        let e = lo; if (e < w.length) for (let q = e - 1; q >= i0 + Math.ceil((e - i0) / 2); q--) if (/[.،؛:!؟]$/.test(w[q])) { e = q + 1; break; }
        parts.push(w.slice(i0, e).join(' ')); idx.push(i0); i0 = e;
      }
      const tm = partTimes(t, parts, idx);
      for (let k = 0; k < parts.length; k++) if (tm[k][1] - tm[k][0] > 0.05) { await put(head, mk(parts[k])); await shot(tm[k][1] - tm[k][0]); }
    }
    if (fr.length > 1 && fr[1][1] > 2) fr[1][1] -= 0.8; else fr.shift();      // الغلاف يأخذ وقته من أول شاشة، فلا يتغير طول المقطع
    const name = `short-${LESSON_TAG}-${String(++k).padStart(2, '0')}`;
    fs.writeFileSync(path.join(dir, 'f.txt'), fr.map(([f, x]) => `file '${f}'\nduration ${x.toFixed(3)}`).join('\n') + `\nfile '${fr.at(-1)[0]}'\n`);
    execFileSync('nice', ['-n', '15', 'ffmpeg', '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'concat', '-safe', '0', '-t', d.toFixed(3), '-i', path.join(dir, 'f.txt'),
      '-ss', st.toFixed(3), '-t', d.toFixed(3), '-i', AUDIO,
      '-map', '0:v', '-map', '1:a', '-vf', 'fps=10,format=yuv420p', '-c:v', 'libx264', '-preset', 'medium', '-crf', '20', '-tune', 'stillimage',
      '-threads', String(process.env.FF_THREADS || 2), '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', '-t', d.toFixed(3),
      path.join(OUT, name + '.mp4')]);
    fs.rmSync(dir, { recursive: true, force: true });
    const firstAy = G.ay[0].text.replace(/\s+/g, ' ');
    let title = `﴿${words(firstAy, 7)}﴾ | تفسير السعدي | ${SURA[s0 - 1]} ${ar(a0)}`;
    if (title.length > 90) title = `﴿${words(firstAy, 4)}﴾ | تفسير السعدي | ${SURA[s0 - 1]} ${ar(a0)}`;
    title += ' #shorts';
    const desc = `تفسير ${ayLbl} من سورة ${SURA[s0 - 1]} — من «تيسير الكريم الرحمن» للشيخ عبد الرحمن السعدي رحمه الله.

﴿${G.ay.map(a => a.text).join(' ')}﴾

${G.taf.map(t => t.text).join('\n\n').slice(0, 3000)}

تفسير الصفحة كاملة على القناة، وتطبيق «درجات»: ${LINK}

#تفسير_السعدي #تفسير_القرآن #قرآن #shorts`;
    fs.writeFileSync(path.join(OUT, name + '.txt'), desc);
    fs.writeFileSync(path.join(OUT, name + '.json'), JSON.stringify({ title, page: PAGE, lesson: LESSON, sura: s0, ayat: [a0, a1], duration: d }, null, 1));
    made.push({ name, d: Math.round(d) });
  }
  await b.close();
  console.log(JSON.stringify({ shorts: made.length, groups: groups.length, made }));
  process.exit(0);
}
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
    const parts = [], idx = []; let i0 = 0;
    while (i0 < w.length) {
      let lo = i0 + 1, hi = w.length;           // أكبر عدد كلمات يتسع
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (await fits(w.slice(i0, mid).join(' '), g.a)) lo = mid; else hi = mid - 1; }
      let end = lo;
      if (end < w.length) { for (let k = end - 1; k >= i0 + Math.ceil((end - i0) * 0.5); k--) if (ok[k]) { end = k + 1; break; } }
      parts.push(w.slice(i0, end).join(' ')); idx.push(i0); i0 = end;
    }
    const tm = partTimes(g, parts, idx);
    parts.forEach((x, k) => { if (tm[k][1] - tm[k][0] > 0.05 || parts.length === 1)
      out.push({ ...g, st: tm[k][0], en: tm[k][1], text: x, wt: null, part: [k + 1, parts.length] }); });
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
  if (g.kind === 'tafsir' && g.wt && g.wt.length === words.length) {      // أوقات الكلمات من المطابقة
    let k = 0; const sts = chunks.map(x => { const v = k === 0 ? g.st : Math.min(Math.max(g.wt[k], g.st), g.en); k += x.split(' ').length; return v; });
    chunks.forEach((x, j) => { const en = j + 1 < sts.length ? Math.max(sts[j + 1], sts[j]) : g.en; if (en - sts[j] > 0.05) cues.push([sts[j], en, x]); });
    continue;
  }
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
