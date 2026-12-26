#!/usr/bin/env node
// يصنع فيديوهات تفسير السعدي كلها على خادم «درجات»، درسًا درسًا، ويتخطى ما صُنع من قبل.
//
//   node batch.mjs --db /mnt/HC_Volume_107402272/data/rasikhun.db \
//                  --blobs /mnt/HC_Volume_107402272/data/blobs \
//                  --books <مجلد التطبيق الذي فيه bundle-sd*.js> \
//                  --fonts ./fonts --out ./videos [--from 1 --to 604] [--only sd1,sd106b]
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
let ok = 0, skip = 0, fail = 0;
for (const r of todo) {
  const final = path.join(OUT, name(r.id) + '.mp4');
  if (fs.existsSync(final)) { skip++; continue; }
  const recFile = path.join(OUT, 'records', r.id + '.json');
  fs.writeFileSync(recFile, JSON.stringify(r.data));
  const work = path.join(OUT, 'work-' + r.id);
  const t0 = Date.now();
  try {
    execFileSync('node', [BUILD, '--lesson', r.id, '--record', recFile, '--blobs', args.blobs, '--books', args.books,
      '--fonts', args.fonts, '--out', work, ...(args.link ? ['--link', args.link] : []),
      ...(args.logo ? ['--logo', path.resolve(args.logo), '--logo-pos', args['logo-pos'] || 'tr'] : [])], { stdio: ['ignore', 'pipe', 'inherit'] });
    for (const ext of ['.mp4', '.ar.srt', '.txt', '.json']) fs.renameSync(path.join(work, name(r.id) + ext), path.join(OUT, name(r.id) + ext));
    fs.rmSync(work, { recursive: true, force: true });
    ok++; console.log(`✓ ${r.id}  ${Math.round((Date.now() - t0) / 1000)}s`);
  } catch (e) {
    fail++; console.log(`✗ ${r.id}  ${e.message.split('\n')[0]}`);
    fs.appendFileSync(path.join(OUT, 'failed.txt'), r.id + '\n');
  }
}
console.log(`done: ${ok} built · ${skip} already there · ${fail} failed`);
