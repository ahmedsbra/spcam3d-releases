/* SpCam3d app — للمبرمج: أحمد صبره 2027 */
'use strict';
window.__spcamReady = true;
const $ = id => document.getElementById(id);
const E = window.SpCamEngine;
const settings = Object.assign(
  { width: 60, depth: 11, smooth: 35, detail: 35, baseOn: true, base: 2, grid: 170, flash: 'on' },
  JSON.parse(localStorage.getItem('spcam3d-settings') || '{}'));
// v1.5.0: saved 100% smoothness melted Ahmed's holder — clamp on load
settings.smooth=Math.min(45,Math.max(0,settings.smooth??35));
settings.depth=Math.min(24,Math.max(2,settings.depth??11));
function saveSettings() { localStorage.setItem('spcam3d-settings', JSON.stringify(settings)); }
function toast(msg) { const t = $('toast'); t.textContent = msg; t.style.display = 'block'; clearTimeout(t._h); t._h = setTimeout(() => t.style.display = 'none', 3400); }
function show(id) { document.querySelectorAll('.screen').forEach(s => s.classList.toggle('on', s.id === id)); window.scrollTo(0, 0); }
window.__updateProgress = pct => {
  const u = $('upd');
  if (pct < 0) { u.style.display = 'none'; return; }
  u.style.display = 'block'; u.textContent = '⬇ تحديث ' + pct + '%';
};

/* ---------- image state ---------- */
let img = null;          // {rgba,w,h,bitmap}
let mask = null;         // Uint8Array
let extraDepths = [];    // depth maps from extra photos (same size as main after resize)
let extraPhotos = [];    // v1.6.0 saved angle photos [{blob, angleDeg}] in the project
let pendingAngleDeg = null;
let orbitVideoBlob = null, lastVideoFile = null; // v1.7.1 saved for retry
let mesh = null;
let tool = 'tap';
let posPoints = [], negPoints = [], segHistory = [];
let handMask = null, handLandmarks = null, segQuality = null, pieceWhite = false;
/* v2.1.0 assembly preview/history: snapshots of mask+points+angles+
   settings so السابق/التالي and تراجع عن التجسيم never lose photos. */
let previewMode = false, finalApproved = false;
let quickMode = false; // v2.5.0 ⚡ صوّر واطبع one-tap
let asmHistory = [], asmIndex = -1;
function asmSnapshot(label) {
  if (!img || !mask) return null;
  return { label: label || 'حالة تجميع', mask: Uint8Array.from(mask),
    pos: posPoints.map(q => ({ ...q })), neg: negPoints.map(q => ({ ...q })),
    extraDepths: extraDepths.slice(), extraPhotos: extraPhotos.slice(),
    settings: { ...settings } };
}
function asmPush(label) {
  const snap = asmSnapshot(label); if (!snap) return;
  asmHistory = asmHistory.slice(0, asmIndex + 1);
  asmHistory.push(snap);
  if (asmHistory.length > 12) asmHistory.shift();
  asmIndex = asmHistory.length - 1;
  asmNavLabel();
}
function asmNavLabel() {
  const t = $('preview-title');
  if (t) t.textContent = previewMode
    ? '👁️ معاينة التجميع قبل التوليد النهائي — حالة ' + (asmIndex + 1) + ' من ' + Math.max(1, asmHistory.length)
    : '✅ التجسيم النهائي المعتمد — حالة ' + (asmIndex + 1) + ' من ' + Math.max(1, asmHistory.length);
  for (const id of ['btn-view-prev','btn-asm-prev']) { const b=$(id); if(b){b.disabled=asmIndex<=0;b.style.opacity=asmIndex<=0?.45:1;} }
  for (const id of ['btn-view-next','btn-asm-next']) { const b=$(id); if(b){b.disabled=asmIndex>=asmHistory.length-1;b.style.opacity=asmIndex>=asmHistory.length-1?.45:1;} }
}
function asmRestore(idx, rebuildPreview) {
  if (idx < 0 || idx >= asmHistory.length) return toast('لا حالة ' + (idx < asmIndex ? 'سابقة' : 'تالية'));
  asmIndex = idx;
  const snap = asmHistory[idx];
  mask = Uint8Array.from(snap.mask); posPoints = snap.pos.map(q => ({ ...q }));
  negPoints = snap.neg.map(q => ({ ...q }));
  extraDepths = snap.extraDepths.slice(); extraPhotos = snap.extraPhotos.slice();
  Object.assign(settings, snap.settings); saveSettings(); bindSettings();
  segQuality = E.maskQuality(mask, img.rgba, img.w, img.h, { hand: handMask, points: posPoints });
  asmNavLabel();
  if ($('scr-view').classList.contains('on')) { rebuild(previewMode); viewer.reset(); }
  else drawSeg();
  toast('حالة التجميع ' + (idx + 1) + ' من ' + asmHistory.length + ': ' + snap.label);
  autosave('seg');
}
function pushHistory() {
  if (!mask) return;
  segHistory.push({ mask: Uint8Array.from(mask), pos: posPoints.map(q => ({ ...q })),
    neg: negPoints.map(q => ({ ...q })) });
  if (segHistory.length > (/iPhone|iPad/.test(navigator.userAgent) ? 4 : 25)) segHistory.shift();
}


/* ---------- v1.2.0: instant auto-save projects (IndexedDB) ----------
   Photo is saved BEFORE any heavy processing, and after every
   segmentation/brush/settings/mesh change, so a Safari crash or
   closing the app never loses Ahmed's work. Mesh is rebuilt
   deterministically from saved mask+settings on reopen (no big
   mesh arrays stored). Works in PWA and Android WebView. */
const IS_IOS = /iPhone|iPad/.test(navigator.userAgent);
let currentProjectId = null, currentProjectName = '', saveTimer = null, saveChain = Promise.resolve();
function idbOpen() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('spcam3d', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('projects', { keyPath: 'id' });
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}
async function idbOp(mode, fn) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('projects', mode);
    const req = fn(tx.objectStore('projects'));
    tx.oncomplete = () => { db.close(); resolve(req && req.result); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}
const idbPut = rec => idbOp('readwrite', st => st.put(rec));
const idbAll = () => idbOp('readonly', st => st.getAll());
const idbDel = id => idbOp('readwrite', st => st.delete(id));
function canvasBlob(cv, type, q) { return new Promise(r => cv.toBlob(r, type, q)); }
async function saveProjectNow(stage) {
  if (!img) return;
  if (!currentProjectId) {
    currentProjectId = 'p' + Date.now();
    currentProjectName = 'قطعة ' + new Date().toLocaleString('ar');
  }
  const thumbCv = document.createElement('canvas');
  thumbCv.width = 120; thumbCv.height = Math.max(1, Math.round(120 * img.h / img.w));
  thumbCv.getContext('2d').drawImage(img.canvas, 0, 0, thumbCv.width, thumbCv.height);
  let pieceBlob = null;
  const pc = $('piece-canvas');
  if (mask && pc && pc.width > 2 && stage !== 'seg') { try { pieceBlob = await canvasBlob(pc, 'image/png'); } catch (e) {} }
  const rec = {
    id: currentProjectId, name: currentProjectName,
    created: currentProjectId, updated: Date.now(), stage: stage || (mask ? 'seg' : 'photo'),
    w: img.w, h: img.h,
    photoBlob: img.golden ? await canvasBlob(img.canvas, 'image/png') : await canvasBlob(img.canvas, 'image/jpeg', 0.9), golden: !!img.golden,
    pieceBlob, thumb: thumbCv.toDataURL('image/jpeg', 0.7),
    mask: mask ? Uint8Array.from(mask) : null,
    posPoints: posPoints.map(q => ({ ...q })), negPoints: negPoints.map(q => ({ ...q })),
    extraPhotos: extraPhotos.map(e => ({ blob: e.blob, angleDeg: e.angleDeg, golden: !!e.golden })),
    videoBlob: orbitVideoBlob || null,
    settings: { ...settings },
    meshStats: mesh ? mesh.stats : null
  };
  await idbPut(rec);
  try { localStorage.setItem('spcam3d-last-project', currentProjectId); } catch (e) {}
}
function autosave(stage) {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveChain = saveChain.then(() => saveProjectNow(stage)).then(() => syncProjectToServer()).catch(e => console.warn('autosave', e));
  }, 350);
}
async function openProject(p, target) {
  if (p.stage === 'burst' && p.photoBlob) {
    currentProjectId = p.id; currentProjectName = p.name;
    burstPhotos = [{ blob: p.photoBlob }, ...(p.extraPhotos || []).filter(e => e && e.blob).map(e => ({ blob: e.blob }))];
    burstMode = true; renderBurst(); show('scr-cam');
    toast('استُرجعت مجموعة صورك (' + burstPhotos.length + ') — التقط المزيد أو اضغط «🧩 تجميع الصور لبناء مجسّم»');
    startCamera().catch(() => {});
    return;
  }
  if (!p.photoBlob && p.videoBlob) { toast('مشروع فيديو محفوظ — أعيد استخراج إطاراته الآن'); return onOrbitVideo(p.videoBlob); }
  const loaded = await loadImageSource(p.photoBlob);
  img = loaded; extraDepths = []; extraPhotos = (p.extraPhotos || []).filter(e => e && e.blob);
  segHistory = []; handMask = null; handLandmarks = null;
  mask = p.mask ? Uint8Array.from(p.mask) : null;
  if (mask && mask.length !== img.w * img.h) mask = null;
  posPoints = p.posPoints || []; negPoints = p.negPoints || [];
  if (p.settings) { Object.assign(settings, p.settings); saveSettings(); bindSettings(); }
  currentProjectId = p.id; currentProjectName = p.name;
  segQuality = mask ? E.maskQuality(mask, img.rgba, img.w, img.h, { points: posPoints }) : null;
  if (extraPhotos.length && mask) await restoreExtraDepths();
  if (target === 'view' && mask) {
    await freeHeavyModels(); show('scr-view'); requestAnimationFrame(rebuild);
  } else {
    show('scr-seg');
    if (mask) drawSeg();
    else { segStatus('جارٍ فصل القطعة من صورتك المحفوظة…'); await runSegmentation(); }
  }
  toast('فُتح مشروعك المحفوظ ✅ أكمل من حيث توقفت');
}
async function renderProjects() {
  let list = [];
  try { list = (await idbAll() || []).sort((a, b) => b.updated - a.updated); } catch (e) {}
  $('proj-list').innerHTML = list.length ? list.map(p =>
    `<div class="proj"><img src="${p.thumb}"><div style="flex:1"><b>${p.name}</b><br><small>${new Date(p.updated).toLocaleString('ar')} — ${p.stage === 'mesh' ? 'مجسّم جاهز' : p.mask ? 'مفصولة' : 'صورة محفوظة'}${p.meshStats ? ' — ' + p.meshStats.sizeMM.map(v => v.toFixed(0)).join('×') + ' مم' : ''}</small>
     <div class="seg-tools" style="margin-top:6px">
      <button class="chip" data-act="open" data-id="${p.id}">📂 فتح وتعديل</button>
      <button class="chip" data-act="hi" data-id="${p.id}">🔍 إعادة تحليل أدق</button>
      <button class="chip" data-act="stl" data-id="${p.id}">🧊 تصدير STL</button>
      <button class="chip" data-act="png" data-id="${p.id}">🖼️ صورة القطعة</button>
      <button class="chip" data-act="del" data-id="${p.id}">🗑️ حذف</button>
     </div></div></div>`).join('')
    : '<p class="note">لا مشاريع بعد — صوّر أول قطعة وستُحفظ هنا فوراً تلقائياً.</p>';
  $('proj-list').querySelectorAll('[data-act]').forEach(b => b.onclick = async () => {
    const p = list.find(q => q.id === b.dataset.id); if (!p) return;
    if (b.dataset.act === 'del') {
      if (!confirm('حذف هذا المشروع نهائياً؟')) return;
      await idbDel(p.id); if (currentProjectId === p.id) currentProjectId = null;
      renderProjects(); toast('حُذف المشروع'); return;
    }
    if (b.dataset.act === 'hi') { await openProject(p, 'seg'); $('btn-reanalyze').click(); return; }
    if (b.dataset.act === 'stl') {
      if (!p.mask) return toast('افصل القطعة أولاً ثم صدّر');
      await openProject(p, 'view'); setTimeout(() => exportMesh('stl'), 600); return;
    }
    if (b.dataset.act === 'png') { await openProject(p, 'seg'); if (mask) savePiecePng(); return; }
    await openProject(p, p.stage === 'mesh' ? 'view' : 'seg');
  });
}
async function checkResume() {
  try {
    // v2.3.0: after an automatic update reload, reopen the exact
    // project/screen that was saved before updating.
    let afterUpdate = null;
    try { afterUpdate = JSON.parse(localStorage.getItem('spcam3d-after-update') || 'null'); } catch (e) {}
    if (afterUpdate && Date.now() - (afterUpdate.ts || 0) < 10 * 60 * 1000) {
      try { localStorage.removeItem('spcam3d-after-update'); } catch (e) {}
      const all = (await idbAll() || []);
      const p = all.find(q => q.id === afterUpdate.projectId) || all.sort((a, b) => b.updated - a.updated)[0];
      if (p) {
        await openProject(p, afterUpdate.screen === 'scr-view' && p.mask ? 'view' : 'seg');
        toast('حُدّث البرنامج إلى v2.13.0 ✅ واستُرجع مشروعك كما كان');
        return;
      }
      toast('حُدّث البرنامج إلى v2.13.0 ✅');
    }
    const list = (await idbAll() || []).sort((a, b) => b.updated - a.updated);
    if (!list.length) return;
    const p = list[0], card = $('resume-card');
    if (!card) return;
    card.style.display = 'block';
    const crashed = (() => { try { return !!localStorage.getItem('spcam3d-processing'); } catch (e) { return false; } })();
    if (crashed) { try { localStorage.removeItem('spcam3d-processing'); } catch (e) {} }
    $('resume-text').textContent = (crashed ? 'استُرجع مشروعك بعد إغلاق مفاجئ ✅ ' : '') +
      p.name + ' — آخر حفظ ' + new Date(p.updated).toLocaleString('ar');
    if (crashed) setTimeout(() => openProject(p, p.mask ? 'seg' : 'seg'), 350);
    $('btn-resume').onclick = () => openProject(p, p.stage === 'mesh' ? 'view' : 'seg');
  } catch (e) { console.warn('resume check', e); }
}
async function freeHeavyModels() {
  // v1.2.0 Safari: release AI sessions + SAM embedding + salient map
  // before the 3D viewer so viewing never runs beside ~50MB of models.
  if (img) { img._samEmb = null; img._salient = null; }
  for (const k of Object.keys(ortSessions)) {
    try { if (ortSessions[k].release) await ortSessions[k].release(); } catch (e) {}
    delete ortSessions[k];
  }
  segHistory = segHistory.slice(-2);
}

/* v1.4.3: never decode a full-size photo into memory on iPhone.
   Dimensions are read from the file header (first bytes only), then
   the browser is asked for an already-resized bitmap; if that is
   unsupported, downscale in halving steps releasing each bitmap. */
async function imageHeaderSize(blob) {
  try {
    const b = new Uint8Array(await blob.slice(0, 262144).arrayBuffer());
    if (b.length > 24 && b[0] === 0x89 && b[1] === 0x50) // PNG
      return { w: (b[16]<<24)|(b[17]<<16)|(b[18]<<8)|b[19], h: (b[20]<<24)|(b[21]<<16)|(b[22]<<8)|b[23] };
    if (b.length > 10 && b[0] === 0x47 && b[1] === 0x49) // GIF
      return { w: b[6]|(b[7]<<8), h: b[8]|(b[9]<<8) };
    if (b.length > 30 && b[0] === 0x52 && b[8] === 0x57) { // WebP VP8X
      if (b[12] === 0x56 && b[15] === 0x58)
        return { w: 1 + (b[24]|(b[25]<<8)|(b[26]<<16)), h: 1 + (b[27]|(b[28]<<8)|(b[29]<<16)) };
    }
    if (b[0] === 0xFF && b[1] === 0xD8) { // JPEG: walk markers to SOF
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xFF) { i++; continue; }
        const m = b[i+1];
        if (m >= 0xC0 && m <= 0xCF && m !== 0xC4 && m !== 0xC8 && m !== 0xCC)
          return { h: (b[i+5]<<8)|b[i+6], w: (b[i+7]<<8)|b[i+8] };
        const len = (b[i+2]<<8)|b[i+3]; if (len < 2) break; i += 2 + len;
      }
    }
  } catch (e) {}
  return null;
}
let photoLoadSeq = 0;
async function loadImageSource(source) {
  // cancel any background work while a photo is being prepared
  const seq = ++photoLoadSeq;
  if (typeof segJob !== 'undefined' && segJob && !segJob.done) cancelSegJob();
  clearTimeout(saveTimer);
  const maxDim = IS_IOS ? 512 : 768; // v1.5.0 balanced: 256 melted edges
  let bmp = null, target = null;
  if (source && source.slice && source.size) {
    const dim = await imageHeaderSize(source);
    if (dim && dim.w > 0 && dim.h > 0) {
      const sc = Math.min(1, maxDim / Math.max(dim.w, dim.h));
      target = { w: Math.max(1, Math.round(dim.w * sc)), h: Math.max(1, Math.round(dim.h * sc)) };
      if (sc < 1) {
        try { bmp = await createImageBitmap(source, { resizeWidth: target.w, resizeHeight: target.h, resizeQuality: 'low' }); }
        catch (e) { bmp = null; }
      }
    }
  }
  if (!bmp) bmp = await createImageBitmap(source);
  if (seq !== photoLoadSeq) { if (bmp.close) bmp.close(); throw new Error('أُلغي تحميل الصورة'); }
  // stepwise halving: peak memory stays near one intermediate, freed each step
  let cur = bmp;
  while (Math.max(cur.width, cur.height) > maxDim * 2) {
    const hw = Math.ceil(cur.width / 2), hh = Math.ceil(cur.height / 2);
    const hc = document.createElement('canvas'); hc.width = hw; hc.height = hh;
    hc.getContext('2d').drawImage(cur, 0, 0, hw, hh);
    if (cur.close) cur.close();
    cur = hc;
    await new Promise(r => setTimeout(r, 0)); // let Safari reclaim
  }
  const scale = Math.min(1, maxDim / Math.max(cur.width, cur.height));
  const w = Math.max(1, Math.round(cur.width * scale)), h = Math.max(1, Math.round(cur.height * scale));
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d'); ctx.drawImage(cur, 0, 0, w, h);
  if (cur.close) cur.close();
  const rgba = ctx.getImageData(0, 0, w, h).data;
  const alpha = E.alphaMask(rgba, w, h); // v1.7.0 iPhone cutout?
  return { rgba, w, h, canvas: cv, golden: alpha.hasAlpha ? alpha : null };
}
async function restoreExtraDepths() {
  // v1.6.0: angle photos are saved in the project; their depth/mask are
  // recomputed on reopen so the multi-view model is rebuilt identically.
  extraDepths = [];
  for (const e of extraPhotos) {
    try {
      const loaded = await loadImageSource(e.blob);
      const m = await runSegmentation(loaded); if (!m) continue;
      const d = E.estimateDepth(loaded.rgba, m, loaded.w, loaded.h, settings.detail / 100);
      extraDepths.push({ d: resizeDepth(d, loaded.w, loaded.h, img.w, img.h),
        mask: E.resizeMaskNearest(m, loaded.w, loaded.h, img.w, img.h), w: img.w, h: img.h,
        viewMask: m, viewRgba: loaded.rgba, vw: loaded.w, vh: loaded.h,
        angleDeg: e.angleDeg, angle: 'orbit' });
    } catch (err) { /* one bad angle never blocks the project */ }
  }
  if (extraDepths.length) toast('استُرجعت زوايا مشروعك (' + extraDepths.length + ') لبناء المجسّم الحقيقي ✅');
}
async function onPhoto(file, isExtra) {
  try {
    const loaded = await loadImageSource(file);
    if (isExtra && img) {
      const m = await runSegmentation(loaded); if (!m) return;
      const d = E.estimateDepth(loaded.rgba, m, loaded.w, loaded.h, settings.detail / 100);
      const angleDeg = pendingAngleDeg != null ? pendingAngleDeg
        : ((ANGLES.find(a => a.key === currentAngle) || {}).deg ?? 45);
      pendingAngleDeg = null;
      extraDepths.push({ d: resizeDepth(d, loaded.w, loaded.h, img.w, img.h),
        mask: E.resizeMaskNearest(m, loaded.w, loaded.h, img.w, img.h), w: img.w, h: img.h,
        viewMask: m, viewRgba: loaded.rgba, vw: loaded.w, vh: loaded.h,
        angle: currentAngle, angleDeg });
      try { extraPhotos.push({ blob: loaded.golden ? await canvasBlob(loaded.canvas, 'image/png') : await canvasBlob(loaded.canvas, 'image/jpeg', 0.88), angleDeg, golden: !!loaded.golden }); } catch (e) {}
      await saveProjectNow('seg').catch(() => {}); // angle photo saved instantly
      autosave('seg');
      toast('أُضيفت زاوية «' + angleLabel(currentAngle) + '» لتحسين العمق (' + extraDepths.length + ')');
      advanceAngle();
      return;
    }
    img = loaded; extraDepths = []; extraPhotos = []; posPoints = []; negPoints = []; segHistory = []; asmHistory = []; asmIndex = -1; previewMode = false; finalApproved = false; handMask = null; handLandmarks = null; segQuality = null;
    mask = null; mesh = null; if (!window.__keepProject) { currentProjectId = null; currentProjectName = ''; } window.__keepProject = false;
    show('scr-seg');
    segStatus(quickMode ? '⚡ حُفظت صورتك ✅ جارٍ الفصل والتجسيم فوراً…' : 'حُفظت صورتك في مشاريعي فوراً ✅ جارٍ فصل القطعة…');
    await saveProjectNow('photo'); // BEFORE heavy models: crash-safe
    await runSegmentation();
    if (quickMode) {
      quickMode = false;
      const n = mask ? mask.reduce((s, v) => s + v, 0) : 0;
      if (mask && n > 200 && segQuality && segQuality.ok) {
        // ⚡ one tap: straight to the touch viewer, no intermediate steps
        previewMode = false; finalApproved = true;
        asmPush('⚡ صوّر واطبع');
        await saveProjectNow('seg').catch(() => {});
        await freeHeavyModels();
        show('scr-view'); rebuild(false); viewer.reset(); asmNavLabel();
        const ps = $('preview-status');
        if (ps) ps.textContent = '⚡ مجسّمك جاهز من صورة واحدة — لفّه بإصبعك وكبّره بإصبعين، ثم اضغط زر Export الأصفر للطباعة. إن أردت تعديل الفصل: «تراجع عن التجسيم».';
        toast('⚡ مجسّمك جاهز — لفّه باللمس ثم Export');
        checkServer(false).then(h => { if (h && serverVersion >= '1.5.0') serverGenerate(true); }).catch(() => {});
      } else {
        toast('⚠️ الفصل غير دقيق بعد — عدّل التحديد هنا ثم «معاينة التجميع»');
      }
    }
  } catch (err) { toast('تعذّر فتح الصورة: ' + err.message); }
}
function resizeDepth(d, w, h, tw, th) {
  const out = new Float32Array(tw * th);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++)
    out[y * tw + x] = d[Math.min(h - 1, (y * h / th) | 0) * w + Math.min(w - 1, (x * w / tw) | 0)];
  return out;
}
/* ---------- AI segmentation v1.0.1 ----------
   U2Net salient (hand+piece) -> subtract skin -> prompt points -> SlimSAM
   piece silhouette. Browser/PWA: ONNX Runtime Web (WASM, single thread for
   Safari) + models hosted with the app, cached after first download.
   Android: same models natively via the bridge. Fallbacks: native salient
   refined by skin subtraction, then GrabCut with skin penalty. */
const ORT_CDN = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.20.1/dist/';
const MODEL_BASE = location.protocol.startsWith('http')
  ? 'models/' : 'https://ahmedsbra.github.io/spcam3d-releases/models/';
let ortPromise = null;
const ortSessions = {};
function segStatus(t, pct) {
  const el = $('seg-status'); if (el) el.textContent = t;
  if (segJob && !segJob.done) segProgress(pct == null ? segJob.pct : pct, t);
}
/* v1.4.1: inline progress with stage+percent, cancel and timeout.
   Replaces the floating toast that covered the piece preview.
   Project is saved before processing, cancel/timeout keeps the
   previous mask and never loses the photo. */
let segJob = null;
const SEG_TIMEOUT_MS = 120000, SEG_WARN_MS = 45000;
function segProgress(pct, stage) {
  if (!segJob) return;
  segJob.pct = Math.max(segJob.pct, Math.min(100, pct));
  const box = $('seg-progress'); if (!box) return;
  box.style.display = 'block';
  $('seg-bar').style.width = segJob.pct + '%';
  $('seg-pct').textContent = Math.round(segJob.pct) + '%';
  if (stage) $('seg-stage').textContent = stage;
}
function segJobEnd(msg) {
  if (!segJob) return;
  clearInterval(segJob.timer); segJob.done = true;
  const box = $('seg-progress');
  if (msg) { segProgress(100, msg); setTimeout(() => { if (box) box.style.display = 'none'; }, 900); }
  else if (box) box.style.display = 'none';
  segJob = null;
}
function beginSegJob() {
  if (segJob) { segJob.cancelled = true; clearInterval(segJob.timer); }
  const job = { id: Date.now() + Math.random(), pct: 2, cancelled: false, done: false,
    started: performance.now(), timer: null, warned: false };
  segJob = job;
  segProgress(2, 'جارٍ فصل القطعة…');
  job.timer = setInterval(() => {
    if (job.done || job.cancelled) return;
    const el = performance.now() - job.started;
    const e = $('seg-elapsed');
    if (e) e.textContent = 'الوقت: ' + (el / 1000).toFixed(0) + ' ثانية';
    // slow creep so the bar never looks frozen during a long model run
    if (job.pct < 92) segProgress(job.pct + 0.4);
    if (el > SEG_WARN_MS && !job.warned) {
      job.warned = true;
      segProgress(job.pct, 'طالت المعالجة… مشروعك محفوظ، ويمكنك الإلغاء والمتابعة يدوياً باللمس والفرشاة.');
    }
    if (el > SEG_TIMEOUT_MS) cancelSegJob('انتهت مهلة المعالجة (دقيقتان) — أُلغيت وبقي مشروعك وصورتك محفوظين. المس أجزاء القطعة أو أعد التحليل.');
  }, 500);
  return job;
}
function cancelSegJob(msg) {
  if (!segJob) return;
  segJob.cancelled = true;
  const m = msg || 'أُلغيت المعالجة — مشروعك وصورتك محفوظان، وبقي الفصل السابق كما هو.';
  segJobEnd();
  segStatus(m);
  autosave(mask ? 'seg' : 'photo');
}
function segCheck(job) {
  if (job && (job.cancelled || segJob !== job)) { const e = new Error('seg-cancelled'); e.cancelled = true; throw e; }
}
let serverSegmentAvailable = null;
async function segmentOnServer(image, points, job) {
  try {
    if (serverSegmentAvailable === false) return null;
    segStatus('جارٍ الفصل على كمبيوترك مجاناً (حتى لا ينهار الهاتف)…', 58);
    const ctrl = new AbortController();
    const to = setTimeout(() => ctrl.abort(), 20000);
    const r = await fetch(SERVER_URL + '/api/segment', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'X-Spcam-Token': serverToken },
      body: JSON.stringify({ w: image.w, h: image.h, points,
        rgba: bytesToB64(new Uint8Array(image.rgba.buffer, image.rgba.byteOffset, image.rgba.byteLength)) })
    }).finally(() => clearTimeout(to));
    if (!r.ok) { if (r.status === 404) serverSegmentAvailable = false; return null; }
    const data = await r.json();
    if (!data.mask) return null;
    serverSegmentAvailable = true; serverOnline = true;
    segCheck(job);
    const bin = atob(data.mask);
    const m = new Uint8Array(image.w * image.h);
    for (let i = 0; i < m.length && i < bin.length; i++) m[i] = bin.charCodeAt(i) ? 1 : 0;
    return m;
  } catch (e) { if (e && e.cancelled) throw e; return null; }
}
async function runSegmentation(image) {
  const target = image || img;
  const prevMask = (!image && mask) ? Uint8Array.from(mask) : null;
  const job = beginSegJob();
  try { localStorage.setItem('spcam3d-processing', currentProjectId || '1'); } catch (e) {}
  try {
    let result = await segmentImage(target, null, job);
    segCheck(job);
    if (result && !(segQuality && segQuality.golden)) { // v2.7.0 final guard: background zero
      result = E.purgeBackground(result, target.rgba, target.w, target.h, posPoints);
      segQuality = E.maskQuality(result, target.rgba, target.w, target.h, { hand: handMask, points: posPoints });
    }
    try { localStorage.removeItem('spcam3d-processing'); } catch (e) {}
    segJobEnd('اكتمل الفصل ✅');
    if (!image) { mask = result; drawSeg(); }
    return result;
  } catch (err) {
    try { localStorage.removeItem('spcam3d-processing'); } catch (e) {}
    if (err && err.cancelled) {
      if (!image && prevMask) { mask = prevMask; drawSeg(); }
      else if (!image && !mask) { mask = new Uint8Array(img.w * img.h); drawSeg(); }
      return null;
    }
    segJobEnd();
    throw err;
  }
}
const _cancelBtn = $('btn-seg-cancel'); if (_cancelBtn) _cancelBtn.onclick = () => cancelSegJob();
function loadOrt() {
  if (window.ort) return Promise.resolve(window.ort);
  if (!ortPromise) ortPromise = new Promise((resolve, reject) => {
    const sc = document.createElement('script');
    sc.src = ORT_CDN + 'ort.min.js';
    sc.onload = () => {
      try {
        ort.env.wasm.wasmPaths = ORT_CDN;
        ort.env.wasm.numThreads = 1; // Safari has no cross-origin isolation here
        ort.env.wasm.simd = true;
      } catch (e) { /* defaults */ }
      resolve(window.ort);
    };
    sc.onerror = () => reject(new Error('ort load failed'));
    document.head.appendChild(sc);
  });
  return ortPromise;
}
async function ortSession(name, file) {
  if (!ortSessions[name]) {
    const ort = await loadOrt();
    ortSessions[name] = await ort.InferenceSession.create(MODEL_BASE + file,
      { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
  }
  return ortSessions[name];
}
function tensorFromCanvas(image, size, pad) {
  const scale = size / Math.max(image.w, image.h);
  const nw = pad ? Math.round(image.w * scale) : size;
  const nh = pad ? Math.round(image.h * scale) : size;
  const cv = document.createElement('canvas'); cv.width = size; cv.height = size;
  const ctx = cv.getContext('2d');
  ctx.drawImage(image.canvas, 0, 0, nw, nh);
  const data = ctx.getImageData(0, 0, size, size).data;
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  const out = new Float32Array(3 * size * size);
  for (let c = 0; c < 3; c++)
    for (let i = 0; i < size * size; i++)
      out[c * size * size + i] = (data[i * 4 + c] / 255 - mean[c]) / std[c];
  return { data: out, nw, nh };
}
async function salientWeb(image) {
  segStatus('جارٍ تحميل نموذج الفصل الذكي مرة واحدة ثم يُحفظ على جهازك…', 12);
  const sess = await ortSession('u2net', 'u2netp.onnx');
  segStatus('جارٍ تحليل الصورة وفصل القطعة عن اليد والخلفية…', 28);
  const t = tensorFromCanvas(image, 320, false);
  const ort = window.ort;
  const res = await sess.run({ [sess.inputNames[0]]:
    new ort.Tensor('float32', t.data, [1, 3, 320, 320]) });
  const raw = res[sess.outputNames[0]].data;
  let mn = 1e9, mx = -1e9;
  for (const v of raw) { mn = Math.min(mn, v); mx = Math.max(mx, v); }
  const sal = new Float32Array(image.w * image.h);
  for (let y = 0; y < image.h; y++) for (let x = 0; x < image.w; x++) {
    const sx = Math.min(319, (x * 320 / image.w) | 0), sy = Math.min(319, (y * 320 / image.h) | 0);
    sal[y * image.w + x] = (raw[sy * 320 + sx] - mn) / Math.max(mx - mn, 1e-8);
  }
  return sal;
}
async function samWeb(image, points, negatives) {
  const ort = await loadOrt();
  if (!image._samEmb) {
    segStatus('جارٍ تجهيز نموذج تحديد القطعة (SlimSAM)…', 60);
    const vs = await ortSession('samVision', 'slimsam-vision-quantized.onnx');
    const t = tensorFromCanvas(image, 1024, true);
    const emb = await vs.run({ pixel_values:
      new ort.Tensor('float32', t.data, [1, 3, 1024, 1024]) });
    image._samEmb = { emb, nw: t.nw, nh: t.nh };
  }
  const { emb, nw, nh } = image._samEmb;
  const ds = await ortSession('samDecoder', 'slimsam-decoder-quantized.onnx');
  const all = points.concat(negatives);
  const labels = points.map(() => 1n).concat(negatives.map(() => 0n));
  const res = await ds.run({
    input_points: new ort.Tensor('float32',
      new Float32Array(all.flatMap(p => [p.x * nw, p.y * nh])), [1, 1, all.length, 2]),
    input_labels: new ort.Tensor('int64', BigInt64Array.from(labels), [1, 1, all.length]),
    image_embeddings: emb.image_embeddings,
    image_positional_embeddings: emb.image_positional_embeddings
  });
  return decodeSamMasks(res.pred_masks.data, Array.from(res.iou_scores.data), image);
}
function decodeSamMasks(raw, scores, image) {
  // raw: 3 masks of 256x256 over the padded square; crop to image aspect
  const masks = [];
  const cw = Math.round(256 * image.w / Math.max(image.w, image.h));
  const ch = Math.round(256 * image.h / Math.max(image.w, image.h));
  for (let k = 0; k < 3; k++) {
    const m = new Uint8Array(image.w * image.h);
    for (let y = 0; y < image.h; y++) for (let x = 0; x < image.w; x++) {
      const sx = Math.min(cw - 1, (x * cw / image.w) | 0);
      const sy = Math.min(ch - 1, (y * ch / image.h) | 0);
      m[y * image.w + x] = raw[k * 256 * 256 + sy * 256 + sx] > 0 ? 1 : 0;
    }
    masks.push(m);
  }
  return { masks, scores };
}
function nativeCall(method, args) {
  return new Promise((resolve, reject) => {
    const id = 'cb' + Date.now() + Math.floor(Math.random() * 1e6);
    const timer = setTimeout(() => { delete window[id]; reject(new Error('native timeout')); }, 60000);
    window[id] = b64 => { clearTimeout(timer); delete window[id]; resolve(b64 || ''); };
    try { window.SpCamNative[method](...args, id); }
    catch (e) { clearTimeout(timer); delete window[id]; reject(e); }
  });
}
async function salientNative(image) {
  const b64 = await nativeCall('segmentAI',
    [image.canvas.toDataURL('image/jpeg', 0.9).split(',')[1]]);
  if (!b64) throw new Error('native salient empty');
  const bin = atob(b64);
  const nw = bin.charCodeAt(0) | (bin.charCodeAt(1) << 8);
  const nh = bin.charCodeAt(2) | (bin.charCodeAt(3) << 8);
  const sal = new Float32Array(image.w * image.h);
  for (let y = 0; y < image.h; y++) for (let x = 0; x < image.w; x++) {
    const sx = Math.min(nw - 1, (x * nw / image.w) | 0);
    const sy = Math.min(nh - 1, (y * nh / image.h) | 0);
    sal[y * image.w + x] = bin.charCodeAt(4 + sy * nw + sx) / 255;
  }
  return sal;
}
async function samNative(image, points, negatives) {
  const payload = JSON.stringify({ points, negatives });
  const b64 = await nativeCall('segmentSAM',
    [image.canvas.toDataURL('image/jpeg', 0.9).split(',')[1], payload]);
  if (!b64) throw new Error('native SAM empty');
  const bin = atob(b64);
  const scores = [];
  const dv = new DataView(new ArrayBuffer(4));
  for (let k = 0; k < 3; k++) {
    for (let i = 0; i < 4; i++) dv.setUint8(i, bin.charCodeAt(1 + k * 4 + i));
    scores.push(dv.getFloat32(0, true));
  }
  const raw = new Float32Array(3 * 256 * 256);
  for (let i = 0; i < raw.length; i++) raw[i] = bin.charCodeAt(13 + i) ? 1 : -1;
  return decodeSamMasks(raw, scores, image);
}
/* ---------- v1.1.0: hand detection + multi-part SAM + quality gate ---------- */
let handLandmarkerPromise = null;
async function detectHand(image) {
  try {
    if (!handLandmarkerPromise) handLandmarkerPromise = (async () => {
      const vision = await import('https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs');
      const fileset = await vision.FilesetResolver.forVisionTasks(
        'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm');
      return vision.HandLandmarker.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODEL_BASE + 'hand_landmarker.task', delegate: 'CPU' },
        runningMode: 'IMAGE', numHands: 2,
        minHandDetectionConfidence: 0.3, minHandPresenceConfidence: 0.3 });
    })();
    const landmarker = await Promise.race([handLandmarkerPromise,
      new Promise((_, rej) => setTimeout(() => rej(new Error('hand timeout')), 25000))]);
    const res = landmarker.detect(image.canvas);
    const hands = (res.landmarks || []).map(hand => hand.map(pt => ({ x: pt.x, y: pt.y })));
    try { landmarker.close(); } catch (e) {}
    handLandmarkerPromise = null; // free its memory before SAM loads
    return hands.length ? hands : null;
  } catch (e) { console.warn('hand detection unavailable:', e); return null; }
}
let samPerPoint = false;
async function samCandidates(image, points, negatives) {
  const useNativeSam = window.SpCamNative && window.SpCamNative.segmentSAM;
  const run = (pts, neg) => useNativeSam ? samNative(image, pts, neg) : samWeb(image, pts, neg);
  const out = [];
  const all = await run(points, negatives);
  all.masks.forEach((m, k) => out.push({ mask: m, iou: all.scores[k] }));
  if (points.length > 1 && (!IS_IOS || samPerPoint)) {
    const perPoint = [];
    for (const pt of points.slice(0, 6)) { // v1.2.1: every point, decoder is cheap
      try {
        const r = await run([pt], negatives);
        let bk = 0; r.scores.forEach((v, k) => { if (v > r.scores[bk]) bk = k; });
        perPoint.push(r.masks[bk]);
        out.push({ mask: r.masks[bk], iou: r.scores[bk] });
      } catch (e) { /* keep others */ }
    }
    if (perPoint.length > 1)
      out.push({ mask: E.mergeMasks(perPoint, image.w, image.h), iou: 0.8 });
  }
  return out;
}
function pickBestCandidate(cands, image, points) {
  let best = null;
  for (const c of cands) {
    // v1.2.1: negatives on any detached ceiling/background block in the
    // raw mask, for the automatic retry
    const bgNeg = E.backgroundNegatives(c.mask, image.w, image.h, points, image._salient);
    const refined = E.refineMask(c.mask, image.rgba, image.w, image.h, { hand: handMask, points });
    const q = E.maskQuality(refined, image.rgba, image.w, image.h,
      { hand: handMask, points, iou: c.iou });
    if (!best || q.score > best.q.score) best = { mask: refined, q, bgNeg };
  }
  return best;
}
function mergeNegatives(base, extra, points) {
  const out = [...(base || [])];
  for (const q of extra || [])
    if (points.every(pt => Math.hypot(q.x - pt.x, q.y - pt.y) > 0.08) &&
        out.every(pt => Math.hypot(q.x - pt.x, q.y - pt.y) > 0.05)) out.push(q);
  return out.slice(0, 10);
}
let lastSegMs = 0;
async function segmentImage(image, seed, job) {
  const _t0 = performance.now(); samPerPoint = false;
  // v1.7.0: iPhone cutout transparency is the golden mask — use it
  // directly, never re-segment and risk distorting Apple's clean cut.
  if (image.golden && image.golden.mask) {
    segQuality = { ok: true, score: 1, reasons: [], golden: true,
      coverage: image.golden.coverage };
    lastSegMs = Math.round(performance.now() - _t0);
    segProgress(96, '✂️ قصّ آيفون ذهبي — الشفافية قناع الفصل مباشرة ✅');
    return Uint8Array.from(image.golden.mask);
  }
  // seed kept for extra-photo depth path: single tap point
  if (seed) { posPoints = [{ x: seed.x / image.w, y: seed.y / image.h }]; }
  const useNativeSam = window.SpCamNative && window.SpCamNative.segmentSAM;
  try {
    // v1.4.2: PC first, before ANY heavy model touches the phone
    if (!useNativeSam) {
      const hadPoints = posPoints.length > 0;
      let early = await segmentOnServer(image, posPoints, job);
      if (early) early = E.refineMask(early, image.rgba, image.w, image.h, { points: posPoints }); // v2.7.0 backgrounds ignored entirely
      if (early && !E.maskQuality(early, image.rgba, image.w, image.h, { points: posPoints }).ok) {
        early = null; if (!hadPoints) posPoints = []; // v2.7.0 auto re-separation: fall through, never ✅ with background
      }
      if (early) {
        if (!posPoints.length) {
          const { comps } = E.components(early, image.w, image.h);
          posPoints = comps.filter(c => c.size > image.w * image.h * 0.005)
            .sort((a, b) => b.size - a.size).slice(0, 4)
            .map(c => ({ x: c.cx / image.w, y: c.cy / image.h }));
          if (!posPoints.length) posPoints = [{ x: 0.5, y: 0.5 }];
        }
        segQuality = E.maskQuality(early, image.rgba, image.w, image.h, { points: posPoints });
        lastSegMs = Math.round(performance.now() - _t0);
        segProgress(96, 'اكتمل الفصل على كمبيوترك ✅');
        return early;
      }
    }
    if (!image._salient) {
      segStatus('جارٍ تحليل الصورة: كشف اليد وفصل ما تحمله…', 8); segCheck(job);
      // v1.1.1 Safari: load models SEQUENTIALLY, never in parallel —
      // U2Net + MediaPipe together blew iPhone Safari memory and the
      // page crashed repeatedly. Nothing heavy loads before a photo.
      const salient = await (useNativeSam || (window.SpCamNative && !location.protocol.startsWith('http'))
          ? salientNative(image).catch(() => salientWeb(image))
          : salientWeb(image));
      // v1.4.2: iPhone loads ONE small model only (U2Net), never
      // MediaPipe+SlimSAM together — that blew Safari memory 3 times.
      const hands = IS_IOS ? null : await detectHand(image);
      if (IS_IOS) await freeHeavyModels(); // release U2Net session at once
      image._salient = salient;
      handLandmarks = hands;
      handMask = hands ? E.handMaskFromLandmarks(hands, image.w, image.h) : null;
      segCheck(job); segProgress(42, 'تم تحليل الصورة، جارٍ تحديد القطعة…');
      // v2.13.0 human filter: any human component (hand/fingers/face)
      // is filtered out of the photo before modelling, always.
      const human = E.humanInfo(image.rgba, image.w, image.h, { hand: handMask });
      if (hands || human.present) segStatus('فلترة الصورة: استُبعد أي مكوّن بشري (يد/أصابع/وجه)، جارٍ فصل القطعة وحدها…', 45);
    }
    if (!posPoints.length) {
      const cand = E.candidatePointsV2(image.rgba, image._salient, image.w, image.h, handMask);
      posPoints = cand.points; negPoints = cand.negatives;
    } else if (!negPoints.length) {
      const cand = E.candidatePointsV2(image.rgba, image._salient, image.w, image.h, handMask);
      negPoints = cand.negatives.filter(q =>
        posPoints.every(pt => Math.hypot(q.x - pt.x, q.y - pt.y) > 0.12));
    }
    segCheck(job);
    segStatus('جارٍ تحديد القطعة بأجزائها (' + posPoints.length + ' نقطة)…', 55);
    // v1.4.2: heavy segmentation on Ahmed's PC whenever it is available
    let serverMask = await segmentOnServer(image, posPoints, job);
    if (serverMask) serverMask = E.refineMask(serverMask, image.rgba, image.w, image.h, { hand: handMask, points: posPoints }); // v2.9.0
    if (serverMask && !E.maskQuality(serverMask, image.rgba, image.w, image.h, { points: posPoints }).ok) serverMask = null; // v2.7.0 re-separate on device
    if (serverMask) {
      segQuality = E.maskQuality(serverMask, image.rgba, image.w, image.h, { hand: handMask, points: posPoints });
      lastSegMs = Math.round(performance.now() - _t0);
      segProgress(96, 'اكتمل الفصل على كمبيوترك ✅');
      return serverMask;
    }
    if (IS_IOS) {
      // strict-memory phone fallback: GrabCut per point, no SAM at all
      segStatus('الكمبيوتر غير متاح — فصل خفيف على الهاتف دون نماذج ثقيلة…', 70);
      const m = E.mergeMasks(posPoints.map(pt =>
        E.segment(image.rgba, image.w, image.h, { x: pt.x * image.w, y: pt.y * image.h })), image.w, image.h);
      const refined = E.refineMask(m, image.rgba, image.w, image.h, { hand: handMask, points: posPoints });
      segQuality = E.maskQuality(refined, image.rgba, image.w, image.h, { hand: handMask, points: posPoints });
      lastSegMs = Math.round(performance.now() - _t0);
      return refined;
    }
    let best = pickBestCandidate(
      await samCandidates(image, posPoints, negPoints), image, posPoints);
    if (!best || !best.q.ok || (best.bgNeg && best.bgNeg.length)) {
      // v1.2.1 retry: explicit negatives on ceiling/background blocks,
      // positive points on the piece only, per-point masks for all points
      segCheck(job);
      samPerPoint = true; segStatus('النتيجة الأولى غير دقيقة، أعيد المحاولة بطريقة أخرى…', 78);
      negPoints = mergeNegatives(negPoints,
        (best && best.bgNeg) || E.backgroundNegatives(best && best.mask, image.w, image.h, posPoints, image._salient),
        posPoints);
      const cand = E.candidatePointsV2(image.rgba, image._salient, image.w, image.h, handMask);
      const retryPts = [...posPoints];
      for (const q of cand.points)
        if (retryPts.every(pt => Math.hypot(q.x - pt.x, q.y - pt.y) > 0.1)) retryPts.push(q);
      const retry = pickBestCandidate(
        await samCandidates(image, retryPts.slice(0, 6), negPoints), image, retryPts);
      if (retry && (!best || retry.q.score > best.q.score)) { best = retry; posPoints = retryPts.slice(0, 6); }
      const grab = E.mergeMasks(posPoints.map(pt =>
        E.segment(image.rgba, image.w, image.h, { x: pt.x * image.w, y: pt.y * image.h })), image.w, image.h);
      const grabRefined = E.refineMask(grab, image.rgba, image.w, image.h, { hand: handMask, points: posPoints });
      const grabQ = E.maskQuality(grabRefined, image.rgba, image.w, image.h, { hand: handMask, points: posPoints });
      if (!best || grabQ.score > best.q.score) best = { mask: grabRefined, q: grabQ };
    }
    segCheck(job); segProgress(96, 'جارٍ تنقية القطعة…');
    segQuality = best.q; lastSegMs = Math.round(performance.now() - _t0);
    return best.mask;
  } catch (err) {
    if (err && err.cancelled) throw err;
    console.warn('AI segmentation failed, fallback:', err);
    segStatus('تعذّر النموذج الذكي، أستخدم الفصل الاحتياطي…', 85);
    const pts = posPoints.length ? posPoints : [{ x: 0.5, y: 0.5 }];
    const m = E.mergeMasks(pts.map(pt =>
      E.segment(image.rgba, image.w, image.h, { x: pt.x * image.w, y: pt.y * image.h })), image.w, image.h);
    const refined = E.refineMask(m, image.rgba, image.w, image.h, { hand: handMask, points: pts });
    segQuality = E.maskQuality(refined, image.rgba, image.w, image.h, { hand: handMask, points: pts });
    lastSegMs = Math.round(performance.now() - _t0);
    return refined;
  }
}
async function resegment() {
  if (!img) return;
  await runSegmentation();
}

/* ---------- segment screen ---------- */
function drawSeg() {
  const cv = $('seg-canvas'); cv.width = img.w; cv.height = img.h;
  const ctx = cv.getContext('2d');
  ctx.drawImage(img.canvas, 0, 0);
  const overlay = ctx.getImageData(0, 0, img.w, img.h);
  let count = 0;
  for (let p = 0; p < img.w * img.h; p++) {
    if (mask[p]) { count++; continue; }
    const i = p * 4;
    overlay.data[i] = overlay.data[i] * 0.35 + 10;
    overlay.data[i + 1] = overlay.data[i + 1] * 0.35 + 40;
    overlay.data[i + 2] = overlay.data[i + 2] * 0.35 + 110;
  }
  ctx.putImageData(overlay, 0, 0);
  // contour (v1.8.0: bright lift glow while long-pressing, like iPhone)
  ctx.fillStyle = liftGlow ? '#7CFC9B' : '#0dcaf0';
  for (let y = 1; y < img.h - 1; y++) for (let x = 1; x < img.w - 1; x++) {
    const p = y * img.w + x;
    if (mask[p] && (!mask[p - 1] || !mask[p + 1] || !mask[p - img.w] || !mask[p + img.w]))
      ctx.fillRect(x, y, liftGlow ? 3.2 : 1.6, liftGlow ? 3.2 : 1.6);
  }
  if (dragPath && dragPath.length > 1) { // v2.1.0 drag-select lasso
    ctx.beginPath(); ctx.moveTo(dragPath[0].x, dragPath[0].y);
    for (const q of dragPath) ctx.lineTo(q.x, q.y);
    ctx.strokeStyle = tool === 'drag-remove' ? '#ff2e63' : '#7CFC9B';
    ctx.lineWidth = Math.max(3, img.w * 0.008); ctx.setLineDash([10, 7]); ctx.stroke(); ctx.setLineDash([]);
  }
  // v2.5.0 target focus: understand first, focus box/axis/boundary points
  let understanding=null;
  try{understanding=E.understandObject(img.rgba,mask,img.w,img.h);}catch(e){}
  window.__understanding=understanding;
  if(understanding&&understanding.focus&&count>200){
    const f=understanding.focus,b=f.bbox;
    ctx.strokeStyle='#FFD60A';ctx.lineWidth=Math.max(2,img.w*0.006);ctx.setLineDash([12,8]);
    ctx.strokeRect(b.x,b.y,b.w,b.h);ctx.setLineDash([]);
    ctx.strokeStyle='rgba(255,214,10,.85)';ctx.lineWidth=Math.max(1.5,img.w*0.004);
    ctx.beginPath();
    ctx.moveTo(f.center.x*img.w-f.axis.x*f.lengthPx/2,f.center.y*img.h-f.axis.y*f.lengthPx/2);
    ctx.lineTo(f.center.x*img.w+f.axis.x*f.lengthPx/2,f.center.y*img.h+f.axis.y*f.lengthPx/2);ctx.stroke();
    ctx.fillStyle='#FFD60A';
    for(const q of f.boundaryPoints){ctx.beginPath();ctx.arc(q.x*img.w,q.y*img.h,Math.max(3,img.w*0.009),0,7);ctx.fill();}
    // v2.13.0 dense points: hundreds of gold dots tracing the whole body
    try { const dense = E.denseBoundaryPoints(mask, img.w, img.h, 2);
      ctx.fillStyle = 'rgba(255,214,10,.95)';
      for (const q of dense) { ctx.beginPath(); ctx.arc(q.x*img.w, q.y*img.h, Math.max(1.6, img.w*0.004), 0, 7); ctx.fill(); }
      window.__densePoints = dense.length;
    } catch(e) {}
    ctx.strokeStyle='#fff';ctx.lineWidth=2;
    ctx.beginPath();ctx.arc(f.center.x*img.w,f.center.y*img.h,Math.max(7,img.w*0.018),0,7);ctx.stroke();
  }
  // numbered positive points + hand landmarks
  posPoints.forEach((pt, i) => {
    const x = pt.x * img.w, y = pt.y * img.h;
    ctx.beginPath(); ctx.arc(x, y, Math.max(9, img.w * 0.022), 0, 7);
    ctx.fillStyle = '#ff2e63'; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.font = 'bold ' + Math.max(11, img.w * 0.026) + 'px system-ui';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(i + 1), x, y);
  });
  if (handLandmarks) {
    ctx.fillStyle = 'rgba(255,80,80,.85)';
    for (const hand of handLandmarks) for (const pt of hand) {
      ctx.beginPath(); ctx.arc(pt.x * img.w, pt.y * img.h, 2.4, 0, 7); ctx.fill();
    }
  }
  const q = segQuality;
  $('seg-status').textContent = count <= 200
    ? 'لم أجد قطعة واضحة — المس أجزاء القطعة المقصودة في الصورة.'
    : q && q.ok
      ? ('🎯 فهمت الهدف: ' + (understanding?understanding.labelAr:'قطعة') + ' — حدّدته وركّزت عليه بنقاط حدوده (' + (understanding&&understanding.focus?understanding.focus.boundaryPoints.length:0) + ' نقطة) وقواعد شكله: ' + (understanding?understanding.rules.join('، '):'') + '. ' + (img.golden ? '✂️ قصّ ذهبي ✅ حوّل إلى مجسّم.' : 'تم الفصل ✅ (' + posPoints.length + ' جزء، ' + (lastSegMs / 1000).toFixed(1) + ' ث)'))
      : '⚠️ الفصل غير دقيق بعد' + (q && q.reasons.includes('head-outside') ? ' (رأس الجسم خارج التحديد — المس الرأس والمقبض معاً)' : q.reasons.includes('far-axis-bg') ? ' (كتل خلفية جانبية داخل التحديد — احذفها بلمسها)' : q.reasons.includes('inner-part-only') ? ' (حُدّد جزء داخلي فقط لا الجسم كاملاً — اضغط مطولاً على الجسم كله)' : q.reasons.includes('inverted-bg') ? ' (حُدّدت الخلفية لا القطعة — اضغط مطولاً على القطعة نفسها)' : q && (q.reasons.includes('huge') || q.reasons.includes('bg-swallow') || q.reasons.includes('background-left')) ? ' (القناع ابتلع الخلفية — اضغط مطولاً على القطعة نفسها)' : '') + ' — المس القطعة نفسها فقط، أو احذف جزءاً زائداً. (' + (lastSegMs / 1000).toFixed(1) + ' ث)';
  drawPiece();
  autosave('seg');
}
function pieceCropCanvas() {
  // v1.4.1: crop tightly to the piece bounds (+padding) so the preview
  // fills its frame; before, the full photo was drawn and the piece sat
  // small/cropped at the bottom under a huge empty checkerboard.
  const box = E.maskBBox(mask, img.w, img.h, 0.015); // v2.7.0 tight crop, piece details fill frame
  if (!box) return null;
  const painted = E.inpaintSkin(img.rgba, mask, img.w, img.h); // no finger visible
  const cv = document.createElement('canvas'); cv.width = box.w; cv.height = box.h;
  const ctx = cv.getContext('2d');
  if (pieceWhite) { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, box.w, box.h); }
  const out = ctx.createImageData(box.w, box.h);
  for (let y = 0; y < box.h; y++) for (let x = 0; x < box.w; x++) {
    const src = ((box.y + y) * img.w + (box.x + x));
    const i = src * 4, o = (y * box.w + x) * 4;
    if (mask[src]) { out.data[o] = painted[i]; out.data[o + 1] = painted[i + 1]; out.data[o + 2] = painted[i + 2]; out.data[o + 3] = 255; }
    else if (pieceWhite) { out.data[o] = out.data[o + 1] = out.data[o + 2] = 255; out.data[o + 3] = 255; }
  }
  const tmp = document.createElement('canvas'); tmp.width = box.w; tmp.height = box.h;
  tmp.getContext('2d').putImageData(out, 0, 0);
  ctx.drawImage(tmp, 0, 0);
  return cv;
}
function drawPiece() {
  const cv = $('piece-canvas'); if (!cv || !img || !mask) return;
  const crop = pieceCropCanvas();
  if (!crop) { cv.width = 320; cv.height = 180; cv.style.width = '100%'; cv.style.height = 'auto'; return; }
  cv.width = crop.width; cv.height = crop.height;
  const pctx = cv.getContext('2d'); pctx.imageSmoothingEnabled = true; pctx.imageSmoothingQuality = 'high';
  try { pctx.filter = 'contrast(1.06) saturate(1.05)'; } catch (e) {}
  pctx.drawImage(crop, 0, 0);
  // fit inside the card preserving aspect, never cropped, height capped
  const availW = (cv.parentElement ? cv.parentElement.clientWidth - 32 : 560) || 560;
  const maxH = Math.min(640, Math.round((window.innerHeight || 700) * 0.74)); // v2.7.0 larger detailed preview
  const scale = Math.min(availW / crop.width, maxH / crop.height);
  cv.style.width = Math.max(120, Math.round(crop.width * scale)) + 'px';
  cv.style.height = Math.max(80, Math.round(crop.height * scale)) + 'px';
}
async function savePiecePng() {
  if (!img || !mask) return toast('افصل القطعة أولاً');
  const cv = pieceCropCanvas(); // cropped to the piece, no empty margins
  if (!cv) return toast('لا قطعة مفصولة بعد');
  const name = 'SpCam3d-piece-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.png';
  const blob = await new Promise(r => cv.toBlob(r, 'image/png'));
  if (window.SpCamNative && window.SpCamNative.shareFile) {
    const buf = new Uint8Array(await blob.arrayBuffer());
    window.SpCamNative.shareFile(name, bytesToB64(buf), 'image/png'); return;
  }
  const file = new File([blob], name, { type: 'image/png' });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('تم حفظ صورة القطعة المنقاة PNG ✅');
}
function segPointer(ev) {
  const cv = $('seg-canvas'), r = cv.getBoundingClientRect();
  const x = Math.round((ev.clientX - r.left) / r.width * img.w);
  const y = Math.round((ev.clientY - r.top) / r.height * img.h);
  return { x, y };
}
let brushing = false;
let liftGlow = false;
let dragPath = null; // v2.1.0
async function segTap(x, y) {
  if (tool === 'tap') {
    const pt = { x: x / img.w, y: y / img.h };
    // v1.4.1: tapping a numbered point again removes it immediately.
    // Wide finger target (~34 CSS px around the point, nearest wins),
    // remaining points renumber, state autosaved with the project.
    const rect = $('seg-canvas').getBoundingClientRect();
    const radiusPx = 34 * img.w / Math.max(1, rect.width);
    let near = -1, nearD = 1e18;
    posPoints.forEach((q, i) => {
      const d = Math.hypot(q.x * img.w - x, q.y * img.h - y);
      if (d < nearD) { nearD = d; near = i; }
    });
    if (nearD > radiusPx) near = -1;
    pushHistory();
    if (near >= 0) {
      posPoints.splice(near, 1);
      segStatus('أُزيلت النقطة ' + (near + 1) + ' — بقي ' + posPoints.length + ' جزء. جارٍ إعادة الفصل بدونها…');
      drawSeg(); // renumbered points shown at once
      if (posPoints.length) await resegment();
      else {
        mask = new Uint8Array(img.w * img.h); segQuality = null; drawSeg();
        segStatus('أُزيلت كل النقاط — المس أجزاء القطعة لوضع نقاط جديدة.');
        autosave('seg');
      }
    } else {
      posPoints.push(pt);
      segStatus('أُضيف جزء ' + posPoints.length + ' — جارٍ الفصل…');
      drawSeg();
      await resegment();
    }
  } else if (tool === 'remove') {
    pushHistory();
    const pt = { x: x / img.w, y: y / img.h };
    negPoints.push(pt);
    // remove the component touched, then resegment with the negative point
    const { label, comps } = E.components(mask, img.w, img.h);
    const id = label[y * img.w + x];
    if (id >= 0) for (let p = 0; p < img.w * img.h; p++) if (label[p] === id) mask[p] = 0;
    drawSeg();
    if (posPoints.length) await resegment();
  }
}

/* v1.8.0: long-press lift like iPhone Photos — press and hold the piece,
   it glows/lifts, vibrates, then is cut out and separated at once from
   that point (best available: PC server first, then on-device model).
   Short tap keeps adding/removing numbered points; brush tools act
   immediately and are never delayed by the long-press timer. */
let pressState = null;
async function longPressLift(x, y) {
  if (!img || (img.golden && img.golden.mask)) return;
  liftGlow = true;
  const cv = $('seg-canvas'); cv.classList.add('lifted');
  try { if (navigator.vibrate) navigator.vibrate(35); } catch (e) {}
  segStatus('✨ رُفعت القطعة — جارٍ قصّها وفصلها فوراً مثل آيفون…');
  drawSeg();
  pushHistory();
  posPoints = [{ x: x / img.w, y: y / img.h }]; negPoints = [];
  await new Promise(r => setTimeout(r, 420)); // let the lift be seen
  await resegment();
  liftGlow = false; cv.classList.remove('lifted'); drawSeg();
  const pc = $('piece-canvas');
  if (pc) { pc.classList.remove('lift-anim'); void pc.offsetWidth; pc.classList.add('lift-anim'); }
  try { if (navigator.vibrate) navigator.vibrate([18, 40, 18]); } catch (e) {}
  if (segQuality && segQuality.ok) toast('✂️ قُصّت القطعة وفُصلت ✅');
}
$('seg-canvas').addEventListener('pointerdown', ev => {
  if (!img) return;
  const { x, y } = segPointer(ev);
  if (tool === 'add' || tool === 'erase') { pushHistory(); brushing = true; brushAt(x, y); return; }
  if (tool === 'drag-add' || tool === 'drag-remove') { dragPath = [{ x, y }]; return; }
  pressState = { x, y, cx: ev.clientX, cy: ev.clientY, lifted: false,
    timer: setTimeout(() => {
      if (!pressState) return;
      pressState.lifted = true;
      longPressLift(pressState.x, pressState.y);
    }, 550) };
});
$('seg-canvas').addEventListener('pointermove', ev => {
  if (dragPath) { const q = segPointer(ev); const last = dragPath[dragPath.length - 1];
    if (Math.hypot(q.x - last.x, q.y - last.y) > 3) { dragPath.push(q); drawSeg(); } return; }
  if (pressState && !pressState.lifted &&
      Math.hypot(ev.clientX - pressState.cx, ev.clientY - pressState.cy) > 14) {
    // v2.13.0 dense swipe: passing over the body lays very many points
    clearTimeout(pressState.timer);
    dragPath = [{ x: pressState.x, y: pressState.y }];
    pressState = null;
    const q = segPointer(ev); dragPath.push(q); drawSeg();
  }
});
addEventListener('pointerup', () => {
  if (dragPath) {
    const path = dragPath; dragPath = null;
    if (path.length > 2 && img && mask) {
      pushHistory(); asmPush('قبل التحديد بالسحب');
      const r = E.dragSelect(img.rgba, mask, path, img.w, img.h, tool === 'drag-remove' ? 'remove' : 'add');
      mask = r.mask;
      if (tool !== 'drag-remove') {
        const seeds = E.denseSwipeSeeds(path, img.w, img.h, 28);
        if (seeds.length) posPoints = seeds;
        liftGlow = true; setTimeout(() => { liftGlow = false; drawSeg(); }, 900);
        try { if (navigator.vibrate) navigator.vibrate([18, 40, 18]); } catch (e) {}
        segStatus('✨ نقاط كثيفة على الجسم (' + seeds.length + ' بذرة) — رُفع الجسم كاملاً بحدود دقيقة ✅');
      }
      segQuality = E.maskQuality(mask, img.rgba, img.w, img.h, { hand: handMask, points: posPoints });
      asmPush(tool === 'drag-remove' ? 'حذف بالسحب' : 'تحديد كامل الأجزاء بالسحب');
      drawSeg();
      toast(r.changed ? (tool === 'drag-remove' ? 'حُذف بالسحب ↩️ السابق/التالي للتنقل' : 'اختيرت أجزاء القطعة بالسحب ✅ اسحب مرة أخرى لبقية الأجزاء') : 'لم يتغير شيء — اسحب حول القطعة نفسها أو عبر أجزائها');
      autosave('seg');
    } else drawSeg();
    return;
  }
  if (!pressState) return;
  clearTimeout(pressState.timer);
  const st = pressState; pressState = null;
  if (!st.lifted) segTap(st.x, st.y); // short tap: points as before
});
addEventListener('pointercancel', () => { dragPath = null;
  if (pressState) { clearTimeout(pressState.timer); pressState = null; }
});
let brushRaf = false;
$('seg-canvas').addEventListener('pointermove', ev => { if (!brushing || brushRaf) return; brushRaf = true; const { x, y } = segPointer(ev); requestAnimationFrame(() => { brushRaf = false; brushAt(x, y); }); });
addEventListener('pointerup', () => { if (brushing) autosave('seg'); brushing = false; });
function brushAt(x, y) {
  const r = +$('brush').value * img.w / 640, v = tool === 'add' ? 1 : 0;
  for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
    if (dx * dx + dy * dy > r * r) continue;
    const xx = x + dx, yy = y + dy;
    if (xx >= 0 && yy >= 0 && xx < img.w && yy < img.h) mask[yy * img.w + xx] = v;
  }
  drawSeg();
}
function setTool(t) {
  tool = t;
  for (const [id, name] of [['tool-tap', 'tap'], ['tool-remove', 'remove'], ['tool-add', 'add'], ['tool-erase', 'erase'], ['tool-drag-add', 'drag-add'], ['tool-drag-remove', 'drag-remove']])
    $(id).classList.toggle('on', name === t);
}
$('tool-tap').onclick = () => setTool('tap');
$('tool-remove').onclick = () => setTool('remove');
$('btn-undo').onclick = () => {
  const prev = segHistory.pop();
  if (!prev) return toast('لا شيء للتراجع عنه');
  mask = prev.mask; posPoints = prev.pos; negPoints = prev.neg;
  segQuality = E.maskQuality(mask, img.rgba, img.w, img.h, { hand: handMask, points: posPoints });
  drawSeg(); toast('تم التراجع ↩️');
};
$('btn-reanalyze').onclick = async () => {
  if (!img) return;
  if (img.golden) return toast('✂️ هذا قصّ آيفون ذهبي — لا إعادة فصل حتى لا يتشوّه. عدّل بالفرشاة إن لزم.');
  pushHistory(); posPoints = []; negPoints = []; img._salient = null; img._samEmb = null;
  await resegment();
};
$('btn-piece-bg').onclick = () => { pieceWhite = !pieceWhite; drawPiece(); };
$('btn-save-png').onclick = savePiecePng;
$('tool-add').onclick = () => setTool('add');
$('tool-drag-add').onclick = () => { setTool('drag-add'); toast('🖐️ اسحب حول القطعة أو عبر كل أجزائها ثم ارفع إصبعك لاختيارها دفعة واحدة'); };
$('tool-drag-remove').onclick = () => { setTool('drag-remove'); toast('🖐️ اسحب حول الجزء الزائد ثم ارفع إصبعك لحذفه'); };
for (const id of ['btn-asm-prev','btn-view-prev']) { const b=$(id); if(b) b.onclick=()=>asmRestore(asmIndex-1); }
for (const id of ['btn-asm-next','btn-view-next']) { const b=$(id); if(b) b.onclick=()=>asmRestore(asmIndex+1); }
$('tool-erase').onclick = () => setTool('erase');
setTool('tap');
$('brush').oninput = e => $('brush-val').textContent = e.target.value;

/* ---------- build mesh ---------- */
function rebuild(preview) {
  if (!img || !mask) return;
  // v1.6.0 multi-view: silhouette union adds parts seen only from other
  // angles; orbit depth fusion weights side views (true thickness) most
  // and mirrors the back view. Voids stay void — union only touches the
  // growing piece, depth only inside the fused mask.
  let buildMask = mask, buildRgba = img.rgba;
  if (extraDepths.length) {
    const fused = E.fuseSilhouettes(mask, img.w, img.h, extraDepths);
    if (fused.added > 0) {
      buildMask = fused.mask;
      buildRgba = E.inpaintAddedColors(img.rgba, mask, buildMask, img.w, img.h);
    }
  }
  // v2.0.0 volumetric body: visual-hull carving from every view's
  // silhouette — back/sides sculpted from their own photos, complete
  // from every angle, never a cut front shell.
  const views = [{ mask, rgba: img.rgba, w: img.w, h: img.h, angleDeg: 0 },
    ...extraDepths.filter(e => e.viewMask).map(e => ({
      mask: e.viewMask, rgba: e.viewRgba, w: e.vw, h: e.vh, angleDeg: e.angleDeg || 0 }))];
  try {
    mesh = E.buildVolumeMesh(views, {
      widthMM: settings.width, depthMM: Math.max(settings.depth, settings.width * 0.35),
      grid: preview ? (IS_IOS ? 64 : 84) : (IS_IOS ? 92 : 118), smooth: settings.smooth / 100, detail: settings.detail / 100
    });
  } catch (err) {
    let depth = E.estimateDepth(img.rgba, buildMask, img.w, img.h, settings.detail / 100);
    if (extraDepths.length) depth = E.fuseOrbitDepths(depth, buildMask, img.w, img.h, extraDepths);
    mesh = E.buildMesh(buildMask, depth, img.w, img.h, {
      widthMM: settings.width, depthMM: settings.depth,
      baseMM: settings.baseOn ? settings.base : 0.4,
      grid: preview ? 90 : (IS_IOS ? Math.min(settings.grid, 170) : settings.grid), smooth: settings.smooth / 100, rgba: buildRgba
    });
  }
  const s = mesh.stats;
  $('stats').innerHTML =
    `<div>الأبعاد<br><b>${s.sizeMM[0].toFixed(1)} × ${s.sizeMM[1].toFixed(1)} × ${s.sizeMM[2].toFixed(1)} مم</b></div>` +
    `<div>الحجم<br><b>${(s.volumeMM3 / 1000).toFixed(1)} سم³</b></div>` +
    `<div>المثلثات<br><b>${s.triangles.toLocaleString('ar')}</b></div>` +
    `<div>صلاحية الطباعة<br><b>${s.watertight ? '✅ مغلق تماماً' : '⚠️ حواف مفتوحة ' + s.openEdges}</b></div>` +
    (s.understanding?`<div>فهم القطعة<br><b>🎯 ${s.understanding.labelAr}</b></div>`:'') +
    (s.qualityGate?`<div>بوابة الشكل<br><b>${s.qualityGate.ok?'✅ لا انتفاخ':'⚠️ '+s.qualityGate.reasons.join(', ')}</b></div>`:'') +
    `<div>تغطية الزوايا<br><b>${E.coverageReport([0, ...extraDepths.map(e => e.angleDeg || 0)]).percent}٪ — ${E.coverageReport([0, ...extraDepths.map(e => e.angleDeg || 0)]).hint}</b></div>`;
  viewer.setMesh(mesh);
  asmNavLabel();
  autosave(preview ? 'seg' : 'mesh');
}
$('btn-build').onclick = async () => {
  // v2.1.0: assembly PREVIEW first — rotate/move/zoom and verify the
  // final shape BEFORE any final generation (no PC job yet).
  const cov = E.coverageReport([0, ...extraDepths.map(e => e.angleDeg || 0)]);
  previewMode = true; finalApproved = false;
  asmPush('معاينة تجميع (' + (extraDepths.length + 1) + ' صورة، تغطية ' + cov.percent + '٪)');
  segStatus('حُفظت صورك في مشاريعي ✅ جارٍ تجهيز معاينة التجميع…');
  await saveProjectNow('seg').catch(() => {});
  await freeHeavyModels();
  show('scr-view');
  rebuild(true); viewer.reset(); asmNavLabel();
  const ps = $('preview-status');
  if (ps) ps.textContent = '👁️ هذه معاينة تجميع سريعة من ' + (extraDepths.length + 1) + ' صورة (تغطية ' + cov.percent + '٪ — ' + cov.hint + '). لفّها وحرّكها وكبّرها بإصبعين وتأكد من الشكل النهائي من جميع الزوايا. إن لم يعجبك التجميع: السابق/التالي بين الحالات، أو تراجع عن التجسيم للعودة لصورك وتعديل التحديد بالسحب. وإن صحّ الشكل اضغط «اعتمد وولّد التجسيم النهائي».';
  toast('👁️ معاينة التجميع جاهزة — لفّ المجسّم وتأكد قبل التوليد النهائي');
};
$('btn-approve-final').onclick = async () => {
  previewMode = false; finalApproved = true;
  asmPush('تجسيم نهائي معتمد');
  rebuild(false); viewer.reset(); asmNavLabel();
  const ps = $('preview-status');
  if (ps) ps.textContent = '✅ اعتمدت الشكل — هذا التجسيم النهائي، ويُولَّد الآن على كمبيوترك بدقة عالية إن كان متاحاً.';
  const h = await checkServer(false);
  if (h && serverVersion >= '1.5.0') serverGenerate(true);
  else toast(h ? 'التجسيم النهائي على الهاتف جاهز ✅' : 'كمبيوترك غير متاح — التجسيم النهائي على الهاتف جاهز للتصدير');
};
$('btn-undo-assembly').onclick = () => {
  // undo modelling/assembly, back to photos+segmentation, nothing lost
  previewMode = false; finalApproved = false; mesh = null;
  if (asmIndex > 0) asmRestore(asmIndex - 1);
  show('scr-seg'); drawSeg(); asmNavLabel();
  toast('↩️ تراجعت عن التجسيم — صورك وتحديدك محفوظة، عدّل بالسحب أو أعد المعاينة');
};
$('btn-back-seg').onclick = () => show('scr-seg');

/* ---------- settings bindings ---------- */
function bindSettings() {
  $('opt-width').value = settings.width;
  $('opt-depth').value = settings.depth;
  $('opt-smooth').value = settings.smooth;
  $('opt-detail').value = settings.detail;
  $('opt-base-on').checked = settings.baseOn;
  $('opt-base').value = settings.base;
  $('opt-grid').value = String(settings.grid);
  $('depth-val').textContent = settings.depth + ' مم';
  $('smooth-val').textContent = settings.smooth + '%';
  $('detail-val').textContent = settings.detail + '%';
  $('base-val').textContent = settings.base + ' مم';
}
let rebuildTimer = null;
function settingsChanged() {
  settings.width = Math.max(5, +$('opt-width').value || 60);
  settings.depth = +$('opt-depth').value;
  settings.smooth = +$('opt-smooth').value;
  settings.detail = +$('opt-detail').value;
  settings.baseOn = $('opt-base-on').checked;
  settings.base = +$('opt-base').value;
  settings.grid = +$('opt-grid').value;
  saveSettings(); bindSettings(); autosave(mesh ? 'mesh' : 'seg');
  clearTimeout(rebuildTimer); rebuildTimer = setTimeout(() => {
    rebuild(previewMode);
    if (!previewMode && finalApproved && serverOnline && serverVersion >= '1.5.0' && img && mask) {
      clearTimeout(window.__srvTimer);
      window.__srvTimer = setTimeout(() => serverGenerate(true), 1200);
    }
  }, 180);
}
for (const id of ['opt-width', 'opt-depth', 'opt-smooth', 'opt-detail', 'opt-base-on', 'opt-base', 'opt-grid'])
  $(id).addEventListener('input', settingsChanged);
document.querySelectorAll('[data-preset]').forEach(b => b.onclick = () => {
  $('opt-width').value = b.dataset.preset; settingsChanged();
  toast('ضُبط عرض القطعة على ' + b.dataset.preset + ' مم — عدّله إن كان مرجعك بجانب القطعة لا القطعة نفسها');
});
bindSettings();

/* ---------- export / share ---------- */
function bytesToB64(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 32768) s += String.fromCharCode.apply(null, u8.subarray(i, i + 32768));
  return btoa(s);
}
async function exportMesh(ext) {
  if (!mesh) return toast('ابنِ المجسّم أولاً');
  const data = E.EXPORTERS[ext](mesh);
  const name = 'SpCam3d-' + new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-') + '.' + ext;
  const mime = ext === 'glb' ? 'model/gltf-binary' : ext === '3mf' ? 'model/3mf' : 'application/octet-stream';
  if (window.SpCamNative && window.SpCamNative.shareFile) {
    window.SpCamNative.shareFile(name, bytesToB64(data), mime);
    return;
  }
  const file = new File([data], name, { type: mime });
  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type: mime })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
  toast('تم تنزيل ' + name);
}
document.querySelectorAll('[data-export]').forEach(b => b.onclick = () => exportMesh(b.dataset.export));
$('btn-print').onclick = () => exportMesh('stl');

/* ---------- projects (v1.2.0 auto-saved in IndexedDB) ---------- */
$('btn-save-proj').onclick = async () => {
  if (!img) return;
  await saveProjectNow(mesh ? 'mesh' : 'seg');
  toast('حُفظ في مشاريعي ✅');
};
$('btn-projects').onclick = async () => { await renderProjects(); show('scr-projects'); };

/* ---------- camera / gallery ---------- */
let camStream = null, extraMode = false;
$('btn-gallery').onclick = () => { quickMode = false; extraMode = false; $('file').click(); };
/* ---------- v1.4.0 guided multi-angle ---------- */
const ANGLES = [
  { key: 'front', deg: 0, label: 'أمام', hint: 'صوّر القطعة من الأمام مباشرة' },
  { key: 'fr', deg: 45, label: 'أمام-يمين', hint: 'حرّك الجوال لليمين 45° وصوّر' },
  { key: 'right', deg: 90, label: 'يمين', hint: 'من الجانب الأيمن تماماً — هذه سماكة المجسّم الحقيقية' },
  { key: 'br', deg: 135, label: 'ظهر-يمين', hint: 'واصل الدوران نحو الظهر وصوّر' },
  { key: 'back', deg: 180, label: 'ظهر', hint: 'من الخلف مباشرة — هذا ما يكمل ظهر المجسّم فلا يبدو مقطوعاً' },
  { key: 'bl', deg: 225, label: 'ظهر-يسار', hint: 'واصل الدوران وصوّر' },
  { key: 'left', deg: 270, label: 'يسار', hint: 'من الجانب الأيسر تماماً' },
  { key: 'fl', deg: 315, label: 'أمام-يسار', hint: 'آخر زاوية قبل العودة للأمام' },
];
let angleIdx = 0, currentAngle = 'front';
const angleLabel = k => (ANGLES.find(a => a.key === k) || {}).label || k;
function renderAngleGuide() {
  const g = $('angle-guide'); if (!g) return;
  const done = new Set(extraDepths.map(e => e.angle));
  $('angle-chips').innerHTML = ANGLES.map((a, i) =>
    `<span class="chip${i === angleIdx ? ' on' : ''}">${done.has(a.key) ? '✅' : (i + 1)} ${a.label}</span>`).join('');
  const a = ANGLES[Math.min(angleIdx, ANGLES.length - 1)];
  const cov = E.coverageReport([0, ...extraDepths.map(e => e.angleDeg || 0)]);
  $('angle-text').textContent = (angleIdx >= ANGLES.length
    ? 'اكتملت الزوايا ✅ حوّل إلى مجسّم حجمي مكتمل من كل الجهات.'
    : 'الزاوية ' + (angleIdx + 1) + ' من ' + ANGLES.length + ': ' + a.hint + '.')
    + ' التغطية ' + cov.percent + '٪ — ' + cov.hint
    + (cov.missing.length ? ' (الناقص: ' + cov.missing.join('، ') + ')' : '');
}
function advanceAngle() {
  angleIdx++; currentAngle = ANGLES[Math.min(angleIdx, ANGLES.length - 1)].key;
  renderAngleGuide();
  if (angleIdx >= ANGLES.length) toast('اكتملت الزوايا المتعددة ✅ حوّل إلى مجسّم الآن');
  else show('scr-seg');
}
$('btn-multi').onclick = () => {
  if (!img) return toast('صوّر القطعة أولاً ثم أضف الزوايا');
  angleIdx = 0; currentAngle = ANGLES[0].key;
  $('angle-guide').style.display = 'block'; renderAngleGuide();
  $('angle-guide').scrollIntoView({ behavior: 'smooth' });
};
$('btn-angle-gallery').onclick = () => { extraMode = true; $('file').click(); };
$('btn-angle-cam').onclick = async () => { extraMode = true; await $('btn-camera').onclick(); };
$('btn-angle-skip').onclick = () => advanceAngle();
$('btn-angle-done').onclick = () => { $('angle-guide').style.display = 'none'; toast('حُفظت الزوايا (' + extraDepths.length + ') — حوّل إلى مجسّم'); };
$('file').onchange = e => { if (e.target.files[0]) onPhoto(e.target.files[0], extraMode); e.target.value = ''; };
/* ---------- v1.6.0 orbit video + multi-angle photos ----------
   Ahmed: real modelling from an orbit video / many angle photos, saved
   in projects. Frames are extracted on-device, blurry ones rejected by
   sharpness, clear frames spread around the orbit become real views:
   main view + angle views fused for depth/back/silhouette. Every angle
   photo is saved in the project instantly (extraPhotos) so reopening
   rebuilds the same multi-view model. */
async function onMultiPhotos(files) {
  const list = Array.from(files || []).filter(f => /^image\//.test(f.type || 'image/'));
  if (!list.length) return toast('اختر صوراً من زوايا مختلفة حول القطعة');
  toast('جارٍ بناء مجسّم حقيقي من ' + list.length + ' صورة بزوايا مختلفة…');
  await onPhoto(list[0], false);
  if (!img) return;
  for (let i = 1; i < list.length; i++) {
    pendingAngleDeg = Math.round(i * 360 / list.length);
    segStatus('جارٍ تحليل الزاوية ' + (i + 1) + ' من ' + list.length + ' وحفظها في مشروعك…');
    await onPhoto(list[i], true);
  }
  show('scr-seg'); drawSeg();
  toast('اكتملت الزوايا (' + list.length + ') وحُفظت في مشروعك ✅ اضغط «حوّل إلى مجسّم 3D»');
}
/* v1.7.1: Safari seek on iPhone MOV often never fires 'seeked'
   (Ahmed: «تعذر تحليل الفيديو: video seek timeout» stuck at 0%).
   No seek at all: play the video muted inline and capture frames
   WHILE it plays (requestVideoFrameCallback when available, else
   timeupdate/rAF polling). MOV duration may be Infinity/NaN in
   Safari — then progress is by captured frames and the real end
   is the 'ended' event. If playback itself fails, fall back to
   Ahmed's PC server frame extraction, then an Arabic retry box;
   the video is saved in the project first, never stuck at 0%. */
function captureWhilePlaying(video, file) {
  return new Promise((resolve, reject) => {
    const CANDS = 24, cands = [];
    let w = 0, h = 0, cv = null, ctx = null, nextAt = 0, done = false;
    const t0 = Date.now();
    const finish = err => { if (done) return; done = true; clearInterval(watch);
      try { video.pause(); } catch (e) {}
      if (err && cands.length < 4) reject(err); else resolve(cands); };
    const watch = setInterval(() => { // progress + hard timeout, never 0% forever
      const el = (Date.now() - t0) / 1000;
      const dur = video.duration;
      const pct = isFinite(dur) && dur > 0 ? Math.min(96, Math.round(video.currentTime / dur * 100))
        : Math.min(96, Math.round(cands.length / CANDS * 100));
      segStatus('جارٍ تشغيل الفيديو والتقاط إطارات واضحة منه… ' + Math.max(pct, cands.length ? 4 : 1) + '% (' + cands.length + ' إطار)', Math.max(pct, 2));
      if (el > 90) finish(new Error('طال تشغيل الفيديو دون اكتمال الالتقاط'));
      if (video.ended) finish(null);
    }, 400);
    const grab = async () => {
      if (done || !video.videoWidth) return;
      const t = video.currentTime || 0;
      const dur = video.duration;
      const step = isFinite(dur) && dur > 1 ? dur / CANDS : 0.35;
      if (t < nextAt && cands.length) return;
      nextAt = t + step;
      if (!cv) {
        const maxDim = IS_IOS ? 384 : 512;
        const sc = Math.min(1, maxDim / Math.max(video.videoWidth, video.videoHeight));
        w = Math.max(2, Math.round(video.videoWidth * sc)); h = Math.max(2, Math.round(video.videoHeight * sc));
        cv = document.createElement('canvas'); cv.width = w; cv.height = h; ctx = cv.getContext('2d');
      }
      try {
        ctx.drawImage(video, 0, 0, w, h);
        const rgba = ctx.getImageData(0, 0, w, h).data;
        const blob = await canvasBlob(cv, 'image/jpeg', 0.88);
        if (blob) cands.push({ t, sharp: E.frameSharpness(rgba, w, h), blob });
      } catch (e) { /* one bad frame never kills the orbit */ }
      if (cands.length >= CANDS) finish(null);
    };
    video.onended = () => finish(null);
    video.onerror = () => finish(new Error('تعذّر تشغيل هذا الفيديو على الهاتف'));
    if (video.requestVideoFrameCallback) {
      const loop = () => { grab(); if (!done) video.requestVideoFrameCallback(loop); };
      video.requestVideoFrameCallback(loop);
    } else {
      video.ontimeupdate = grab;
      const raf = () => { grab(); if (!done) requestAnimationFrame(raf); };
      requestAnimationFrame(raf);
    }
    video.muted = true; video.playsInline = true;
    try { video.playbackRate = 1.5; } catch (e) {}
    const pr = video.play();
    if (pr && pr.catch) pr.catch(() => finish(new Error('منع المتصفح تشغيل الفيديو تلقائياً')));
  });
}
async function framesFromServer(file) {
  // Fallback: Ahmed's own PC extracts frames (free). Raw upload.
  if (file.size > 120 * 1024 * 1024) throw new Error('الفيديو كبير جداً للرفع إلى كمبيوترك');
  segStatus('تعذّر الالتقاط على الهاتف — أرفع الفيديو لكمبيوترك لاستخراج إطاراته مجاناً…', 10);
  const r = await fetch(SERVER_URL + '/api/video-frames', { method: 'POST',
    headers: { 'Content-Type': file.type || 'video/quicktime', 'X-Spcam-Token': serverToken }, body: file });
  if (!r.ok) throw new Error('خادم كمبيوترك لا يستخرج إطارات الفيديو بعد (حدّثه ثم أعد المحاولة)');
  const j = await r.json();
  const cands = [];
  for (const f of (j.frames || [])) {
    const blob = await (await fetch('data:image/jpeg;base64,' + f.jpg)).blob();
    cands.push({ t: f.t, sharp: f.sharp || 1, blob });
  }
  if (cands.length < 4) throw new Error('لم يستخرج الكمبيوتر إطارات كافية');
  return cands;
}
function videoErrorBox(msg) {
  let box = $('video-error');
  if (!box) {
    box = document.createElement('div'); box.id = 'video-error';
    box.style.cssText = 'background:#7f1d1d;border-radius:12px;padding:12px;margin:10px 0';
    box.innerHTML = '<b id="video-error-text"></b><div class="seg-tools" style="margin-top:8px">' +
      '<button class="chip" id="btn-video-retry">🔁 إعادة محاولة تحليل الفيديو</button>' +
      '<button class="chip" id="btn-video-server">🖥️ استخراج الإطارات على كمبيوتري</button></div>';
    $('seg-status').parentNode.insertBefore(box, $('seg-status').nextSibling);
    $('btn-video-retry').onclick = () => { box.style.display = 'none'; if (lastVideoFile) onOrbitVideo(lastVideoFile); };
    $('btn-video-server').onclick = () => { box.style.display = 'none'; if (lastVideoFile) onOrbitVideo(lastVideoFile, true); };
  }
  $('video-error-text').textContent = '⚠️ ' + msg + ' — فيديوك محفوظ في مشاريعك ولن يضيع.';
  box.style.display = 'block';
}
async function onOrbitVideo(file, forceServer) {
  lastVideoFile = file; orbitVideoBlob = file;
  show('scr-seg');
  segStatus('حُفظ فيديوك في مشاريعك فوراً ✅ جارٍ تجهيز استخراج الإطارات…', 2);
  // Save the video itself first: a failure/crash never loses it.
  try {
    if (!currentProjectId) { currentProjectId = 'p' + Date.now(); currentProjectName = 'فيديو قطعة ' + new Date().toLocaleString('ar'); }
    const prev = (await idbAll() || []).find(p => p.id === currentProjectId);
    await idbPut(Object.assign(prev || { id: currentProjectId, name: currentProjectName, created: currentProjectId,
      stage: 'video', thumb: '', photoBlob: null, mask: null, posPoints: [], negPoints: [], extraPhotos: [], settings: { ...settings } },
      { updated: Date.now(), videoBlob: file }));
    localStorage.setItem('spcam3d-last-project', currentProjectId);
  } catch (e) { /* extraction still proceeds */ }
  const url = URL.createObjectURL(file);
  const video = document.createElement('video');
  video.muted = true; video.playsInline = true; video.preload = 'auto'; video.src = url;
  video.style.cssText = 'position:fixed;width:2px;height:2px;opacity:0.01;pointer-events:none';
  document.body.appendChild(video);
  try {
    let cands;
    if (forceServer) cands = await framesFromServer(file);
    else {
      try {
        await new Promise((resolve, reject) => {
          const to = setTimeout(() => reject(new Error('تعذّر فتح الفيديو')), 15000);
          video.onloadedmetadata = () => { clearTimeout(to); resolve(); };
          video.onerror = () => { clearTimeout(to); reject(new Error('تعذّر فتح الفيديو')); };
        });
        cands = await captureWhilePlaying(video, file);
      } catch (e1) {
        try { cands = await framesFromServer(file); }
        catch (e2) { throw new Error('تعذّر تحليل الفيديو على الهاتف (' + e1.message + ') وعلى الكمبيوتر (' + e2.message + ')'); }
      }
    }
    const dur = cands.length ? Math.max(...cands.map(c => c.t)) + 0.5 : 0;
    const views = E.selectOrbitFrames(cands, IS_IOS ? 6 : 8);
    if (views.length < 2) throw new Error('لم أجد إطارات واضحة كافية — صوّر ببطء وإضاءة جيدة ثم أعد المحاولة');
    const mid = views.filter(v => v.t > dur * 0.25 && v.t < dur * 0.75);
    const main = (mid.length ? mid : views).reduce((a, b) => b.sharp > a.sharp ? b : a);
    segStatus('اختُيرت ' + views.length + ' زاوية واضحة من الفيديو ✅ جارٍ فصل القطعة وبناء العمق والظهر…', 55);
    await onPhoto(main.blob, false);
    if (!img) return;
    for (const v of views) {
      if (v === main) continue;
      pendingAngleDeg = Math.round(((v.t - main.t) / dur * 360 + 360) % 360);
      segStatus('جارٍ تحليل زاوية ' + pendingAngleDeg + '° من الفيديو وحفظها في مشروعك…');
      await onPhoto(v.blob, true);
    }
    orbitVideoBlob = file; autosave('seg');
    show('scr-seg'); drawSeg();
    toast('بُنيت الزوايا من الفيديو (' + views.length + ') وحُفظت في مشروعك ✅ اضغط «حوّل إلى مجسّم 3D»');
  } catch (err) {
    segStatus('تعذّر تحليل الفيديو — فيديوك محفوظ، جرّب إعادة المحاولة أو الاستخراج على كمبيوترك.', 0);
    videoErrorBox(err.message);
  } finally {
    video.removeAttribute('src'); try { video.load(); } catch (e) {}
    video.remove(); URL.revokeObjectURL(url);
  }
}
const _btnVideo = $('btn-video'); if (_btnVideo) _btnVideo.onclick = () => $('file-video').click();
const _btnMulti = $('btn-multi-photos'); if (_btnMulti) _btnMulti.onclick = () => $('file-multi').click();
const _fileVideo = $('file-video'); if (_fileVideo) _fileVideo.onchange = e => { if (e.target.files[0]) onOrbitVideo(e.target.files[0]); e.target.value = ''; };
const _fileMulti = $('file-multi'); if (_fileMulti) _fileMulti.onchange = e => { if (e.target.files.length) onMultiPhotos(e.target.files); e.target.value = ''; };

/* ---------- v2.11.0 zoom + autofocus ----------
   Ahmed: «احتاج زوم وفوكس فوكس اوتوماتيكي» (small pink USB piece).
   Hardware zoom/focus via MediaTrack constraints where the browser
   exposes them; Safari/iPhone usually does not, so honestly fall back
   to high-quality digital zoom cropped from the full-resolution frame
   (never an upscaled preview) + sharpness-measured autofocus guidance.
   Pinch to zoom, slider, +/-, tap the piece for a yellow focus box,
   continuous autofocus re-checks sharpness and refocuses on drop,
   and capture waits briefly for focus before shooting. Burst and
   flash paths are unchanged. */
let camZoom = 1, camZoomMax = 5, camHwZoom = false, camHwFocus = false;
let camFocus = { x: 0.5, y: 0.5 }, camFocusTimer = null, camLastSharp = 0, camFocusing = false;
let camTrackPrev = null, camTrackTimer = null, camTrackLastHw = 0; // v2.11.0 focus follows the piece
function camTrack() { return camStream && camStream.getVideoTracks()[0]; }
function camCaps() { const t = camTrack(); try { return (t && t.getCapabilities && t.getCapabilities()) || {}; } catch (e) { return {}; } }
function focusStatus(msg) { const el = $('focus-status'); if (el) el.textContent = msg; }
function showFocusBox(x, y, sticky) {
  const box = $('focus-box'); if (!box) return;
  box.style.display = 'block';
  box.style.left = (x * 100) + '%'; box.style.top = (y * 100) + '%';
  box.style.borderColor = sticky ? '#7CFC9B' : '#FFD400';
  clearTimeout(box._t);
  box._t = setTimeout(() => { box.style.display = 'none'; }, sticky ? 2600 : 1500);
}
async function applyCamConstraints(adv) {
  const t = camTrack(); if (!t || !t.applyConstraints) return false;
  try { await t.applyConstraints({ advanced: [adv] }); return true; } catch (e) { return false; }
}
async function setCamZoom(z) {
  camZoom = Math.max(1, Math.min(camZoomMax, Number(z) || 1));
  const slider = $('cam-zoom'); if (slider) { slider.max = camZoomMax; slider.value = camZoom; }
  const label = $('cam-zoom-label'); if (label) label.textContent = '🔍 ' + camZoom.toFixed(1) + '×';
  const v = $('cam');
  if (camHwZoom) {
    const caps = camCaps();
    const hz = caps.zoom ? Math.max(caps.zoom.min || 1, Math.min(caps.zoom.max || camZoom, camZoom)) : camZoom;
    if (await applyCamConstraints({ zoom: hz })) { v.style.transform = ''; return camZoom; }
    camHwZoom = false; // hardware refused: digital from full-res frame
  }
  v.style.transformOrigin = (camFocus.x * 100) + '% ' + (camFocus.y * 100) + '%';
  v.style.transform = camZoom > 1.01 ? 'scale(' + camZoom + ')' : '';
  return camZoom;
}
/* Sharpness (Laplacian variance) of a small crop around the focus
   point, honouring the digital-zoom crop actually being captured. */
function frameSharpness(v, fx, fy) {
  try {
    if (!v.videoWidth) return 0;
    const crop = digitalCropRect(v);
    const S = 96, cv = document.createElement('canvas'); cv.width = S; cv.height = S;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    const cw = crop.w * 0.34, ch = crop.h * 0.34;
    const sx = Math.max(crop.x, Math.min(crop.x + crop.w - cw, crop.x + fx * crop.w - cw / 2));
    const sy = Math.max(crop.y, Math.min(crop.y + crop.h - ch, crop.y + fy * crop.h - ch / 2));
    ctx.drawImage(v, sx, sy, cw, ch, 0, 0, S, S);
    const d = ctx.getImageData(0, 0, S, S).data, g = new Float32Array(S * S);
    for (let i = 0, p = 0; i < d.length; i += 4, p++) g[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    let mean = 0, n = 0; const lap = [];
    for (let y = 1; y < S - 1; y++) for (let x = 1; x < S - 1; x++) {
      const i = y * S + x, l = 4 * g[i] - g[i - 1] - g[i + 1] - g[i - S] - g[i + S];
      lap.push(l); mean += l; n++;
    }
    mean /= Math.max(1, n);
    let variance = 0; for (const l of lap) variance += (l - mean) * (l - mean);
    return Math.round(variance / Math.max(1, n));
  } catch (e) { return 0; }
}
function digitalCropRect(v) {
  const W = v.videoWidth, H = v.videoHeight;
  if (camHwZoom || camZoom <= 1.01) return { x: 0, y: 0, w: W, h: H };
  const w = W / camZoom, h = H / camZoom;
  const x = Math.max(0, Math.min(W - w, camFocus.x * W - w / 2));
  const y = Math.max(0, Math.min(H - h, camFocus.y * H - h / 2));
  return { x, y, w, h };
}
async function autofocusAt(x, y, reason) {
  camFocus = { x: Math.max(0.02, Math.min(0.98, x)), y: Math.max(0.02, Math.min(0.98, y)) };
  showFocusBox(camFocus.x, camFocus.y, false);
  if (!camStream || camFocusing) return camLastSharp;
  camFocusing = true;
  const v = $('cam'), before = frameSharpness(v, camFocus.x, camFocus.y);
  focusStatus('🎯 جارٍ الفوكس التلقائي على القطعة…');
  const caps = camCaps(); let applied = false;
  const modes = caps.focusMode || [];
  const mode = modes.includes('continuous') ? 'continuous' : modes.includes('single-shot') ? 'single-shot' : null;
  if (mode) {
    applied = await applyCamConstraints({ focusMode: mode, pointsOfInterest: [{ x: camFocus.x, y: camFocus.y }] });
    if (!applied) applied = await applyCamConstraints({ focusMode: mode });
  }
  camHwFocus = applied;
  await sleep(applied ? 550 : 260);
  let sharp = frameSharpness(v, camFocus.x, camFocus.y);
  if (sharp < Math.max(60, before * 0.8)) { // one honest retry, never a long hang
    if (mode) await applyCamConstraints({ focusMode: 'single-shot', pointsOfInterest: [{ x: camFocus.x, y: camFocus.y }] }).catch(() => {});
    await sleep(420);
    sharp = Math.max(sharp, frameSharpness(v, camFocus.x, camFocus.y));
  }
  camLastSharp = sharp; camFocusing = false; camTrackPrev = null; // re-template on the piece
  showFocusBox(camFocus.x, camFocus.y, true);
  focusStatus(applied
    ? '🎯 تم الفوكس التلقائي على القطعة ✅ (حدة ' + sharp + ') — المس أي مكان لإعادة التركيز، وقرّب بإصبعين للزوم.'
    : '🎯 فوكس تلقائي بقياس الحدة (حدة ' + sharp + ') — Safari لا يتيح فوكس العتاد لصفحة الويب، والزوم رقمي عالي الجودة من الصورة كاملة الدقة. قرّب الجوال حتى تبلغ الحدة ذروتها ثم التقط.');
  if (navigator.vibrate && reason === 'tap') navigator.vibrate(20);
  return sharp;
}

/* v2.11.0: focus follows the piece while it moves — template-match
   the patch around the focus point frame to frame (engine
   trackTemplate), move the focus box with it, keep hardware
   pointsOfInterest on it, and re-check sharpness at the new spot. */
function camGrayFrame(v) {
  try {
    if (!v.videoWidth) return null;
    const W = 160, H = 120, cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(v, 0, 0, W, H);
    const d = ctx.getImageData(0, 0, W, H).data, g = new Float32Array(W * H);
    for (let i = 0, p = 0; i < d.length; i += 4, p++)
      g[p] = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    return g;
  } catch (e) { return null; }
}
function startFocusTracking() {
  clearInterval(camTrackTimer); camTrackPrev = null;
  camTrackTimer = setInterval(async () => {
    if (!camStream || document.hidden || camFocusing) return;
    const v = $('cam'), cur = camGrayFrame(v);
    if (!cur) return;
    if (camTrackPrev && window.SpCamEngine && SpCamEngine.trackTemplate) {
      const tr = SpCamEngine.trackTemplate(camTrackPrev, cur, 160, 120, camFocus);
      if (tr && tr.score > 0.5 && (Math.abs(tr.dx) > 1 || Math.abs(tr.dy) > 1)) {
        camFocus = { x: Math.max(0.02, Math.min(0.98, camFocus.x * 0.35 + tr.x * 0.65)),
                     y: Math.max(0.02, Math.min(0.98, camFocus.y * 0.35 + tr.y * 0.65)) };
        showFocusBox(camFocus.x, camFocus.y, true);
        if (!camHwZoom && camZoom > 1.01) setCamZoom(camZoom); // zoom stays centred on the piece
        const now = Date.now();
        if (camHwFocus && now - camTrackLastHw > 1200) {
          camTrackLastHw = now;
          applyCamConstraints({ focusMode: 'continuous', pointsOfInterest: [{ x: camFocus.x, y: camFocus.y }] });
        }
        focusStatus('🎯 الفوكس يتبع القطعة أثناء الحركة ويبقى عليها — المس قطعة أخرى لنقل التتبّع إليها.');
      }
    }
    camTrackPrev = cur;
  }, 320);
}
function startContinuousAutofocus() {
  clearInterval(camFocusTimer);
  camFocusTimer = setInterval(async () => {
    if (!camStream || document.hidden || camFocusing) return;
    const sharp = frameSharpness($('cam'), camFocus.x, camFocus.y);
    if (camLastSharp > 80 && sharp < camLastSharp * 0.55) await autofocusAt(camFocus.x, camFocus.y, 'auto');
    else if (sharp > camLastSharp) camLastSharp = sharp;
  }, 2600);
}
async function setupCameraControls() {
  const caps = camCaps();
  camHwZoom = !!(caps.zoom && caps.zoom.max > 1);
  camZoomMax = camHwZoom ? Math.min(10, caps.zoom.max) : 5;
  camZoom = 1; camFocus = { x: 0.5, y: 0.5 }; camLastSharp = 0;
  await setCamZoom(1);
  const modes = caps.focusMode || [];
  if (modes.includes('continuous')) camHwFocus = await applyCamConstraints({ focusMode: 'continuous' });
  focusStatus(camHwZoom || camHwFocus
    ? '🎯 الفوكس التلقائي المستمر يعمل — المس القطعة لتركيزه عليها، وقرّب بإصبعين أو بالمنزلق للزوم حتى ' + camZoomMax.toFixed(1) + '×.'
    : '🎯 الفوكس التلقائي بقياس الحدة يعمل — المس القطعة للتركيز عليها، وقرّب بإصبعين أو بالمنزلق للزوم الرقمي عالي الجودة حتى 5× من الصورة كاملة الدقة (Safari لا يتيح زوم/فوكس العتاد لصفحة الويب).');
  startContinuousAutofocus(); startFocusTracking();
  setTimeout(() => { if (camStream) autofocusAt(0.5, 0.5, 'auto'); }, 650);
}
(function wireCameraControls() {
  const wrap = $('cam-wrap'); if (!wrap) return;
  const pointers = new Map(); let pinchDist = 0, pinchZoom = 1, tapStart = null;
  wrap.addEventListener('pointerdown', e => {
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2) {
      const [a, b] = [...pointers.values()];
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y); pinchZoom = camZoom; tapStart = null;
    } else tapStart = { x: e.clientX, y: e.clientY, t: Date.now() };
  });
  wrap.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 2 && pinchDist > 0) {
      const [a, b] = [...pointers.values()];
      setCamZoom(pinchZoom * Math.hypot(a.x - b.x, a.y - b.y) / pinchDist);
    }
  });
  const endPointer = e => {
    const wasTap = tapStart && pointers.size === 1 && Date.now() - tapStart.t < 350 &&
      Math.hypot(e.clientX - tapStart.x, e.clientY - tapStart.y) < 12;
    pointers.delete(e.pointerId);
    if (pointers.size < 2) pinchDist = 0;
    if (wasTap && camStream) {
      const r = wrap.getBoundingClientRect();
      // undo digital-zoom preview scaling so the tap lands on the piece
      let fx = (e.clientX - r.left) / r.width, fy = (e.clientY - r.top) / r.height;
      if (!camHwZoom && camZoom > 1.01) {
        fx = camFocus.x + (fx - camFocus.x) / camZoom;
        fy = camFocus.y + (fy - camFocus.y) / camZoom;
      }
      autofocusAt(fx, fy, 'tap');
    }
    tapStart = null;
  };
  wrap.addEventListener('pointerup', endPointer);
  wrap.addEventListener('pointercancel', endPointer);
  if ($('cam-zoom')) $('cam-zoom').oninput = e => setCamZoom(parseFloat(e.target.value));
  if ($('btn-zoom-in')) $('btn-zoom-in').onclick = () => setCamZoom(camZoom + 0.5);
  if ($('btn-zoom-out')) $('btn-zoom-out').onclick = () => setCamZoom(camZoom - 0.5);
  if ($('btn-zoom-reset')) $('btn-zoom-reset').onclick = () => setCamZoom(1);
  if ($('btn-autofocus')) $('btn-autofocus').onclick = () => autofocusAt(camFocus.x, camFocus.y, 'tap');
})();
async function startCamera() {
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    try {
      camStream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'environment', width: { ideal: 1920 }, height: { ideal: 1080 } }, audio: false });
      $('cam').srcObject = camStream; show('scr-cam');
      await setupCameraControls();
      return true;
    } catch (e) { /* fall back below */ }
  }
  return false;
}
$('btn-camera').onclick = async () => {
  quickMode = false; burstMode = false; renderBurst();
  if (await startCamera()) return;
  extraMode = false; $('file-cam').click();
};
/* v2.5.0 ⚡ صوّر واطبع: one tap -> camera -> auto segment -> full
   touch mesh -> yellow Export. Intermediate screens only if the
   quality gate refuses the mask. */
if ($('btn-quick')) $('btn-quick').onclick = async () => {
  quickMode = true; burstMode = false; extraMode = false; renderBurst();
  toast('⚡ صوّر القطعة من الأعلى — والباقي تلقائي');
  if (await startCamera()) { $('btn-shoot').textContent = '⚡ التقط — فصل وتجسيم فوري'; return; }
  $('file-cam').click(); // native camera sheet fallback, still one tap flow
};

/* ---------- v1.9.0 burst: capture any number of photos ----------
   Ahmed: in the multi-photo button he could only take ONE photo
   (iPhone sheet). Now the app's own camera stays open: shoot any
   number from different angles, thumbnails + counter, delete any,
   add from gallery, flash as usual, every photo saved to projects
   instantly, then «🧩 تجميع الصور لبناء مجسّم» builds from all. */
let burstMode = false, burstPhotos = [];
function renderBurst() {
  const panel = $('burst-panel'); if (!panel) return;
  panel.style.display = burstMode ? 'block' : 'none';
  $('btn-shoot').textContent = burstMode ? '📸 التقط صورة (تبقى الكاميرا مفتوحة)' : '📸 التقط الصورة';
  $('burst-count').textContent = '📸 مجموعة الصور: ' + burstPhotos.length + ' صورة' +
    (burstPhotos.length < 2 ? ' — التقط صورتين على الأقل من زاويتين' : ' ✅ جاهزة للتجميع');
  const box = $('burst-thumbs'); box.innerHTML = '';
  burstPhotos.forEach((p, i) => {
    const wrap = document.createElement('div');
    wrap.style.cssText = 'position:relative;width:74px;height:74px';
    const im = document.createElement('img');
    im.src = p.url || (p.url = URL.createObjectURL(p.blob));
    im.style.cssText = 'width:74px;height:74px;object-fit:cover;border-radius:10px;border:2px solid #7CFC9B';
    const del = document.createElement('button');
    del.textContent = '✕'; del.title = 'حذف هذه الصورة';
    del.style.cssText = 'position:absolute;top:-7px;inset-inline-end:-7px;width:26px;height:26px;border-radius:50%;border:0;background:#e11d48;color:#fff;font-weight:800;cursor:pointer';
    del.onclick = async () => {
      const [gone] = burstPhotos.splice(i, 1);
      if (gone && gone.url) URL.revokeObjectURL(gone.url);
      renderBurst(); await saveBurstProject();
      toast('حُذفت الصورة — بقي ' + burstPhotos.length);
    };
    const num = document.createElement('span');
    num.textContent = i + 1;
    num.style.cssText = 'position:absolute;bottom:3px;inset-inline-start:5px;background:#04395ecc;color:#fff;border-radius:7px;padding:0 6px;font-size:12px;font-weight:800';
    wrap.append(im, del, num); box.appendChild(wrap);
  });
  const asm = $('btn-burst-assemble');
  asm.disabled = burstPhotos.length < 1;
  asm.style.opacity = burstPhotos.length < 1 ? .45 : 1;
  asm.textContent = '🧩 تجميع الصور لبناء مجسّم (' + burstPhotos.length + ')';
}
async function saveBurstProject() {
  // instant save before any processing: crash/close never loses shots
  try {
    if (!burstPhotos.length) return;
    if (!currentProjectId) { currentProjectId = 'p' + Date.now(); currentProjectName = 'مجموعة صور قطعة ' + new Date().toLocaleString('ar'); }
    let thumb = '';
    try {
      const bmp = await createImageBitmap(burstPhotos[0].blob);
      const cv = document.createElement('canvas'); cv.width = 120;
      cv.height = Math.max(1, Math.round(120 * bmp.height / bmp.width));
      cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
      if (bmp.close) bmp.close();
      thumb = cv.toDataURL('image/jpeg', 0.7);
    } catch (e) {}
    await idbPut({ id: currentProjectId, name: currentProjectName, created: currentProjectId,
      updated: Date.now(), stage: 'burst', thumb,
      photoBlob: burstPhotos[0].blob, golden: false, pieceBlob: null, mask: null,
      posPoints: [], negPoints: [],
      extraPhotos: burstPhotos.slice(1).map((p, i) => ({ blob: p.blob, angleDeg: Math.round((i + 1) * 360 / burstPhotos.length), golden: false })),
      videoBlob: null, settings: { ...settings }, meshStats: null });
    localStorage.setItem('spcam3d-last-project', currentProjectId);
  } catch (e) { console.warn('burst save', e); }
}
async function addBurstPhoto(blob) {
  if (!blob) return;
  burstPhotos.push({ blob });
  renderBurst();
  await saveBurstProject();
  toast('📸 صورة ' + burstPhotos.length + ' حُفظت في مشاريعك فوراً — حرّك الجوال لزاوية أخرى والتقط');
  if (navigator.vibrate) navigator.vibrate(35);
}
$('btn-burst').onclick = async () => {
  quickMode = false; burstMode = true; burstPhotos = []; currentProjectId = null; currentProjectName = '';
  renderBurst();
  if (await startCamera()) { renderBurst(); toast('📸 التقط أي عدد من الصور من زوايا مختلفة، ثم «🧩 تجميع الصور لبناء مجسّم»'); return; }
  // no in-app camera (permission/browser): gallery multi-select into the tray
  show('scr-cam'); renderBurst();
  toast('تعذّرت كاميرا البرنامج — أضف صوراً من المعرض أو اسمح بالكاميرا');
  $('file-burst-gallery').click();
};
$('btn-burst-gallery').onclick = () => $('file-burst-gallery').click();
$('file-burst-gallery').onchange = async e => {
  const files = Array.from(e.target.files || []); e.target.value = '';
  for (const f of files) await addBurstPhoto(f);
  if (files.length) toast('أُضيفت ' + files.length + ' صورة من المعرض — المجموع ' + burstPhotos.length);
};
$('btn-burst-assemble').onclick = async () => {
  if (!burstPhotos.length) return toast('التقط صورة واحدة على الأقل أولاً');
  const blobs = burstPhotos.map(p => p.blob);
  stopCam(); burstMode = false;
  window.__keepProject = true; // assembled model stays in the same saved project
  toast('🧩 جارٍ تجميع ' + blobs.length + ' صورة لبناء المجسّم…');
  await onMultiPhotos(blobs);
  burstPhotos = []; renderBurst();
};
$('file-cam').onchange = e => { if (e.target.files[0]) onPhoto(e.target.files[0], extraMode); e.target.value = ''; };
/* ---------- flash (v1.1.0): on / auto / off, saved choice ---------- */
function flashLabel() {
  const names = { on: '⚡ الفلاش: يعمل عند التصوير', auto: '⚡ الفلاش: تلقائي عند الظلام', off: '⚡ الفلاش: إيقاف' };
  $('btn-flash').textContent = names[settings.flash] || names.on;
}
$('btn-flash').onclick = () => {
  settings.flash = settings.flash === 'on' ? 'auto' : settings.flash === 'auto' ? 'off' : 'on';
  saveSettings(); flashLabel();
  toast(settings.flash === 'off' ? 'الفلاش متوقف' : 'سيعمل الفلاش عند التصوير ⚡');
};
flashLabel();
function frameBrightness(v) {
  try {
    const cv = document.createElement('canvas'); cv.width = 32; cv.height = 32;
    const ctx = cv.getContext('2d'); ctx.drawImage(v, 0, 0, 32, 32);
    const d = ctx.getImageData(0, 0, 32, 32).data;
    let sum = 0;
    for (let i = 0; i < d.length; i += 4) sum += 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
    return sum / (d.length / 4);
  } catch (e) { return 128; }
}
async function setTorch(on) {
  if (window.SpCamNative && window.SpCamNative.setTorch) {
    try { if (window.SpCamNative.setTorch(on)) return true; } catch (e) { /* fall through */ }
  }
  try {
    const track = camStream && camStream.getVideoTracks()[0];
    const caps = track && track.getCapabilities ? track.getCapabilities() : {};
    if (track && caps.torch) {
      await track.applyConstraints({ advanced: [{ torch: on }] });
      return true;
    }
  } catch (e) { /* unsupported */ }
  return false;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
function drawCaptureCanvas(v) {
  // digital zoom crops the full-resolution frame (never upscales preview)
  const crop = digitalCropRect(v);
  const cv = document.createElement('canvas');
  cv.width = Math.max(2, Math.round(crop.w)); cv.height = Math.max(2, Math.round(crop.h));
  const ctx = cv.getContext('2d');
  ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(v, crop.x, crop.y, crop.w, crop.h, 0, 0, cv.width, cv.height);
  return cv;
}
async function captureFrameBlob() {
  const v = $('cam');
  if (!v.videoWidth) throw new Error('الكاميرا لم تجهز بعد');
  await autofocusAt(camFocus.x, camFocus.y, 'capture'); // focus first, brief
  const wantFlash = settings.flash === 'on' ||
    (settings.flash === 'auto' && frameBrightness(v) < 85);
  let torchOn = false;
  if (wantFlash) {
    torchOn = await setTorch(true);
    if (torchOn) await sleep(450);
    else {
      $('flash-note').textContent = 'متصفح هذا الجهاز لا يدعم فلاش الكاميرا مباشرة — أضاءت الشاشة بيضاء لحظة الالتقاط بديلاً.';
      const ov = $('flash-overlay'); ov.style.display = 'block';
      await sleep(350);
      const cv0 = drawCaptureCanvas(v);
      ov.style.display = 'none';
      return canvasBlob(cv0, 'image/jpeg', 0.92);
    }
  }
  const cv = drawCaptureCanvas(v);
  if (torchOn) await setTorch(false);
  return canvasBlob(cv, 'image/jpeg', 0.92);
}
$('btn-shoot').onclick = async () => {
  try {
    const blob = await captureFrameBlob();
    if (burstMode) { await addBurstPhoto(blob); return; } // camera stays open
    stopCam();
    onPhoto(blob, extraMode);
  } catch (err) { toast('تعذّر الالتقاط: ' + err.message); }
};
function stopCam() {
  clearInterval(camFocusTimer); camFocusTimer = null; clearInterval(camTrackTimer); camTrackTimer = null; camTrackPrev = null;
  if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; }
  const v = $('cam'); if (v) v.style.transform = '';
  camZoom = 1;
}
document.querySelectorAll('[data-back]').forEach(b => b.onclick = () => { stopCam(); burstMode = false; show('scr-home'); });

/* ---------- WebGL viewer (touch rotate/flip/zoom/pan, inertia) ---------- */
const viewer = (() => {
  const cv = $('gl'), gl = cv.getContext('webgl');
  if (!gl) return { setMesh() {} };
  const vs = `attribute vec3 p; attribute vec3 n; attribute vec3 c;
    uniform mat4 m; uniform mat3 nm; varying vec3 vn; varying vec3 vc;
    void main(){ vn=nm*n; vc=c; gl_Position=m*vec4(p,1.0); }`;
  const fs = `precision mediump float; varying vec3 vn; varying vec3 vc;
    void main(){ vec3 N=normalize(vn);
    // v2.13.0 reference look (Ahmed: gear after modelling must match the
    // reference shape): brushed-steel shading on a charcoal backdrop.
    float key=max(dot(N,normalize(vec3(-0.45,0.65,0.85))),0.0);
    float fill=max(dot(N,normalize(vec3(0.65,-0.25,0.55))),0.0)*0.30;
    float rim=pow(1.0-max(N.z,0.0),2.4)*0.38;
    vec3 H=normalize(normalize(vec3(-0.45,0.65,0.85))+vec3(0.0,0.0,1.0));
    float spec=pow(max(dot(N,H),0.0),72.0)*0.30;
    float mx=max(vc.r,max(vc.g,vc.b)), mn=min(vc.r,min(vc.g,vc.b));
    float sat=mx>0.001?(mx-mn)/mx:0.0;
    float grey=dot(vc,vec3(0.333));
    vec3 base=mix(vec3(grey),vc,clamp(sat*2.2,0.12,1.0)); // steel stays steel, red pads stay red
    vec3 col=base*(0.62+0.48*key+fill)+vec3(0.85,0.90,0.98)*rim*0.30+spec;
    gl_FragColor=vec4(min(col,vec3(1.0)),1.0); }`;
  function shader(type, src) { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }
  const prog = gl.createProgram();
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, vs));
  gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(prog); gl.useProgram(prog);
  gl.enable(gl.DEPTH_TEST);
  const locP = gl.getAttribLocation(prog, 'p'), locN = gl.getAttribLocation(prog, 'n'), locC = gl.getAttribLocation(prog, 'c'), locM = gl.getUniformLocation(prog, 'm'), locNM = gl.getUniformLocation(prog, 'nm');
  const bufP = gl.createBuffer(), bufN = gl.createBuffer(), bufC = gl.createBuffer(), bufI = gl.createBuffer();
  let count = 0, centre = [0, 0, 0], radius = 50;
  let rx = -0.14, ry = 0.14, zoom = 1, panX = 0, panY = 0, vx = 0, vy = 0, spin = false; // v1.5.0 photo angle first
  function setMesh(m) {
    const p = m.positions, idx = m.indices;
    const normals = new Float32Array(p.length);
    for (let t = 0; t < idx.length; t += 3) {
      const [a, b, c] = [idx[t], idx[t + 1], idx[t + 2]];
      const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
      const wx = p[c * 3] - p[a * 3], wy = p[c * 3 + 1] - p[a * 3 + 1], wz = p[c * 3 + 2] - p[a * 3 + 2];
      const nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx;
      for (const v of [a, b, c]) { normals[v * 3] += nx; normals[v * 3 + 1] += ny; normals[v * 3 + 2] += nz; }
    }
    for (let i = 0; i < normals.length; i += 3) {
      const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
      normals[i] /= l; normals[i + 1] /= l; normals[i + 2] /= l;
    }
    let mn = [1e9, 1e9, 1e9], mx = [-1e9, -1e9, -1e9];
    for (let i = 0; i < p.length; i += 3) for (let c = 0; c < 3; c++) {
      mn[c] = Math.min(mn[c], p[i + c]); mx[c] = Math.max(mx[c], p[i + c]);
    }
    centre = mn.map((v, c) => (v + mx[c]) / 2);
    radius = Math.max(...mx.map((v, c) => v - mn[c])) / 2 || 50;
    gl.bindBuffer(gl.ARRAY_BUFFER, bufP); gl.bufferData(gl.ARRAY_BUFFER, p, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufN); gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW);
    const cols = m.colors && m.colors.length === p.length ? m.colors
      : new Float32Array(p.length).map((_, i) => [0.16, 0.42, 0.92][i % 3]);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufC); gl.bufferData(gl.ARRAY_BUFFER, cols, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bufI); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
    count = idx.length;
    draw();
  }
  function mat() {
    const aspect = cv.width / cv.height, f = 1 / Math.tan(0.42);
    const dist = radius * 3.4 / zoom;
    const near = Math.max(0.1, dist - radius * 3), far = dist + radius * 4;
    const P = [f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) / (near - far), -1, 0, 0, 2 * far * near / (near - far), 0];
    const cx = Math.cos(rx), sx = Math.sin(rx), cy = Math.cos(ry), sy = Math.sin(ry);
    // R = Rx * Ry, then translate(-centre), camera at -dist z, pan
    const R = [
      cy, sx * sy, -cx * sy, 0,
      0, cx, sx, 0,
      sy, -sx * cy, cx * cy, 0,
      0, 0, 0, 1];
    const tx = -(R[0] * centre[0] + R[4] * centre[1] + R[8] * centre[2]) + panX;
    const ty = -(R[1] * centre[0] + R[5] * centre[1] + R[9] * centre[2]) + panY;
    const tz = -(R[2] * centre[0] + R[6] * centre[1] + R[10] * centre[2]) - dist;
    R[12] = tx; R[13] = ty; R[14] = tz;
    const M = new Float32Array(16);
    for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
      M[c * 4 + r] = P[r] * R[c * 4] + P[4 + r] * R[c * 4 + 1] + P[8 + r] * R[c * 4 + 2] + P[12 + r] * R[c * 4 + 3];
    }
    return M;
  }
  function draw() {
    const dpr = Math.min(devicePixelRatio || 1, IS_IOS ? 1 : 2);
    const wpx = cv.clientWidth * dpr, hpx = (IS_IOS ? 320 : 420) * dpr;
    if (cv.width !== wpx || cv.height !== hpx) { cv.width = wpx; cv.height = hpx; }
    gl.viewport(0, 0, cv.width, cv.height);
    gl.clearColor(0.085, 0.085, 0.095, 1); // v2.13.0 charcoal reference backdrop
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!count) return;
    gl.uniformMatrix4fv(locM, false, mat());
    { const cx = Math.cos(rx), sx = Math.sin(rx), cy = Math.cos(ry), sy = Math.sin(ry);
      gl.uniformMatrix3fv(locNM, false, new Float32Array([cy, 0, sy, sx * sy, cx, -sx * cy, -cx * sy, sx, cx * cy])); }
    gl.bindBuffer(gl.ARRAY_BUFFER, bufP); gl.enableVertexAttribArray(locP); gl.vertexAttribPointer(locP, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufN); gl.enableVertexAttribArray(locN); gl.vertexAttribPointer(locN, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufC); gl.enableVertexAttribArray(locC); gl.vertexAttribPointer(locC, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bufI);
    gl.drawElements(gl.TRIANGLES, count, gl.UNSIGNED_INT, 0);
  }
  gl.getExtension('OES_element_index_uint');
  const pointers = new Map(); let lastPinch = 0, lastTap = 0;
  cv.addEventListener('pointerdown', e => {
    cv.setPointerCapture(e.pointerId);
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    vx = vy = 0;
    const now = Date.now();
    if (now - lastTap < 300) reset();
    lastTap = now;
  });
  cv.addEventListener('pointermove', e => {
    if (!pointers.has(e.pointerId)) return;
    const prev = pointers.get(e.pointerId);
    const dx = e.clientX - prev.x, dy = e.clientY - prev.y;
    pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointers.size === 1) {
      ry += dx * 0.008; rx += dy * 0.008;
      rx = Math.max(-Math.PI, Math.min(Math.PI, rx));
      vx = dx * 0.008; vy = dy * 0.008;
    } else if (pointers.size === 2) {
      const pts = [...pointers.values()];
      const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
      if (lastPinch) zoom = Math.max(0.35, Math.min(6, zoom * d / lastPinch));
      lastPinch = d;
      panX += dx * radius / 220; panY -= dy * radius / 220;
    }
    draw();
  });
  const endPointer = e => { pointers.delete(e.pointerId); lastPinch = 0; };
  cv.addEventListener('pointerup', endPointer);
  cv.addEventListener('pointercancel', endPointer);
  function reset() { rx = -0.14; ry = 0.14; zoom = 1; panX = panY = 0; draw(); } // back to photo angle
  (function loop() {
    requestAnimationFrame(loop);
    if (!$('scr-view').classList.contains('on')) return;
    let dirty = false;
    if (spin && pointers.size === 0) { ry += 0.012; dirty = true; }
    if (pointers.size === 0 && (Math.abs(vx) > 0.0004 || Math.abs(vy) > 0.0004)) {
      ry += vx; rx = Math.max(-Math.PI, Math.min(Math.PI, rx + vy));
      vx *= 0.94; vy *= 0.94; dirty = true;
    }
    if (dirty) draw();
  })();
  return { setMesh, reset, toggleSpin: () => spin = !spin };
})();
$('btn-reset-view').onclick = () => viewer.reset();
$('btn-spin').onclick = () => viewer.toggleSpin();


/* ---------- v1.7.0 iPhone subject-lift cutout (golden alpha) ---------- */
async function onCutoutBlob(blob, multi) {
  if (!blob) return toast('لا صورة في الحافظة — انسخ القطعة من «الصور» أولاً ثم الصق هنا');
  toast('✂️ وصل قصّ آيفون — الشفافية قناع ذهبي مباشرة…');
  await onPhoto(blob, false);
  if (img && img.golden) toast('✂️ قصّ آيفون ذهبي ✅ حُفظ في مشاريعك — حوّل إلى مجسّم أو أضف زوايا مقصوصة');
  else if (img) toast('الصورة بلا شفافية — فُصلت بالطريقة العادية. للقصّ الذهبي انسخ القطعة بالضغط المطول في «الصور»');
}
async function pasteCutout() {
  try {
    if (navigator.clipboard && navigator.clipboard.read) {
      const items = await navigator.clipboard.read();
      for (const it of items) {
        const type = it.types.find(t => t.startsWith('image/'));
        if (type) { await onCutoutBlob(await it.getType(type)); return; }
      }
      return toast('الحافظة بلا صورة — اضغط مطولاً على القطعة في «الصور» واختر «نسخ» ثم ارجع والصق');
    }
    throw new Error('no clipboard read');
  } catch (e) {
    toast('اضغط مطولاً هنا واختر «لصق»، أو اختر ملف PNG المقصوص من الزر أسفله');
    const g = $('iphone-cut-guide'); if (g) g.style.display = 'block';
  }
}
addEventListener('paste', e => {
  const items = (e.clipboardData && e.clipboardData.items) || [];
  for (const it of items) if (it.type && it.type.startsWith('image/')) {
    e.preventDefault(); onCutoutBlob(it.getAsFile()); return;
  }
});
const _btnCut = $('btn-iphone-cut');
if (_btnCut) _btnCut.onclick = () => {
  const g = $('iphone-cut-guide');
  g.style.display = g.style.display === 'none' ? 'block' : 'none';
  if (g.style.display === 'block') g.scrollIntoView({ behavior: 'smooth' });
};
if ($('btn-paste-cut')) $('btn-paste-cut').onclick = pasteCutout;
if ($('btn-cut-file')) $('btn-cut-file').onclick = () => $('file-cut').click();
if ($('btn-cut-multi')) $('btn-cut-multi').onclick = () => $('file-cut-multi').click();
if ($('file-cut')) $('file-cut').onchange = e => { if (e.target.files[0]) onCutoutBlob(e.target.files[0]); e.target.value = ''; };
if ($('file-cut-multi')) $('file-cut-multi').onchange = e => { if (e.target.files.length) onMultiPhotos(e.target.files); e.target.value = ''; };

const SAFE_MODE = /[?&]safe=1/.test(location.search);
if (SAFE_MODE) { show('scr-projects'); renderProjects(); } else checkResume();
addEventListener('unhandledrejection', e => { try { toast('تعذّرت خطوة — عملك محفوظ في مشاريعي، أعد المحاولة.'); } catch (_) {} });
addEventListener('error', e => { try { toast('حدث خطأ بسيط — الصفحة ما زالت تعمل، تابع أو أعد تحميلها.'); } catch (_) {} });
/* v1.4.3: NO service worker at all. An old SW could keep serving a
   heavy stale shell and Safari crashed repeatedly. Unregister every
   registration and delete every cache; pages always load fresh. */
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.getRegistrations()
    .then(rs => Promise.all(rs.map(r => r.unregister()))).catch(() => {});
}
if (window.caches) caches.keys().then(ks => Promise.all(ks.map(k => caches.delete(k)))).catch(() => {});

/* ---------- v1.3.0: free home server on Ahmed's own PC ----------
   Projects still save instantly on the phone first; then they sync to
   Ahmed's computer (no paid cloud, no subscription). High-grid mesh
   generation runs there as a queued job with live progress. If the PC
   is off, the phone keeps working fully offline. */
const SERVER_URL = localStorage.getItem('spcam3d-server') ||
  'https://cfo-ahmedsbraa.tail4a1e1b.ts.net:8443';
let serverToken = localStorage.getItem('spcam3d-token');
if (!serverToken) {
  serverToken = 'dev-' + Array.from(crypto.getRandomValues(new Uint8Array(18)),
    b => b.toString(16).padStart(2, '0')).join('');
  localStorage.setItem('spcam3d-token', serverToken);
}
let serverOnline = false, lastSyncHash = '', serverVersion = '';
async function serverFetch(path, opts) {
  const r = await fetch(SERVER_URL + path, Object.assign({}, opts, {
    headers: Object.assign({ 'Content-Type': 'application/json', 'X-Spcam-Token': serverToken },
      (opts && opts.headers) || {})
  }));
  if (!r.ok) throw new Error('server ' + r.status);
  return r.json();
}
async function blobB64(blob) {
  if (!blob) return null;
  const u8 = new Uint8Array(await blob.arrayBuffer());
  return bytesToB64(u8);
}
async function checkServer(announce) {
  const el = $('server-status');
  try {
    const h = await serverFetch('/health');
    serverOnline = true; serverVersion = h.version || '';
    const eng = h.engines && h.engines.triposr && h.engines.triposr.available
      ? ' + TripoSR' : '';
    if (el) el.textContent = '✅ كمبيوترك متصل — خادم SpCam3d v' + h.version +
      ' مجاناً، محرك الشبكة العالية جاهز' + eng + (h.queue ? '، في الطابور ' + h.queue : '');
    if (announce) toast('كمبيوترك متصل ✅ التوليد العالي مجاني');
    return h;
  } catch (e) {
    serverOnline = false;
    if (el) el.textContent = '⚠️ كمبيوترك غير متاح الآن — البرنامج يعمل كاملاً على هاتفك، وستتم المزامنة عند عودته.';
    if (announce) toast('الكمبيوتر غير متاح الآن — عملك محفوظ على هاتفك');
    return null;
  }
}
async function syncProjectToServer() {
  if (!img || !currentProjectId) return;
  const hash = currentProjectId + ':' + (mask ? mask.reduce((a, v) => a + v, 0) : 0) +
    ':' + JSON.stringify(settings);
  if (hash === lastSyncHash) return;
  try {
    const photo = img.golden ? await canvasBlob(img.canvas, 'image/png') : await canvasBlob(img.canvas, 'image/jpeg', 0.9);
    const pc = $('piece-canvas');
    const piece = mask && pc && pc.width > 2 ? await canvasBlob(pc, 'image/png') : null;
    await serverFetch('/api/projects', { method: 'POST', body: JSON.stringify({
      id: currentProjectId, name: currentProjectName, updated: Date.now(),
      stage: mesh ? 'mesh' : mask ? 'seg' : 'photo', w: img.w, h: img.h,
      photo: await blobB64(photo), piece: await blobB64(piece),
      mask: mask ? bytesToB64(mask) : null,
      posPoints, negPoints, settings, meshStats: mesh ? mesh.stats : null
    }) });
    lastSyncHash = hash; serverOnline = true;
  } catch (e) { serverOnline = false; }
}
async function pullServerProjects() {
  try {
    const { projects } = await serverFetch('/api/projects');
    let added = 0;
    const local = await idbAll() || [];
    for (const p of projects) {
      if (local.some(q => q.id === p.id && q.updated >= p.updated)) continue;
      const full = await serverFetch('/api/projects/' + p.id);
      const toBlob = (b64, type) => b64 ? new Blob(
        [Uint8Array.from(atob(b64), c => c.charCodeAt(0))], { type }) : null;
      await idbPut({ id: p.id, name: p.name, created: p.id, updated: p.updated,
        stage: p.stage, w: p.w, h: p.h,
        photoBlob: toBlob(full.photo, 'image/jpeg'),
        pieceBlob: toBlob(full.piece, 'image/png'),
        thumb: full.thumb ? 'data:image/jpeg;base64,' + full.thumb : '',
        mask: full.mask ? Uint8Array.from(atob(full.mask), c => c.charCodeAt(0)) : null,
        posPoints: p.posPoints || [], negPoints: p.negPoints || [],
        settings: p.settings || {}, meshStats: p.meshStats || null });
      added++;
    }
    toast(added ? 'جُلب ' + added + ' مشروع من كمبيوترك ✅' : 'مشاريع كمبيوترك محدّثة عندك ✅');
    await renderProjects(); show('scr-projects');
  } catch (e) { toast('تعذّر جلب مشاريع الكمبيوتر — تأكد أنه يعمل'); }
}
async function serverGenerate(auto) {
  if (!img || !mask) return toast('افصل القطعة أولاً');
  await saveProjectNow('mesh'); await syncProjectToServer();
  const box = $('job-box'); box.style.display = 'block';
  $('job-files').innerHTML = '';
  const setJob = (pct, stage) => {
    $('job-bar').style.width = pct + '%';
    $('job-pct').textContent = pct + '%';
    $('job-stage').textContent = stage;
  };
  setJob(2, 'إرسال المهمة إلى كمبيوترك…');
  try {
    const pc = $('piece-canvas');
    const piece = pc && pc.width > 2 ? await canvasBlob(pc, 'image/png') : null;
    const { job } = await serverFetch('/api/jobs', { method: 'POST', body: JSON.stringify({
      projectId: currentProjectId, w: img.w, h: img.h,
      rgba: bytesToB64(new Uint8Array(img.rgba.buffer, img.rgba.byteOffset, img.rgba.byteLength)),
      mask: bytesToB64(mask), points: posPoints,
      piece: await blobB64(piece),
      views: extraDepths.filter(e => e.viewMask).slice(0, 12).map(e => ({
        angleDeg: e.angleDeg || 0, w: e.vw, h: e.vh,
        mask: bytesToB64(e.viewMask),
        rgba: bytesToB64(new Uint8Array(e.viewRgba.buffer, e.viewRgba.byteOffset, e.viewRgba.byteLength)) })),
      settings: Object.assign({}, settings, { grid: 320, smooth: Math.min(45, settings.smooth), depth: Math.min(24, settings.depth) })
    }) });
    for (;;) {
      await sleep(400);
      const { job: j } = await serverFetch('/api/jobs/' + job.id);
      setJob(j.progress, j.stage);
      if (j.status === 'done') {
        const st = j.result.stats;
        setJob(100, 'اكتمل على كمبيوترك في ' + j.result.seconds + ' ثانية ✅' +
          (st ? ' — ' + st.sizeMM.map(v => v.toFixed(1)).join('×') + ' مم، ' +
            st.triangles.toLocaleString('ar') + ' مثلثاً، مغلق تماماً' : ''));
        $('job-files').innerHTML = Object.keys(j.result.files).map(fmt =>
          '<a class="btn small alt" style="text-decoration:none" href="' + SERVER_URL +
          '/api/files/' + currentProjectId + '/model.' + fmt + '?token=' + serverToken +
          '">⬇️ ' + fmt.toUpperCase() + '</a>').join('');
        // v1.5.0: display the PC-generated mesh itself on the phone
        try {
          const r = await fetch(SERVER_URL + '/api/files/' + currentProjectId +
            '/mesh.bin?token=' + serverToken);
          if (!r.ok) throw new Error('no mesh.bin');
          const buf = await r.arrayBuffer(), dv = new DataView(buf);
          if (String.fromCharCode(...new Uint8Array(buf, 0, 4)) !== 'SPC1') throw new Error('bad mesh');
          const nv = dv.getUint32(4, true), ni = dv.getUint32(8, true);
          let o = 12;
          const positions = new Float32Array(buf.slice(o, o + nv * 12)); o += nv * 12;
          const colors = new Float32Array(buf.slice(o, o + nv * 12)); o += nv * 12;
          const indices = new Uint32Array(buf.slice(o, o + ni * 4));
          mesh = { positions, colors, indices, stats: st };
          viewer.setMesh(mesh); viewer.reset(); // photo angle first
          if (st) $('stats').innerHTML =
            `<div>الأبعاد (كمبيوترك)<br><b>${st.sizeMM.map(v => v.toFixed(1)).join(' × ')} مم</b></div>` +
            `<div>الحجم<br><b>${(st.volumeMM3 / 1000).toFixed(1)} سم³</b></div>` +
            `<div>المثلثات<br><b>${st.triangles.toLocaleString('ar')}</b></div>` +
            `<div>صلاحية الطباعة<br><b>${st.watertight ? '✅ مغلق تماماً' : '⚠️ حواف مفتوحة ' + st.openEdges}</b></div>`;
          autosave('mesh');
          toast('وُلّد على كمبيوترك بدقة عالية ✅ هذا مجسّمه معروضاً');
        } catch (e) {
          toast(auto ? 'مجسّم الهاتف المتوازن معروض — خادم كمبيوترك يحتاج تحديث v1.5.0 ليعرض مجسّمه هنا'
                     : 'المجسّم العالي جاهز للتنزيل ✅ ولعرضه هنا حدّث خادم كمبيوترك إلى v1.5.0');
        }
        return;
      }
      if (j.status === 'error') { setJob(j.progress, '⚠️ ' + j.stage); return; }
    }
  } catch (e) {
    setJob(0, '⚠️ كمبيوترك غير متاح الآن — مجسّم الهاتف جاهز للتصدير كالمعتاد، وأعد المحاولة عند تشغيله.');
  }
}
if ($('btn-server-check')) $('btn-server-check').onclick = () => checkServer(true);
if ($('btn-server-pull')) $('btn-server-pull').onclick = pullServerProjects;
if ($('btn-server-gen')) $('btn-server-gen').onclick = () => serverGenerate(false);
if (!SAFE_MODE) checkServer(false); else { const el=$('server-status'); if(el) el.textContent='وضع الاسترجاع الآمن: لا نماذج ولا خادم — مشاريعك المحفوظة فقط.'; }

/* ---------- v2.5.0: automatic update when a release is published ----------
   Ahmed: «اجعل البرنامج يحدث عند نشر التحديث». The open PWA checks
   version.json (no-store) on open, every 2 minutes, and whenever the
   app returns to the foreground. A newer version reloads the app by
   itself — no manual link, no closing the tab — but only at a safe
   point: never while the camera is open, segmentation/processing is
   running, or a PC generation job is in flight. The project and the
   current screen are saved first and restored after the reload.
   Android keeps its native silent APK update, so file:// is skipped. */
const APP_VERSION = '2.13.0';
let pendingUpdateVersion = '', updateApplying = false;
function versionParts(v) { return String(v || '').replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0); }
function isNewerVersion(a, b) {
  const x = versionParts(a), y = versionParts(b);
  for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); }
  return false;
}
function updateBusyReason() {
  if (document.hidden) return 'hidden';
  if (typeof camStream !== 'undefined' && camStream) return 'camera';
  if (typeof segJob !== 'undefined' && segJob && !segJob.done) return 'processing';
  try { if (localStorage.getItem('spcam3d-processing')) return 'processing'; } catch (e) {}
  const job = $('job-box');
  if (job && job.style.display !== 'none') {
    const pct = parseInt(($('job-pct') || {}).textContent, 10);
    if (!(pct >= 100)) return 'generating';
  }
  const seg = $('seg-progress');
  if (seg && seg.style.display !== 'none') return 'processing';
  return '';
}
async function applyPendingUpdate() {
  if (!pendingUpdateVersion || updateApplying) return false;
  if (updateBusyReason()) return false; // retry on the next check tick
  updateApplying = true;
  try {
    saveSettings();
    clearTimeout(saveTimer);
    if (typeof burstPhotos !== 'undefined' && burstPhotos.length) await saveBurstProject();
    else if (img) { await saveChain.catch(() => {}); await saveProjectNow(mesh ? 'mesh' : mask ? 'seg' : 'photo'); }
    const screen = (document.querySelector('.screen.on') || {}).id || 'scr-home';
    try {
      localStorage.setItem('spcam3d-after-update', JSON.stringify({
        projectId: currentProjectId, screen, from: APP_VERSION,
        to: pendingUpdateVersion, ts: Date.now()
      }));
    } catch (e) {}
    toast('⬇️ نُشر تحديث — جارٍ تحديث البرنامج إلى v' + pendingUpdateVersion + ' ومشروعك محفوظ…');
    const u = $('upd');
    if (u) { u.style.display = 'block'; u.textContent = '⬇ تحديث v' + pendingUpdateVersion; }
    await sleep(900);
    const url = new URL(location.href);
    url.searchParams.set('v', pendingUpdateVersion);
    url.searchParams.set('t', String(Date.now()));
    location.replace(url.toString());
    return true;
  } catch (e) {
    updateApplying = false;
    console.warn('auto-update', e);
    return false;
  }
}
async function checkForUpdate() {
  if (!/^https?:$/.test(location.protocol) || SAFE_MODE) return null;
  try {
    const r = await fetch('version.json?t=' + Date.now(), { cache: 'no-store' });
    if (!r.ok) return null;
    const data = await r.json();
    if (data && isNewerVersion(data.version, APP_VERSION)) {
      pendingUpdateVersion = String(data.version).replace(/^v/, '');
      await applyPendingUpdate();
      return pendingUpdateVersion;
    }
  } catch (e) { /* offline: keep working, check again later */ }
  return null;
}
window.__spcamUpdate = { APP_VERSION, isNewerVersion, updateBusyReason, checkForUpdate, applyPendingUpdate,
  get pending() { return pendingUpdateVersion; },
  set pending(v) { pendingUpdateVersion = v; } };
if (/^https?:$/.test(location.protocol) && !SAFE_MODE) {
  setTimeout(checkForUpdate, 2500);              // on open
  setInterval(() => {                            // every 2 minutes
    if (pendingUpdateVersion) applyPendingUpdate(); else checkForUpdate();
  }, 120000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) { if (pendingUpdateVersion) applyPendingUpdate(); else checkForUpdate(); }
  });
  addEventListener('online', checkForUpdate);
}

/* ---------- v2.13.0 native iPhone (VisionKit subject lift + native camera) ---------- */
window.__nativePhoto = async (b64, mime, golden) => {
  try {
    const bin = atob(b64); const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    const blob = new Blob([bytes], { type: mime || 'image/jpeg' });
    if (golden) await onCutoutBlob(blob); else await onPhoto(blob, false);
    return true;
  } catch (e) { toast('تعذّر استلام الصورة من الكاميرا الأصلية — عملك محفوظ، أعد المحاولة'); return false; }
};
window.__nativeSave = async () => {
  try { saveSettings(); if (img) await saveProjectNow(mesh ? 'mesh' : mask ? 'seg' : 'photo'); return true; }
  catch (e) { return false; }
};
if (window.SpCamNative && window.SpCamNative.isNative) {
  const card = document.querySelector('#scr-home .card');
  if (card) {
    const b1 = document.createElement('button');
    b1.className = 'btn'; b1.id = 'btn-native-lift';
    b1.style.cssText = 'background:#FFD400;color:#3a2e00;font-size:19px;padding:16px;box-shadow:0 5px 0 #b79500';
    b1.textContent = '✂️ رفع الجسم بآيفون — اضغط مطولاً على القطعة';
    b1.onclick = () => window.SpCamNative.subjectLift();
    const b2 = document.createElement('button');
    b2.className = 'btn'; b2.id = 'btn-native-cam';
    b2.textContent = '📷 كاميرا أصلية — فلاش وزوم وفوكس يتبع الجسم';
    b2.onclick = () => window.SpCamNative.openCamera();
    card.insertBefore(b2, card.children[1]);
    card.insertBefore(b1, card.children[1]);
  }
}
