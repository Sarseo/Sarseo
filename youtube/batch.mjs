#!/usr/bin/env node
// يصنع فيديوهات تفسير السعدي كلها على خادم «درجات»، درسًا درسًا، ويتخطى ما صُنع من قبل.
//
//   node batch.mjs --db /mnt/HC_Volume_107402272/data/rasikhun.db \
//                  --blobs /mnt/HC_Volume_107402272/data/blobs \
//                  --books <مجلد التطبيق الذي فيه bundle-sd*.js> \
//                  --fonts ./fonts --out ./videos [--from 1 --to 604] [--only sd1,sd106b]
//                  [--align base]   مطابقة النص مع الصوت آلياً (يحتاج faster-whisper؛ انظر align.py)
//                  [--mode video|thumb|shorts]   thumb: صور مصغّرة saadi-pNNN.jpg · shorts: مقاطع قصيرة في OUT/shorts
//
// يحتاج: node 22 مع playwright و chromium، و ffmpeg، و sqlite3.

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
// إن نقصت الذاكرة فليُقتل هذا العمل (ومن يتفرع منه) قبل خدمات التطبيق
try { (await import('node:fs')).writeFileSync('/proc/self/oom_score_adj', '1000'); } catch {}
import { fileURLToPath } from 'node:url';

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => {
  if (v.startsWith('--')) a.push([v.slice(2), all[i + 1]]); return a; }, []));
for (const k of ['db', 'blobs', 'books', 'fonts', 'out']) if (!args[k]) { console.error('missing --' + k); process.exit(1); }
const FROM = +(args.from || 1), TO = +(args.to || 604), ONLY = args.only ? new Set(args.only.split(',')) : null;
const OUT = path.resolve(args.out), BUILD = path.join(path.dirname(fileURLToPath(import.meta.url)), 'build.mjs');
fs.mkdirSync(path.join(OUT, 'records'), { recursive: true });
const VPY = path.join(path.dirname(BUILD), '.venv', 'bin', 'python'), PY = fs.existsSync(VPY) ? VPY : 'python3';

// السجلات من جدول docs: نختار العمود الذي يحمل JSON فيه parts، أيًّا كان اسمه
const rows = JSON.parse(execFileSync('sqlite3', ['-json', '-readonly', args.db, "select * from docs where coll='audio'"], { maxBuffer: 1 << 30 }).toString() || '[]');
const recs = [];
for (const r of rows) {
  let id = null, data = null;
  for (const [k, v] of Object.entries(r)) {
    if (typeof v === 'string' && /^sd\d+[a-z]?$/.test(v)) id = v;
    if (typeof v === 'string' && v.startsWith('{')) { try { const o = JSON.parse(v); if (o.parts) data = o; } catch {} }
  }
  if (id && data) recs.push({ id, data });
}
const page = id => +id.match(/\d+/)[0];
const order = id => page(id) * 10 + (id.match(/[a-z]$/) ? id.charCodeAt(id.length - 1) - 96 : 0);
const todo = recs.filter(r => ONLY ? ONLY.has(r.id) : page(r.id) >= FROM && page(r.id) <= TO).sort((a, b) => order(a.id) - order(b.id));
console.log(`records: ${recs.length} · to build: ${todo.length}`);

const name = id => 'saadi-' + id.replace(/^sd(\d+)/, (_, n) => 'p' + n.padStart(3, '0'));
const MODE = args.mode || 'video';
const SHORTS = path.join(OUT, 'shorts'); if (MODE === 'shorts') fs.mkdirSync(SHORTS, { recursive: true });
let ok = 0, skip = 0, fail = 0;
for (const r of todo) {
  const final = MODE === 'thumb' ? path.join(OUT, name(r.id) + '.jpg')
    : MODE === 'shorts' ? path.join(SHORTS, '.done-' + r.id) : path.join(OUT, name(r.id) + '.mp4');
  if (fs.existsSync(final) && (MODE !== 'thumb' || fs.existsSync(final.replace(/\.jpg$/, '.title')))) { skip++; continue; }
  const recFile = path.join(OUT, 'records', r.id + '.json');
  fs.writeFileSync(recFile, JSON.stringify(r.data));
  const work = path.join(OUT, (MODE === 'video' ? 'work-' : MODE + '-work-') + r.id);
  const t0 = Date.now();
  try {
    // --align: مطابقة النص مع الصوت آلياً (align.py) قبل الصنع؛ النتيجة تُحفظ في OUT/align وتُستعمل لكل الأنواع
    let alignArgs = [];
    if (args.align && MODE !== 'thumb') {
      const af = path.join(OUT, 'align', r.id + '.json');
      if (!fs.existsSync(af)) {
        fs.mkdirSync(path.dirname(af), { recursive: true });
        const dw = path.join(OUT, 'align-work-' + MODE + '-' + r.id);
        execFileSync('node', [BUILD, '--lesson', r.id, '--record', recFile, '--blobs', args.blobs, '--books', args.books, '--fonts', args.fonts, '--out', dw, '--mode', 'dump'], { stdio: ['ignore', 'pipe', 'inherit'] });
        execFileSync('flock', [path.join(OUT, 'align', '.lock'), 'nice', '-n', '15', PY, path.join(path.dirname(BUILD), 'align.py'), path.join(dw, 'dump.json'), af + '.tmp', '--model', args.align === 'true' || args.align === undefined ? 'base' : args.align], { stdio: ['ignore', 'pipe', 'inherit'] });
        fs.renameSync(af + '.tmp', af); fs.rmSync(dw, { recursive: true, force: true });
      }
      alignArgs = ['--align', af];
    }
    execFileSync('node', [BUILD, '--lesson', r.id, '--record', recFile, '--blobs', args.blobs, '--books', args.books,
      '--fonts', args.fonts, '--out', work, '--mode', MODE, ...alignArgs, ...(args.link ? ['--link', args.link] : []),
      ...(args.logo ? ['--logo', path.resolve(args.logo), '--logo-pos', args['logo-pos'] || 'tr'] : [])], { stdio: ['ignore', 'pipe', 'inherit'] });
    if (MODE === 'thumb') { fs.renameSync(path.join(work, name(r.id) + '.title'), final.replace(/\.jpg$/, '.title')); fs.renameSync(path.join(work, name(r.id) + '.jpg'), final); }
    else if (MODE === 'shorts') {
      for (const f of fs.readdirSync(work).filter(f => /^short-.*\.(mp4|txt|json)$/.test(f))) fs.renameSync(path.join(work, f), path.join(SHORTS, f));
      fs.writeFileSync(final, '');
    } else for (const ext of ['.mp4', '.ar.srt', '.txt', '.json']) fs.renameSync(path.join(work, name(r.id) + ext), path.join(OUT, name(r.id) + ext));
    fs.rmSync(work, { recursive: true, force: true });
    ok++; console.log(`✓ ${r.id}  ${Math.round((Date.now() - t0) / 1000)}s`);
  } catch (e) {
    fail++; console.log(`✗ ${r.id}  ${e.signal ? '[' + e.signal + '] ' : ''}${String(e.message).split('\n')[0].slice(0, 200)}`);
    fs.appendFileSync(path.join(OUT, 'failed.txt'), r.id + '\n');
  }
}
console.log(`done: ${ok} built · ${skip} already there · ${fail} failed`);
