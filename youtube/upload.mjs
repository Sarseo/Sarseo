#!/usr/bin/env node
// يرفع فيديوهات تفسير السعدي (من batch.mjs) إلى قناتك في YouTube:
// الفيديو بعنوانه ووصفه وفصوله، والترجمة العربية، وقائمة تشغيل لكل جزء، مع جدولة النشر.
// لا يحتاج مكتبات: Node 22 وحده.  خطوات الإعداد في SETUP-YOUTUBE.md
//
//   node upload.mjs auth --client client_secret.json            ← مرة واحدة: إذن القناة
//   node upload.mjs run  --videos /path/videos [خيارات]          ← الرفع (يُكمل من حيث توقف)
//
// خيارات run:
//   --privacy public|unlisted|private   (افتراضي public)
//   --start 2027-01-05T14:00+01:00 --every 24   جدولة: أول فيديو في هذا الوقت ثم كل 24 ساعة
//                                             (الفيديو يبقى خاصًّا حتى موعده ثم يُنشر وحده)
//   --max 20              أقصى عدد يُرفع في هذا التشغيل
//   --no-captions         بلا ترجمة (الترجمة 400 وحدة من 10,000 يوميًّا؛ بدونها يُرفع أكثر)
//   --no-playlists        بلا قوائم تشغيل
//   --dry                 يعرض ما سيُرفع ولا يرفع شيئًا
//   الصورة المصغّرة saadi-pNNN.jpg تُرفع إن وُجدت (تحتاج قناة موثّقة بالهاتف)
//
//   node upload.mjs shorts --videos /path/videos/shorts --max 3 --every 8
//       يرفع المقاطع القصيرة، ويجدول نشرها واحداً كل 8 ساعات بعد آخر مقطع مجدول
//       أو --slots 04:00,09:00,12:00,15:00,18:00,20:00  مواعيد ثابتة يومياً (UTC)

import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const [cmd, ...rest] = process.argv.slice(2);
const args = {}; for (let i = 0; i < rest.length; i++) if (rest[i].startsWith('--')) {
  const k = rest[i].slice(2), v = rest[i + 1]; if (v === undefined || v.startsWith('--')) args[k] = true; else { args[k] = v; i++; } }
const TOKEN = path.resolve(args.token || path.join(HERE, 'youtube-token.json'));
const SCOPE = 'https://www.googleapis.com/auth/youtube.force-ssl';   // رفع، وترجمة، وقوائم تشغيل
const REDIRECT = 'http://127.0.0.1:8085';
const die = m => { console.error(m); process.exit(1); };

// ---------------------------------------------------------------- الإذن
async function auth() {
  const file = args.client || die('missing --client client_secret.json');
  const c = JSON.parse(fs.readFileSync(file, 'utf8')); const cl = c.installed || c.web || die('client file: no "installed" client (choose Desktop app)');
  const url = 'https://accounts.google.com/o/oauth2/v2/auth?' + new URLSearchParams({ client_id: cl.client_id, redirect_uri: REDIRECT,
    response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent' });
  console.log('\n1) افتح هذا الرابط في متصفحك، وسجّل الدخول بحساب القناة، ووافق:\n\n' + url + '\n');
  console.log('2) بعد الموافقة ينتقل المتصفح إلى صفحة 127.0.0.1 قد لا تفتح. هذا طبيعي.');
  console.log('   انسخ عنوانها كاملًا من شريط العنوان والصقه هنا:\n');
  const code = await new Promise(res => {
    let rl;
    const done = k => { srv.close(); rl?.close(); res(k); };
    const srv = http.createServer((req, r) => { const u = new URL(req.url, REDIRECT); const k = u.searchParams.get('code');
      if (k) { r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); r.end('<p dir="rtl">تم. ارجع إلى الطرفية.</p>'); done(k); } else r.end(); });
    srv.on('error', () => {}); srv.listen(8085, '127.0.0.1');
    // لصق يدوي: نقبل فقط عنوانًا فيه code= أو رمزًا يبدأ بـ 4/، ونتجاهل غير ذلك
    rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.on('line', line => { const s = line.trim();
      if (s.includes('code=')) done(new URL(s.startsWith('http') ? s : REDIRECT + '/?' + s.split('?').pop()).searchParams.get('code'));
      else if (/^4\/[\w-]+$/.test(s)) done(s);
      else if (s) console.log('   (تجاهلت هذا السطر — الصق عنوان 127.0.0.1 كاملًا، أو انتظر)'); });
    rl.setPrompt('> '); rl.prompt();
  });
  const t = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({
    code, client_id: cl.client_id, client_secret: cl.client_secret, redirect_uri: REDIRECT, grant_type: 'authorization_code' }) })).json();
  if (!t.refresh_token) die('لم يُعطِ Google رمز التحديث: ' + JSON.stringify(t));
  fs.writeFileSync(TOKEN, JSON.stringify({ client_id: cl.client_id, client_secret: cl.client_secret, refresh_token: t.refresh_token }, null, 1), { mode: 0o600 });
  const ch = await api('GET', 'channels?part=snippet&mine=true');
  console.log('\n✓ تم الإذن لقناة: ' + (ch.items?.[0]?.snippet?.title || '?') + '\n  حُفظ في ' + TOKEN);
}

// ---------------------------------------------------------------- الاتصال بـ API
let access = null, accessExp = 0;
async function token() {
  if (access && Date.now() < accessExp - 60e3) return access;
  const s = JSON.parse(fs.readFileSync(TOKEN, 'utf8'));
  const t = await (await fetch('https://oauth2.googleapis.com/token', { method: 'POST', body: new URLSearchParams({
    client_id: s.client_id, client_secret: s.client_secret, refresh_token: s.refresh_token, grant_type: 'refresh_token' }) })).json();
  if (!t.access_token) die('تعذّر تجديد الإذن (شغّل auth من جديد): ' + JSON.stringify(t));
  access = t.access_token; accessExp = Date.now() + t.expires_in * 1000; return access;
}
class ApiError extends Error { constructor(s, b) { super(`HTTP ${s}: ${b}`); this.status = s; this.body = b;
  this.quota = /quotaExceeded|uploadLimitExceeded|dailyLimitExceeded|rateLimitExceeded/.test(b); } }
async function api(method, p, body, base = 'https://www.googleapis.com/youtube/v3/') {
  for (let a = 0; ; a++) {
    const r = await fetch(base + p, { method, headers: { Authorization: 'Bearer ' + await token(),
      ...(body && !(body instanceof Buffer) ? { 'Content-Type': 'application/json; charset=UTF-8' } : {}) },
      body: body instanceof Buffer ? body : body ? JSON.stringify(body) : undefined });
    const txt = await r.text();
    if (r.ok) return txt ? JSON.parse(txt) : {};
    if (r.status >= 500 && a < 4) { await new Promise(s => setTimeout(s, 2 ** a * 2000)); continue; }
    throw new ApiError(r.status, txt);
  }
}

// رفع قابل للاستئناف: إن انقطع الاتصال يسأل الخادم أين وصل ويكمل
async function uploadVideo(file, meta, notify = true) {
  const size = fs.statSync(file).size;
  const start = await fetch('https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status' + (notify ? '' : '&notifySubscribers=false'), {
    method: 'POST', headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Length': String(size), 'X-Upload-Content-Type': 'video/mp4' }, body: JSON.stringify(meta) });
  if (!start.ok) throw new ApiError(start.status, await start.text());
  const loc = start.headers.get('location');
  let from = 0;
  for (let a = 0; a < 8; a++) {
    try {
      const r = await fetch(loc, { method: 'PUT', duplex: 'half', headers: { Authorization: 'Bearer ' + await token(),
        'Content-Length': String(size - from), ...(from ? { 'Content-Range': `bytes ${from}-${size - 1}/${size}` } : {}) },
        body: fs.createReadStream(file, { start: from }) });
      if (r.ok) return JSON.parse(await r.text());
      if (r.status < 500 && r.status !== 308) throw new ApiError(r.status, await r.text());
    } catch (e) { if (e instanceof ApiError) throw e; }
    await new Promise(s => setTimeout(s, 2 ** a * 2000));
    const q = await fetch(loc, { method: 'PUT', headers: { Authorization: 'Bearer ' + await token(), 'Content-Range': `bytes */${size}` } });
    if (q.ok) return JSON.parse(await q.text());
    const rg = q.headers.get('range'); from = rg ? +rg.split('-')[1] + 1 : 0;
    process.stdout.write(`  … استئناف من ${Math.round(from / size * 100)}%\n`);
  }
  throw new Error('upload failed after retries');
}

async function uploadCaption(videoId, srt) {
  const b = 'yt' + Date.now(), meta = JSON.stringify({ snippet: { videoId, language: 'ar', name: 'العربية', isDraft: false } });
  const body = Buffer.concat([Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${meta}\r\n--${b}\r\nContent-Type: application/octet-stream\r\n\r\n`),
    fs.readFileSync(srt), Buffer.from(`\r\n--${b}--`)]);
  for (let a = 0; ; a++) {
    const r = await fetch('https://www.googleapis.com/upload/youtube/v3/captions?uploadType=multipart&part=snippet', { method: 'POST',
      headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': `multipart/related; boundary=${b}` }, body });
    if (r.ok) return JSON.parse(await r.text());
    const t = await r.text();
    // إعادة المحاولة بعد خطأ 5xx قد تجد الترجمة قد أُنشئت فعلاً في المحاولة الأولى
    if (r.status === 409 && /alreadyExists/.test(t)) return { alreadyExists: true };
    if (r.status >= 500 && a < 3) { await new Promise(s => setTimeout(s, 4000)); continue; }
    throw new ApiError(r.status, t);
  }
}

async function setThumb(videoId, jpg) {
  const r = await fetch('https://www.googleapis.com/upload/youtube/v3/thumbnails/set?videoId=' + videoId, { method: 'POST',
    headers: { Authorization: 'Bearer ' + await token(), 'Content-Type': 'image/jpeg' }, body: fs.readFileSync(jpg) });
  if (!r.ok) throw new ApiError(r.status, await r.text());
}

// ---------------------------------------------------------------- الأجزاء وقوائم التشغيل
const JUZ_START = [1, 22, 42, 62, 82, 102, 121, 142, 162, 182, 201, 222, 242, 262, 282, 302, 322, 342, 362, 382, 402, 422, 442, 462, 482, 502, 522, 542, 562, 582];
const juzOf = p => JUZ_START.filter(s => s <= p).length;
const JUZ_AR = ['الأول','الثاني','الثالث','الرابع','الخامس','السادس','السابع','الثامن','التاسع','العاشر','الحادي عشر','الثاني عشر','الثالث عشر','الرابع عشر','الخامس عشر','السادس عشر','السابع عشر','الثامن عشر','التاسع عشر','العشرون','الحادي والعشرون','الثاني والعشرون','الثالث والعشرون','الرابع والعشرون','الخامس والعشرون','السادس والعشرون','السابع والعشرون','الثامن والعشرون','التاسع والعشرون','الثلاثون'];

// ---------------------------------------------------------------- روابط آخر الوصف
// قائمة تشغيل الجزء + رابط الاشتراك، وحذف رابط التطبيق. لا يكرر الإضافة إن وُجدت.
let CHAN = null;
const chanId = async () => CHAN || (CHAN = (await api('GET', 'channels?part=id&mine=true')).items[0].id);
function betterDesc(desc, { channel, playlist, juz }) {
  if (desc.includes('sub_confirmation=1')) return desc;
  // رابط التطبيق يُحذف من الوصف (بطلب صاحب القناة)
  const d = desc.replace(/^تابع الدرس[^\n]*\n\s*https:\/\/app\.darajaat\.de\/\S*\n?/m, '')
    .replace(/\n?، وتطبيق «درجات»: https:\/\/app\.darajaat\.de\/\S*/, '')
    .split('\n').filter(l => !l.includes('app.darajaat.de')).join('\n').replace(/\n{3,}/g, '\n\n');
  const extra = (playlist ? `▶️ بقية دروس الجزء ${JUZ_AR[juz - 1]}: https://www.youtube.com/playlist?list=${playlist}\n` : '')
    + `🔔 اشترك ليصلك كل درس جديد: https://www.youtube.com/channel/${channel}?sub_confirmation=1\n`;
  const L = d.split('\n'); let k = L.length - 1; while (k > 0 && !L[k].trim()) k--;
  if (L[k].trim().startsWith('#')) L.splice(k, 0, ...extra.trimEnd().split('\n'), ''); else L.push('', ...extra.trimEnd().split('\n'));
  return L.join('\n');
}
async function ensurePlaylist(state, save, juz) {
  if (!state.playlists[juz]) {
    const pl = await api('POST', 'playlists?part=snippet,status', { snippet: { title: 'تفسير السعدي — الجزء ' + JUZ_AR[juz - 1],
      description: 'شرح تفسير السعدي (تيسير الكريم الرحمن) للجزء ' + JUZ_AR[juz - 1] + '، صفحةً صفحة، مع عرض الآيات ونص التفسير.',
      defaultLanguage: 'ar' }, status: { privacyStatus: 'public' } });
    state.playlists[juz] = pl.id; save(); console.log('  ✓ قائمة تشغيل الجزء ' + JUZ_AR[juz - 1]);
  }
  return state.playlists[juz];
}

//   node upload.mjs desc --videos DIR [--dry]   يحدّث آخر الوصف في الفيديوهات المرفوعة فقط؛ لا يرفع ولا يحذف
async function descAll() {
  const DIR = path.resolve(args.videos || die('missing --videos'));
  const STATE = path.join(DIR, 'uploaded.json');
  const state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
  const up = path.join(DIR, '..', 'uploaded.json');
  const playlists = state.playlists && Object.keys(state.playlists).length ? state.playlists : fs.existsSync(up) ? JSON.parse(fs.readFileSync(up, 'utf8')).playlists || {} : {};
  const channel = await chanId();
  const keys = Object.keys(state.videos).filter(k => /^[\w-]{11}$/.test(state.videos[k].id || '') && !state.videos[k].desc).sort();
  let done = 0, same = 0, err = 0, stop = false;
  for (let i = 0; i < keys.length && !stop; i += 50) {
    const part = keys.slice(i, i + 50);
    const r = await api('GET', 'videos?part=snippet&maxResults=50&id=' + part.map(k => state.videos[k].id).join(','));
    const byId = new Map(r.items.map(it => [it.id, it.snippet]));
    for (const k of part) {
      const s = state.videos[k], sn = byId.get(s.id); if (!sn) { console.log('? ' + k + ' ليس في القناة'); continue; }
      const juz = juzOf(+k.match(/p(\d+)/)[1]), nd = betterDesc(sn.description, { channel, playlist: playlists[juz], juz });
      if (nd === sn.description) { s.desc = 1; save(); same++; continue; }
      if (args.dry) { if (!done) console.log('--- مثال (' + k + ') ---\n' + nd.split('\n').slice(-7).join('\n') + '\n---'); done++; continue; }
      try {
        await api('PUT', 'videos?part=snippet', { id: s.id, snippet: { title: sn.title, description: nd.slice(0, 5000), categoryId: sn.categoryId,
          tags: sn.tags, defaultLanguage: sn.defaultLanguage, defaultAudioLanguage: sn.defaultAudioLanguage } });
        s.desc = 1; save(); done++; console.log('✓ ' + k);
      } catch (e) {
        if (e.quota) { console.log('■ انتهت حصة اليوم. شغّل الأمر نفسه غداً فيكمل من هنا.'); stop = true; break; }
        console.log('✗ ' + k + ': ' + String(e.message).slice(0, 150)); err++;
      }
    }
  }
  console.log(`\nفي السجل: ${keys.length} · ${args.dry ? 'ستُحدَّث' : 'حُدّثت'}: ${done} · محدّثة أصلاً: ${same} · أخطاء: ${err}`);
}

async function run() {
  const DIR = path.resolve(args.videos || die('missing --videos'));
  const STATE = path.join(DIR, 'uploaded.json');
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : { videos: {}, playlists: {} };
  const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
  const privacy = args.privacy || 'public', max = +(args.max || 1e9), every = +(args.every || 24) * 3600e3;
  const start = args.start ? new Date(args.start) : null; if (start && isNaN(start)) die('bad --start');

  const order = f => { const m = f.match(/p(\d+)([a-z]?)/); return +m[1] * 10 + (m[2] ? m[2].charCodeAt(0) - 96 : 0); };
  const files = fs.readdirSync(DIR).filter(f => /^saadi-p\d+[a-z]?\.mp4$/.test(f)).sort((a, b) => order(a) - order(b));
  // موعد كل فيديو ثابت بترتيبه في السلسلة كلها، فلا يتغير إن رُفع على أيام
  const slot = new Map(files.map((f, i) => [f, i]));
  // --captions-only: يضيف الترجمات للفيديوهات المرفوعة فقط، ولا يرفع جديداً
  const capOnly = !!args['captions-only'];
  const todo = files.filter(f => { const s = state.videos[f];
    if (capOnly) return s?.id && !s.caption;
    return !s || !s.id || (!args['no-captions'] && !s.caption) || (!args['no-playlists'] && !s.playlist)
      || (!args['no-thumbs'] && !s.thumb && fs.existsSync(path.join(DIR, f.replace(/\.mp4$/, '.jpg')))); });
  let thumbOff = !!args['no-thumbs'];
  console.log(`فيديوهات: ${files.length} · مرفوعة كاملة: ${files.length - todo.length} · المتبقي: ${todo.length}`);

  // ما هو مرفوع في القناة أصلاً (بالعنوان نفسه) لا يُرفع ثانيةً، حتى لو ضاع سجل الرفع
  const onChannel = new Map();
  if (!args.dry && todo.some(f => !state.videos[f]?.id)) {
    const up = (await api('GET', 'channels?part=contentDetails&mine=true')).items[0].contentDetails.relatedPlaylists.uploads;
    for (let tok = ''; tok !== null;) {
      const r = await api('GET', `playlistItems?part=snippet&maxResults=50&playlistId=${up}${tok ? '&pageToken=' + tok : ''}`);
      for (const it of r.items) if (!onChannel.has(it.snippet.title)) onChannel.set(it.snippet.title, it.snippet.resourceId.videoId);
      tok = r.nextPageToken || null;
    }
    console.log(`في القناة الآن: ${onChannel.size} فيديو`);
  }

  // --notify all (افتراضي) | first: إشعار المشتركين لأول فيديو في كل تشغيل فقط | none
  const notifyMode = args.notify || 'all'; let sent = 0;
  let done = 0;
  for (const f of todo) {
    if (done >= max) break;
    const base = path.join(DIR, f.replace(/\.mp4$/, '')), info = JSON.parse(fs.readFileSync(base + '.json', 'utf8'));
    let desc = fs.readFileSync(base + '.txt', 'utf8'); const juz = juzOf(info.page);
    const at = start ? new Date(start.getTime() + slot.get(f) * every) : null;
    const s = state.videos[f] || (state.videos[f] = {});
    console.log(`\n${f}  ${info.title}${at ? '  ← ينشر ' + at.toISOString() : ''}`);
    if (args.dry) { done++; continue; }
    if (!s.id && onChannel.has(info.title.slice(0, 100))) {
      Object.assign(s, { id: onChannel.get(info.title.slice(0, 100)), caption: true, playlist: true, existing: true }); save();
      console.log('  = موجود في القناة، لا يُرفع ثانيةً: https://youtu.be/' + s.id);
    }
    try {
      if (!s.id && !capOnly) {
        const status = at && at > new Date() ? { privacyStatus: 'private', publishAt: at.toISOString() } : { privacyStatus: privacy };
        desc = betterDesc(desc, { channel: await chanId(), playlist: args['no-playlists'] ? null : await ensurePlaylist(state, save, juz), juz }); s.desc = 1;
        const v = await uploadVideo(path.join(DIR, f), {
          snippet: { title: info.title.slice(0, 100), description: desc.slice(0, 5000), categoryId: '27', defaultLanguage: 'ar', defaultAudioLanguage: 'ar',
            tags: ['تفسير السعدي', 'تفسير القرآن', 'السعدي', 'تيسير الكريم الرحمن', 'درجات', 'الجزء ' + JUZ_AR[juz - 1]] },
          status: { ...status, selfDeclaredMadeForKids: false, embeddable: true, license: 'youtube' } },
          notifyMode === 'all' || (notifyMode === 'first' && sent === 0));
        sent++;
        s.id = v.id; save(); console.log('  ✓ رُفع: https://youtu.be/' + v.id);
      }
      if (!thumbOff && !capOnly && !s.thumb && fs.existsSync(base + '.jpg')) {
        try { await setThumb(s.id, base + '.jpg'); s.thumb = true; save(); console.log('  ✓ الصورة المصغّرة'); }
        catch (e) { if (e.quota) throw e; thumbOff = true;
          console.log('  ✗ الصورة المصغّرة: ' + e.status + ' — غالباً القناة غير موثّقة: youtube.com/verify . نكمل بدونها.'); }
      }
      if (!args['no-captions'] && !s.caption && fs.existsSync(base + '.ar.srt')) {
        await uploadCaption(s.id, base + '.ar.srt'); s.caption = true; save(); console.log('  ✓ الترجمة');
      }
      if (!args['no-playlists'] && !capOnly && !s.playlist) {
        await ensurePlaylist(state, save, juz);
        await api('POST', 'playlistItems?part=snippet', { snippet: { playlistId: state.playlists[juz], resourceId: { kind: 'youtube#video', videoId: s.id } } });
        s.playlist = true; save(); console.log('  ✓ أُضيف إلى القائمة');
      }
      done++;
    } catch (e) {
      if (e.quota) { console.log('\n■ انتهت حصة اليوم من Google. شغّل الأمر نفسه غدًا (تتجدد منتصف الليل بتوقيت المحيط الهادئ)، فيكمل من هنا.'); break; }
      console.log('  ✗ ' + f + ': ' + (e.status || '') + ' ' + String(e.message || e).replace(/\s+/g, ' ').slice(0, 300));
      fs.appendFileSync(path.join(DIR, 'upload-failed.txt'), new Date().toISOString() + ' ' + f + ' ' + (e.status || '') + '\n');
    }
  }
  console.log(`\nتم في هذا التشغيل: ${done}`);
}

async function shorts() {
  const DIR = path.resolve(args.videos || die('missing --videos'));
  const STATE = path.join(DIR, 'uploaded.json');
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : { videos: {}, lastAt: null };
  const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
  const max = +(args.max || 3), every = +(args.every || 8) * 3600e3;
  // --slots 04:00,09:00,...  مواعيد نشر ثابتة كل يوم بتوقيت UTC (بدل --every)
  const slots = (args.slots || '').split(',').filter(Boolean).map(x => x.split(':').map(Number)).sort((a, b) => a[0] * 60 + a[1] - b[0] * 60 - b[1]);
  // روابط دروس الصفحات الكاملة المرفوعة (المجلد الأب)
  const LONG = path.join(DIR, '..', 'uploaded.json'), longSt = fs.existsSync(LONG) ? JSON.parse(fs.readFileSync(LONG, 'utf8')) : {}, long = longSt.videos || {}, longPl = longSt.playlists || {};
  const order = f => { const m = f.match(/p(\d+)([a-z]?)-(\d+)/); return (+m[1] * 10 + (m[2] ? m[2].charCodeAt(0) - 96 : 0)) * 100 + +m[3]; };
  const todo = fs.readdirSync(DIR).filter(f => /^short-p\d+[a-z]?-\d+\.mp4$/.test(f) && !state.videos[f]?.id).sort((a, b) => order(a) - order(b));
  console.log(`مقاطع قصيرة غير مرفوعة: ${todo.length}`);
  let done = 0;
  for (const f of todo.slice(0, max)) {
    const base = path.join(DIR, f.replace(/\.mp4$/, '')), info = JSON.parse(fs.readFileSync(base + '.json', 'utf8'));
    let desc = fs.readFileSync(base + '.txt', 'utf8');
    const lv = long['saadi-' + f.match(/p\d+[a-z]?/)[0] + '.mp4'];
    if (lv?.id) desc = desc.replace('تفسير الصفحة كاملة على القناة', 'تفسير الصفحة كاملة: https://youtu.be/' + lv.id + '\n');
    const last = state.lastAt ? new Date(state.lastAt).getTime() : 0;
    let at = new Date(Math.max(Date.now() + 3600e3, last + every));
    if (slots.length) {   // أول موعد ثابت (UTC) بعد آخر مقطع مجدول، وبعد ساعة من الآن على الأقل
      const from = Math.max(Date.now() + 3600e3, last + 60e3), d0 = new Date(from); d0.setUTCHours(0, 0, 0, 0);
      at = null;
      for (let day = 0; !at; day++) for (const [h, m] of slots) {
        const t = d0.getTime() + day * 864e5 + (h * 60 + m) * 60e3; if (t >= from) { at = new Date(t); break; } }
    }
    console.log(`\n${f}  ${info.title}  ← ينشر ${at.toISOString()}`);
    if (args.dry) { done++; continue; }
    try {
      const jz = juzOf(info.page), nd = betterDesc(desc, { channel: await chanId(), playlist: longPl[jz], juz: jz });
      const v = await uploadVideo(path.join(DIR, f), {
        snippet: { title: info.title.slice(0, 100), description: nd.slice(0, 5000), categoryId: '27', defaultLanguage: 'ar', defaultAudioLanguage: 'ar',
          tags: ['تفسير السعدي', 'تفسير القرآن', 'قرآن', 'shorts', 'تدبر'] },
        status: { privacyStatus: 'private', publishAt: at.toISOString(), selfDeclaredMadeForKids: false, embeddable: true, license: 'youtube' } }, false);
      state.videos[f] = { id: v.id, at: at.toISOString(), desc: 1, v2: true }; state.lastAt = at.toISOString(); save();
      console.log('  ✓ رُفع: https://youtu.be/' + v.id); done++;
    } catch (e) {
      if (e.quota) { console.log('\n■ انتهت حصة اليوم من Google.'); break; }
      console.log('  ✗ ' + f + ': ' + (e.status || '') + ' ' + String(e.message || e).replace(/\s+/g, ' ').slice(0, 300));
    }
  }
  console.log(`\nتم في هذا التشغيل: ${done}`);
}

// فيديو واحد أيّاً كان: يعرض اسم القناة وينتظر الموافقة ثم يرفع
//   node upload.mjs one --file v.mp4 --title "..." --desc-file d.txt [--privacy public] [--tags a,b]
async function one() {
  const file = args.file || die('missing --file'), title = args.title || die('missing --title');
  const desc = args['desc-file'] ? fs.readFileSync(args['desc-file'], 'utf8').trim() : (args.desc || '');
  const ch = (await api('GET', 'channels?part=snippet&mine=true')).items[0];
  console.log(`القناة: ${ch.snippet.title}\nالملف: ${file} (${(fs.statSync(file).size / 1e6).toFixed(1)} MB)\nالعنوان: ${title}\nالظهور: ${args.privacy || 'public'}\n`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const ok = (await rl.question('أرفع على هذه القناة؟ اكتب yes: ')).trim().toLowerCase(); rl.close();
  if (ok !== 'yes') die('أُلغي.');
  const v = await uploadVideo(file, {
    snippet: { title: title.slice(0, 100), description: desc.slice(0, 5000), categoryId: '27', defaultLanguage: 'ar', defaultAudioLanguage: 'ar',
      tags: args.tags ? String(args.tags).split(',') : [] },
    status: { privacyStatus: args.privacy || 'public', selfDeclaredMadeForKids: false, embeddable: true, license: 'youtube' } });
  console.log('✓ رُفع: https://youtu.be/' + v.id);
}

// ---------------------------------------------------------------- استبدال المقاطع القصيرة المجدولة
//   node upload.mjs reshorts --videos DIR/shorts [--dry]
//   المقطع المجدول الذي لم يُنشر بعد يُستبدل بملفه الجديد في الموعد نفسه: يُرفع الجديد أولاً ثم يُحذف القديم.
//   المنشور فعلاً لا يُمَس.
async function reshorts() {
  const DIR = path.resolve(args.videos || die('missing --videos'));
  const STATE = path.join(DIR, 'uploaded.json'), state = JSON.parse(fs.readFileSync(STATE, 'utf8'));
  const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
  const LONG = path.join(DIR, '..', 'uploaded.json'), longSt = fs.existsSync(LONG) ? JSON.parse(fs.readFileSync(LONG, 'utf8')) : {}, long = longSt.videos || {}, longPl = longSt.playlists || {};
  const keys = Object.keys(state.videos).filter(f => { const s = state.videos[f];
    return /^[\w-]{11}$/.test(s.id || '') && s.at && new Date(s.at).getTime() > Date.now() + 20 * 60e3 && !s.v2; }).sort((a, b) => new Date(state.videos[a].at) - new Date(state.videos[b].at));
  let done = 0, wait = 0, err = 0;
  for (const f of keys) {
    const s = state.videos[f], base = path.join(DIR, f.replace(/\.mp4$/, ''));
    if (!['.mp4', '.json', '.txt'].every(x => fs.existsSync(base + x))) { wait++; console.log('… ' + f + ' لم يُصنع ملفه الجديد بعد'); continue; }
    const info = JSON.parse(fs.readFileSync(base + '.json', 'utf8'));
    console.log(`${f}  ${info.title}  ← ${s.at}`);
    if (args.dry) { done++; continue; }
    try {
      let desc = fs.readFileSync(base + '.txt', 'utf8');
      const lv = long['saadi-' + f.match(/p\d+[a-z]?/)[0] + '.mp4'];
      if (lv?.id) desc = desc.replace('تفسير الصفحة كاملة على القناة', 'تفسير الصفحة كاملة: https://youtu.be/' + lv.id + '\n');
      const jz = juzOf(info.page), nd = betterDesc(desc, { channel: await chanId(), playlist: longPl[jz], juz: jz });
      const v = await uploadVideo(base + '.mp4', {
        snippet: { title: info.title.slice(0, 100), description: nd.slice(0, 5000), categoryId: '27', defaultLanguage: 'ar', defaultAudioLanguage: 'ar',
          tags: ['تفسير السعدي', 'تفسير القرآن', 'قرآن', 'shorts', 'تدبر'] },
        status: { privacyStatus: 'private', publishAt: s.at, selfDeclaredMadeForKids: false, embeddable: true, license: 'youtube' } }, false);
      const old = s.id; state.videos[f] = { id: v.id, at: s.at, desc: 1, v2: true, replaced: old }; save();
      await api('DELETE', 'videos?id=' + old);
      console.log('  ✓ الجديد: https://youtu.be/' + v.id + ' · حُذف القديم ' + old); done++;
    } catch (e) {
      if (e.quota) { console.log('■ انتهت حصة اليوم. شغّل الأمر نفسه غداً فيكمل.'); break; }
      console.log('  ✗ ' + String(e.message).slice(0, 200)); err++;
    }
  }
  console.log(`\nمجدولة لم تُنشر: ${keys.length} · ${args.dry ? 'ستُستبدل' : 'استُبدلت'}: ${done} · تنتظر الصنع: ${wait} · أخطاء: ${err}`);
}

// ---------------------------------------------------------------- صور العرض لكل ما في القناة
//   node upload.mjs thumbs --videos DIR   يستبدل صورة العرض فقط (بمطابقة العنوان)؛ لا يرفع ولا يحذف فيديو
async function thumbs() {
  const DIR = path.resolve(args.videos || die('missing --videos'));
  const STATE = path.join(DIR, 'uploaded.json');
  const state = fs.existsSync(STATE) ? JSON.parse(fs.readFileSync(STATE, 'utf8')) : { videos: {}, playlists: {} };
  const save = () => fs.writeFileSync(STATE, JSON.stringify(state, null, 1));
  const onChannel = new Map();
  const up = (await api('GET', 'channels?part=contentDetails&mine=true')).items[0].contentDetails.relatedPlaylists.uploads;
  for (let tok = ''; tok !== null;) {
    const r = await api('GET', `playlistItems?part=snippet&maxResults=50&playlistId=${up}${tok ? '&pageToken=' + tok : ''}`);
    for (const it of r.items) if (!onChannel.has(it.snippet.title)) onChannel.set(it.snippet.title, it.snippet.resourceId.videoId);
    tok = r.nextPageToken || null;
  }
  const list = fs.readdirSync(DIR).filter(f => /^saadi-p\d+[a-z]?\.title$/.test(f)).sort();
  let done = 0, had = 0, miss = 0, err = 0;
  for (const t of list) {
    const base = t.replace(/\.title$/, ''), jpg = path.join(DIR, base + '.jpg'), key = base + '.mp4';
    if (!fs.existsSync(jpg)) continue;
    const s = state.videos[key], id = s?.id || onChannel.get(fs.readFileSync(path.join(DIR, t), 'utf8').trim().slice(0, 100));
    if (!id) { miss++; continue; }
    if (s?.thumb) { had++; continue; }
    if (args.dry) { console.log(base + ' → https://youtu.be/' + id); done++; continue; }
    try {
      await setThumb(id, jpg);
      state.videos[key] = s?.id ? { ...s, thumb: true } : { id, caption: true, playlist: true, existing: true, thumb: true }; save();
      console.log('✓ ' + base + '  https://youtu.be/' + id); done++;
    } catch (e) {
      if (e.quota) { console.log('■ انتهت حصة اليوم. شغّل الأمر نفسه غداً فيكمل من هنا.'); break; }
      console.log('✗ ' + base + ': ' + String(e.message).slice(0, 150)); err++;
    }
  }
  console.log(`\nفي القناة: ${onChannel.size} · صور وُضعت الآن: ${done} · موضوعة سابقاً: ${had} · ليست في القناة بعد: ${miss} · أخطاء: ${err}`);
}

if (cmd === 'one') await one();
else if (cmd === 'thumbs') await thumbs();
else if (cmd === 'reshorts') await reshorts();
else if (cmd === 'thumb') { await setThumb(args.id || die('missing --id'), args.file || die('missing --file')); console.log('✓ وُضعت الصورة على https://youtu.be/' + args.id); }
else if (cmd === 'desc') await descAll();
else if (cmd === 'auth') await auth();
else if (cmd === 'run') await run();
else if (cmd === 'shorts') await shorts();
else die('usage: node upload.mjs auth --client client_secret.json  |  node upload.mjs run --videos DIR [--start ISO --every 24] [--max N]');
