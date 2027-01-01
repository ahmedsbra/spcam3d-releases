/* SpCam3d app — للمبرمج: أحمد صبره 2027 */
'use strict';
const $ = id => document.getElementById(id);
const E = window.SpCamEngine;
const settings = Object.assign(
  { width: 60, depth: 14, smooth: 55, detail: 35, baseOn: true, base: 2, grid: 150 },
  JSON.parse(localStorage.getItem('spcam3d-settings') || '{}'));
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
let mesh = null;
let tool = 'tap';

async function loadImageSource(source) {
  const bmp = await createImageBitmap(source);
  const scale = Math.min(1, 640 / Math.max(bmp.width, bmp.height));
  const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
  const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
  const ctx = cv.getContext('2d'); ctx.drawImage(bmp, 0, 0, w, h);
  return { rgba: ctx.getImageData(0, 0, w, h).data, w, h, canvas: cv };
}
async function onPhoto(file, isExtra) {
  try {
    toast('جارٍ تحليل الصورة وفصل القطعة…');
    const loaded = await loadImageSource(file);
    if (isExtra && img) {
      const m = await segmentImage(loaded, null);
      const d = E.estimateDepth(loaded.rgba, m, loaded.w, loaded.h, settings.detail / 100);
      extraDepths.push(resizeDepth(d, loaded.w, loaded.h, img.w, img.h));
      toast('أُضيفت الصورة الإضافية لتحسين العمق (' + extraDepths.length + ')');
      return;
    }
    img = loaded; extraDepths = [];
    show('scr-seg');
    mask = await segmentImage(img, null);
    drawSeg();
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
function segStatus(t) { const el = $('seg-status'); if (el) el.textContent = t; }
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
  segStatus('جارٍ تحميل نموذج الفصل الذكي مرة واحدة ثم يُحفظ على جهازك…');
  const sess = await ortSession('u2net', 'u2netp.onnx');
  segStatus('جارٍ تحليل الصورة وفصل القطعة عن اليد والخلفية…');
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
    segStatus('جارٍ تجهيز نموذج تحديد القطعة (SlimSAM)…');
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
async function segmentImage(image, seed) {
  const seedPt = seed ? { x: seed.x / image.w, y: seed.y / image.h } : null;
  try {
    let points, negatives;
    if (seedPt) {
      points = [seedPt];
      // negatives: skin areas away from the tap
      const skin = E.skinMask(image.rgba, image.w, image.h);
      const sal = new Float32Array(image.w * image.h);
      for (let p = 0; p < sal.length; p++) sal[p] = skin[p] ? 0.9 : 0.1;
      negatives = E.candidatePoints(image.rgba, sal, image.w, image.h).negatives
        .filter(q => Math.hypot(q.x - seedPt.x, q.y - seedPt.y) > 0.18);
    }
    const useNativeSam = window.SpCamNative && window.SpCamNative.segmentSAM;
    if (!seedPt) {
      const salient = useNativeSam || (window.SpCamNative && !location.protocol.startsWith('http'))
        ? await salientNative(image).catch(() => salientWeb(image))
        : await salientWeb(image);
      const cand = E.candidatePoints(image.rgba, salient, image.w, image.h);
      points = cand.points; negatives = cand.negatives;
      image._salient = salient;
    }
    const { masks, scores } = useNativeSam
      ? await samNative(image, points, negatives)
      : await samWeb(image, points, negatives);
    const best = E.chooseMask(masks, scores, image.rgba, image.w, image.h, points);
    if (!best || best.cov < 0.01) throw new Error('SAM mask too small');
    return E.postProcess(best.mask, image.w, image.h, points[0]);
  } catch (err) {
    console.warn('AI segmentation failed, fallback:', err);
    try {
      if (window.SpCamNative && window.SpCamNative.segmentAI && !seedPt) {
        const salient = image._salient || await salientNative(image);
        return E.refineSalient(image.rgba, salient, image.w, image.h);
      }
    } catch (e) { /* GrabCut below */ }
    return E.segment(image.rgba, image.w, image.h, seed);
  }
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
  // contour
  ctx.fillStyle = '#0dcaf0';
  for (let y = 1; y < img.h - 1; y++) for (let x = 1; x < img.w - 1; x++) {
    const p = y * img.w + x;
    if (mask[p] && (!mask[p - 1] || !mask[p + 1] || !mask[p - img.w] || !mask[p + img.w]))
      ctx.fillRect(x, y, 1.6, 1.6);
  }
  $('seg-status').textContent = count > 200
    ? 'تم فصل القطعة عن اليد والخلفية ✅ المس القطعة إن أردت تغيير الاختيار، أو صحّح بالفرشاة.'
    : 'لم أجد قطعة واضحة — المس القطعة المقصودة في الصورة.';
}
function segPointer(ev) {
  const cv = $('seg-canvas'), r = cv.getBoundingClientRect();
  const x = Math.round((ev.clientX - r.left) / r.width * img.w);
  const y = Math.round((ev.clientY - r.top) / r.height * img.h);
  return { x, y };
}
let brushing = false;
$('seg-canvas').addEventListener('pointerdown', async ev => {
  if (!img) return;
  const { x, y } = segPointer(ev);
  if (tool === 'tap') {
    toast('جارٍ فصل العنصر الذي لمسته…');
    mask = await segmentImage(img, { x, y });
    drawSeg();
  } else { brushing = true; brushAt(x, y); }
});
$('seg-canvas').addEventListener('pointermove', ev => { if (brushing) { const { x, y } = segPointer(ev); brushAt(x, y); } });
addEventListener('pointerup', () => brushing = false);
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
  for (const [id, name] of [['tool-tap', 'tap'], ['tool-add', 'add'], ['tool-erase', 'erase']])
    $(id).classList.toggle('on', name === t);
}
$('tool-tap').onclick = () => setTool('tap');
$('tool-add').onclick = () => setTool('add');
$('tool-erase').onclick = () => setTool('erase');
setTool('tap');
$('brush').oninput = e => $('brush-val').textContent = e.target.value;

/* ---------- build mesh ---------- */
function rebuild() {
  if (!img || !mask) return;
  let depth = E.estimateDepth(img.rgba, mask, img.w, img.h, settings.detail / 100);
  if (extraDepths.length) {
    const acc = Float32Array.from(depth);
    for (const d of extraDepths) for (let p = 0; p < acc.length; p++) acc[p] += d[p] * (mask[p] ? 1 : 0);
    for (let p = 0; p < acc.length; p++) depth[p] = mask[p] ? Math.min(1, acc[p] / (1 + extraDepths.length)) : 0;
  }
  mesh = E.buildMesh(mask, depth, img.w, img.h, {
    widthMM: settings.width, depthMM: settings.depth,
    baseMM: settings.baseOn ? settings.base : 0.4,
    grid: settings.grid, smooth: settings.smooth / 100
  });
  const s = mesh.stats;
  $('stats').innerHTML =
    `<div>الأبعاد<br><b>${s.sizeMM[0].toFixed(1)} × ${s.sizeMM[1].toFixed(1)} × ${s.sizeMM[2].toFixed(1)} مم</b></div>` +
    `<div>الحجم<br><b>${(s.volumeMM3 / 1000).toFixed(1)} سم³</b></div>` +
    `<div>المثلثات<br><b>${s.triangles.toLocaleString('ar')}</b></div>` +
    `<div>صلاحية الطباعة<br><b>${s.watertight ? '✅ مغلق تماماً' : '⚠️ حواف مفتوحة ' + s.openEdges}</b></div>`;
  viewer.setMesh(mesh);
}
$('btn-build').onclick = () => { show('scr-view'); requestAnimationFrame(rebuild); };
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
  saveSettings(); bindSettings();
  clearTimeout(rebuildTimer); rebuildTimer = setTimeout(rebuild, 180);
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

/* ---------- projects ---------- */
function projects() { return JSON.parse(localStorage.getItem('spcam3d-projects') || '[]'); }
$('btn-save-proj').onclick = () => {
  if (!img || !mesh) return;
  const thumb = document.createElement('canvas');
  thumb.width = 120; thumb.height = Math.round(120 * img.h / img.w);
  thumb.getContext('2d').drawImage(img.canvas, 0, 0, thumb.width, thumb.height);
  const list = projects();
  list.unshift({ date: new Date().toLocaleString('ar'), thumb: thumb.toDataURL('image/jpeg', 0.7),
    size: mesh.stats.sizeMM.map(v => +v.toFixed(1)), settings: { ...settings } });
  localStorage.setItem('spcam3d-projects', JSON.stringify(list.slice(0, 30)));
  toast('حُفظ في مشاريعي ✅');
};
$('btn-projects').onclick = () => {
  const list = projects();
  $('proj-list').innerHTML = list.length ? list.map((p, i) =>
    `<div class="proj"><img src="${p.thumb}"><div><b>مجسّم ${p.size[0]}×${p.size[1]}×${p.size[2]} مم</b><br><small>${p.date}</small></div></div>`).join('')
    : '<p class="note">لا مشاريع بعد — صوّر أول قطعة.</p>';
  show('scr-projects');
};

/* ---------- camera / gallery ---------- */
let camStream = null, extraMode = false;
$('btn-gallery').onclick = () => { extraMode = false; $('file').click(); };
$('btn-multi').onclick = () => { extraMode = true; $('file').click(); };
$('file').onchange = e => { if (e.target.files[0]) onPhoto(e.target.files[0], extraMode); e.target.value = ''; };
$('btn-camera').onclick = async () => {
  if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
    try {
      camStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
      $('cam').srcObject = camStream; show('scr-cam'); return;
    } catch (e) { /* fall back to capture input */ }
  }
  extraMode = false; $('file-cam').click();
};
$('file-cam').onchange = e => { if (e.target.files[0]) onPhoto(e.target.files[0], false); e.target.value = ''; };
$('btn-shoot').onclick = () => {
  const v = $('cam'), cv = document.createElement('canvas');
  cv.width = v.videoWidth; cv.height = v.videoHeight;
  cv.getContext('2d').drawImage(v, 0, 0);
  stopCam();
  cv.toBlob(b => onPhoto(b, false), 'image/jpeg', 0.92);
};
function stopCam() { if (camStream) { camStream.getTracks().forEach(t => t.stop()); camStream = null; } }
document.querySelectorAll('[data-back]').forEach(b => b.onclick = () => { stopCam(); show('scr-home'); });

/* ---------- WebGL viewer (touch rotate/flip/zoom/pan, inertia) ---------- */
const viewer = (() => {
  const cv = $('gl'), gl = cv.getContext('webgl');
  if (!gl) return { setMesh() {} };
  const vs = `attribute vec3 p; attribute vec3 n; uniform mat4 m; varying vec3 vn; varying vec3 vp;
    void main(){ vn=n; vp=p; gl_Position=m*vec4(p,1.0); }`;
  const fs = `precision mediump float; varying vec3 vn; varying vec3 vp;
    void main(){ vec3 N=normalize(vn); vec3 L=normalize(vec3(0.4,0.7,0.8));
    float d=max(dot(N,L),0.0); float fill=max(dot(N,normalize(vec3(-0.6,-0.2,0.5))),0.0)*0.25;
    vec3 base=vec3(0.10,0.42,0.95); vec3 col=base*(0.28+0.72*d+fill);
    gl_FragColor=vec4(col,1.0); }`;
  function shader(type, src) { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s); return s; }
  const prog = gl.createProgram();
  gl.attachShader(prog, shader(gl.VERTEX_SHADER, vs));
  gl.attachShader(prog, shader(gl.FRAGMENT_SHADER, fs));
  gl.linkProgram(prog); gl.useProgram(prog);
  gl.enable(gl.DEPTH_TEST);
  const locP = gl.getAttribLocation(prog, 'p'), locN = gl.getAttribLocation(prog, 'n'), locM = gl.getUniformLocation(prog, 'm');
  const bufP = gl.createBuffer(), bufN = gl.createBuffer(), bufI = gl.createBuffer();
  let count = 0, centre = [0, 0, 0], radius = 50;
  let rx = -0.9, ry = 0.6, zoom = 1, panX = 0, panY = 0, vx = 0, vy = 0, spin = false;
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
    const dpr = Math.min(devicePixelRatio || 1, 2);
    const wpx = cv.clientWidth * dpr, hpx = 420 * dpr;
    if (cv.width !== wpx || cv.height !== hpx) { cv.width = wpx; cv.height = hpx; }
    gl.viewport(0, 0, cv.width, cv.height);
    gl.clearColor(0.02, 0.10, 0.26, 1); gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    if (!count) return;
    gl.uniformMatrix4fv(locM, false, mat());
    gl.bindBuffer(gl.ARRAY_BUFFER, bufP); gl.enableVertexAttribArray(locP); gl.vertexAttribPointer(locP, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufN); gl.enableVertexAttribArray(locN); gl.vertexAttribPointer(locN, 3, gl.FLOAT, false, 0, 0);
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
  function reset() { rx = -0.9; ry = 0.6; zoom = 1; panX = panY = 0; draw(); }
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

if ('serviceWorker' in navigator && location.protocol.startsWith('http'))
  navigator.serviceWorker.register('sw.js').catch(() => {});
