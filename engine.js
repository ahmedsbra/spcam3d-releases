/* SpCam3d engine — segmentation fallback, depth, watertight mesh, exporters.
   Pure JS, runs in browser/WebView and Node (tests). للمبرمج: أحمد صبره 2027 */
(function (global) {
'use strict';

/* ---------- segmentation (GrabCut-lite, seeded or automatic) ---------- */
function colorStats(rgba, w, h, pick) {
  let n = 0, mr = 0, mg = 0, mb = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!pick(x, y)) continue;
    const i = (y * w + x) * 4; mr += rgba[i]; mg += rgba[i + 1]; mb += rgba[i + 2]; n++;
  }
  if (!n) return { m: [128, 128, 128], v: [900, 900, 900] };
  mr /= n; mg /= n; mb /= n;
  let vr = 0, vg = 0, vb = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (!pick(x, y)) continue;
    const i = (y * w + x) * 4;
    vr += (rgba[i] - mr) ** 2; vg += (rgba[i + 1] - mg) ** 2; vb += (rgba[i + 2] - mb) ** 2;
  }
  const floor = 350;
  return { m: [mr, mg, mb], v: [Math.max(vr / n, floor), Math.max(vg / n, floor), Math.max(vb / n, floor)] };
}
function logLik(rgba, i, s) {
  let ll = 0;
  for (let c = 0; c < 3; c++) {
    const d = rgba[i + c] - s.m[c];
    ll += -0.5 * (d * d / s.v[c] + Math.log(s.v[c]));
  }
  return ll;
}
/* multi-modal colour model: k-means (k=3) over sampled pixels */
function colorModel(rgba, w, h, pick) {
  const pts = [];
  for (let y = 0; y < h; y += 2) for (let x = 0; x < w; x += 2) {
    if (!pick(x, y)) continue;
    const i = (y * w + x) * 4; pts.push([rgba[i], rgba[i + 1], rgba[i + 2]]);
  }
  if (pts.length < 12) return [colorStats(rgba, w, h, pick)];
  const K = 3;
  let centres = [pts[0], pts[(pts.length / 3) | 0], pts[(2 * pts.length / 3) | 0]].map(p => p.slice());
  let assign = new Int32Array(pts.length);
  for (let it = 0; it < 12; it++) {
    for (let n = 0; n < pts.length; n++) {
      let best = 0, bd = 1e18;
      for (let k = 0; k < K; k++) {
        const d = (pts[n][0] - centres[k][0]) ** 2 + (pts[n][1] - centres[k][1]) ** 2 + (pts[n][2] - centres[k][2]) ** 2;
        if (d < bd) { bd = d; best = k; }
      }
      assign[n] = best;
    }
    const sums = centres.map(() => [0, 0, 0, 0]);
    for (let n = 0; n < pts.length; n++) { const s = sums[assign[n]]; s[0] += pts[n][0]; s[1] += pts[n][1]; s[2] += pts[n][2]; s[3]++; }
    centres = sums.map((s, k) => s[3] ? [s[0] / s[3], s[1] / s[3], s[2] / s[3]] : centres[k]);
  }
  const comps = [];
  for (let k = 0; k < K; k++) {
    const members = pts.filter((_, n) => assign[n] === k);
    if (members.length < 6) continue;
    const m = centres[k], v = [0, 0, 0];
    for (const p of members) for (let c = 0; c < 3; c++) v[c] += (p[c] - m[c]) ** 2;
    for (let c = 0; c < 3; c++) v[c] = Math.max(v[c] / members.length, 220);
    comps.push({ m, v, wgt: members.length / pts.length });
  }
  return comps.length ? comps : [colorStats(rgba, w, h, pick)];
}
function modelLik(rgba, i, model) {
  let best = -1e18;
  for (const s of model) best = Math.max(best, logLik(rgba, i, s) + Math.log(s.wgt || 1));
  return best;
}
/* seed: {x,y} in pixels or null for automatic (centre prior).
   Returns Uint8Array mask 0/1. */
function segment(rgba, w, h, seed) {
  const skin = skinMask(rgba, w, h);
  let seedSkin = 0, seedN = 0;
  if (seed) for (let y = Math.max(0, seed.y - 4); y < Math.min(h, seed.y + 5); y++)
    for (let x = Math.max(0, seed.x - 4); x < Math.min(w, seed.x + 5); x++) { seedSkin += skin[y * w + x]; seedN++; }
  const skinPenalty = seed && seedN && seedSkin / seedN > 0.6 ? 0 : 2.6;
  const cx = seed ? seed.x : w / 2, cy = seed ? seed.y : h / 2;
  const fr = Math.max(4, Math.min(w, h) * (seed ? 0.085 : 0.15));
  // automatic: sample an annulus around centre (a gear's centre hole must not
  // teach the model that skin/background is the piece)
  let fg = seed
    ? colorModel(rgba, w, h, (x, y) => (x - cx) ** 2 + (y - cy) ** 2 < fr * fr)
    : colorModel(rgba, w, h, (x, y) => { const d = Math.hypot(x - cx, y - cy); return d > fr * 0.55 && d < fr * 1.5; });
  const ring = Math.max(2, Math.min(w, h) * 0.05);
  let bg = colorModel(rgba, w, h, (x, y) => x < ring || y < ring || x >= w - ring || y >= h - ring);
  let mask = new Uint8Array(w * h);
  const score = new Float32Array(w * h);
  const maxD = Math.hypot(w, h) / 2;
  const classify = () => {
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x, i = p * 4;
      let s = modelLik(rgba, i, fg) - modelLik(rgba, i, bg);
      s += 1.1 * (1 - Math.hypot(x - cx, y - cy) / maxD); // centre/seed prior
      if (skin[p]) s -= skinPenalty; // the hand is never the piece
      score[p] = s; mask[p] = s > 0 ? 1 : 0;
    }
  };
  classify();
  // GrabCut-style re-estimation from current mask (eroded fg / outside bg)
  for (let round = 0; round < 3; round++) {
    const eroded = morph(mask, w, h, 'open');
    const fgCount = eroded.reduce((a, b) => a + b, 0);
    if (fgCount < 60) break;
    fg = colorModel(rgba, w, h, (x, y) => eroded[y * w + x] === 1);
    bg = colorModel(rgba, w, h, (x, y) => mask[y * w + x] === 0);
    classify();
  }
  // mean-field smoothing iterations (spatial coherence, edge-aware)
  for (let it = 0; it < 3; it++) {
    const next = new Uint8Array(mask);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const p = y * w + x, i = p * 4;
      let nb = 0, cnt = 0;
      const dirs = [p - 1, p + 1, p - w, p + w];
      for (const q of dirs) {
        const j = q * 4;
        const dc = Math.abs(rgba[i] - rgba[j]) + Math.abs(rgba[i + 1] - rgba[j + 1]) + Math.abs(rgba[i + 2] - rgba[j + 2]);
        const wgt = Math.exp(-dc / 60);
        nb += wgt * (mask[q] ? 1 : -1); cnt += wgt;
      }
      next[p] = (score[p] + 2.2 * nb / Math.max(cnt, 1e-6)) > 0 ? 1 : 0;
    }
    mask = next;
  }
  mask = morph(mask, w, h, 'open');
  mask = keepComponent(mask, w, h, Math.round(cx), Math.round(cy));
  mask = morph(mask, w, h, 'close');
  mask = keepComponent(mask, w, h, Math.round(cx), Math.round(cy));
  return mask;
}
function morph(mask, w, h, op) {
  const pass = (src, erode) => {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let v = erode ? 1 : 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        const s = (xx < 0 || yy < 0 || xx >= w || yy >= h) ? 0 : src[yy * w + xx];
        if (erode) v = Math.min(v, s); else v = Math.max(v, s);
      }
      out[y * w + x] = v;
    }
    return out;
  };
  return op === 'open' ? pass(pass(mask, true), false) : pass(pass(mask, false), true);
}
function keepComponent(mask, w, h, sx, sy) {
  const label = new Int32Array(w * h).fill(-1);
  const comps = [];
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || label[s] >= 0) continue;
    const id = comps.length, stack = [s]; label[s] = id; let size = 0, hasSeed = false;
    while (stack.length) {
      const p = stack.pop(); size++;
      const x = p % w, y = (p / w) | 0;
      if (Math.abs(x - sx) <= 2 && Math.abs(y - sy) <= 2) hasSeed = true;
      if (x > 0 && mask[p - 1] && label[p - 1] < 0) { label[p - 1] = id; stack.push(p - 1); }
      if (x < w - 1 && mask[p + 1] && label[p + 1] < 0) { label[p + 1] = id; stack.push(p + 1); }
      if (y > 0 && mask[p - w] && label[p - w] < 0) { label[p - w] = id; stack.push(p - w); }
      if (y < h - 1 && mask[p + w] && label[p + w] < 0) { label[p + w] = id; stack.push(p + w); }
    }
    comps.push({ id, size, hasSeed });
  }
  if (!comps.length) return mask;
  comps.sort((a, b) => (b.hasSeed - a.hasSeed) || (b.size - a.size));
  const keep = comps[0].id, out = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) out[p] = label[p] === keep ? 1 : 0;
  return out;
}

/* ---------- depth estimation ---------- */
function distanceTransform(mask, w, h) {
  const INF = 1e9, d = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) d[p] = mask[p] ? INF : 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x; if (!d[p]) continue;
    if (x > 0) d[p] = Math.min(d[p], d[p - 1] + 1);
    if (y > 0) d[p] = Math.min(d[p], d[p - w] + 1);
    if (x > 0 && y > 0) d[p] = Math.min(d[p], d[p - w - 1] + 1.414);
    if (x < w - 1 && y > 0) d[p] = Math.min(d[p], d[p - w + 1] + 1.414);
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const p = y * w + x; if (!d[p]) continue;
    if (x < w - 1) d[p] = Math.min(d[p], d[p + 1] + 1);
    if (y < h - 1) d[p] = Math.min(d[p], d[p + w] + 1);
    if (x < w - 1 && y < h - 1) d[p] = Math.min(d[p], d[p + w + 1] + 1.414);
    if (x > 0 && y < h - 1) d[p] = Math.min(d[p], d[p + w - 1] + 1.414);
  }
  return d;
}
function blur(src, w, h, r) {
  if (r < 1) return src;
  const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let dx = -r; dx <= r; dx++) { const xx = Math.min(w - 1, Math.max(0, x + dx)); s += src[y * w + xx]; n++; }
    tmp[y * w + x] = s / n;
  }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let dy = -r; dy <= r; dy++) { const yy = Math.min(h - 1, Math.max(0, y + dy)); s += tmp[yy * w + x]; n++; }
    out[y * w + x] = s / n;
  }
  return out;
}
/* depth profile 0..1 inside mask — v1.5.0 anti-melt:
   Ahmed's holder came out as a molten metal blob: specular highlights
   were lifted into depth bumps, shading swung depth too far, and
   100% smoothing erased the arms. Now depth is mostly local thickness
   (distance transform, plateau so narrow arms/pole stay solid),
   shading only nudges it, specular lift is gone, and the edge rolloff
   is gentle so walls and the clamp void stay crisp. */

/* ===== v2.5.0 understand first + target focus + flat thin metal =====
   Ahmed: «وافهم اولا ماذا تقوم بتجسيمه» + «قم بتحديد الهدف في الصوره
   والتركيز عليه وتحدير نقاطه». A metal fork came out as an inflated
   statue: the volumetric path forced depth >=40% of width and specular
   shading sculpted bumps. Now the piece is understood first (fork:
   tines/neck/ornate handle), the target is focused with boundary and
   seed points, and flat thin reflective objects keep a small true
   thickness with tines/gaps preserved. */
function principalAxis(mask,w,h){
  let n=0,sx=0,sy=0;for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(mask[y*w+x]){n++;sx+=x;sy+=y;}
  if(!n)return null;const cx=sx/n,cy=sy/n;let sxx=0,syy=0,sxy=0;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(mask[y*w+x]){const dx=x-cx,dy=y-cy;sxx+=dx*dx;syy+=dy*dy;sxy+=dx*dy;}
  sxx/=n;syy/=n;sxy/=n;const tr=sxx+syy,det=Math.sqrt(Math.max(0,(sxx-syy)*(sxx-syy)/4+sxy*sxy));
  const l1=tr/2+det,l2=Math.max(1e-6,tr/2-det);
  let ax=sxy,ay=l1-sxx;if(Math.hypot(ax,ay)<1e-6){ax=1;ay=0;}
  const al=Math.hypot(ax,ay);ax/=al;ay/=al;
  return {cx,cy,ax,ay,px:-ay,py:ax,aspect:Math.sqrt(l1/l2),n};
}
function flatThinInfo(rgba,mask,w,h){
  const bb=maskBBox(mask,w,h,0);if(!bb)return{flat:false};
  const pa=principalAxis(mask,w,h);if(!pa)return{flat:false};
  const dist=distanceTransform(mask,w,h);
  let n=0,ds=0,dmax=0,refl=0,lowSat=0,satSum=0,lumSum=0,lum2=0;
  for(let y=bb.y;y<bb.y+bb.h;y++)for(let x=bb.x;x<bb.x+bb.w;x++){const p=y*w+x;if(!mask[p])continue;n++;ds+=dist[p];dmax=Math.max(dmax,dist[p]);
    if(rgba){const i=p*4,r=rgba[i],g=rgba[i+1],b=rgba[i+2],mx=Math.max(r,g,b),mn=Math.min(r,g,b),lum=.299*r+.587*g+.114*b;
      satSum+=mx-mn;lumSum+=lum;lum2+=lum*lum;if(mx-mn<42)lowSat++;if(mx-mn<48&&(lum<78||lum>165))refl++;}}
  const fill=n/Math.max(1,bb.w*bb.h),meanDist=n?ds/n:0;
  const narrow=meanDist/Math.max(1,Math.min(bb.w,bb.h));
  const reflFrac=n?refl/n:0,lowSatFrac=n?lowSat/n:0,sat=n?satSum/n:0;
  const lumMean=n?lumSum/n:0,lumStd=n?Math.sqrt(Math.max(0,lum2/n-lumMean*lumMean)):0;
  let score=0;
  if(pa.aspect>=2.35)score+=2;else if(pa.aspect>=1.9)score+=1;
  if(fill<=0.62)score+=2;else if(fill<=0.74)score+=1;
  if(narrow<=0.17)score+=2;else if(narrow<=0.23)score+=1;
  if(reflFrac>=0.34||lowSatFrac>=0.62)score+=2;else if(lowSatFrac>=0.45)score+=1;
  if(sat<=58)score+=1;
  const flat=score>=6&&pa.aspect>=1.9&&fill<=0.76;
  return{flat,score,aspect:pa.aspect,fill,narrow,reflFrac,lowSatFrac,sat,lumStd,bbox:bb,axis:pa};
}
function flatDepthCapMM(widthMM){return Math.max(1.4,Math.min(4.5,widthMM*0.045));}
/* ===== v2.8.0 gear is a flat disc, never a balloon =====
   Ahmed's gear: teeth and centre bore visible, yet the body inflated
   like a balloon — a round gear fails the elongated flat-thin test
   (aspect>=1.9), so the volumetric path forced depth >=40% of width
   with a domed roll. A gear is understood on its own: roundish bbox,
   radial tooth periodicity around the centre, centre bore. It keeps
   a small CONSTANT disc thickness, sharp teeth, open bore. */
function gearDepthCapMM(widthMM){return Math.max(2.2,Math.min(12,widthMM*0.12));}
function gearInfo(mask,w,h){
  const bb=maskBBox(mask,w,h,0);if(!bb)return{gear:false};
  const bw=bb.w,bh=bb.h,ratio=bw/Math.max(1,bh);
  if(ratio<0.52||ratio>1.92||Math.min(bw,bh)<24)return{gear:false,ratio};
  const pa=principalAxis(mask,w,h);if(!pa||pa.aspect>1.98)return{gear:false,ratio,aspect:pa?pa.aspect:0};
  const cx=bb.x+bw/2,cy=bb.y+bh/2,rx=bw/2,ry=bh/2;
  // sample in ellipse-normalised space so a tilted gear (perspective
  // ellipse, as in Ahmed's photo/video) still reads its true teeth
  const N=720,radii=new Float32Array(N),firsts=[];let hit=0;
  for(let k=0;k<N;k++){const a=k/N*Math.PI*2,dx=Math.cos(a),dy=Math.sin(a);let last=0,first=-1;
    for(let t=0.02;t<=1.25;t+=0.004){const x=Math.round(cx+dx*rx*t),y=Math.round(cy+dy*ry*t);
      if(x<0||y<0||x>=w||y>=h)break;if(mask[y*w+x]){last=t;if(first<0)first=t;}}
    radii[k]=last;if(last>0.55)hit++;if(first>0.03)firsts.push(first);}
  if(hit<N*0.82)return{gear:false,ratio,hitFrac:hit/N};
  const sorted=Array.from(radii).sort((a,b)=>a-b);
  const mean=radii.reduce((a,b)=>a+b,0)/N;
  const p05=sorted[Math.floor(N*0.05)],p95=sorted[Math.floor(N*0.95)];
  const amp=(p95-p05)/Math.max(0.01,mean);
  const sm=new Float32Array(N);
  for(let k=0;k<N;k++){let s2=0;for(let d=-4;d<=4;d++)s2+=radii[(k+d+N)%N];sm[k]=s2/9;}
  let teeth=0;for(let k=0;k<N;k++)if(sm[k]<=mean&&sm[(k+1)%N]>mean)teeth++;
  firsts.sort((a,b)=>a-b);
  const boreT=firsts.length> N*0.5?firsts[Math.floor(firsts.length/2)]:0; // normalised bore radius
  let boreEmpty=0,boreTot=0;const boreR=Math.min(bw,bh)*0.10;
  for(let y=Math.floor(cy-boreR);y<=cy+boreR;y++)for(let x=Math.floor(cx-boreR);x<=cx+boreR;x++){
    if(Math.hypot(x-cx,y-cy)<=boreR&&x>=0&&y>=0&&x<w&&y<h){boreTot++;if(!mask[y*w+x])boreEmpty++;}}
  const boreFrac=boreTot?boreEmpty/boreTot:0;
  let area=0;for(let q=0;q<w*h;q++)area+=mask[q]?1:0;
  const fill=area/Math.max(1,Math.PI*rx*ry);
  const gear=teeth>=6&&teeth<=48&&amp>=0.05&&fill>0.5&&fill<1.12;
  // raised central hub ring around the bore (Ahmed's reference gear)
  const hubOuterT=Math.max(0.30,Math.min(0.46,boreT*1.95));
  return{gear,teeth,amp,boreFrac,boreT,hubOuterT,fill,ratio,aspect:pa.aspect,meanR:mean,cx,cy,rx,ry,bbox:bb};
}
function plateCapMM(widthMM,understanding){
  if(understanding&&understanding.kind==='gear')return gearDepthCapMM(widthMM);
  return flatDepthCapMM(widthMM);
}
function isPlateUnderstanding(u){return !!(u&&((u.flat&&u.flat.flat)||u.kind==='gear'));}
function targetFocus(mask,w,h){
  const bb=maskBBox(mask,w,h,0.04),pa=principalAxis(mask,w,h);
  if(!bb||!pa)return null;
  const dist=distanceTransform(mask,w,h);
  let mnA=1e18,mxA=-1e18,mnP=1e18,mxP=-1e18;const boundary=[];
  for(let y=1;y<h-1;y++)for(let x=1;x<w-1;x++){const p=y*w+x;if(!mask[p])continue;
    const a=(x-pa.cx)*pa.ax+(y-pa.cy)*pa.ay,q=(x-pa.cx)*pa.px+(y-pa.cy)*pa.py;
    mnA=Math.min(mnA,a);mxA=Math.max(mxA,a);mnP=Math.min(mnP,q);mxP=Math.max(mxP,q);
    if(!mask[p-1]||!mask[p+1]||!mask[p-w]||!mask[p+w])boundary.push({x,y});}
  // seed points: deepest pixel in each of 6 slices along main axis
  const seeds=[];
  for(let b=0;b<6;b++){let best=null,bd=-1;
    for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;if(!mask[p])continue;
      const a=((x-pa.cx)*pa.ax+(y-pa.cy)*pa.ay-mnA)/Math.max(1,mxA-mnA);
      if(a>=b/6&&a<(b+1)/6&&dist[p]>bd){bd=dist[p];best={x:x/w,y:y/h};}}
    if(best)seeds.push(best);}
  // boundary keypoints by farthest-point sampling (tips/corners kept)
  const keys=[];let pool=boundary.filter((_,i)=>i%Math.max(1,Math.floor(boundary.length/900))===0);
  if(pool.length){keys.push(pool[0]);
    while(keys.length<14&&pool.length){let best=null,bd=-1;
      for(const q of pool){let md=1e18;for(const k of keys)md=Math.min(md,Math.hypot(q.x-k.x,q.y-k.y));
        if(md>bd){bd=md;best=q;}}
      if(!best||bd<4)break;keys.push(best);}}
  return{bbox:bb,center:{x:pa.cx/w,y:pa.cy/h},axis:{x:pa.ax,y:pa.ay,aspect:pa.aspect},
    lengthPx:mxA-mnA,widthPx:mxP-mnP,seeds,
    boundaryPoints:keys.map(q=>({x:q.x/w,y:q.y/h})),
    extremes:{aMin:mnA,aMax:mxA,pMin:mnP,pMax:mxP}};
}
function countEndRuns(mask,w,h,pa,atStart){
  // count separated prongs near one end along principal axis
  let mnA=1e18,mxA=-1e18;const pts=[];
  for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(mask[y*w+x]){
    const a=(x-pa.cx)*pa.ax+(y-pa.cy)*pa.ay,q=(x-pa.cx)*pa.px+(y-pa.cy)*pa.py;
    pts.push([a,q]);mnA=Math.min(mnA,a);mxA=Math.max(mxA,a);}
  const span=Math.max(1,mxA-mnA);let best=0;
  for(const f of[0.04,0.08,0.12,0.17,0.22]){
    const target=atStart?mnA+span*f:mxA-span*f,band=span*0.018;
    const qs=pts.filter(([a])=>Math.abs(a-target)<=band).map(([,q])=>q).sort((a,b)=>a-b);
    if(!qs.length)continue;let runs=1;
    for(let i=1;i<qs.length;i++)if(qs[i]-qs[i-1]>Math.max(3,span*0.012))runs++;
    best=Math.max(best,runs);}
  return best;
}
function understandObject(rgba,mask,w,h){
  const pol=polarityInfo(mask,rgba,w,h,null);
  if(pol.suspect)return{kind:'inverted-background',tines:0,confidence:0.9,
    labelAr:'خلفية لا قطعة — القطعة الحقيقية خارج التحديد أسفله',
    parts:[],rules:['أعد الفصل على الجسم نفسه'],flat:{flat:false},focus:null,holeFrac:0,polarity:pol};
  const info=flatThinInfo(rgba,mask,w,h),focus=targetFocus(mask,w,h);
  if(!focus)return{kind:'unknown',labelAr:'قطعة غير مصنفة',parts:[],rules:[],confidence:0,flat:info,focus:null};
  const pa=info.axis||principalAxis(mask,w,h);
  const runsA=countEndRuns(mask,w,h,pa,true),runsB=countEndRuns(mask,w,h,pa,false);
  const tines=Math.max(runsA,runsB);
  // centre hole (gear bore / clamp void)
  const bb=focus.bbox;let hole=0,seen=new Uint8Array(w*h),stack=[];
  for(let x=bb.x;x<bb.x+bb.w;x++){stack.push(bb.y*w+x,(bb.y+bb.h-1)*w+x);}
  for(let y=bb.y;y<bb.y+bb.h;y++){stack.push(y*w+bb.x,y*w+bb.x+bb.w-1);}
  while(stack.length){const p=stack.pop();if(p<0||p>=w*h||seen[p]||mask[p])continue;seen[p]=1;
    const x=p%w,y=(p/w)|0;if(x>0)stack.push(p-1);if(x<w-1)stack.push(p+1);if(y>0)stack.push(p-w);if(y<h-1)stack.push(p+w);}
  for(let y=bb.y;y<bb.y+bb.h;y++)for(let x=bb.x;x<bb.x+bb.w;x++){const p=y*w+x;if(!mask[p]&&!seen[p])hole++;}
  const holeFrac=hole/Math.max(1,bb.w*bb.h);
  if(info.flat&&tines>=3&&tines<=6)return{kind:'fork',tines,confidence:0.9,
    labelAr:'شوكة معدنية مسطحة — '+tines+' أسنان، رقبة، مقبض مزخرف',
    parts:['الأسنان والفراغات بينها','الرقبة','المقبض المزخرف'],
    rules:['سماكة رقيقة حقيقية بلا انتفاخ','الأسنان وفراغاتها محفوظة','المقبض مستقيم','اللمعان لا يرفع قمماً'],
    flat:info,focus,holeFrac};
  const gi=gearInfo(mask,w,h);
  if(gi.gear)return{kind:'gear',tines:gi.teeth,teeth:gi.teeth,confidence:0.9,
    labelAr:'ترس مسطح — '+gi.teeth+' سناً، صرّة مركزية بارزة وثقب مفتوح، قرص بسماكة ثابتة',
    parts:['الأسنان الحادة','القرص المسطح','الصرّة المركزية البارزة','الثقب المركزي المفتوح'],
    rules:['قرص مسطح بسماكة ثابتة صغيرة بلا قبة ولا انتفاخ','الصرّة المركزية بارزة حول الثقب','الأسنان حادة محفوظة','الثقب المركزي يبقى مفتوحاً'],
    flat:Object.assign({},info,{flat:true,gear:true}),gear:gi,focus,holeFrac};
  if(info.flat)return{kind:'flat-utensil',tines,confidence:0.78,
    labelAr:'أداة معدنية مسطحة رقيقة عاكسة',parts:['الرأس','الرقبة','المقبض'],
    rules:['سماكة رقيقة حقيقية بلا انتفاخ','الحواف والفراغات محفوظة','اللمعان لا يرفع قمماً'],
    flat:info,focus,holeFrac};
  if(pa.aspect<1.45&&holeFrac>0.015)return{kind:'gear-or-ring',tines,confidence:0.72,
    labelAr:'ترس أو حلقة بثقب/فراغ مركزي',parts:['الأسنان أو الحافة','الثقب المركزي'],
    rules:['الثقب المركزي يبقى مفتوحاً','الأسنان محفوظة'],flat:info,focus,holeFrac};
  if(pa.aspect>=2.2)return{kind:'elongated-tool',tines,confidence:0.66,
    labelAr:'أداة طويلة — رأس وجسم ومقبض',parts:['الرأس','الجسم','المقبض'],
    rules:['المحور مستقيم','لا دمج للأجزاء'],flat:info,focus,holeFrac};
  return{kind:'piece',tines,confidence:0.55,labelAr:'قطعة ذات حجم وفراغات',
    parts:['الجسم','الفراغات الداخلية'],rules:['الفراغات تبقى مفتوحة','الظهر والجوانب مكتملة'],
    flat:info,focus,holeFrac};
}
function meshQualityGate(stats,understanding){
  const reasons=[];
  if(understanding&&understanding.kind==='gear'){
    const cap=gearDepthCapMM(Math.max(stats.sizeMM[0],stats.sizeMM[1]));
    if(stats.sizeMM[2]>Math.max(cap*1.45,Math.max(stats.sizeMM[0],stats.sizeMM[1])*0.20))reasons.push('gear-inflated');
    if(stats.sizeMM[2]/Math.max(1,Math.min(stats.sizeMM[0],stats.sizeMM[1]))>0.24)reasons.push('gear-too-thick');
  }
  if(understanding&&understanding.kind!=='gear'&&understanding.flat&&understanding.flat.flat){
    const cap=flatDepthCapMM(Math.max(stats.sizeMM[0],stats.sizeMM[1]));
    if(stats.sizeMM[2]>Math.max(5,cap*1.6))reasons.push('flat-inflated');
    if(stats.sizeMM[2]/Math.max(1,Math.min(stats.sizeMM[0],stats.sizeMM[1]))>0.20)reasons.push('flat-too-thick');
  }
  if(!stats.watertight)reasons.push('open-edges');
  return{ok:!reasons.length,reasons};
}

function estimateDepth(rgba, mask, w, h, detail) {
  const dist = distanceTransform(mask, w, h);
  let minX=w,minY=h,maxX=-1,maxY=-1;
  const lum = new Float32Array(w*h); const vals=[];
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;if(!mask[p])continue;
    if(x<minX)minX=x;if(x>maxX)maxX=x;if(y<minY)minY=y;if(y>maxY)maxY=y;
    const i=p*4,l=0.299*rgba[i]+0.587*rgba[i+1]+0.114*rgba[i+2];lum[p]=l;vals.push(l);}
  if(maxX<0)return new Float32Array(w*h);
  vals.sort((a,b)=>a-b);
  const pct=q=>vals[Math.min(vals.length-1,Math.max(0,Math.floor(q*vals.length)))];
  const lo=pct(0.05),hi=Math.max(pct(0.97),lo+1);
  const lumB=blur(lum,w,h,2);
  const bw=maxX-minX+1,bh=maxY-minY+1,diag=Math.hypot(bw,bh);
  const ref=Math.max(5,diag*0.028); // dist where a part reaches full thickness
  const flatInfo=flatThinInfo(rgba,mask,w,h);
  const gi2=gearInfo(mask,w,h);const plate=flatInfo.flat||gi2.gear; // v2.8.0 gear disc + raised hub
  const shadeAmp=plate?0.012:0.05+0.10*Math.min(1,Math.max(0,detail||0)); // v2.5.0 reflective flat: shine never sculpts
  let depth=new Float32Array(w*h);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;if(!mask[p])continue;
    let thick=plate?0.90:0.52+0.48*(1-Math.exp(-dist[p]/ref)); // flat plate: near-constant
    if(gi2.gear){ // reference gear: flat disc, raised central hub ring, open bore
      const t=Math.hypot((x-gi2.cx)/gi2.rx,(y-gi2.cy)/gi2.ry);
      const hub=1-Math.min(1,Math.max(0,(t-gi2.hubOuterT)/0.055));
      thick=0.74+0.26*(hub*hub*(3-2*hub));
    }
    const shade=Math.min(1,Math.max(0,(lumB[p]-lo)/(hi-lo)));
    const roll=plate?0.94+0.06*Math.min(1,dist[p]/2):0.74+0.26*Math.min(1,dist[p]/3);
    const d=thick*(1-shadeAmp+2*shadeAmp*shade)*roll;
    depth[p]=Math.min(1,Math.max(0.34,d));
  }
  // very gentle blur inside mask only so voids/edges stay crisp
  const bl=blur(depth,w,h,1),bm=blur(Float32Array.from(mask),w,h,1);
  for(let p=0;p<w*h;p++)depth[p]=mask[p]?Math.min(1,bl[p]/Math.max(bm[p],0.25)*0.3+depth[p]*0.7):0;
  return depth;
}

/* v1.4.0 true shell mesh: top surface only where the mask is, bottom
   surface under the same cells, side walls on every boundary edge —
   including inner hole/opening boundaries, so a clamp's inner void stays
   OPEN and the two arms never merge into a slab. Watertight.
   opts: widthMM, depthMM, baseMM (bottom thickness), grid, smooth,
   rgba (optional, for vertex colours — black lifted, red pads kept). */
function liftColor(r,g,b){
  // lift near-black so detail survives display/export, keep hue; boost reds
  const mx=Math.max(r,g,b);
  let R=r/255,G=g/255,B=b/255;
  const lift=0.07*(1-mx/255); // v1.5.0: black stays black, no molten grey
  R+=lift;G+=lift;B+=lift*1.05;
  if(r>70&&r>g*1.7&&r>b*1.7){R=Math.min(1,R*1.25+0.08);G*=0.75;B*=0.75;}
  else if(r>b*1.25&&mx<190){const gr=(R+G+B)/3;R=R*0.45+gr*0.55;G=G*0.6+gr*0.4;B=B*0.7+gr*0.3;} // kill warm floor cast on dark parts
  return [Math.min(1,R),Math.min(1,G),Math.min(1,B)];
}
function buildMesh(mask, depth, w, h, opts) {
  opts = Object.assign({ widthMM: 60, depthMM: 11, baseMM: 2, grid: 150, smooth: 0.35, rgba: null }, opts || {});
  // v1.5.0 anti-melt caps: depth proportional to width, smoothing capped
  const understanding=opts.understanding||(opts.rgba?understandObject(opts.rgba,mask,w,h):null);
  const isFlat=isPlateUnderstanding(understanding); // v2.8.0 fork AND gear disc
  opts.depthMM=Math.min(opts.depthMM,Math.max(3,opts.widthMM*(opts.volumetric?0.55:0.20)));
  if(isFlat)opts.depthMM=Math.min(opts.depthMM,plateCapMM(opts.widthMM,understanding)); // fork/gear never inflate
  opts.smooth=Math.min(understanding&&understanding.kind==='gear'?0.10:(isFlat?0.18:0.45),Math.max(0,opts.smooth)); // gear teeth stay sharp
  let minX=w,minY=h,maxX=-1,maxY=-1;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(mask[y*w+x]){
    if(x<minX)minX=x;if(x>maxX)maxX=x;if(y<minY)minY=y;if(y>maxY)maxY=y;}
  if(maxX<0)throw new Error('empty mask');
  const pieceW=maxX-minX+1;
  const bw=maxX-minX+1,bh=maxY-minY+1;
  const step=Math.max(1,Math.ceil(Math.max(bw,bh)/opts.grid));
  const nx=Math.ceil(bw/step),ny=Math.ceil(bh/step);
  const mmPerPx=opts.widthMM/pieceW,cellMM=step*mmPerPx;
  const active=new Uint8Array(nx*ny),heights=new Float32Array(nx*ny),backHeights=new Float32Array(nx*ny),cellDepth=new Float32Array(nx*ny);
  const cellCol=new Float32Array(nx*ny*3);
  for(let gy=0;gy<ny;gy++)for(let gx=0;gx<nx;gx++){
    let cov=0,n=0,ds=0,cr=0,cg=0,cb=0;
    for(let dy=0;dy<step;dy++)for(let dx=0;dx<step;dx++){
      const x=minX+gx*step+dx,y=minY+gy*step+dy;
      if(x>maxX||y>maxY)continue;n++;
      const p=y*w+x;if(!mask[p])continue;cov++;ds+=depth[p];
      if(opts.rgba){const i=p*4;cr+=opts.rgba[i];cg+=opts.rgba[i+1];cb+=opts.rgba[i+2];}
    }
    const c=gy*nx+gx;
    active[c]=(n&&cov/n>=(isFlat?0.28:0.36))?1:0; // flat tines survive, gaps stay gaps
    heights[c]=cov?ds/cov:0;
    if(opts.volumetric){ // per-cell true thickness + sculpted back height
      let bs=0,dm=0;
      for(let dy=0;dy<step;dy++)for(let dx=0;dx<step;dx++){
        const x=minX+gx*step+dx,y=minY+gy*step+dy;
        if(x>maxX||y>maxY)continue; const pp=y*w+x; if(!mask[pp])continue;
        bs+=opts.backDepth?opts.backDepth[pp]:depth[pp];
        dm+=opts.depthMap?opts.depthMap[pp]:opts.depthMM;
      }
      backHeights[c]=cov?bs/cov:heights[c];
      cellDepth[c]=cov?dm/cov:opts.depthMM;
    }
    const col=opts.rgba&&cov?liftColor(cr/cov,cg/cov,cb/cov):[0.16,0.42,0.92];
    cellCol[c*3]=col[0];cellCol[c*3+1]=col[1];cellCol[c*3+2]=col[2];
  }
  // v1.5.0: fill diagonal pinch points (checkerboard 2x2) so the shell
  // is truly watertight; fills at most a corner cell, void stays open.
  for(let it=0;it<(isFlat?0:4);it++){let changed=false; // no pinch-fill across fork gaps
    for(let gy=0;gy<ny-1;gy++)for(let gx=0;gx<nx-1;gx++){
      const a=gy*nx+gx,b=a+1,c2=a+nx,d2=c2+1;
      if(active[a]&&active[d2]&&!active[b]&&!active[c2]){active[b]=1;heights[b]=(heights[a]+heights[d2])/2;changed=true;}
      else if(active[b]&&active[c2]&&!active[a]&&!active[d2]){active[a]=1;heights[a]=(heights[b]+heights[c2])/2;changed=true;}
    }
    if(!changed)break;
  }
  // edge-preserving smoothing: capped passes, neighbours across a sharp
  // height step barely count, so arms/void edges are never melted away.
  const passes=Math.round(opts.smooth*4);
  for(let it=0;it<passes;it++){
    const src=Float32Array.from(heights);
    for(let gy=0;gy<ny;gy++)for(let gx=0;gx<nx;gx++){
      const c=gy*nx+gx;if(!active[c])continue;
      let s=src[c]*3,n=3;
      for(const[dx,dy]of[[1,0],[-1,0],[0,1],[0,-1]]){
        const xx=gx+dx,yy=gy+dy;
        if(xx>=0&&yy>=0&&xx<nx&&yy<ny&&active[yy*nx+xx]){
          const dh=src[yy*nx+xx]-src[c],wgt=Math.exp(-(dh/0.13)*(dh/0.13));
          s+=src[yy*nx+xx]*wgt;n+=wgt;
        }
      }
      heights[c]=s/n;
    }
  }
  // vertices: top grid (nx+1)x(ny+1), bottom grid; only used ones emitted
  const pos=[],col=[],idx=[];
  const topId=new Int32Array((nx+1)*(ny+1)).fill(-1);
  const botId=new Int32Array((nx+1)*(ny+1)).fill(-1);
  function vertex(gx,gy,top,cell){
    const map=top?topId:botId,k=gy*(nx+1)+gx;
    if(map[k]>=0)return map[k];
    // height/color: average of adjacent active cells
    let hs=0,hn=0,cr=0,cg=0,cb=0,bs2=0,dm2=0;
    for(const[dx,dy]of[[-1,-1],[0,-1],[-1,0],[0,0]]){
      const cx=gx+dx,cy=gy+dy;
      if(cx<0||cy<0||cx>=nx||cy>=ny)continue;
      const c=cy*nx+cx;if(!active[c])continue;
      hs+=heights[c];bs2+=backHeights[c];dm2+=cellDepth[c];hn++;cr+=cellCol[c*3];cg+=cellCol[c*3+1];cb+=cellCol[c*3+2];
    }
    if(!hn){const c=cell;hs=heights[c];hn=1;cr=cellCol[c*3];cg=cellCol[c*3+1];cb=cellCol[c*3+2];}
    let hMax=0;for(const[dx,dy]of[[-1,-1],[0,-1],[-1,0],[0,0]]){
      const cx=gx+dx,cy=gy+dy;
      if(cx>=0&&cy>=0&&cx<nx&&cy<ny&&active[cy*nx+cx])hMax=Math.max(hMax,heights[cy*nx+cx]);}
    const hgt=hn?0.55*hMax+0.45*(hs/hn):hs;
    let z;
    if(opts.volumetric){
      // complete body: front dome + sculpted back dome, real thickness
      const dep=hn?dm2/hn:opts.depthMM;
      const bh=hn?bs2/hn:hgt;
      z=top?hgt*dep/2:-Math.max(0.18,bh)*dep/2;
    }else{
      const topZ=opts.baseMM+hgt*opts.depthMM;
      z=top?topZ:opts.baseMM*0.35+hgt*opts.depthMM*0.16;
    }
    pos.push(gx*cellMM,(ny-gy)*cellMM,z);
    if(!top&&opts.volumetric&&opts.backColorAt){
      const bc=opts.backColorAt(minX+gx*step,minY+gy*step);
      if(bc){col.push(bc[0],bc[1],bc[2]);map[k]=pos.length/3-1;return map[k];}
    }
    const f=top?1:(opts.volumetric?0.82:0.55);
    col.push(cr/hn*f,cg/hn*f,cb/hn*f);
    map[k]=pos.length/3-1;return map[k];
  }
  const isActive=(gx,gy)=>gx>=0&&gy>=0&&gx<nx&&gy<ny&&!!active[gy*nx+gx];
  for(let gy=0;gy<ny;gy++)for(let gx=0;gx<nx;gx++){
    if(!active[gy*nx+gx])continue;
    const cell=gy*nx+gx;
    const t00=vertex(gx,gy,1,cell),t10=vertex(gx+1,gy,1,cell),
          t01=vertex(gx,gy+1,1,cell),t11=vertex(gx+1,gy+1,1,cell);
    const b00=vertex(gx,gy,0,cell),b10=vertex(gx+1,gy,0,cell),
          b01=vertex(gx,gy+1,0,cell),b11=vertex(gx+1,gy+1,0,cell);
    idx.push(t00,t01,t10, t10,t01,t11);       // top
    idx.push(b00,b10,b01, b10,b11,b01);       // bottom (reversed)
    // side walls on boundary edges (outer + inner void boundaries)
    const walls=[
      [!isActive(gx,gy-1),t00,t10,b00,b10],
      [!isActive(gx,gy+1),t11,t01,b11,b01],
      [!isActive(gx-1,gy),t01,t00,b01,b00],
      [!isActive(gx+1,gy),t10,t11,b10,b11],
    ];
    for(const[open,ta,tb,ba,bb]of walls)if(open)idx.push(ta,tb,bb, ta,bb,ba);
  }
  const positions=new Float32Array(pos),indices=new Uint32Array(idx);
  const colors=new Float32Array(col);
  const stats=meshStats(positions,indices);
  let voidCells=0;for(let c=0;c<nx*ny;c++)if(!active[c])voidCells++;
  stats.voidRatio=voidCells/(nx*ny);
  stats.flatThin=isFlat;stats.understanding=understanding?{kind:understanding.kind,labelAr:understanding.labelAr,parts:understanding.parts,rules:understanding.rules,tines:understanding.tines,teeth:understanding.teeth||null,confidence:understanding.confidence}:null;
  stats.qualityGate=meshQualityGate(stats,understanding);
  return { positions, indices, colors, stats };
}
function meshStats(positions, indices) {
  let min = [1e18, 1e18, 1e18], max = [-1e18, -1e18, -1e18], vol = 0;
  for (let i = 0; i < positions.length; i += 3)
    for (let c = 0; c < 3; c++) { min[c] = Math.min(min[c], positions[i + c]); max[c] = Math.max(max[c], positions[i + c]); }
  const edges = new Map();
  const addEdge = (a, b) => { const k = a < b ? a + '_' + b : b + '_' + a; edges.set(k, (edges.get(k) || 0) + 1); };
  for (let t = 0; t < indices.length; t += 3) {
    const [a, b, c] = [indices[t], indices[t + 1], indices[t + 2]];
    addEdge(a, b); addEdge(b, c); addEdge(c, a);
    const ax = positions[a * 3], ay = positions[a * 3 + 1], az = positions[a * 3 + 2];
    const bx = positions[b * 3], by = positions[b * 3 + 1], bz = positions[b * 3 + 2];
    const cx = positions[c * 3], cy = positions[c * 3 + 1], cz = positions[c * 3 + 2];
    vol += (ax * (by * cz - bz * cy) - ay * (bx * cz - bz * cx) + az * (bx * cy - by * cx)) / 6;
  }
  let open = 0; edges.forEach(v => { if (v !== 2) open++; });
  return {
    triangles: indices.length / 3, vertices: positions.length / 3,
    sizeMM: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
    volumeMM3: Math.abs(vol), watertight: open === 0, openEdges: open
  };
}
function faceNormal(p, a, b, c) {
  const ux = p[b * 3] - p[a * 3], uy = p[b * 3 + 1] - p[a * 3 + 1], uz = p[b * 3 + 2] - p[a * 3 + 2];
  const vx = p[c * 3] - p[a * 3], vy = p[c * 3 + 1] - p[a * 3 + 1], vz = p[c * 3 + 2] - p[a * 3 + 2];
  let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
  const l = Math.hypot(nx, ny, nz) || 1;
  return [nx / l, ny / l, nz / l];
}

/* ---------- exporters (return Uint8Array) ---------- */
function exportSTL(mesh) {
  const { positions: p, indices: idx } = mesh, tris = idx.length / 3;
  const buf = new ArrayBuffer(84 + tris * 50), dv = new DataView(buf);
  const head = 'SpCam3d - Ahmed Sabra 2027';
  for (let i = 0; i < head.length; i++) dv.setUint8(i, head.charCodeAt(i));
  dv.setUint32(80, tris, true);
  let o = 84;
  for (let t = 0; t < idx.length; t += 3) {
    const [a, b, c] = [idx[t], idx[t + 1], idx[t + 2]];
    const n = faceNormal(p, a, b, c);
    for (const v of n) { dv.setFloat32(o, v, true); o += 4; }
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) { dv.setFloat32(o, p[v * 3 + k], true); o += 4; }
    dv.setUint16(o, 0, true); o += 2;
  }
  return new Uint8Array(buf);
}
function exportOBJ(mesh) {
  const { positions: p, indices: idx, colors: c } = mesh;
  let s = '# SpCam3d - Ahmed Sabra 2027\n';
  for (let i = 0; i < p.length; i += 3) s += `v ${p[i].toFixed(4)} ${p[i + 1].toFixed(4)} ${p[i + 2].toFixed(4)}` +
    (c ? ` ${c[i].toFixed(3)} ${c[i + 1].toFixed(3)} ${c[i + 2].toFixed(3)}` : '') + '\n';
  for (let t = 0; t < idx.length; t += 3) s += `f ${idx[t] + 1} ${idx[t + 1] + 1} ${idx[t + 2] + 1}\n`;
  return new TextEncoder().encode(s);
}
function exportPLY(mesh) {
  const { positions: p, indices: idx, colors: c } = mesh;
  const head = `ply\nformat binary_little_endian 1.0\ncomment SpCam3d - Ahmed Sabra 2027\nelement vertex ${p.length / 3}\nproperty float x\nproperty float y\nproperty float z\n` +
    (c ? `property uchar red\nproperty uchar green\nproperty uchar blue\n` : '') +
    `element face ${idx.length / 3}\nproperty list uchar int vertex_indices\nend_header\n`;
  const hb = new TextEncoder().encode(head);
  const vbytes = c ? 15 : 12;
  const buf = new ArrayBuffer(hb.length + (p.length / 3) * vbytes + (idx.length / 3) * 13);
  const u8 = new Uint8Array(buf); u8.set(hb, 0);
  const dv = new DataView(buf); let o = hb.length;
  for (let i = 0; i < p.length; i += 3) {
    for (let k = 0; k < 3; k++) { dv.setFloat32(o, p[i + k], true); o += 4; }
    if (c) for (let k = 0; k < 3; k++) { dv.setUint8(o, Math.round(Math.min(1, c[i + k]) * 255)); o += 1; }
  }
  for (let t = 0; t < idx.length; t += 3) {
    dv.setUint8(o, 3); o += 1;
    for (let k = 0; k < 3; k++) { dv.setInt32(o, idx[t + k], true); o += 4; }
  }
  return u8;
}
function exportGLB(mesh) {
  const { positions: p, indices: idx } = mesh;
  const normals = new Float32Array(p.length);
  for (let t = 0; t < idx.length; t += 3) {
    const [a, b, c] = [idx[t], idx[t + 1], idx[t + 2]];
    const n = faceNormal(p, a, b, c);
    for (const v of [a, b, c]) for (let k = 0; k < 3; k++) normals[v * 3 + k] += n[k];
  }
  for (let i = 0; i < normals.length; i += 3) {
    const l = Math.hypot(normals[i], normals[i + 1], normals[i + 2]) || 1;
    normals[i] /= l; normals[i + 1] /= l; normals[i + 2] /= l;
  }
  let min = [1e18, 1e18, 1e18], max = [-1e18, -1e18, -1e18];
  for (let i = 0; i < p.length; i += 3) for (let c = 0; c < 3; c++) {
    min[c] = Math.min(min[c], p[i + c]); max[c] = Math.max(max[c], p[i + c]);
  }
  const cols = mesh.colors || null;
  const binLen = p.byteLength + normals.byteLength + (cols ? cols.byteLength : 0) + idx.byteLength;
  const pad = (4 - binLen % 4) % 4;
  const gltf = {
    asset: { version: '2.0', generator: 'SpCam3d - Ahmed Sabra 2027' },
    scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0, name: 'SpCam3d' }],
    meshes: [{ primitives: [{ attributes: cols ? { POSITION: 0, NORMAL: 1, COLOR_0: 3 } : { POSITION: 0, NORMAL: 1 }, indices: 2, material: 0 }] }],
    materials: [{ pbrMetallicRoughness: { baseColorFactor: cols ? [1, 1, 1, 1] : [0.15, 0.45, 0.95, 1], metallicFactor: 0.1, roughnessFactor: 0.6 } }],
    buffers: [{ byteLength: binLen + pad }],
    bufferViews: [
      { buffer: 0, byteOffset: 0, byteLength: p.byteLength },
      { buffer: 0, byteOffset: p.byteLength, byteLength: normals.byteLength },
      { buffer: 0, byteOffset: p.byteLength + normals.byteLength + (cols ? cols.byteLength : 0), byteLength: idx.byteLength },
      ...(cols ? [{ buffer: 0, byteOffset: p.byteLength + normals.byteLength, byteLength: cols.byteLength }] : [])
    ],
    accessors: [
      { bufferView: 0, componentType: 5126, count: p.length / 3, type: 'VEC3', min, max },
      { bufferView: 1, componentType: 5126, count: p.length / 3, type: 'VEC3' },
      { bufferView: 2, componentType: 5125, count: idx.length, type: 'SCALAR' },
      ...(cols ? [{ bufferView: 3, componentType: 5126, count: p.length / 3, type: 'VEC3' }] : [])
    ]
  };
  let json = JSON.stringify(gltf);
  while (json.length % 4) json += ' ';
  const jb = new TextEncoder().encode(json);
  const total = 12 + 8 + jb.length + 8 + binLen + pad;
  const buf = new ArrayBuffer(total), dv = new DataView(buf), u8 = new Uint8Array(buf);
  dv.setUint32(0, 0x46546C67, true); dv.setUint32(4, 2, true); dv.setUint32(8, total, true);
  dv.setUint32(12, jb.length, true); dv.setUint32(16, 0x4E4F534A, true); u8.set(jb, 20);
  const bo = 20 + jb.length;
  dv.setUint32(bo, binLen + pad, true); dv.setUint32(bo + 4, 0x004E4942, true);
  u8.set(new Uint8Array(p.buffer, p.byteOffset, p.byteLength), bo + 8);
  u8.set(new Uint8Array(normals.buffer), bo + 8 + p.byteLength);
  if (cols) u8.set(new Uint8Array(cols.buffer, cols.byteOffset, cols.byteLength), bo + 8 + p.byteLength + normals.byteLength);
  u8.set(new Uint8Array(idx.buffer, idx.byteOffset, idx.byteLength), bo + 8 + p.byteLength + normals.byteLength + (cols ? cols.byteLength : 0));
  return u8;
}
/* minimal ZIP (store) writer for 3MF */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
function crc32(u8) {
  let c = -1;
  for (let i = 0; i < u8.length; i++) c = (c >>> 8) ^ CRC_TABLE[(c ^ u8[i]) & 0xFF];
  return (c ^ -1) >>> 0;
}
function zipStore(files) {
  const enc = new TextEncoder(); const chunks = [], central = []; let offset = 0;
  for (const f of files) {
    const name = enc.encode(f.name), crc = crc32(f.data);
    const lh = new DataView(new ArrayBuffer(30));
    lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true);
    lh.setUint32(14, crc, true); lh.setUint32(18, f.data.length, true); lh.setUint32(22, f.data.length, true);
    lh.setUint16(26, name.length, true);
    chunks.push(new Uint8Array(lh.buffer), name, f.data);
    const ch = new DataView(new ArrayBuffer(46));
    ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true);
    ch.setUint32(16, crc, true); ch.setUint32(20, f.data.length, true); ch.setUint32(24, f.data.length, true);
    ch.setUint16(28, name.length, true); ch.setUint32(42, offset, true);
    central.push(new Uint8Array(ch.buffer), name);
    offset += 30 + name.length + f.data.length;
  }
  let cdSize = 0; central.forEach(c => cdSize += c.length);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true);
  end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
  end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
  const all = [...chunks, ...central, new Uint8Array(end.buffer)];
  const total = all.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total); let o = 0;
  for (const c of all) { out.set(c, o); o += c.length; }
  return out;
}
function export3MF(mesh) {
  const { positions: p, indices: idx } = mesh;
  let verts = '', tris = '';
  for (let i = 0; i < p.length; i += 3)
    verts += `<vertex x="${p[i].toFixed(4)}" y="${p[i + 1].toFixed(4)}" z="${p[i + 2].toFixed(4)}"/>`;
  for (let t = 0; t < idx.length; t += 3)
    tris += `<triangle v1="${idx[t]}" v2="${idx[t + 1]}" v3="${idx[t + 2]}"/>`;
  const model = `<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="ar" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><metadata name="Title">SpCam3d</metadata><metadata name="Designer">Ahmed Sabra 2027</metadata><resources><object id="1" type="model"><mesh><vertices>${verts}</vertices><triangles>${tris}</triangles></mesh></object></resources><build><item objectid="1"/></build></model>`;
  const types = `<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>`;
  const rels = `<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>`;
  const enc = new TextEncoder();
  return zipStore([
    { name: '[Content_Types].xml', data: enc.encode(types) },
    { name: '_rels/.rels', data: enc.encode(rels) },
    { name: '3D/3dmodel.model', data: enc.encode(model) }
  ]);
}
const EXPORTERS = { stl: exportSTL, obj: exportOBJ, ply: exportPLY, glb: exportGLB, '3mf': export3MF };


/* ---------- skin/hand exclusion + SAM prompt/mask logic (v1.0.1) ----------
   A salient-object model (U2Net) returns hand+piece together; subtracting
   skin leaves the piece, whose components give positive prompt points for
   SlimSAM, while skin areas give negative points. SlimSAM then returns the
   piece silhouette (transparent parts included). */
function skinMask(rgba, w, h) {
  const out = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) {
    const i = p * 4, r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    const y = 0.299 * r + 0.587 * g + 0.114 * b;
    const cr = (r - y) * 0.713 + 128, cb = (b - y) * 0.564 + 128;
    const s1 = cr > 133 && cr < 173 && cb > 77 && cb < 127;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    const sat = mx === 0 ? 0 : d / mx * 255;
    let hue = 0;
    if (d > 0) {
      if (mx === r) hue = (60 * ((g - b) / d)) % 360;
      else if (mx === g) hue = 60 * ((b - r) / d) + 120;
      else hue = 60 * ((r - g) / d) + 240;
      if (hue < 0) hue += 360;
    }
    const s2 = (hue < 50 || hue > 340) && sat > 30 && sat < 180 && mx > 60;
    out[p] = s1 && s2 ? 1 : 0;
  }
  return out;
}
function dilate(mask, w, h, n) {
  let m = mask;
  for (let i = 0; i < n; i++) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let v = 0;
      for (let dy = -1; dy <= 1 && !v; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx >= 0 && yy >= 0 && xx < w && yy < h && m[yy * w + xx]) { v = 1; break; }
      }
      out[y * w + x] = v;
    }
    m = out;
  }
  return m;
}
function erode(mask, w, h, n) {
  let m = mask;
  for (let i = 0; i < n; i++) {
    const out = new Uint8Array(w * h);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let v = 1;
      for (let dy = -1; dy <= 1 && v; dy++) for (let dx = -1; dx <= 1; dx++) {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || yy < 0 || xx >= w || yy >= h || !m[yy * w + xx]) { v = 0; break; }
      }
      out[y * w + x] = v;
    }
    m = out;
  }
  return m;
}
function morphIter(mask, w, h, op, n) {
  // true opening/closing with depth n (repeating open() would not deepen)
  return op === 'open' ? dilate(erode(mask, w, h, n), w, h, n)
                       : erode(dilate(mask, w, h, n), w, h, n);
}
function components(mask, w, h) {
  const label = new Int32Array(w * h).fill(-1), comps = [];
  for (let s = 0; s < w * h; s++) {
    if (!mask[s] || label[s] >= 0) continue;
    const id = comps.length, stack = [s]; label[s] = id;
    let size = 0, sx = 0, sy = 0;
    let minX = w, minY = h, maxX = -1, maxY = -1, borderN = 0, topN = 0;
    while (stack.length) {
      const p = stack.pop(), x = p % w, y = (p / w) | 0;
      size++; sx += x; sy += y;
      if (x < minX) minX = x; if (x > maxX) maxX = x;
      if (y < minY) minY = y; if (y > maxY) maxY = y;
      if (x === 0 || y === 0 || x === w - 1 || y === h - 1) borderN++;
      if (y <= 2) topN++;
      if (x > 0 && mask[p - 1] && label[p - 1] < 0) { label[p - 1] = id; stack.push(p - 1); }
      if (x < w - 1 && mask[p + 1] && label[p + 1] < 0) { label[p + 1] = id; stack.push(p + 1); }
      if (y > 0 && mask[p - w] && label[p - w] < 0) { label[p - w] = id; stack.push(p - w); }
      if (y < h - 1 && mask[p + w] && label[p + w] < 0) { label[p + w] = id; stack.push(p + w); }
    }
    comps.push({ id, size, cx: sx / size, cy: sy / size, minX, minY, maxX, maxY, borderN, topN });
  }
  return { label, comps };
}
function fillHoles(mask, w, h) {
  const seen = new Uint8Array(w * h), stack = [];
  for (let x = 0; x < w; x++) { stack.push(x, (h - 1) * w + x); }
  for (let y = 0; y < h; y++) { stack.push(y * w, y * w + w - 1); }
  while (stack.length) {
    const p = stack.pop();
    if (seen[p] || mask[p]) continue;
    seen[p] = 1;
    const x = p % w, y = (p / w) | 0;
    if (x > 0) stack.push(p - 1);
    if (x < w - 1) stack.push(p + 1);
    if (y > 0) stack.push(p - w);
    if (y < h - 1) stack.push(p + w);
  }
  const out = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) out[p] = mask[p] || !seen[p] ? 1 : 0;
  return out;
}
/* v2.4.0: fill only pinholes (<=0.6% of frame / <=2% of piece).
   A gear's centre bore and clamp voids are REAL holes and stay open
   through segmentation, smoothing and meshing. */
function fillSmallHoles(mask, w, h) {
  const inv = new Uint8Array(w * h);
  let area = 0;
  for (let p = 0; p < w * h; p++) { inv[p] = mask[p] ? 0 : 1; if (mask[p]) area++; }
  const { label, comps } = components(inv, w, h);
  const limit = Math.min(0.006 * w * h, Math.max(24, 0.02 * Math.max(area, 1)));
  const out = Uint8Array.from(mask);
  for (const c of comps) {
    const border = c.minX === 0 || c.minY === 0 || c.maxX === w - 1 || c.maxY === h - 1;
    if (!border && c.size <= limit)
      for (let p = 0; p < w * h; p++) if (label[p] === c.id) out[p] = 1;
  }
  return out;
}
/* salient: Float32Array/Uint8Array probability 0..1 (or 0..255).
   Returns {points:[{x,y} 0..1], negatives:[...], candidate:Uint8Array, skin} */
function candidatePoints(rgba, salient, w, h) {
  const skin = strictSkinMask(rgba, w, h);
  const scale = salient instanceof Uint8Array ? 1 / 255 : 1;
  let cand = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) cand[p] = salient[p] * scale > 0.5 && !skin[p] ? 1 : 0;
  cand = morphIter(cand, w, h, 'open', Math.max(1, Math.round(Math.min(w, h) / 220)));
  const { label, comps } = components(cand, w, h);
  const usable = comps.filter(c => c.size > 0.002 * w * h)
    .map(c => ({ ...c, rank: c.size * (1.2 - Math.hypot(c.cx / w - 0.5, c.cy / h - 0.5)) }))
    .sort((a, b) => b.rank - a.rank);
  const keep = usable.filter((c, i) => i === 0 || c.size > 0.15 * usable[0].size).slice(0, 3);
  const candidate = new Uint8Array(w * h);
  const keepIds = new Set(keep.map(c => c.id));
  for (let p = 0; p < w * h; p++) candidate[p] = keepIds.has(label[p]) ? 1 : 0;
  const points = keep.map(c => {
    // pixel of the component nearest its centroid
    let best = null, bd = 1e18;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      if (label[y * w + x] !== c.id) continue;
      const d = (x - c.cx) ** 2 + (y - c.cy) ** 2;
      if (d < bd) { bd = d; best = { x: x / w, y: y / h }; }
    }
    return best;
  }).filter(Boolean);
  if (!points.length) points.push({ x: 0.5, y: 0.5 });
  const negatives = [];
  const skinPts = [];
  for (let y = 0; y < h; y += 3) for (let x = 0; x < w; x += 3) {
    const p = y * w + x;
    if (salient[p] * scale > 0.6 && skin[p]) skinPts.push({ x: x / w, y: y / h });
  }
  for (let n = 0; n < 3 && skinPts.length; n++) {
    let best = null, bs = -1e18;
    for (const q of skinPts) {
      const dmin = Math.min(...points.concat(negatives).map(pt => Math.hypot(q.x - pt.x, q.y - pt.y)));
      const score = dmin - 0.2 * Math.hypot(q.x - 0.5, q.y - 0.5);
      if (score > bs) { bs = score; best = q; }
    }
    if (best && bs > 0.1) negatives.push(best); else break;
  }
  return { points, negatives, candidate, skin };
}
function postProcess(mask, w, h, seed) {
  const it = Math.max(1, Math.round(Math.min(w, h) / 220));
  let m = morphIter(mask, w, h, 'open', it);
  const { label, comps } = components(m, w, h);
  if (comps.length) {
    const largest = comps.reduce((a, b) => b.size > a.size ? b : a);
    let keep = largest;
    if (seed) {
      const sid = label[Math.min(h - 1, Math.floor(seed.y * h)) * w + Math.min(w - 1, Math.floor(seed.x * w))];
      const sc = comps.find(c => c.id === sid);
      if (sc && sc.size > 0.3 * largest.size) keep = sc;
    }
    m = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) m[p] = label[p] === keep.id ? 1 : 0;
    const grown = dilate(m, w, h, it);
    const near = dilate(mask, w, h, 1);
    for (let p = 0; p < w * h; p++) m[p] = grown[p] && near[p] ? 1 : 0;
  }
  m = morphIter(m, w, h, 'close', Math.max(1, Math.round(Math.min(w, h) / 300)));
  m = fillSmallHoles(m, w, h); // v2.4.0 gear centre hole stays open
  const fin = components(m, w, h);
  if (fin.comps.length > 1) {
    const largest = fin.comps.reduce((a, b) => b.size > a.size ? b : a);
    const out = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) out[p] = fin.label[p] === largest.id ? 1 : 0;
    m = out;
  }
  return m;
}
/* Choose among SAM's 3 masks: predicted IoU, penalise skin content and
   oversized coverage (hand+piece), reward containing the prompt points. */
function chooseMask(masks, scores, rgba, w, h, points) {
  const skin = strictSkinMask(rgba, w, h);
  let best = null;
  masks.forEach((mask, k) => {
    let area = 0, skinArea = 0;
    for (let p = 0; p < w * h; p++) if (mask[p]) { area++; if (skin[p]) skinArea++; }
    if (!area) return;
    const cov = area / (w * h), skinFrac = skinArea / area;
    const contains = points.reduce((s, pt) =>
      s + (mask[Math.min(h - 1, Math.floor(pt.y * h)) * w + Math.min(w - 1, Math.floor(pt.x * w))] ? 1 : 0), 0) / points.length;
    let score = (scores[k] || 0) - 2 * skinFrac - 0.8 * cov + 0.3 * contains - (polarityInfo(mask, rgba, w, h, points).suspect ? 2.5 : 0); // v2.6.0
    if (cov > 0.45 || cov < 0.015) score -= 0.5;
    if (!best || score > best.score) best = { score, index: k, mask, cov, skinFrac };
  });
  return best;
}
/* Fallback when SAM is unavailable: salient minus skin, closed and filled. */
function refineSalient(rgba, salient, w, h) {
  const { candidate, points } = candidatePoints(rgba, salient, w, h);
  let m = morphIter(candidate, w, h, 'close', Math.max(2, Math.round(Math.min(w, h) / 90)));
  m = fillSmallHoles(m, w, h); // v2.4.0 never fill a real centre hole
  return postProcess(m, w, h, points[0]);
}

/* ---------- v1.1.0: real hand mask, multi-part prompts, quality gate ----------
   Hand Landmarker landmarks -> precise hand mask (capsules + palm polygon),
   excluded from the piece. Multiple positive points (auto peaks + user taps)
   are merged; a quality gate refuses a tiny/distorted mask instead of
   claiming success. Holes containing skin/hand are NEVER filled (a finger
   through a clamp loop stays a hole). */
const HAND_CONNECTIONS = [[0,1],[1,2],[2,3],[3,4],[0,5],[5,6],[6,7],[7,8],
  [5,9],[9,10],[10,11],[11,12],[9,13],[13,14],[14,15],[15,16],
  [13,17],[17,18],[18,19],[19,20],[0,17]];
function pointInPolygon(x, y, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i][0], yi = poly[i][1], xj = poly[j][0], yj = poly[j][1];
    if (((yi > y) !== (yj > y)) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
/* hands: array of 21 landmarks {x,y} in 0..1. Returns Uint8Array hand mask. */
function handMaskFromLandmarks(hands, w, h) {
  const out = new Uint8Array(w * h);
  if (!hands || !hands.length) return out;
  for (const lm of hands) {
    if (!lm || lm.length < 21) continue;
    const P = lm.map(p => [p.x * w, p.y * h]);
    const palmW = Math.hypot(P[5][0] - P[17][0], P[5][1] - P[17][1]) || Math.min(w, h) * 0.2;
    const palm = [0, 1, 2, 5, 9, 13, 17].map(i => P[i]);
    let minX = w, minY = h, maxX = 0, maxY = 0;
    for (const [x, y] of P) { minX = Math.min(minX, x); maxX = Math.max(maxX, x); minY = Math.min(minY, y); maxY = Math.max(maxY, y); }
    const pad = palmW * 0.35;
    minX = Math.max(0, Math.floor(minX - pad)); maxX = Math.min(w - 1, Math.ceil(maxX + pad));
    minY = Math.max(0, Math.floor(minY - pad)); maxY = Math.min(h - 1, Math.ceil(maxY + pad));
    const fingerR = palmW * 0.16, palmR = palmW * 0.30;
    for (let y = minY; y <= maxY; y++) for (let x = minX; x <= maxX; x++) {
      let inside = pointInPolygon(x, y, palm);
      if (!inside) {
        for (const [a, b] of HAND_CONNECTIONS) {
          const ax = P[a][0], ay = P[a][1], bx = P[b][0], by = P[b][1];
          const dx = bx - ax, dy = by - ay, len2 = dx * dx + dy * dy || 1;
          let t = ((x - ax) * dx + (y - ay) * dy) / len2; t = Math.max(0, Math.min(1, t));
          const d = Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
          const r = (a === 0 || b === 0 || a === 5 || a === 9 || a === 13 || a === 17) && t < 0.4 ? palmR : fingerR;
          if (d < r) { inside = true; break; }
        }
      }
      if (inside) out[y * w + x] = 1;
    }
  }
  return out;
}
function mergeMasks(masks, w, h) {
  const out = new Uint8Array(w * h);
  for (const m of masks) if (m) for (let p = 0; p < w * h; p++) if (m[p]) out[p] = 1;
  return out;
}
function maskStats(mask, w, h) {
  let area = 0, minX = w, minY = h, maxX = -1, maxY = -1, border = 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
    area++; if (x < minX) minX = x; if (x > maxX) maxX = x;
    if (y < minY) minY = y; if (y > maxY) maxY = y;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1) border++;
  }
  const { comps } = components(mask, w, h);
  const largest = comps.length ? Math.max(...comps.map(c => c.size)) : 0;
  const bbox = maxX >= 0 ? (maxX - minX + 1) * (maxY - minY + 1) : 0;
  return { area, cov: area / (w * h), bbox: maxX >= 0 ? [minX, minY, maxX, maxY] : null,
    solidity: bbox ? area / bbox : 0, comps: comps.length,
    largestFrac: area ? largest / area : 0, borderFrac: area ? border / area : 0 };
}

/* ---------- v1.2.1: detached background blocks never survive ----------
   Ahmed's mask included the ceiling/background at the top as a large
   separate block while the piece itself was incomplete. A component that
   contains no positive point and is not connected to the piece is
   background, however large it is (the old island drop kept anything
   >2% of the mask). Small interior fragments close to a pointed piece
   component are kept (a part split by a finger), but a border-touching
   or far-away no-point block is always dropped. */
function compHasPoint(label, c, w, h, points) {
  const r = 2; // exact-ish: a point just below a ceiling block must not claim it (Ahmed v1.2.1)
  for (const pt of points || []) {
    const px = Math.min(w - 1, Math.floor(pt.x * w)), py = Math.min(h - 1, Math.floor(pt.y * h));
    // a point on the piece just under a wide ceiling block sits on the
    // block's bottom fringe — it does not claim the block
    if (c.minY < 0.10 * h && (c.maxX - c.minX) > 0.45 * w &&
        c.size > 0.04 * w * h && py > c.minY + 0.70 * (c.maxY - c.minY)) continue;
    for (let y = Math.max(0, py - r); y <= Math.min(h - 1, py + r); y++)
      for (let x = Math.max(0, px - r); x <= Math.min(w - 1, px + r); x++)
        if (label[y * w + x] === c.id) return true;
  }
  return false;
}
function detachedInfo(mask, w, h, points) {
  const { label, comps } = components(mask, w, h);
  const total = comps.reduce((s2, c) => s2 + c.size, 0);
  const pointed = comps.filter(c => compHasPoint(label, c, w, h, points));
  const largest = comps.length ? comps.reduce((a, b) => b.size > a.size ? b : a) : null;
  const pointedArea = pointed.reduce((s2, c) => s2 + c.size, 0);
  // v2.6.0: a stray auto point in background must not anchor a fragment
  // and drop the real object component
  const anchor = pointed.length && pointedArea >= 0.25 * (largest ? largest.size : 0) ? pointed
    : largest ? [largest] : [];
  const anchorArea = anchor.reduce((s2, c) => s2 + c.size, 0);
  const keep = new Set(), dropped = [];
  for (const c of comps) {
    if (anchor.includes(c)) { keep.add(c.id); continue; }
    const nearAnchor = anchor.some(a =>
      Math.hypot(c.cx - a.cx, c.cy - a.cy) < 0.20 * Math.hypot(w, h));
    const borderBlock = c.borderN > 0.01 * c.size || c.topN > 0 ||
      c.minY < 0.04 * h || c.minX < 0.02 * w || c.maxX > 0.98 * w || c.maxY > 0.96 * h ||
      (c.minY < 0.10 * h && (c.maxX - c.minX) > 0.45 * w); // ceiling block inset from top
    // keep only a small interior fragment hugging the pointed piece
    if (!borderBlock && nearAnchor && c.size < 0.35 * Math.max(anchorArea, 1) &&
        c.size < 0.04 * w * h) keep.add(c.id);
    else dropped.push(c);
  }
  return { label, comps, keep, dropped, total };
}
function dropDetachedComponents(mask, w, h, points) {
  if (!mask || !points || !points.length) {
    // no points: still drop a border block separate from the largest comp
    if (!mask) return mask;
  }
  const info = detachedInfo(mask, w, h, points || []);
  if (!info.dropped.length || !info.keep.size) return mask;
  const out = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) out[p] = info.keep.has(info.label[p]) ? 1 : 0;
  return out;
}
/* Negative prompt points on detached background blocks (their deepest
   pixel) plus low-salient border/ceiling samples far from the piece, so
   the automatic retry tells SAM explicitly: not the ceiling/background. */
function backgroundNegatives(mask, w, h, points, salient) {
  const negs = [];
  const far = q => (points || []).every(pt => Math.hypot(q.x - pt.x, q.y - pt.y) > 0.10) &&
    negs.every(pt => Math.hypot(q.x - pt.x, q.y - pt.y) > 0.08);
  if (mask) {
    const info = detachedInfo(mask, w, h, points || []);
    const dist = distanceTransform(mask, w, h);
    for (const c of info.dropped.sort((a, b) => b.size - a.size).slice(0, 3)) {
      if (c.size < 0.004 * w * h) continue;
      let best = null, bd = -1;
      for (let y = c.minY; y <= c.maxY; y++) for (let x = c.minX; x <= c.maxX; x++) {
        const p = y * w + x;
        if (info.label[p] === c.id && dist[p] > bd) { bd = dist[p]; best = { x: x / w, y: y / h }; }
      }
      if (best && far(best)) negs.push(best);
    }
  }
  // ceiling / border background: low-salient samples along the top strip
  // and corners, far from every positive point
  const scale = salient instanceof Uint8Array ? 1 / 255 : 1;
  const spots = [{x:.5,y:.03},{x:.15,y:.03},{x:.85,y:.03},{x:.03,y:.5},{x:.97,y:.5},
    {x:.03,y:.97},{x:.97,y:.97},{x:.5,y:.97}];
  for (const q of spots) {
    if (!far(q)) continue;
    if (salient && salient[Math.floor(q.y * h) * w + Math.floor(q.x * w)] * scale > 0.45) continue;
    negs.push(q);
    if (negs.length >= 6) break;
  }
  return negs.slice(0, 6);
}

/* ---------- v1.8.0: connected background swallow never survives ----------
   Ahmed's v1.7.1 holder mask swallowed a large white wall/background
   area CONNECTED to the piece, so detached-component dropping could
   not remove it. Background-like pixels inside the mask (bright +
   low saturation, or matching the border colour) forming a large
   border/top-touching region with no positive point are background,
   not piece — strip them, and the quality gate refuses such masks. */
function backgroundSwallowInfo(mask, rgba, w, h, points) {
  const area = mask ? mask.reduce((s2, v) => s2 + v, 0) : 0;
  if (!area) return { frac: 0, drop: new Set(), label: null };
  // border colour sample (median-ish mean of border pixels)
  let br = 0, bg2 = 0, bb = 0, bn = 0;
  for (let x = 0; x < w; x += 2) for (const y of [0, h - 1]) {
    const i = (y * w + x) * 4; br += rgba[i]; bg2 += rgba[i + 1]; bb += rgba[i + 2]; bn++;
  }
  for (let y = 0; y < h; y += 2) for (const x of [0, w - 1]) {
    const i = (y * w + x) * 4; br += rgba[i]; bg2 += rgba[i + 1]; bb += rgba[i + 2]; bn++;
  }
  br /= bn; bg2 /= bn; bb /= bn;
  const bgLike = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) {
    if (!mask[p]) continue;
    const i = p * 4, r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    const sat = mx === 0 ? 0 : (mx - mn) / mx;
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const borderDist = Math.hypot(r - br, g - bg2, b - bb);
    if ((lum > 175 && sat < 0.20) || borderDist < 42) bgLike[p] = 1;
  }
  // protect a disk around every positive point (piece highlights)
  const scale = Math.min(w, h);
  for (const pt of points || []) {
    const px = pt.x * w, py = pt.y * h, rr = Math.max(8, scale * 0.05);
    for (let y = Math.max(0, Math.floor(py - rr)); y <= Math.min(h - 1, py + rr); y++)
      for (let x = Math.max(0, Math.floor(px - rr)); x <= Math.min(w - 1, px + rr); x++)
        if (Math.hypot(x - px, y - py) < rr) bgLike[y * w + x] = 0;
  }
  const { label, comps } = components(bgLike, w, h);
  const drop = new Set(); let dropN = 0;
  for (const c of comps) {
    const touchesEdge = c.minX <= 1 || c.minY <= 1 || c.maxX >= w - 2 || c.maxY >= h - 2 ||
      c.minY < 0.06 * h;
    if (touchesEdge && c.size > 0.02 * area && c.size > 0.008 * w * h) {
      drop.add(c.id); dropN += c.size;
    }
  }
  return { frac: dropN / area, drop, label };
}
function stripBackgroundSwallow(mask, rgba, w, h, points) {
  const info = backgroundSwallowInfo(mask, rgba, w, h, points);
  if (!info.drop.size) return mask;
  const out = Uint8Array.from(mask);
  for (let p = 0; p < w * h; p++) if (info.drop.has(info.label[p])) out[p] = 0;
  return out;
}



/* ---------- v2.7.0: backgrounds are ignored entirely ----------
   Ahmed v2.6.0: mask held the fork AND a large background block above
   it (honest warning, still wrong). A background component connected
   to the image edge must never stay in the mask, however large, and
   separation retries automatically until only the piece remains.
   Broad smooth edge-connected background is removed by its wide core
   (distance transform), stopping at narrow necks so fork tines and
   fine detail survive; then any residual triggers extraction of the
   real object from the background model. No ✅ while background > 0. */
function backgroundCandidate(mask,rgba,w,h,points){
  const bg=borderColourModel(rgba,w,h);
  const cand=new Uint8Array(w*h),bgDist=new Float32Array(w*h),grad=new Float32Array(w*h);
  const lumAt=p=>{const i=p*4;return .299*rgba[i]+.587*rgba[i+1]+.114*rgba[i+2];};
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;if(!mask[p])continue;
    const i=p*4,r=rgba[i],g=rgba[i+1],b=rgba[i+2];
    const mx=Math.max(r,g,b),mn=Math.min(r,g,b),sat=mx?(mx-mn)/mx:0,lum=lumAt(p);
    const d=Math.hypot(r-bg.r,g-bg.g,b-bg.b);bgDist[p]=d;
    let gr=0;if(x+1<w)gr=Math.max(gr,Math.abs(lum-lumAt(p+1)));
    if(y+1<h)gr=Math.max(gr,Math.abs(lum-lumAt(p+w)));
    if(x>0)gr=Math.max(gr,Math.abs(lum-lumAt(p-1)));
    if(y>0)gr=Math.max(gr,Math.abs(lum-lumAt(p-w)));
    grad[p]=gr;
    if(lum<62||sat>0.40)continue; // dark metal / saturated piece colour
    if(gr>46)continue; // fine detail edge (tine edge, handle engraving)
    if(d<56||(lum>166&&sat<0.24&&d<92)||(lum>196&&sat<0.16))cand[p]=1;
  }
  const rr=Math.max(5,Math.min(w,h)*0.035);
  for(const pt of points||[]){const px=pt.x*w,py=pt.y*h;
    for(let y=Math.max(0,Math.floor(py-rr));y<=Math.min(h-1,py+rr);y++)
      for(let x=Math.max(0,Math.floor(px-rr));x<=Math.min(w-1,px+rr);x++)
        if(Math.hypot(x-px,y-py)<rr)cand[y*w+x]=0;}
  return{cand,bgDist,grad,bg};
}
function backgroundResidualInfo(mask,rgba,w,h,points){
  if(!mask||!rgba)return{frac:0,px:0};
  const area=mask.reduce((a,v)=>a+v,0);if(!area)return{frac:0,px:0};
  const{cand}=backgroundCandidate(mask,rgba,w,h,points);
  const{label,comps}=components(cand,w,h);let px=0;
  for(const c of comps){
    const touches=c.minX<=1||c.minY<=1||c.maxX>=w-2||c.maxY>=h-2;
    if(touches&&c.size>Math.max(24,0.004*w*h))px+=c.size;
  }
  const swallow=backgroundSwallowInfo(mask,rgba,w,h,points).frac;
  return{frac:Math.max(px/area,swallow),px,swallowFrac:swallow};
}
function purgeBackground(mask,rgba,w,h,points){
  if(!mask||!rgba)return mask;
  let m=Uint8Array.from(mask);
  for(let iter=0;iter<5;iter++){
    const{cand,bgDist,grad}=backgroundCandidate(m,rgba,w,h,points);
    const{label,comps}=components(cand,w,h);
    const dist=distanceTransform(cand,w,h);
    const wideT=Math.max(5,Math.min(w,h)*0.022);
    const drop=new Uint8Array(w*h);let dropped=0;
    for(const c of comps){
      const touches=c.minX<=1||c.minY<=1||c.maxX>=w-2||c.maxY>=h-2;
      if(!touches||c.size<=Math.max(24,0.004*w*h))continue;
      let maxD=0;for(let y=c.minY;y<=c.maxY;y++)for(let x=c.minX;x<=c.maxX;x++){
        const p=y*w+x;if(label[p]===c.id&&dist[p]>maxD)maxD=dist[p];}
      if(maxD<wideT)continue; // narrow structure (tine) — detail, keep
      for(let y=c.minY;y<=c.maxY;y++)for(let x=c.minX;x<=c.maxX;x++){
        const p=y*w+x;if(label[p]!==c.id)continue;
        // remove the broad body and its smooth fringe; stop at narrow
        // necks / detail so tines connected to the background survive
        if(dist[p]>=2||(bgDist[p]<44&&grad[p]<22)){drop[p]=1;dropped++;}
      }
    }
    if(!dropped)break;
    for(let p=0;p<w*h;p++)if(drop[p])m[p]=0;
    m=dropDetachedComponents(m,w,h,points);
  }
  // still background left: re-separate — extract the real object from
  // the background model and keep it if it plainly beats the mask
  const res=backgroundResidualInfo(m,rgba,w,h,points);
  if(res.frac>0.01){
    const cand=extractObjectFromBackground(rgba,w,h);
    if(cand){
      const candRes=backgroundResidualInfo(cand,rgba,w,h,points);
      const cov=cand.reduce((a,v)=>a+v,0)/(w*h);
      const dil=dilate(cand,w,h,Math.max(2,Math.round(Math.min(w,h)/70)));
      const contains=(points||[]).length?(points||[]).reduce((s2,pt)=>
        s2+(dil[Math.min(h-1,Math.floor(pt.y*h))*w+Math.min(w-1,Math.floor(pt.x*w))]?1:0),0)/points.length:1;
      if(cov>0.012&&cov<0.45&&contains>=0.5&&candRes.frac<res.frac)m=cand;
    }
  }
  return m;
}

/* ---------- v2.3.0: table plane around a slim vertical transparent piece ----------
   Ahmed's lighter video: the mask swallowed the tabletop and a yellow
   object as wide horizontal wings around a slim red transparent lighter,
   connected at the base, so detached/white-background rules could not
   remove them. A slim vertical core (narrow rows around the pointed axis,
   tall bbox) with much wider rows is suspect: far-from-axis table-like
   pixels (grey/brown low-saturation tabletop, yellow objects) in those
   wide rows are table plane, not piece. Dark metal/black arms and
   saturated red/orange piece colours are always protected, so the black
   phone holder keeps its wide clamp arms. The transparent body between
   the saturated head and base is completed inside the core width. */
function hueSat(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  const sat = mx === 0 ? 0 : d / mx;
  let hue = 0;
  if (d > 0) {
    if (mx === r) hue = 60 * (((g - b) / d) % 6);
    else if (mx === g) hue = 60 * ((b - r) / d + 2);
    else hue = 60 * ((r - g) / d + 4);
    if (hue < 0) hue += 360;
  }
  return { hue, sat, lum: 0.299 * r + 0.587 * g + 0.114 * b };
}
function pieceColourProtected(r, g, b) {
  const { hue, sat, lum } = hueSat(r, g, b);
  if (lum < 52) return true; // black/dark metal arms, nut, pole (holder)
  if (sat > 0.36 && (hue < 30 || hue > 332)) return true; // red/orange piece
  return false;
}
function tablePlaneInfo(mask, rgba, w, h, points) {
  const empty = { frac: 0, slim: false, coreW: 0, axis: 0, maxW: 0, wingArea: 0, drop: null };
  if (!mask || !rgba) return empty;
  let area = 0, minY = h, maxY = -1;
  const colOcc = new Int32Array(w);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (mask[y * w + x]) {
    area++; colOcc[x]++; if (y < minY) minY = y; if (y > maxY) maxY = y;
  }
  if (!area || maxY < 0) return empty;
  let axis;
  if (points && points.length) axis = points.reduce((s2, pt) => s2 + pt.x * w, 0) / points.length;
  else { axis = 0; for (let x = 1; x < w; x++) if (colOcc[x] > colOcc[axis]) axis = x; }
  // refine axis to the saturated piece column centre: a tap point can sit
  // off-centre on the transparent body (Ahmed's point 1)
  {
    let sx = 0, sn = 0;
    for (let y = minY; y <= maxY; y++) for (let x = 0; x < w; x++) {
      if (!mask[y * w + x] || Math.abs(x - axis) > w * 0.16) continue;
      const i = (y * w + x) * 4;
      const { hue, sat, lum } = hueSat(rgba[i], rgba[i + 1], rgba[i + 2]);
      if (sat > 0.36 && (hue < 30 || hue > 332) && lum >= 52) { sx += x; sn++; }
    }
    if (sn > 0.004 * w * h) axis = 0.80 * axis + 0.20 * (sx / sn);
  }
  const ax = Math.max(0, Math.min(w - 1, Math.round(axis)));
  // width of the mask segment containing (or nearest to) the axis, per row
  const widths = [], rowWide = new Int16Array(h);
  let maxW = 0;
  for (let y = minY; y <= maxY; y++) {
    let x0 = ax, x1 = ax;
    if (!mask[y * w + ax]) { // nearest mask pixel to axis within a small gap
      let found = -1;
      for (let d = 1; d <= Math.max(4, w * 0.03) && found < 0; d++) {
        if (ax - d >= 0 && mask[y * w + ax - d]) found = ax - d;
        else if (ax + d < w && mask[y * w + ax + d]) found = ax + d;
      }
      if (found < 0) continue;
      x0 = x1 = found;
    }
    while (x0 > 0 && mask[y * w + x0 - 1]) x0--;
    while (x1 < w - 1 && mask[y * w + x1 + 1]) x1++;
    const wd = x1 - x0 + 1;
    widths.push(wd); if (wd > maxW) maxW = wd;
    rowWide[y] = wd; // temporarily store width
  }
  if (widths.length < 12) return empty;
  const sorted = [...widths].sort((a, b) => a - b);
  const bboxH = maxY - minY + 1;
  // core width from the head rows above the table wings too: wings can
  // span most of the height (Ahmed's lighter), inflating row percentiles
  const headWidths = [];
  for (let y = minY; y <= minY + 0.22 * bboxH; y++) if (rowWide[y]) headWidths.push(rowWide[y]);
  headWidths.sort((a, b) => a - b);
  const headW = headWidths.length ? headWidths[Math.floor(headWidths.length / 2)] : sorted[0];
  // saturated head/base width is the truest core width of a transparent
  // coloured piece, whatever the wings do to row widths
  const satWidths = [];
  for (let y = minY; y <= maxY; y++) {
    let lo = -1, hi = -1;
    for (let x = 0; x < w; x++) {
      if (!mask[y * w + x] || Math.abs(x - axis) > w * 0.16) continue;
      const i = (y * w + x) * 4;
      const { hue, sat, lum } = hueSat(rgba[i], rgba[i + 1], rgba[i + 2]);
      if (sat > 0.36 && (hue < 30 || hue > 332) && lum >= 52) {
        if (lo < 0) lo = x;
        hi = x;
      }
    }
    if (lo >= 0 && hi - lo + 1 >= 4) satWidths.push(hi - lo + 1);
  }
  satWidths.sort((a, b) => a - b);
  const satW = satWidths.length >= 8 ? satWidths[Math.floor(satWidths.length * 0.75)] * 1.55 : Infinity;
  const coreW = Math.max(4, Math.min(sorted[Math.floor(sorted.length * 0.30)], headW, satW));
  let wideRows = 0;
  for (let y = minY; y <= maxY; y++) {
    const wd = rowWide[y];
    rowWide[y] = wd > 2.4 * coreW ? 1 : 0;
    if (rowWide[y]) wideRows++;
  }
  const narrowRows = widths.filter(wd => wd <= 1.5 * coreW).length;
  // saturated red/orange column near the axis spanning head-to-base is
  // strong evidence of a slim transparent piece (the lighter), even when
  // table wings span most rows
  let satTop = -1, satBot = -1;
  for (let y = minY; y <= maxY; y++) for (let x = 0; x < w; x++) {
    if (!mask[y * w + x] || Math.abs(x - axis) > Math.max(coreW, w * 0.10)) continue;
    const i = (y * w + x) * 4;
    const { hue, sat, lum } = hueSat(rgba[i], rgba[i + 1], rgba[i + 2]);
    if (sat > 0.36 && (hue < 30 || hue > 332) && lum >= 52) {
      if (satTop < 0) satTop = y;
      satBot = y;
    }
  }
  const satSpan = satTop >= 0 ? (satBot - satTop + 1) / bboxH : 0;
  // a round gear also has narrow top/bottom rows, but most of its rows are
  // wide; a slim lighter is narrow in most rows with table wings in a few,
  // or carries the saturated head-to-base column above
  const slim = bboxH > 2.1 * coreW && maxW > 2.6 * coreW &&
    wideRows > 0.12 * widths.length &&
    ((wideRows < 0.48 * widths.length && narrowRows > 0.48 * widths.length) ||
     (satSpan > 0.45 && wideRows < 0.78 * widths.length));
  if (!slim) return { ...empty, coreW, axis, maxW, satSpan, wideRows, narrowRows, rows: widths.length, bboxH, minY, maxY };
  const drop = new Uint8Array(w * h);
  let wingArea = 0;
  const coreHalf = coreW * 0.72, clipHalf = coreW * 0.98;
  for (let y = minY; y <= maxY; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    if (!mask[p]) continue;
    const dist = Math.abs(x - axis);
    if (dist <= coreHalf) continue;
    const i = p * 4, r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    if (pieceColourProtected(r, g, b)) continue;
    const { hue, sat, lum } = hueSat(r, g, b);
    const yellowObj = hue >= 32 && hue <= 82 && sat > 0.32 && lum > 65;
    const tableTop = sat < 0.34 && lum >= 42 && lum <= 212;
    const lowerPlane = y > minY + 0.32 * bboxH;
    if ((rowWide[y] || lowerPlane) && (yellowObj || tableTop || dist > clipHalf)) {
      drop[p] = 1; wingArea++;
    }
  }
  return { frac: wingArea / area, slim, coreW, axis, maxW, wingArea, drop,
    minY, maxY, bboxH };
}
function stripTablePlane(mask, rgba, w, h, points) {
  const info = tablePlaneInfo(mask, rgba, w, h, points);
  // after wings are stripped the mask is no longer wide, but the
  // transparent body still needs completion between head and base
  const completeOnly = !info.slim && info.satSpan > 0.45 && info.bboxH > 2.1 * info.coreW;
  if (!info.slim && !completeOnly) return mask;
  const out = Uint8Array.from(mask);
  if (info.drop) for (let p = 0; p < w * h; p++) if (info.drop[p]) out[p] = 0;
  // complete the transparent body: saturated head + base near the axis
  // with a missing/narrow middle (see-through plastic SAM dropped)
  const { axis, coreW, minY, maxY, bboxH } = info;
  let satTop = -1, satBot = -1;
  for (let y = minY; y <= maxY; y++) for (let x = 0; x < w; x++) {
    if (Math.abs(x - axis) > coreW * 0.8) continue;
    const i = (y * w + x) * 4;
    const { hue, sat, lum } = hueSat(rgba[i], rgba[i + 1], rgba[i + 2]);
    if (sat > 0.36 && (hue < 30 || hue > 332) && lum >= 52) {
      if (satTop < 0) satTop = y;
      satBot = y;
    }
  }
  if (satTop >= 0 && satBot - satTop > 0.5 * bboxH) {
    const half = Math.max(2, Math.round(coreW * 0.50));
    for (let y = satTop; y <= satBot; y++)
      for (let x = Math.max(0, Math.round(axis) - half); x <= Math.min(w - 1, Math.round(axis) + half); x++)
        out[y * w + x] = 1;
  }
  return out;
}


/* ---------- v2.6.0: mask polarity — background is never the piece ----------
   Ahmed's v2.5.0 fork: the mask selected the light background ABOVE the
   fork, left the fork itself outside, understood it as a generic piece
   and still claimed ✅. A background mask hugs several image borders,
   fills the top strip, matches the border colour with low variance and
   sits high, while a strong coherent object (dark metal fork) lies
   OUTSIDE it below. Now mask and complement are compared: when the mask
   looks like background and the complement holds a real object, the
   object is extracted from the complement (colour distance from the
   border/background model, skin excluded, tine gaps kept) and used
   instead. The quality gate refuses an inverted mask outright. */
function borderColourModel(rgba,w,h){
  const rs=[],gs=[],bs=[];
  for(let x=0;x<w;x+=2)for(const y of[0,1,h-2,h-1]){const i=(y*w+x)*4;rs.push(rgba[i]);gs.push(rgba[i+1]);bs.push(rgba[i+2]);}
  for(let y=0;y<h;y+=2)for(const x of[0,1,w-2,w-1]){const i=(y*w+x)*4;rs.push(rgba[i]);gs.push(rgba[i+1]);bs.push(rgba[i+2]);}
  const med=a=>{a.sort((p,q)=>p-q);return a[a.length>>1];};
  const r=med(rs),g=med(gs),b=med(bs);
  let sd=0;for(let k=0;k<rs.length;k++)sd+=Math.hypot(rs[k]-r,gs[k]-g,bs[k]-b);
  return{r,g,b,spread:sd/Math.max(1,rs.length),lum:.299*r+.587*g+.114*b};
}
function extractObjectFromBackground(rgba,w,h){
  const bg=borderColourModel(rgba,w,h),skin=strictSkinMask(rgba,w,h);
  const thr=Math.max(46,bg.spread*1.9);
  let cand=new Uint8Array(w*h);
  for(let p=0;p<w*h;p++){if(skin[p])continue;const i=p*4;
    const d=Math.hypot(rgba[i]-bg.r,rgba[i+1]-bg.g,rgba[i+2]-bg.b);
    const lum=.299*rgba[i]+.587*rgba[i+1]+.114*rgba[i+2];
    if(d>thr||lum<bg.lum-58)cand[p]=1;}
  cand=morphIter(cand,w,h,'open',Math.max(1,Math.round(Math.min(w,h)/300)));
  const{label,comps}=components(cand,w,h);
  const scored=comps.filter(c=>c.size>0.0025*w*h).map(c=>{
    const bw=c.maxX-c.minX+1,bh=c.maxY-c.minY+1;
    const sides=(c.minX<=1)+(c.maxX>=w-2)+(c.minY<=1)+(c.maxY>=h-2);
    const centre=1-Math.hypot(c.cx/w-.5,c.cy/h-.5);
    let score=Math.log(c.size)+1.6*centre+0.35*Math.log(Math.max(bw,bh)/Math.max(1,Math.min(bw,bh)));
    if(sides>=3)score-=2.2; // background frame, not an object
    if(c.size>0.45*w*h)score-=2.5;
    return{c,score,sides};}).sort((a,b)=>b.score-a.score);
  if(!scored.length)return null;
  const best=scored[0].c,keep=new Set([best.id]);
  for(const{ c }of scored.slice(1)){ // parts of same piece split by shine
    const near=Math.hypot(c.cx-best.cx,c.cy-best.cy)<0.42*Math.hypot(w,h);
    const overlapX=c.minX<best.maxX&&c.maxX>best.minX,overlapY=c.minY<best.maxY&&c.maxY>best.minY;
    if(near&&(overlapX||overlapY)&&c.size>0.06*best.size)keep.add(c.id);}
  let out=new Uint8Array(w*h);
  for(let p=0;p<w*h;p++)out[p]=keep.has(label[p])?1:0;
  out=morphIter(out,w,h,'close',Math.max(2,Math.round(Math.min(w,h)/300)));
  out=fillSmallHoles(out,w,h); // tine gaps / gear bore stay open
  const fin=components(out,w,h);
  if(fin.comps.length>1){const big=fin.comps.reduce((a,b)=>b.size>a.size?b:a);
    const keep2=new Set(fin.comps.filter(c=>c.id===big.id||c.size>0.08*big.size).map(c=>c.id));
    const o2=new Uint8Array(w*h);for(let p=0;p<w*h;p++)o2[p]=keep2.has(fin.label[p])?1:0;out=o2;}
  for(let x=0;x<w;x++){out[x]=0;out[(h-1)*w+x]=0;} // cropped handle at frame edge must still close
  for(let y=0;y<h;y++){out[y*w]=0;out[y*w+w-1]=0;}
  return out;
}
function polarityInfo(mask,rgba,w,h,points){
  const empty={suspect:false,score:0};
  if(!mask||!rgba)return empty;
  const st=maskStats(mask,w,h);if(!st.area||!st.bbox)return empty;
  const bg=borderColourModel(rgba,w,h);
  let bgMatch=0,topN=0,topTot=0,sx=0,sy=0,lumS=0,lum2=0;
  const sideN=[0,0,0,0],sideTot=[h,h,w,w];
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;
    if(y<0.18*h){topTot++;if(mask[p])topN++;}
    if(!mask[p])continue;sx+=x;sy+=y;
    const i=p*4,d=Math.hypot(rgba[i]-bg.r,rgba[i+1]-bg.g,rgba[i+2]-bg.b);
    if(d<48)bgMatch++;
    const lum=.299*rgba[i]+.587*rgba[i+1]+.114*rgba[i+2];lumS+=lum;lum2+=lum*lum;
    if(x<=1)sideN[0]++;if(x>=w-2)sideN[1]++;if(y<=1)sideN[2]++;if(y>=h-2)sideN[3]++;}
  const cx=sx/st.area/w,cy=sy/st.area/h,topFrac=topN/Math.max(1,topTot);
  const bgFrac=bgMatch/st.area,bboxW=(st.bbox[2]-st.bbox[0]+1)/w,bboxH=(st.bbox[3]-st.bbox[1]+1)/h;
  const lumStd=Math.sqrt(Math.max(0,lum2/st.area-(lumS/st.area)**2));
  const sides=sideN.filter((n,k)=>n>0.22*sideTot[k]).length;
  // strong object OUTSIDE the mask (the real fork below the background)
  const cand=extractObjectFromBackground(rgba,w,h);
  let outsideFrac=0,outsideCy=0,outsideBelow=false,candCov=0,overlap=0;
  if(cand){let n=0,oy=0;for(let p=0;p<w*h;p++)if(cand[p]){n++;oy+=(p/w|0);if(mask[p])overlap++;}
    candCov=n/(w*h);outsideFrac=(n-overlap)/(w*h);outsideCy=n?oy/n/h:0;
    outsideBelow=outsideCy>cy+0.10;}
  let score=0;
  if(st.cov>0.14&&st.cov<0.60)score+=1;
  if(bboxW>0.78)score+=2;
  if(topFrac>0.55)score+=2;else if(topFrac>0.38)score+=1;
  if(sides>=3)score+=2;else if(sides===2)score+=1;
  if(bgFrac>0.52)score+=2;else if(bgFrac>0.36)score+=1;
  if(cy<0.42)score+=1;
  if(lumStd<34)score+=1;
  if(outsideFrac>0.018&&outsideBelow)score+=3;
  else if(outsideFrac>0.03)score+=1;
  const suspect=score>=8&&bgFrac>0.36&&outsideFrac>0.018&&candCov>0.015&&candCov<0.45;
  return{suspect,score,cov:st.cov,topFrac,bgFrac,bboxW,bboxH,cx,cy,sides,lumStd,
    outsideFrac,outsideCy,candCov,candidate:suspect?cand:null};
}
function fixMaskPolarity(mask,rgba,w,h,points){
  const info=polarityInfo(mask,rgba,w,h,points);
  if(!info.suspect||!info.candidate)return mask;
  // complement object wins only if it is plainly more object-like
  const candInfo=polarityInfo(info.candidate,rgba,w,h,points);
  if(candInfo.suspect)return mask;
  return info.candidate;
}


/* ---------- v2.9.0: focus on the WHOLE object, never its inner part ----------
   Ahmed: "عند تصوير جسم اعمل فوكس فقط علي الجسم واحذف اي خلفيه
   واختار الجسم كامل وليس جزء منه" — his transparent lighter was
   selected as only the pink inner tank; the clear shell and purple
   head stayed outside. A saturated inner core inside a transparent
   shell leaves aligned shell evidence (tinted shell, dark edges,
   coloured head/base) continuing along the object's own axis well
   beyond the mask ends, inside the object's width corridor, while
   background and skin do not. That evidence is detected, the shell
   profile (centre + half-width per axis bin) is completed from it,
   and the whole object — shell, head and base — is selected with
   background and hand excluded. The quality gate refuses an
   inner-part-only mask outright. */
function wholeObjectInfo(mask,rgba,w,h,points){
  const empty={suspect:false,extFrac:0,evidenceFrac:0};
  if(!mask||!rgba)return empty;
  const pa=principalAxis(mask,w,h);if(!pa||pa.aspect<1.7||pa.n<200)return empty;
  const skin=strictSkinMask(rgba,w,h),bg=borderColourModel(rgba,w,h);
  let mnA=1e18,mxA=-1e18,mnP=1e18,mxP=-1e18,satN=0;
  const aq=(x,y)=>[(x-pa.cx)*pa.ax+(y-pa.cy)*pa.ay,(x-pa.cx)*pa.px+(y-pa.cy)*pa.py];
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;if(!mask[p])continue;
    const[a,q]=aq(x,y);mnA=Math.min(mnA,a);mxA=Math.max(mxA,a);mnP=Math.min(mnP,q);mxP=Math.max(mxP,q);
    const i=p*4,mx=Math.max(rgba[i],rgba[i+1],rgba[i+2]),mn=Math.min(rgba[i],rgba[i+1],rgba[i+2]);
    if(mx>0&&(mx-mn)/mx>0.36&&!skin[p])satN++;}
  const len=mxA-mnA,wid=mxP-mnP,qc=(mnP+mxP)/2;
  if(len<40||wid<10)return empty;
  const satFrac=satN/pa.n;
  if(satFrac<0.28)return Object.assign({},empty,{satFrac}); // coloured inner core only
  const lumAt=p=>{const i=p*4;return .299*rgba[i]+.587*rgba[i+1]+.114*rgba[i+2];};
  const ev=new Uint8Array(w*h);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;
    if(mask[p]||skin[p])continue;
    const[a,q]=aq(x,y);
    if(a<mnA-len*1.15||a>mxA+len*1.15||Math.abs(q-qc)>wid*0.92)continue;
    const i=p*4,r=rgba[i],g=rgba[i+1],b=rgba[i+2];
    const mx=Math.max(r,g,b),mn=Math.min(r,g,b),sat=mx?(mx-mn)/mx:0;
    const d=Math.hypot(r-bg.r,g-bg.g,b-bg.b);
    let gr=0;const lum=lumAt(p);
    if(x+1<w)gr=Math.max(gr,Math.abs(lum-lumAt(p+1)));
    if(x>0)gr=Math.max(gr,Math.abs(lum-lumAt(p-1)));
    if(y+1<h)gr=Math.max(gr,Math.abs(lum-lumAt(p+w)));
    if(y>0)gr=Math.max(gr,Math.abs(lum-lumAt(p-w)));
    // shell evidence: tinted clear plastic, its dark outline, or the
    // coloured head/base — never plain background, never skin
    if(d>34||gr>30)ev[p]=1;} // saturated bg (blue) is not evidence
  const step=Math.max(2,len/64),nb=Math.ceil(len*3.3/step)+2,a0=mnA-len*1.15;
  const bins=Array.from({length:nb},()=>({n:0,qs:[]}));
  let evN=0;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;if(!ev[p])continue;
    const[a,q]=aq(x,y),bi=Math.floor((a-a0)/step);
    if(bi<0||bi>=nb)continue;bins[bi].n++;evN++;
    if(bins[bi].qs.length<400)bins[bi].qs.push(q);}
  const binAt=a=>Math.max(0,Math.min(nb-1,Math.floor((a-a0)/step)));
  const dense=bi=>bins[bi].n>step*wid*0.16;
  let loA=mnA,hiA=mxA;
  for(let bi=binAt(mnA)-1,miss=0;bi>=0&&miss<3;bi--){
    if(dense(bi)){loA=a0+bi*step;miss=0;}else miss++;}
  for(let bi=binAt(mxA)+1,miss=0;bi<nb&&miss<3;bi++){
    if(dense(bi)){hiA=a0+(bi+1)*step;miss=0;}else miss++;}
  const extFrac=((mnA-loA)+(hiA-mxA))/len,evidenceFrac=evN/pa.n;
  const suspect=extFrac>0.30&&evidenceFrac>0.30;
  return{suspect,extFrac,evidenceFrac,satFrac,pa,mnA,mxA,mnP,mxP,loA,hiA,qc,len,wid,step,a0,bins,ev,skin};
}
function completeWholeObject(mask,rgba,w,h,points){
  const info=wholeObjectInfo(mask,rgba,w,h,points);
  if(!info.suspect)return mask;
  const{pa,qc,len,wid,step,a0,bins,skin,loA,hiA}=info;
  // shell profile per axis bin from evidence extremes, clamped to the
  // object's own width so background beside the shell never joins
  const prof=bins.map(b=>{
    if(b.qs.length<6)return null;
    const qs=b.qs.slice().sort((p,q)=>p-q);
    let q1=qs[Math.floor(qs.length*0.04)],q2=qs[Math.floor(qs.length*0.96)];
    q1=Math.max(q1,qc-wid*0.78);q2=Math.min(q2,qc+wid*0.78);
    if(q2-q1<wid*0.45){const c=(q1+q2)/2;q1=c-wid*0.30;q2=c+wid*0.30;}
    return{q1,q2};});
  // interpolate profile across sparse bins (clear shell stretches)
  let last=null;
  for(let i=0;i<prof.length;i++){if(prof[i])last=prof[i];else if(last)prof[i]={...last};}
  last=null;
  for(let i=prof.length-1;i>=0;i--){if(prof[i])last=prof[i];else if(last)prof[i]={...last};}
  const out=Uint8Array.from(mask);
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;
    if(out[p]||skin[p])continue;
    const a=(x-pa.cx)*pa.ax+(y-pa.cy)*pa.ay,q=(x-pa.cx)*pa.px+(y-pa.cy)*pa.py;
    if(a<loA||a>hiA)continue;
    const bi=Math.max(0,Math.min(prof.length-1,Math.floor((a-a0)/step)));
    const pr=prof[bi];if(!pr)continue;
    if(q>=pr.q1&&q<=pr.q2)out[p]=1;}
  let m=morphIter(out,w,h,'close',Math.max(1,Math.round(Math.min(w,h)/300)));
  m=fillSmallHoles(m,w,h);
  // keep the completed object and anything touching it; drop the rest
  const{label,comps}=components(m,w,h);
  if(comps.length>1){
    const big=comps.reduce((a,b)=>b.size>a.size?b:a);
    const keep=new Set(comps.filter(c=>c.id===big.id||c.size>0.10*big.size).map(c=>c.id));
    const o2=new Uint8Array(w*h);
    for(let p=0;p<w*h;p++)o2[p]=keep.has(label[p])?1:0;
    m=o2;}
  for(let p=0;p<w*h;p++)if(skin[p]&&!mask[p])m[p]=0; // hand never joins
  return m;
}


/* ---------- v2.11.0: whole object head-to-tail, far side blocks out ----------
   Ahmed's v2.10.0 fork: head+tines lay OUTSIDE the dashed frame, the
   mask held only the handle plus two detached background blocks at
   the sides (bottom-touching, so old detached rules kept them), and
   points 1+4 sat on the missing head. Now the points define the
   object's axis: detached components far from that axis are dropped
   however large, object evidence inside the axis corridor beyond the
   mask (the head) is completed head-to-tail so every point lies
   inside its target, and the gate refuses a mask that leaves the
   head outside or carries far-axis blocks. */
function pointsAxis(points,w,h){
  if(!points||points.length<2)return null;
  const pts=points.map(pt=>({x:pt.x*w,y:pt.y*h}));
  let mx=0,my=0;for(const q of pts){mx+=q.x;my+=q.y;}mx/=pts.length;my/=pts.length;
  let sxx=0,syy=0,sxy=0,maxD=0;
  for(const q of pts){const dx=q.x-mx,dy=q.y-my;sxx+=dx*dx;syy+=dy*dy;sxy+=dx*dy;
    for(const r of pts)maxD=Math.max(maxD,Math.hypot(q.x-r.x,q.y-r.y));}
  if(maxD<0.16*Math.hypot(w,h))return null;
  sxx/=pts.length;syy/=pts.length;sxy/=pts.length;
  const tr=sxx+syy,det=Math.sqrt(Math.max(0,(sxx-syy)*(sxx-syy)/4+sxy*sxy)),l1=tr/2+det;
  let ax=sxy,ay=l1-sxx;if(Math.hypot(ax,ay)<1e-6){ax=1;ay=0;}
  const al=Math.hypot(ax,ay);ax/=al;ay/=al;
  return{cx:mx,cy:my,ax,ay,px:-ay,py:ax,spread:maxD};
}
function axisCoords(axis,x,y){return[(x-axis.cx)*axis.ax+(y-axis.cy)*axis.ay,
  (x-axis.cx)*axis.px+(y-axis.cy)*axis.py];}
function farAxisInfo(mask,w,h,points){
  const axis=pointsAxis(points,w,h),empty={frac:0,axis,drop:new Set(),label:null};
  if(!mask||!axis)return empty;
  const area=mask.reduce((a,v)=>a+v,0);if(!area)return empty;
  const{label,comps}=components(mask,w,h);
  const thr=Math.max(18,0.14*Math.min(w,h)),drop=new Set();let px=0;
  for(const c of comps){
    if(compHasPoint(label,c,w,h,points))continue;
    const[,q]=axisCoords(axis,c.cx,c.cy);
    // entirely far from the axis corridor (a wide head/tine component
    // whose bbox reaches the corridor is piece, never a side block)
    const qs=[[c.minX,c.minY],[c.maxX,c.minY],[c.minX,c.maxY],[c.maxX,c.maxY]]
      .map(([x,y])=>axisCoords(axis,x,y)[1]);
    const qLo=Math.min(...qs),qHi=Math.max(...qs);
    if(Math.abs(q)>thr&&(qLo>thr||qHi<-thr)&&c.size>0.01*area){drop.add(c.id);px+=c.size;}
  }
  // never drop everything: a near-axis / pointed remainder must exist
  if(px>=area)return empty;
  return{frac:px/area,px,axis,drop,label,thr};
}
function dropFarAxisComponents(mask,w,h,points){
  const info=farAxisInfo(mask,w,h,points);
  if(!info.drop.size)return mask;
  const out=Uint8Array.from(mask);
  for(let p=0;p<w*h;p++)if(info.drop.has(info.label[p]))out[p]=0;
  return out;
}
function headOutsideInfo(mask,w,h,points){
  const empty={outside:0,frac:0,maxDist:0};
  if(!mask||!points||!points.length)return empty;
  const inv=new Uint8Array(w*h);for(let p=0;p<w*h;p++)inv[p]=mask[p]?0:1;
  const dist=distanceTransform(inv,w,h);
  const thr=Math.max(6,0.025*Math.min(w,h));let outside=0,maxDist=0;
  for(const pt of points){
    const x=Math.min(w-1,Math.max(0,Math.floor(pt.x*w))),y=Math.min(h-1,Math.max(0,Math.floor(pt.y*h)));
    const d=mask[y*w+x]?0:dist[y*w+x];maxDist=Math.max(maxDist,d);
    if(d>thr)outside++;
  }
  return{outside,frac:outside/points.length,maxDist,thr};
}
function completeAxisObject(mask,rgba,w,h,points){
  if(!mask||!rgba||!points||points.length<2)return mask;
  const axis=pointsAxis(points,w,h);if(!axis)return mask;
  let m=dropFarAxisComponents(mask,w,h,points);
  const head=headOutsideInfo(m,w,h,points);
  if(!head.outside)return m;
  const cand=extractObjectFromBackground(rgba,w,h);
  if(!cand)return m;
  const skin=strictSkinMask(rgba,w,h);
  const corridor=Math.max(20,0.13*Math.min(w,h));
  let mnA=1e18,mxA=-1e18;
  for(const pt of points){const[a]=axisCoords(axis,pt.x*w,pt.y*h);mnA=Math.min(mnA,a);mxA=Math.max(mxA,a);}
  const ext=0.07*Math.hypot(w,h);mnA-=ext;mxA+=ext;
  const out=Uint8Array.from(m);let added=0;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++){const p=y*w+x;
    if(out[p]||!cand[p]||skin[p])continue;
    const[a,q]=axisCoords(axis,x,y);
    if(Math.abs(q)<=corridor&&a>=mnA&&a<=mxA){out[p]=1;added++;}
  }
  if(added<0.004*w*h)return m;
  let done=morphIter(out,w,h,'close',Math.max(1,Math.round(Math.min(w,h)/300)));
  done=fillSmallHoles(done,w,h);
  done=dropFarAxisComponents(done,w,h,points);
  // keep components carrying a point or touching the original piece;
  // a shine-split head carrying its point survives, side blocks do not
  const{label,comps}=components(done,w,h);
  if(comps.length>1){
    const dil=dilate(m,w,h,Math.max(2,Math.round(Math.min(w,h)/80)));
    const touch=new Set();
    for(let p=0;p<w*h;p++)if(dil[p]&&label[p]>=0)touch.add(label[p]);
    const keep=new Set(comps.filter(c=>touch.has(c.id)||compHasPoint(label,c,w,h,points)).map(c=>c.id));
    if(keep.size&&keep.size<comps.length){
      const o2=new Uint8Array(w*h);
      for(let p=0;p<w*h;p++)o2[p]=keep.has(label[p])?1:0;
      done=o2;
    }
  }
  // accept only if the head is plainly more inside than before
  return headOutsideInfo(done,w,h,points).outside<head.outside?done:m;
}
/* v2.11.0 focus tracking: normalised template match of the patch
   around the focus point in the previous small grey frame against a
   search window in the current frame, so focus follows the moving
   piece. Pure function (unit-tested on a moving patch). */
function trackTemplate(prev,cur,w,h,point,opts){
  opts=opts||{};
  const tw=opts.tw||28,th=opts.th||28,search=opts.search||34;
  const cx=Math.round(point.x*w),cy=Math.round(point.y*h);
  const x0=cx-(tw>>1),y0=cy-(th>>1);
  if(x0<0||y0<0||x0+tw>w||y0+th>h)return null;
  let tm=0;for(let y=0;y<th;y++)for(let x=0;x<tw;x++)tm+=prev[(y0+y)*w+x0+x];
  tm/=tw*th;let tv=0;
  for(let y=0;y<th;y++)for(let x=0;x<tw;x++){const d=prev[(y0+y)*w+x0+x]-tm;tv+=d*d;}
  if(tv<tw*th*9)return null; // flat patch: nothing to track honestly
  let best=null,bs=-2;
  for(let dy=-search;dy<=search;dy+=2)for(let dx=-search;dx<=search;dx+=2){
    const nx=x0+dx,ny=y0+dy;
    if(nx<0||ny<0||nx+tw>w||ny+th>h)continue;
    let cm=0;for(let y=0;y<th;y+=2)for(let x=0;x<tw;x+=2)cm+=cur[(ny+y)*w+nx+x];
    cm/=Math.ceil(tw/2)*Math.ceil(th/2);
    let num=0,cv=0;
    for(let y=0;y<th;y+=2)for(let x=0;x<tw;x+=2){
      const a=prev[(y0+y)*w+x0+x]-tm,b=cur[(ny+y)*w+nx+x]-cm;num+=a*b;cv+=b*b;}
    const score=num/Math.sqrt(Math.max(1,tv/4)*Math.max(1,cv));
    if(score>bs){bs=score;best={dx,dy,score};}
  }
  if(!best||bs<0.45)return null;
  // refine at full resolution around the coarse winner
  let fx=best.dx,fy=best.dy;
  for(let dy=best.dy-2;dy<=best.dy+2;dy++)for(let dx=best.dx-2;dx<=best.dx+2;dx++){
    const nx=x0+dx,ny=y0+dy;
    if(nx<0||ny<0||nx+tw>w||ny+th>h)continue;
    let cm=0;for(let y=0;y<th;y++)for(let x=0;x<tw;x++)cm+=cur[(ny+y)*w+nx+x];
    cm/=tw*th;let num=0,cv=0;
    for(let y=0;y<th;y++)for(let x=0;x<tw;x++){
      const a=prev[(y0+y)*w+x0+x]-tm,b=cur[(ny+y)*w+nx+x]-cm;num+=a*b;cv+=b*b;}
    const score=num/Math.sqrt(Math.max(1,tv)*Math.max(1,cv));
    if(score>bs){bs=score;fx=dx;fy=dy;}
  }
  return{x:(cx+fx)/w,y:(cy+fy)/h,dx:fx,dy:fy,score:Math.min(1,bs)};
}

/* Quality gate: a tiny dark fragment or a hand-filled blob must not pass. */
function maskQuality(mask, rgba, w, h, opts) {
  opts = opts || {};
  const st = maskStats(mask, w, h);
  const skin = opts.skin || strictSkinMask(rgba, w, h);
  let skinArea = 0, handArea = 0;
  for (let p = 0; p < w * h; p++) if (mask[p]) {
    if (skin[p]) skinArea++;
    if (opts.hand && opts.hand[p]) handArea++;
  }
  const skinFrac = st.area ? skinArea / st.area : 0;
  const handFrac = st.area ? handArea / st.area : 0;
  const pts = opts.points || [];
  const maskDil = pts.length ? dilate(mask, w, h, Math.max(2, Math.round(Math.min(w, h) / 70))) : mask;
  const contains = pts.length ? pts.reduce((s, pt) =>
    s + (maskDil[Math.min(h - 1, Math.floor(pt.y * h)) * w + Math.min(w - 1, Math.floor(pt.x * w))] ? 1 : 0), 0) / pts.length : 1;
  const reasons = [];
  if (st.cov < 0.02) reasons.push('tiny');
  if (st.cov > 0.38) reasons.push('huge'); // v1.2.0: mask swallowing hand+bg (Ahmed) is never OK
  if (handFrac > 0.12) reasons.push('hand');
  if (skinFrac > 0.22) reasons.push('skin');
  if (st.largestFrac < 0.55 && pts.length < 2) reasons.push('fragmented');
  if (contains < 0.6) reasons.push('misses-points');
  if (st.solidity < 0.20) reasons.push('distorted');
  if (st.borderFrac > 0.35 && st.cov > 0.20) reasons.push('border-swallow');
  // v1.2.1: a large separate no-point block (ceiling/background) is never OK
  let detachedFrac = 0;
  if (pts.length) {
    const info = detachedInfo(mask, w, h, pts);
    detachedFrac = st.area ? info.dropped.reduce((s2, c) => s2 + c.size, 0) / st.area : 0;
    if (detachedFrac > 0.08) reasons.push('detached-bg');
  }
  // v1.8.0: large connected white/background area inside mask = refused
  const bgSwallowFrac = backgroundSwallowInfo(mask, rgba, w, h, pts).frac;
  if (bgSwallowFrac > 0.015) reasons.push('bg-swallow'); // v2.7.0 background zero or no ✅
  const bgResidualFrac = backgroundResidualInfo(mask, rgba, w, h, pts).frac;
  if (bgResidualFrac > 0.01) reasons.push('background-left');
  // v2.3.0: wide table plane around a slim vertical piece = refused
  const tableFrac = tablePlaneInfo(mask, rgba, w, h, pts).frac;
  if (tableFrac > 0.10) reasons.push('table-plane');
  // v2.6.0: background selected, real object outside below = never ✅
  const polarity = polarityInfo(mask, rgba, w, h, pts);
  if (polarity.suspect) reasons.push('inverted-bg');
  // v2.9.0: inner part only (pink tank without its clear shell) = never ✅
  const whole = wholeObjectInfo(mask, rgba, w, h, pts);
  if (whole.suspect) reasons.push('inner-part-only');
  // v2.11.0: head outside the mask / far-axis side blocks = never ✅
  const headOut = headOutsideInfo(mask, w, h, pts);
  if (pts.length >= 2 && headOut.outside > 0) reasons.push('head-outside');
  const farAxis = farAxisInfo(mask, w, h, pts);
  if (farAxis.frac > 0.03) reasons.push('far-axis-bg');
  let score = 1 - Math.abs(Math.log(Math.max(st.cov, 1e-4) / 0.16)) * 0.35
    - 2.2 * handFrac - 1.1 * skinFrac + 0.35 * contains
    + 0.25 * st.largestFrac + 0.2 * Math.min(st.solidity * 2, 1)
    - 0.4 * st.borderFrac - 1.2 * detachedFrac - 3.0 * bgSwallowFrac - 3.0 * bgResidualFrac - 2.2 * tableFrac - (polarity.suspect ? 3.0 : 0) - (whole.suspect ? 3.0 : 0) - 2.5 * headOut.frac - 2.5 * farAxis.frac - (st.cov > 0.30 ? (st.cov - 0.30) * 6 : 0);
  if (opts.iou != null) score += 0.5 * opts.iou;
  return { ok: reasons.length === 0, reasons, score, cov: st.cov, skinFrac,
    handFrac, contains, solidity: st.solidity, comps: st.comps, polarity,
    largestFrac: st.largestFrac, area: st.area, detachedFrac, bgSwallowFrac, bgResidualFrac, tableFrac, whole, headOut, farAxisFrac: farAxis.frac };
}
/* ---------- v1.1.1: fingers/skin never inside the piece ----------
   Ahmed saw finger parts inside the lighter/tool masks. Skin is now
   subtracted ALWAYS (not only a detected hand), with a dilated margin,
   while saturated piece colours (transparent orange/red plastic) are
   protected by saturation/edge rules so the piece itself is not eaten.
   A finger behind/through the piece leaves an interior hole: the hole is
   refilled to restore the outer silhouette (for the mesh), and the piece
   preview inpaints those skin pixels with neighbouring piece colour so no
   finger is visible. A protruding finger is connected to the outside, so
   it is removed and never refilled. */
function strictSkinMask(rgba, w, h) {
  const base = skinMask(rgba, w, h);
  const out = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) {
    const i = p * 4, r = rgba[i], g = rgba[i + 1], b = rgba[i + 2];
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    const sat = mx === 0 ? 0 : d / mx;
    // saturated orange/red plastic (the transparent lighter body) is piece,
    // not skin: skin is comparatively desaturated with R>G>B in a narrow band
    const saturatedPiece = sat > 0.52 && r > 110 && r - b > 70;
    if (saturatedPiece) { out[p] = 0; continue; }
    const warmDark = r >= 18 && r < 110 && r > g + 4 && g >= b - 4 && r - b > 12; // hand in shadow (Ahmed dark photo)
    const skinTone = r > 80 && g > 35 && b > 18 && r > g && g >= b - 12 &&
      r - b > 18 && r - b < 130 && sat > 0.07 && sat < 0.55;
    out[p] = (base[p] && sat < 0.55) || skinTone || warmDark ? 1 : 0;
  }
  return out;
}
/* ===== v2.12.0 human-component filter (Ahmed: filter the photo and
   exclude any human component in it — hand/fingers/face — before
   modelling). Skin-colour components (strict skin, saturated piece
   colours protected) plus the hand-landmark mask when available are
   human; they are dilated slightly and subtracted from the piece mask,
   and any mask component that is mostly human is dropped whole. ===== */
function humanMask(rgba, w, h, opts) {
  opts = opts || {};
  const skin = opts.skin || strictSkinMask(rgba, w, h);
  const out = Uint8Array.from(skin);
  if (opts.hand) for (let p = 0; p < w * h; p++) if (opts.hand[p]) out[p] = 1;
  // keep only real human blobs (hand/finger/face), not scattered pixels
  const { label, comps } = components(out, w, h);
  const keep = new Set(comps.filter(c => c.size > Math.max(24, 0.0006 * w * h)).map(c => c.id));
  const clean = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) if (label[p] >= 0 && keep.has(label[p])) clean[p] = 1;
  return clean;
}
function humanInfo(rgba, w, h, opts) {
  const hm = humanMask(rgba, w, h, opts);
  let n = 0; for (let p = 0; p < w * h; p++) n += hm[p];
  return { humanFrac: n / (w * h), humanPx: n, present: n > 0.004 * w * h };
}
function filterHumanComponents(mask, rgba, w, h, opts) {
  opts = opts || {};
  const hm = humanMask(rgba, w, h, opts);
  let humanPx = 0; for (let p = 0; p < w * h; p++) humanPx += hm[p];
  if (!humanPx) return { mask, removed: 0, humanFrac: 0 };
  const dil = dilate(hm, w, h, Math.max(1, Math.round(Math.min(w, h) / 240)));
  let out = new Uint8Array(w * h), removed = 0;
  for (let p = 0; p < w * h; p++) { out[p] = mask[p] && !dil[p] ? 1 : 0; if (mask[p] && !out[p]) removed++; }
  // drop any remaining component that is mostly human (finger chunk)
  out = dropSkinComponents(out, hm, w, h, opts.points);
  return { mask: out, removed, humanFrac: humanPx / (w * h) };
}
function subtractDilated(mask, bad, w, h, iters) {
  if (!bad) return mask;
  const bd = dilate(bad, w, h, iters);
  const out = Uint8Array.from(mask);
  for (let p = 0; p < w * h; p++) if (bd[p]) out[p] = 0;
  return out;
}
/* Drop connected components that are mostly skin (a finger chunk SAM
   attached to the piece), unless a positive point sits inside them. */
function dropSkinComponents(mask, skin, w, h, points) {
  const { label, comps } = components(mask, w, h);
  if (comps.length < 2) return mask;
  const skinN = new Map();
  for (let p = 0; p < w * h; p++) if (label[p] >= 0 && skin[p])
    skinN.set(label[p], (skinN.get(label[p]) || 0) + 1);
  const total = comps.reduce((s, c) => s + c.size, 0);
  const drop = new Set();
  for (const c of comps) {
    const frac = (skinN.get(c.id) || 0) / c.size;
    const hasPoint = (points || []).some(pt =>
      label[Math.min(h - 1, Math.floor(pt.y * h)) * w +
            Math.min(w - 1, Math.floor(pt.x * w))] === c.id);
    if (!hasPoint && frac > 0.5 && c.size < 0.45 * total) drop.add(c.id);
  }
  if (!drop.size) return mask;
  const out = Uint8Array.from(mask);
  for (let p = 0; p < w * h; p++) if (drop.has(label[p])) out[p] = 0;
  return out;
}
/* Refill only holes fully inside the piece silhouette (not touching the
   image border and small relative to the piece): restores the outer shape
   where a finger crossed behind/through the piece, without regrowing a
   protruding finger. */
function fillInteriorHoles(mask, w, h) {
  const area = mask.reduce((s, v) => s + v, 0);
  if (!area) return mask;
  const inv = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) inv[p] = mask[p] ? 0 : 1;
  const holes = components(inv, w, h);
  const borderIds = new Set();
  for (let x = 0; x < w; x++) { borderIds.add(holes.label[x]); borderIds.add(holes.label[(h - 1) * w + x]); }
  for (let y = 0; y < h; y++) { borderIds.add(holes.label[y * w]); borderIds.add(holes.label[y * w + w - 1]); }
  const out = Uint8Array.from(mask);
  for (const c of holes.comps) {
    if (borderIds.has(c.id)) continue;
    if (c.size > 0.35 * area) continue;
    for (let p = 0; p < w * h; p++) if (holes.label[p] === c.id) out[p] = 1;
  }
  return out;
}
/* Remove fingers/skin: drop broad-skin components that touch the mask
   boundary (a protruding finger), twice, then close + fill interior holes
   so the piece silhouette is restored where skin crossed behind it.
   Interior skin (finger behind transparent plastic) stays in the
   silhouette for the mesh and is hidden by inpaintSkin in the preview.
   Saturated piece colours are protected in strictSkinMask, and the broad
   skin test only removes boundary components, so the piece body is not
   eaten the way a blanket skin subtraction ate it. */
function dropBoundarySkin(mask, skin, w, h) {
  const both = new Uint8Array(w * h);
  let area = 0;
  for (let p = 0; p < w * h; p++) { both[p] = mask[p] && skin[p] ? 1 : 0; if (mask[p]) area++; }
  if (!area) return mask;
  const { label, comps } = components(both, w, h);
  const eroded = erode(mask, w, h, 2);
  const drop = new Set();
  const bndN = new Map();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    if (mask[p] && !eroded[p] && label[p] >= 0)
      bndN.set(label[p], (bndN.get(label[p]) || 0) + 1);
  }
  for (const c of comps) {
    if (c.size < 0.003 * area) continue;
    if ((bndN.get(c.id) || 0) > 0.02 * c.size) drop.add(c.id);
  }
  if (!drop.size) return mask;
  const dropMask = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) if (drop.has(label[p])) dropMask[p] = 1;
  let m = subtractDilated(mask, dropMask, w, h, 2);
  m = morphIter(m, w, h, 'close', 4);
  m = fillInteriorHoles(m, w, h);
  const fin = components(m, w, h);
  const total = fin.comps.reduce((s, c) => s + c.size, 0);
  const keep = new Set(fin.comps.filter(c => c.size > 0.02 * total).map(c => c.id));
  if (keep.size && keep.size < fin.comps.length) {
    const out = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) out[p] = keep.has(fin.label[p]) ? 1 : 0;
    m = out;
  }
  return m;
}
function removeFingers(mask, rgba, w, h, opts) {
  opts = opts || {};
  const scale = Math.min(w, h);
  let m = subtractDilated(mask, opts.hand, w, h, Math.max(2, Math.round(scale / 120)));
  const broad = skinMask(rgba, w, h);
  // v1.2.1: brown/grey metal around a positive point is piece, not a
  // finger — protect a disk around each point from skin dropping
  for (const pt of opts.points || []) {
    const px = pt.x * w, py = pt.y * h, rr = Math.max(10, scale * 0.07);
    for (let y = Math.max(0, Math.floor(py - rr)); y <= Math.min(h - 1, py + rr); y++)
      for (let x = Math.max(0, Math.floor(px - rr)); x <= Math.min(w - 1, px + rr); x++)
        if (Math.hypot(x - px, y - py) < rr) broad[y * w + x] = 0;
  }
  m = dropBoundarySkin(m, broad, w, h);
  m = dropBoundarySkin(m, broad, w, h);
  // silhouette completion: a wide closing bridges the gap a dropped
  // finger/skin chunk left inside the piece, constrained to the original
  // mask so a protruding finger (farther than the closing radius from the
  // remaining body) cannot grow back
  const closed = morphIter(m, w, h, 'close', Math.max(6, Math.round(scale / 16)));
  const origDil = dilate(mask, w, h, 2);
  const out = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) out[p] = closed[p] && origDil[p] ? 1 : 0;
  m = fillInteriorHoles(out, w, h);
  const fin = components(m, w, h);
  const total = fin.comps.reduce((s, c) => s + c.size, 0);
  const keep = new Set(fin.comps.filter(c => c.size > 0.02 * total).map(c => c.id));
  if (keep.size && keep.size < fin.comps.length) {
    const o2 = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) o2[p] = keep.has(fin.label[p]) ? 1 : 0;
    m = o2;
  }
  return m;
}
/* Piece preview purification: skin pixels that remain inside the filled
   silhouette (finger behind transparent plastic) are repainted with the
   nearest non-skin piece colour, so no finger is visible in the cut-out. */
function inpaintSkin(rgba, mask, w, h) {
  const skin = strictSkinMask(rgba, w, h);
  const out = new Uint8ClampedArray(rgba);
  const bad = new Uint8Array(w * h);
  let any = false;
  for (let p = 0; p < w * h; p++) if (mask[p] && skin[p]) { bad[p] = 1; any = true; }
  if (!any) return out;
  // iterative neighbour diffusion from known piece pixels
  const known = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) known[p] = mask[p] && !bad[p] ? 1 : 0;
  for (let pass = 0; pass < Math.max(w, h); pass++) {
    let changed = false;
    const nextKnown = Uint8Array.from(known);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x;
      if (!bad[p] || known[p]) continue;
      let sr = 0, sg = 0, sb = 0, n = 0;
      const dirs = [p - 1, p + 1, p - w, p + w];
      const ok = [x > 0, x < w - 1, y > 0, y < h - 1];
      dirs.forEach((q, k) => {
        if (ok[k] && known[q]) { sr += out[q * 4]; sg += out[q * 4 + 1]; sb += out[q * 4 + 2]; n++; }
      });
      if (n) {
        out[p * 4] = sr / n; out[p * 4 + 1] = sg / n; out[p * 4 + 2] = sb / n;
        nextKnown[p] = 1; changed = true;
      }
    }
    known.set(nextKnown);
    if (!changed) break;
  }
  return out;
}
/* Clean a mask without distortion: drop hand + islands, fill only small
   non-skin holes, snap the boundary band to local colour (light matting). */
function refineMask(mask, rgba, w, h, opts) {
  opts = opts || {};
  const _prePolarity = mask;
  mask = fixMaskPolarity(mask, rgba, w, h, opts.points); // v2.6.0 background is never the piece
  if (mask !== _prePolarity) { // auto point sat in background: reseed on the real object
    const foc = targetFocus(mask, w, h);
    if (foc && foc.seeds.length) opts = { ...opts, points: foc.seeds.slice(0, 4) };
    // extracted object is already morph-cleaned; heavy opening/tendril
    // reconstruction would erode fork tines — light clean only
    let m2 = removeFingers(mask, rgba, w, h, { hand: opts.hand, skin: opts.skin || strictSkinMask(rgba, w, h), points: opts.points });
    return filterHumanComponents(purgeBackground(fillSmallHoles(m2, w, h), rgba, w, h, opts.points), rgba, w, h, opts).mask; // v2.12.0 no human component
  }
  const skin = opts.skin || strictSkinMask(rgba, w, h);
  mask = completeAxisObject(mask, rgba, w, h, opts.points); // v2.11.0 head-to-tail, side blocks out
  const _preWhole = mask;
  mask = completeWholeObject(mask, rgba, w, h, opts.points); // v2.9.0 whole object, not inner part
  if (mask !== _preWhole) { // completed shell/head/base: light clean only,
    // heavy matting/purge would eat the clear shell back to the inner part
    let m3 = removeFingers(mask, rgba, w, h, { hand: opts.hand, skin, points: opts.points });
    m3 = dropDetachedComponents(m3, w, h, opts.points);
    return filterHumanComponents(fillSmallHoles(m3, w, h), rgba, w, h, opts).mask; // v2.12.0 no human component
  }
  // v1.5.0 void guarantee: refinement may adjust the edge band only.
  // Pixels well outside the original mask (clamp void, background)
  // can never be regrown — server refine filled Ahmed's holder void.
  const inv0 = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) inv0[p] = mask[p] ? 0 : 1;
  const distOut = distanceTransform(inv0, w, h);
  const bandPx = Math.max(3, Math.round(Math.min(w, h) * 0.008));
  // v1.2.1: detached ceiling/background block out FIRST, before any
  // closing can bridge it to the piece
  mask = dropDetachedComponents(mask, w, h, opts.points);
  mask = purgeBackground(mask, rgba, w, h, opts.points); // v2.7.0 ignore backgrounds entirely
  mask = stripTablePlane(mask, rgba, w, h, opts.points); // v2.3.0 table wings round slim piece
  // v1.1.1: fingers/skin out first, always (dilated hand + dilated skin)
  let m = removeFingers(mask, rgba, w, h, { hand: opts.hand, skin, points: opts.points });
  m = dropDetachedComponents(m, w, h, opts.points);
  const it = Math.max(1, Math.round(Math.min(w, h) / 300));
  m = morphIter(m, w, h, 'open', it);
  // drop islands
  let { label, comps } = components(m, w, h);
  const total = comps.reduce((s, c) => s + c.size, 0);
  const keepIds = new Set(comps.filter(c =>
    c.size > Math.max(0.0015 * w * h, 0.02 * total)).map(c => c.id));
  if (keepIds.size && keepIds.size < comps.length) {
    const out = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) out[p] = keepIds.has(label[p]) ? 1 : 0;
    m = out;
  }
  m = morphIter(m, w, h, 'close', it);
  // fill holes ONLY if small and not skin/hand (finger through a loop stays)
  const inv = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) inv[p] = m[p] ? 0 : 1;
  const holes = components(inv, w, h);
  const area = m.reduce((s, v) => s + v, 0);
  const holeStats = new Map();
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x, id = holes.label[p];
    if (id < 0) continue;
    let st = holeStats.get(id);
    if (!st) { st = { border: false, skinN: 0, n: 0 }; holeStats.set(id, st); }
    st.n++;
    if (x === 0 || y === 0 || x === w - 1 || y === h - 1) st.border = true;
    if (skin[p] || (opts.hand && opts.hand[p])) st.skinN++;
  }
  for (const c of holes.comps) {
    if (c.size > Math.max(0.04 * Math.max(area, 1), 0.015 * w * h)) continue;
    const st = holeStats.get(c.id);
    if (!st || st.border) continue; // interior hole (finger through/behind piece): refill silhouette, preview inpaints it
    for (let p = 0; p < w * h; p++) if (holes.label[p] === c.id) m[p] = 1;
  }
  // remove thin leakage tendrils: opening + reconstruction from point cores
  {
    const openIt = Math.max(2, Math.round(Math.min(w, h) / 150));
    let core2 = morphIter(m, w, h, 'open', openIt);
    const cc = components(core2, w, h);
    const pts = opts.points || [];
    const keepC = new Set(cc.comps.filter(c =>
      c.size > 0.01 * Math.max(area, 1) ||
      pts.some(pt => Math.hypot(c.cx / w - pt.x, c.cy / h - pt.y) < 0.12)).map(c => c.id));
    if (keepC.size && keepC.size < cc.comps.length) {
      const out = new Uint8Array(w * h);
      for (let p = 0; p < w * h; p++) out[p] = keepC.has(cc.label[p]) ? 1 : 0;
      core2 = out;
    }
    let rec = core2;
    for (let i = 0; i < openIt + 2; i++) {
      const dil = dilate(rec, w, h, 1);
      let changed = false;
      for (let p = 0; p < w * h; p++) {
        const v = dil[p] && m[p] ? 1 : 0;
        if (v !== rec[p]) changed = true;
        rec[p] = v;
      }
      if (!changed) break;
    }
    // only accept reconstruction if it keeps most of the mask
    const recArea = rec.reduce((a2, b) => a2 + b, 0);
    if (recArea > 0.55 * area) m = rec;
  }
  // light edge matting: reclassify boundary band by colour distance
  const core = morphIter(m, w, h, 'open', it + 1);
  const ringOut = dilate(m, w, h, it + 2);
  const fgM = colorModel(rgba, w, h, (x, y) => core[y * w + x] === 1);
  const ringFar = dilate(m, w, h, it + 6);
  const bgM = colorModel(rgba, w, h, (x, y) => ringOut[y * w + x] === 0 &&
    ringFar[y * w + x] === 1);
  const bandIn = morphIter(m, w, h, 'open', it);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    if (!ringOut[p] || bandIn[p]) continue; // only the band
    if ((opts.hand && opts.hand[p]) || skin[p]) { m[p] = 0; continue; } // v1.1.1: matting must not regrow fingers
    const i = p * 4;
    m[p] = modelLik(rgba, i, fgM) > modelLik(rgba, i, bgM) ? 1 : 0;
  }
  // final island drop
  const fin = components(m, w, h);
  const ftotal = fin.comps.reduce((s, c) => s + c.size, 0);
  const fkeep = new Set(fin.comps.filter(c =>
    c.size > Math.max(0.001 * w * h, 0.015 * ftotal)).map(c => c.id));
  if (fkeep.size && fkeep.size < fin.comps.length) {
    const out = new Uint8Array(w * h);
    for (let p = 0; p < w * h; p++) out[p] = fkeep.has(fin.label[p]) ? 1 : 0;
    m = out;
  }
  // v1.1.1 final guarantee: no protruding finger/skin survives refinement
  m = removeFingers(m, rgba, w, h, { hand: opts.hand, skin, points: opts.points });
  // v1.2.1 final guarantee: no detached background block survives either
  m = dropDetachedComponents(m, w, h, opts.points);
  m = purgeBackground(m, rgba, w, h, opts.points); // v2.7.0 final: background zero
  for (let p = 0; p < w * h; p++) if (distOut[p] > bandPx) m[p] = 0;
  m = stripTablePlane(m, rgba, w, h, opts.points); // v2.3.0 final: no table plane, transparent body complete
  m = dropFarAxisComponents(m, w, h, opts.points); // v2.11.0 final: no far side blocks
  m = filterHumanComponents(m, rgba, w, h, opts).mask; // v2.12.0 final: hand/fingers/face out
  return m;
}
/* Auto multi-part prompts: salient minus skin minus hand, distance peaks
   along each component (head + shaft + handle of a held tool), negatives
   on hand/skin and background corners. */
function candidatePointsV2(rgba, salient, w, h, hand) {
  const skin = strictSkinMask(rgba, w, h);
  const scale = salient instanceof Uint8Array ? 1 / 255 : 1;
  let cand = new Uint8Array(w * h);
  for (const thr of [0.45, 0.65, 0.8]) {
    let n = 0;
    for (let p = 0; p < w * h; p++) {
      cand[p] = salient[p] * scale > thr && !skin[p] && !(hand && hand[p]) ? 1 : 0;
      n += cand[p];
    }
    if (n / (w * h) <= 0.40) break; // salient swallowing hand/shadow: tighten
  }
  cand = morphIter(cand, w, h, 'open', Math.max(1, Math.round(Math.min(w, h) / 260)));
  const { label, comps } = components(cand, w, h);
  const isBgBlock = c => (c.minY < 0.04 * h && (c.maxX - c.minX) > 0.45 * w) ||
    (c.borderN > 0.03 * c.size && c.size > 0.06 * w * h);
  const usable = comps.filter(c => c.size > 0.0015 * w * h && !isBgBlock(c) &&
      Math.hypot(c.cx / w - 0.5, c.cy / h - 0.5) < 0.52)
    .map(c => ({ ...c, rank: c.size * (1.25 - Math.hypot(c.cx / w - 0.5, c.cy / h - 0.5)) }))
    .sort((a, b) => b.rank - a.rank).slice(0, 3);
  const dist = distanceTransform(cand, w, h);
  const points = [];
  for (const c of usable) {
    const peaks = [];
    const pixels = [];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++)
      if (label[y * w + x] === c.id) pixels.push([dist[y * w + x], x, y]);
    pixels.sort((a, b) => b[0] - a[0]);
    for (const [d, x, y] of pixels) {
      if (peaks.length >= 2) break;
      if (y / h < 0.86 && !skin[y * w + x] && peaks.every(q => Math.hypot(x / w - q.x, y / h - q.y) > 0.14))
        peaks.push({ x: x / w, y: y / h });
    }
    points.push(...peaks);
    if (points.length >= 5) break;
  }
  let candidate = new Uint8Array(w * h);
  const keepIds = new Set(usable.map(c => c.id));
  for (let p = 0; p < w * h; p++) candidate[p] = keepIds.has(label[p]) ? 1 : 0;
  // v2.6.0: salient picked the background — seed points on the real object
  const fixedCand = fixMaskPolarity(candidate, rgba, w, h, points);
  if (fixedCand !== candidate) {
    candidate = fixedCand;
    const foc = targetFocus(candidate, w, h);
    points.length = 0;
    if (foc && foc.seeds.length) points.push(...foc.seeds.slice(0, 4));
  }
  if (!points.length) points.push({ x: 0.5, y: 0.5 });
  const negatives = [];
  const negPool = [];
  for (let y = 0; y < h; y += 3) for (let x = 0; x < w; x += 3) {
    const p = y * w + x;
    if ((hand && hand[p]) || (salient[p] * scale > 0.55 && skin[p]))
      negPool.push({ x: x / w, y: y / h });
  }
  for (let n = 0; n < 4 && negPool.length; n++) {
    let best = null, bs = -1e18;
    for (const q of negPool) {
      const dmin = Math.min(...points.concat(negatives)
        .map(pt => Math.hypot(q.x - pt.x, q.y - pt.y)));
      const score = dmin - 0.15 * Math.hypot(q.x - 0.5, q.y - 0.5);
      if (score > bs) { bs = score; best = q; }
    }
    if (best && bs > 0.14) negatives.push(best); else break;
  }
  for (const c of [{ x: 0.04, y: 0.04 }, { x: 0.96, y: 0.04 }, { x: 0.04, y: 0.96 }, { x: 0.96, y: 0.96 }])
    if (points.every(pt => Math.hypot(c.x - pt.x, c.y - pt.y) > 0.2) &&
        salient[Math.floor(c.y * h) * w + Math.floor(c.x * w)] * scale < 0.4)
      negatives.push(c);
  // v1.2.1: explicit negatives on ceiling/background blocks and the
  // low-salient top strip, so SAM is told "not the ceiling"
  for (const c of comps.filter(isBgBlock).sort((a, b) => b.size - a.size).slice(0, 2)) {
    const q = { x: c.cx / w, y: c.cy / h };
    if (points.every(pt => Math.hypot(q.x - pt.x, q.y - pt.y) > 0.12) &&
        negatives.every(pt => Math.hypot(q.x - pt.x, q.y - pt.y) > 0.08))
      negatives.push(q);
  }
  for (const q of backgroundNegatives(null, w, h, points, salient))
    if (negatives.every(pt => Math.hypot(q.x - pt.x, q.y - pt.y) > 0.08))
      negatives.push(q);
  return { points: points.slice(0, 4), negatives: negatives.slice(0, 8), candidate, skin };
}

/* v1.4.1: tight piece bounds with padding, for preview/PNG crop so the
   piece fills the frame instead of sitting small at the photo's bottom */
function maskBBox(mask, w, h, padFrac) {
  let minX=w,minY=h,maxX=-1,maxY=-1;
  for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(mask[y*w+x]){
    if(x<minX)minX=x; if(x>maxX)maxX=x; if(y<minY)minY=y; if(y>maxY)maxY=y;}
  if(maxX<0)return null;
  const pad=Math.max(6,Math.round(Math.max(maxX-minX+1,maxY-minY+1)*(padFrac==null?0.05:padFrac)));
  minX=Math.max(0,minX-pad); minY=Math.max(0,minY-pad);
  maxX=Math.min(w-1,maxX+pad); maxY=Math.min(h-1,maxY+pad);
  return {x:minX,y:minY,w:maxX-minX+1,h:maxY-minY+1};
}

/* ---------- v1.6.0 orbit video / multi-photo reconstruction ----------
   Ahmed: «اجعل البرنامج يجسم تجسيم حقيقي... واضف ما يلزم من مهارات
   تحليل ودقه» + multi-angle photos saved in projects. Free on-device:
   sharp-frame selection from an orbit video, silhouette tracking across
   views, depth fusion weighted by view angle (side views carry true
   thickness, the back view is mirrored onto the underside), silhouette
   union so parts seen only from another angle (pole, nut, back arms)
   join the model, and a thickness estimate from silhouette-width
   variation around the orbit. Honest limit: without camera calibration
   / a GPU reconstruction model this is visual-hull-style fusion, not
   photogrammetry; voids and arms are preserved, the back is informed
   by the back frames instead of invented from one photo. */
function frameSharpness(rgba, w, h) {
  // Laplacian energy on a stride grid — picks clear frames, rejects blur
  let s = 0, n = 0;
  const lum = (x, y) => { const i = (y * w + x) * 4; return 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]; };
  for (let y = 2; y < h - 2; y += 3) for (let x = 2; x < w - 2; x += 3) {
    const lap = 4 * lum(x, y) - lum(x - 2, y) - lum(x + 2, y) - lum(x, y - 2) - lum(x, y + 2);
    s += lap * lap; n++;
  }
  return n ? s / n : 0;
}
function selectOrbitFrames(cands, maxN) {
  // cands: [{t, sharp}] in time order. Keep maxN clear frames spread
  // around the whole orbit: split into maxN time bins, sharpest per bin.
  if (!cands.length) return [];
  maxN = Math.max(1, Math.min(maxN || 8, cands.length));
  const t0 = cands[0].t, t1 = cands[cands.length - 1].t, span = Math.max(1e-6, t1 - t0);
  const bins = Array.from({ length: maxN }, () => null);
  for (const c of cands) {
    const b = Math.min(maxN - 1, Math.floor((c.t - t0) / span * maxN));
    if (!bins[b] || c.sharp > bins[b].sharp) bins[b] = c;
  }
  return bins.filter(Boolean);
}
function silhouetteProfile(mask, w, h) {
  const bb = maskBBox(mask, w, h, 0);
  if (!bb) return null;
  const rows = new Float32Array(bb.h);
  for (let y = 0; y < bb.h; y++) {
    let mn = w, mx = -1;
    for (let x = 0; x < w; x++) if (mask[(bb.y + y) * w + x]) { if (x < mn) mn = x; if (x > mx) mx = x; }
    rows[y] = mx >= 0 ? (mx - mn + 1) / bb.w : 0;
  }
  return { bbox: bb, rows, aspect: bb.w / Math.max(1, bb.h) };
}
function orbitThicknessRatio(profiles) {
  // Width of the silhouette swings as the camera orbits: narrowest view
  // approximates true thickness, widest the face width.
  const widths = (profiles || []).filter(Boolean).map(p => p.bbox.w / Math.max(1, p.bbox.h));
  if (widths.length < 2) return null;
  const mx = Math.max(...widths), mn = Math.min(...widths);
  return mx > 0 ? Math.min(1, Math.max(0.08, mn / mx)) : null;
}
function resizeMaskNearest(mask, w, h, tw, th) {
  const out = new Uint8Array(tw * th);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++)
    out[y * tw + x] = mask[Math.min(h - 1, (y * h / th) | 0) * w + Math.min(w - 1, (x * w / tw) | 0)] ? 1 : 0;
  return out;
}
function maskCentroid(mask,w,h){let sx=0,sy=0,n=0;for(let y=0;y<h;y++)for(let x=0;x<w;x++)if(mask[y*w+x]){sx+=x;sy+=y;n++;}return n?{x:sx/n,y:sy/n,n}:null;}
function alignMaskTo(mask, w, h, mainMask, tw, th) {
  // v2.1.0 alignment: height scale + CENTROID registration (not bbox
  // corner), so the same part photographed closer/farther/off-centre
  // from each angle lands on itself instead of assembling shifted.
  const a = maskBBox(mask, w, h, 0), b = maskBBox(mainMask, tw, th, 0);
  const out = new Uint8Array(tw * th);
  if (!a || !b) return out;
  const ca=maskCentroid(mask,w,h), cb=maskCentroid(mainMask,tw,th);
  const sc = b.h / Math.max(1, a.h);
  const aw = Math.max(1, Math.round(a.w * sc));
  const ox = Math.round((cb?cb.x:b.x+b.w/2) - (ca?(ca.x-a.x)*sc:aw/2));
  const oy = Math.round((cb?cb.y:b.y+b.h/2) - (ca?(ca.y-a.y)*sc:b.h/2));
  for (let y = 0; y < b.h; y++) for (let x = 0; x < aw; x++) {
    const sx = a.x + Math.min(a.w - 1, (x / sc) | 0), sy = a.y + Math.min(a.h - 1, (y / sc) | 0);
    const tx = ox + x, ty = oy + y;
    if (tx >= 0 && ty >= 0 && tx < tw && ty < th && mask[sy * w + sx]) out[ty * tw + tx] = 1;
  }
  return out;
}
function fuseSilhouettes(mainMask, w, h, extras) {
  // Union with other views' aligned silhouettes. Additions must touch
  // (within a few px) the growing union — a detached background blob in
  // one frame can never join the piece.
  const out = Uint8Array.from(mainMask);
  // protect interior voids of the main view (clamp opening): flood the
  // exterior background from the border; enclosed non-mask = void, and
  // no other view may fill it (back silhouette is solid there).
  const exterior = new Uint8Array(w * h), stack = [];
  for (let x = 0; x < w; x++) { stack.push(x, (h - 1) * w + x); }
  for (let y = 0; y < h; y++) { stack.push(y * w, y * w + w - 1); }
  while (stack.length) {
    const q = stack.pop();
    if (exterior[q] || mainMask[q]) continue;
    exterior[q] = 1;
    const x = q % w, y = (q / w) | 0;
    if (x > 0) stack.push(q - 1); if (x < w - 1) stack.push(q + 1);
    if (y > 0) stack.push(q - w); if (y < h - 1) stack.push(q + w);
  }
  let added = 0;
  for (const e of extras || []) {
    if (!e || !e.mask) continue;
    // v2.1.0: side/back silhouettes must NOT widen the front shape
    // (that was the wrong assembly); they shape thickness/back only.
    if (e.angleDeg != null) { const ad=((e.angleDeg%360)+360)%360; if (ad>65 && ad<295) continue; }
    const al = alignMaskTo(e.mask, e.w || w, e.h || h, mainMask, w, h);
    const near = dilate(out, w, h, 3);
    for (let p = 0; p < w * h; p++) if (al[p] && !out[p] && near[p] && exterior[p]) { out[p] = 1; added++; }
  }
  return { mask: out, added };
}
function fuseOrbitDepths(depth, mask, w, h, extras) {
  // extras: [{d, angleDeg, mask, w, h}] depth maps already resized to w,h.
  // Side views (~90/270deg) carry real thickness -> strongest weight.
  // Back view (~180deg) is mirrored horizontally before fusion.
  const out = Float32Array.from(depth);
  const acc = new Float32Array(w * h), wsum = new Float32Array(w * h);
  for (const e of extras || []) {
    if (!e || !e.d) continue;
    const ang = ((e.angleDeg == null ? 45 : e.angleDeg) % 360 + 360) % 360;
    const side = Math.abs(Math.sin(ang * Math.PI / 180));       // 1 at side, 0 front/back
    const weight = 0.55 + 0.75 * side;
    const mirror = ang > 120 && ang < 240;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const p = y * w + x; if (!mask[p]) continue;
      const sx = mirror ? (w - 1 - x) : x;
      const v = Math.min(1, e.d[y * w + sx] * (1 + 0.18 * side));
      acc[p] += v * weight; wsum[p] += weight;
    }
  }
  for (let p = 0; p < w * h; p++) {
    if (!mask[p]) { out[p] = 0; continue; }
    if (wsum[p] > 0) {
      const fused = acc[p] / wsum[p];
      out[p] = Math.min(1, Math.max(out[p] * 0.45 + fused * 0.65, out[p]));
    }
  }
  return out;
}

function inpaintAddedColors(rgba, mainMask, fusedMask, w, h) {
  // Parts added from other angles have background colour in the main
  // photo; paint them with the nearest piece colour instead (black
  // holder stays black, never green/pink background).
  const out = Uint8ClampedArray.from(rgba);
  const src = new Int32Array(w * h).fill(-1), queue = [];
  for (let p = 0; p < w * h; p++) if (mainMask[p]) {
    const i = p * 4, mx = Math.max(rgba[i], rgba[i + 1], rgba[i + 2]);
    const redPad = rgba[i] > 65 && rgba[i] > rgba[i + 1] * 1.55;
    if (mx < 130 || redPad) { src[p] = p; queue.push(p); }
  }
  if (!queue.length) for (let p = 0; p < w * h; p++) if (mainMask[p]) { src[p] = p; queue.push(p); }
  for (let qi = 0; qi < queue.length; qi++) {
    const q = queue[qi], x = q % w, y = (q / w) | 0;
    for (const [dx, dy] of [[1,0],[-1,0],[0,1],[0,-1]]) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= w || yy >= h) continue;
      const p = yy * w + xx;
      if (src[p] < 0 && fusedMask[p]) { src[p] = src[q]; queue.push(p); }
    }
  }
  for (let p = 0; p < w * h; p++) if (fusedMask[p] && !mainMask[p] && src[p] >= 0) {
    out[p * 4] = rgba[src[p] * 4]; out[p * 4 + 1] = rgba[src[p] * 4 + 1]; out[p * 4 + 2] = rgba[src[p] * 4 + 2];
  }
  return out;
}

/* v1.7.0 iPhone subject lift: PNG transparency IS the golden mask.
   Alpha>=128 is piece, alpha<128 is background — no AI re-segmentation
   that could distort Apple's clean cut. Only feather-edge cleanup:
   drop specks (<0.05% and not the largest part) and fill pinholes
   (<=0.02% of image); real voids between clamp arms stay open. */
function alphaMask(rgba, w, h) {
  const n = w * h, mask = new Uint8Array(n);
  let transparent = 0, semi = 0;
  for (let p = 0; p < n; p++) {
    const a = rgba[p * 4 + 3];
    if (a < 128) { transparent++; if (a > 8) semi++; }
    else { mask[p] = 1; if (a < 247) semi++; }
  }
  const transparentRatio = transparent / n;
  if (transparentRatio < 0.01) return { mask: null, hasAlpha: false, coverage: 0, transparentRatio };
  const { label, comps } = components(mask, w, h);
  const largest = comps.reduce((m, c) => Math.max(m, c.size), 0);
  const speckMax = Math.max(12, n * 0.0005);
  for (const c of comps) if (c.size < speckMax && c.size < largest)
    for (let p = 0; p < n; p++) if (label[p] === c.id) mask[p] = 0;
  // fill pinholes only: background components not touching border, tiny
  const inv = new Uint8Array(n);
  for (let p = 0; p < n; p++) inv[p] = mask[p] ? 0 : 1;
  const bg = components(inv, w, h);
  const holeMax = Math.max(8, n * 0.0002);
  for (const c of bg.comps)
    if (!c.borderN && c.size <= holeMax)
      for (let p = 0; p < n; p++) if (bg.label[p] === c.id) mask[p] = 1;
  let count = 0; for (let p = 0; p < n; p++) count += mask[p];
  return { mask, hasAlpha: true, coverage: count / n, transparentRatio, semiRatio: semi / n };
}

/* ===== v2.0.0 VOLUMETRIC model — Ahmed: "when I turn it to the other
   side it looks cut; I want the complete piece from every angle, as if
   truly real". The old model was a front heightfield shell: capped
   depth, flattened underside — a cut relief, not a body.
   Now: visual-hull voxel carving. Every view's silhouette votes on
   every voxel; a voxel survives only where the silhouettes agree, so
   back and sides are sculpted from the back/side photos themselves.
   One photo alone still gets a complete rounded body (symmetric
   thickness profile), never a flat cut back. Surface-nets extraction
   gives a smooth watertight mesh; each vertex is coloured by the view
   that actually saw that face. Free, on-device / Ahmed's PC. */
const SECTOR_AR = ['أمام', 'أمام-يمين', 'يمين', 'ظهر-يمين', 'ظهر', 'ظهر-يسار', 'يسار', 'أمام-يسار'];
function coverageReport(anglesDeg) {
  const sectors = new Array(8).fill(false);
  for (const a of anglesDeg || []) {
    const ang = ((a % 360) + 360) % 360;
    sectors[Math.round(ang / 45) % 8] = true;
  }
  const missing = SECTOR_AR.filter((_, i) => !sectors[i]);
  const have = sectors.filter(Boolean).length;
  const back = sectors[3] || sectors[4] || sectors[5];
  const sides = sectors[2] && sectors[6];
  return {
    sectors, missing, have, percent: Math.round(have / 8 * 100),
    backComplete: !!back, sidesComplete: !!sides,
    complete: have >= 6 && back,
    hint: have <= 1 ? 'صورة واحدة: جسم مكتمل متناظر، ولظهر حقيقي صوّر الظهر والجانبين'
      : !back ? 'ينقص الظهر: صوّر القطعة من الخلف ليكتمل المجسّم'
      : !sides ? 'ينقص جانب: صوّر اليمين واليسار لسماكة حقيقية'
      : have >= 6 ? 'تغطية ممتازة — المجسّم مكتمل من كل الزوايا ✅'
      : 'تغطية جيدة — زوايا إضافية ترفع الدقة'
  };
}
function prepView(v) {
  const bb = maskBBox(v.mask, v.w, v.h, 0);
  if (!bb) return null;
  // soft mask (blurred) so a 1-2px mask error never carves a bite
  const soft = blur(Float32Array.from(v.mask), v.w, v.h, 2);
  const ang = (((v.angleDeg || 0) % 360) + 360) % 360;
  return {
    mask: v.mask, soft, rgba: v.rgba || null, w: v.w, h: v.h, bb,
    ang, cos: Math.cos(ang * Math.PI / 180), sin: Math.sin(ang * Math.PI / 180),
    cx: bb.x + bb.w / 2, top: bb.y, scale: 1 / Math.max(1, bb.h),
    widthRatio: bb.w / Math.max(1, bb.h)
  };
}
function sampleSoft(v, u, vv) { // u,vv in height units, v: 0 top..1 bottom
  const x = Math.round(v.cx + u / v.scale), y = Math.round(v.top + vv / v.scale);
  if (x < 0 || y < 0 || x >= v.w || y >= v.h) return 0;
  return v.soft[y * v.w + x];
}
function sampleColor(v, u, vv) {
  if (!v.rgba) return null;
  let x = Math.round(v.cx + u / v.scale), y = Math.round(v.top + vv / v.scale);
  x = Math.max(0, Math.min(v.w - 1, x)); y = Math.max(0, Math.min(v.h - 1, y));
  // if the projected pixel fell just outside the mask, search a small
  // ring for a piece pixel so colours never come from the background
  for (let r = 0; r <= 6; r += 2) {
    for (let dy = -r; dy <= r; dy += Math.max(1, r)) for (let dx = -r; dx <= r; dx += Math.max(1, r)) {
      const xx = x + dx, yy = y + dy;
      if (xx < 0 || yy < 0 || xx >= v.w || yy >= v.h) continue;
      const p = yy * v.w + xx;
      if (v.mask[p]) { const i = p * 4; return liftColor(v.rgba[i], v.rgba[i + 1], v.rgba[i + 2]); }
    }
  }
  const i = (y * v.w + x) * 4;
  return liftColor(v.rgba[i], v.rgba[i + 1], v.rgba[i + 2]);
}
function mask0Safe(v){return v.mask;}
function buildVolumeMesh(viewsIn, opts) {
  opts = Object.assign({ widthMM: 60, depthMM: 16, grid: 96, smooth: 0.35, detail: 0.35 }, opts || {});
  const raw = (viewsIn || []).filter(v => v && v.mask);
  if (!raw.length) throw new Error('no views');
  const angOf = v => (((v.angleDeg || 0) % 360) + 360) % 360;
  const front = raw.reduce((a, b) => (Math.min(angOf(a), 360 - angOf(a)) <= Math.min(angOf(b), 360 - angOf(b)) ? a : b));
  const extras = raw.filter(v => v !== front);
  const back = extras.filter(v => Math.abs(angOf(v) - 180) <= 65)
    .sort((a, b) => Math.abs(angOf(a) - 180) - Math.abs(angOf(b) - 180))[0] || null;
  const sides = extras.filter(v => Math.abs(Math.abs(Math.sin(angOf(v) * Math.PI / 180)) - 1) < 0.5);
  const W = front.w, H = front.h;
  const understanding=understandObject(front.rgba,front.mask,W,H);
  // parts seen only from other angles join the silhouette (touching only)
  let mask = front.mask, rgba = front.rgba;
  if (extras.length) {
    const fused = fuseSilhouettes(front.mask, W, H, extras);
    if (fused.added > 0) {
      mask = fused.mask;
      if (rgba) rgba = inpaintAddedColors(front.rgba, front.mask, mask, W, H);
    }
  }
  if(isPlateUnderstanding(understanding))mask=fillSmallHoles(mask,W,H); // reflective neck pinhole, tine gaps / gear bore are large and stay
  let depth = estimateDepth(front.rgba || new Uint8ClampedArray(W * H * 4), mask, W, H, opts.detail);
  if (extras.length) {
    const ex = extras.map(v => ({
      d: resizeMaskNearest(estimateDepth(v.rgba || new Uint8ClampedArray(v.w * v.h * 4), v.mask, v.w, v.h, opts.detail), v.w, v.h, W, H),
      angleDeg: angOf(v)
    }));
    // resizeMaskNearest thresholds to 0/1 — use it only as shape hint via
    // proper float resize below instead
    for (let i = 0; i < ex.length; i++) {
      const v = extras[i];
      const d0 = estimateDepth(v.rgba || new Uint8ClampedArray(v.w * v.h * 4), v.mask, v.w, v.h, opts.detail);
      ex[i].d = alignDepthTo(d0, v.mask, v.w, v.h, mask, W, H); // v2.1.0 centroid-aligned
    }
    depth = fuseOrbitDepths(depth, mask, W, H, ex);
  }
  // rounded complete body: strong edge roll on BOTH domes so turning
  // the piece never shows a flat cut face
  const dist = distanceTransform(mask, W, H);
  const bb = maskBBox(mask, W, H, 0);
  const diag = bb ? Math.hypot(bb.w, bb.h) : Math.max(W, H);
  const isFlat=isPlateUnderstanding(understanding); // v2.8.0 gear disc, no dome
  const rollRef = Math.max(4, diag * 0.045);
  for (let p = 0; p < W * H; p++) if (mask[p]) {
    if(isFlat){if(understanding.kind!=='gear')depth[p]=0.90;continue;} // fork constant; gear keeps disc+hub profile, no dome
    const roll = 0.30 + 0.70 * (1 - Math.exp(-dist[p] / rollRef));
    depth[p] = Math.min(1, Math.max(0.16, depth[p] * roll / 0.85));
  }
  // true thickness per row from side silhouettes (side width = depth)
  const heightMM = bb ? opts.widthMM * bb.h / Math.max(1, bb.w) : opts.widthMM;
  const baseDepthMM = isFlat?plateCapMM(opts.widthMM,understanding):Math.max(opts.depthMM || 16, opts.widthMM * 0.34);
  const depthMap = new Float32Array(W * H).fill(baseDepthMM);
  if (sides.length && bb) {
    const rowMM = new Float32Array(H).fill(0), rowN = new Float32Array(H);
    for (const sv of sides) {
      const sb = maskBBox(sv.mask, sv.w, sv.h, 0); if (!sb) continue;
      for (let y = 0; y < sb.h; y++) {
        let mn = sv.w, mx = -1;
        for (let x = 0; x < sv.w; x++) if (sv.mask[(sb.y + y) * sv.w + x]) { if (x < mn) mn = x; if (x > mx) mx = x; }
        if (mx < 0) continue;
        const fy = Math.min(H - 1, bb.y + Math.round(y / sb.h * bb.h));
        rowMM[fy] += (mx - mn + 1) / sb.h * heightMM; rowN[fy]++;
      }
    }
    let last = baseDepthMM;
    const smoothRow = new Float32Array(H);
    for (let y = 0; y < H; y++) { if (rowN[y]) last = rowMM[y] / rowN[y]; smoothRow[y] = last; }
    for (let pass = 0; pass < 2; pass++) {
      const src = Float32Array.from(smoothRow);
      for (let y = 0; y < H; y++) {
        let s = 0, n = 0;
        for (let d = -6; d <= 6; d++) { const yy = y + d; if (yy >= 0 && yy < H) { s += src[yy]; n++; } }
        smoothRow[y] = s / n;
      }
    }
    for (let y = 0; y < H; y++) {
      const t = isFlat?Math.min(plateCapMM(opts.widthMM,understanding)*1.25,smoothRow[y]):Math.max(4, Math.min(opts.widthMM * 0.6, smoothRow[y]));
      const blended = baseDepthMM * 0.35 + t * 0.65;
      for (let x = 0; x < W; x++) depthMap[y * W + x] = blended;
    }
  }
  // sculpted back from the back photo (mirrored), colours included
  let backDepth = null, backColorAt = null;
  if (back && bb) {
    const bd0 = estimateDepth(back.rgba || new Uint8ClampedArray(back.w * back.h * 4), back.mask, back.w, back.h, opts.detail);
    const bbb = maskBBox(back.mask, back.w, back.h, 0);
    if (bbb) {
      backDepth = new Float32Array(W * H);
      const mapXY = (x, y) => {
        const u = (x - bb.x) / Math.max(1, bb.w), v = (y - bb.y) / Math.max(1, bb.h);
        return [Math.round(bbb.x + (1 - u) * bbb.w), Math.round(bbb.y + v * bbb.h)];
      };
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        if (!mask[y * W + x]) continue;
        const [bx, by] = mapXY(x, y);
        let val = depth[y * W + x];
        if (bx >= 0 && by >= 0 && bx < back.w && by < back.h && back.mask[by * back.w + bx])
          val = Math.max(0.16, bd0[by * back.w + bx]);
        backDepth[y * W + x] = val;
      }
      if (back.rgba) backColorAt = (x, y) => {
        const [bx0, by0] = mapXY(x, y);
        for (let r = 0; r <= 8; r += 2)
          for (let dy = -r; dy <= r; dy += Math.max(1, r)) for (let dx = -r; dx <= r; dx += Math.max(1, r)) {
            const bx = bx0 + dx, by = by0 + dy;
            if (bx < 0 || by < 0 || bx >= back.w || by >= back.h) continue;
            const p = by * back.w + bx;
            if (back.mask[p]) { const i = p * 4; return liftColor(back.rgba[i], back.rgba[i + 1], back.rgba[i + 2]); }
          }
        return null;
      };
    }
  }
  const mesh = buildMesh(mask, depth, W, H, {
    widthMM: opts.widthMM, depthMM: isFlat?baseDepthMM:Math.max(baseDepthMM, opts.widthMM * 0.4),
    baseMM: 0, grid: Math.round(opts.grid * (isFlat?2.1:1.7)), smooth: isFlat?Math.min(opts.smooth,0.18):opts.smooth, rgba,
    volumetric: true, depthMap, backDepth, backColorAt, understanding
  });
  mesh.stats.volumetric = true;
  mesh.stats.views = raw.length;
  mesh.stats.coverage = coverageReport(raw.map(angOf));
  mesh.stats.backFromPhoto = !!back;
  return mesh;
}

/* ===== v2.1.0 drag-select + aligned depth =====
   Ahmed: drag across/around the piece parts to choose ALL of them at
   once. Lasso (closed path) or thick stroke (open path): candidate
   pixels inside that are not skin and whose colour is close to the
   piece colours sampled inside the drag join as whole components. */
function alignDepthTo(d, mask, w, h, mainMask, tw, th) {
  const a = maskBBox(mask, w, h, 0), b = maskBBox(mainMask, tw, th, 0);
  const out = new Float32Array(tw * th);
  if (!a || !b) return out;
  const ca = maskCentroid(mask, w, h), cb = maskCentroid(mainMask, tw, th);
  const sc = b.h / Math.max(1, a.h);
  const ox = (cb ? cb.x : b.x + b.w / 2) - (ca ? (ca.x - a.x) * sc : a.w * sc / 2);
  const oy = (cb ? cb.y : b.y + b.h / 2) - (ca ? (ca.y - a.y) * sc : b.h / 2);
  for (let y = 0; y < th; y++) for (let x = 0; x < tw; x++) {
    const sx = Math.round(a.x + (x - ox) / sc), sy = Math.round(a.y + (y - oy) / sc);
    if (sx >= 0 && sy >= 0 && sx < w && sy < h && mask[sy * w + sx]) out[y * tw + x] = d[sy * w + sx];
  }
  return out;
}
function dragSelect(rgba, mask, path, w, h, mode) {
  const out = Uint8Array.from(mask);
  if (!path || path.length < 2) return { mask: out, changed: 0 };
  const closed = Math.hypot(path[0].x - path[path.length - 1].x, path[0].y - path[path.length - 1].y) < Math.max(18, w * 0.06) && path.length >= 4;
  const inside = new Uint8Array(w * h);
  if (closed) {
    let mnx = w, mxx = 0, mny = h, mxy = 0;
    for (const q of path) { mnx = Math.min(mnx, q.x); mxx = Math.max(mxx, q.x); mny = Math.min(mny, q.y); mxy = Math.max(mxy, q.y); }
    for (let y = Math.max(0, mny | 0); y <= Math.min(h - 1, mxy | 0); y++)
      for (let x = Math.max(0, mnx | 0); x <= Math.min(w - 1, mxx | 0); x++) {
        let c = false;
        for (let i = 0, j = path.length - 1; i < path.length; j = i++) {
          const a = path[i], b = path[j];
          if ((a.y > y) !== (b.y > y) && x < (b.x - a.x) * (y - a.y) / (b.y - a.y) + a.x) c = !c;
        }
        if (c) inside[y * w + x] = 1;
      }
  }
  const stroke = new Uint8Array(w * h), R = Math.max(7, Math.round(w * 0.028));
  for (let i = 0; i < path.length; i++) {
    const a = path[i], b = path[Math.min(path.length - 1, i + 1)];
    const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 3));
    for (let s2 = 0; s2 <= steps; s2++) {
      const cx = a.x + (b.x - a.x) * s2 / steps, cy = a.y + (b.y - a.y) * s2 / steps;
      for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
        if (dx * dx + dy * dy > R * R) continue;
        const x = Math.round(cx + dx), y = Math.round(cy + dy);
        if (x >= 0 && y >= 0 && x < w && y < h) stroke[y * w + x] = 1;
      }
    }
  }
  const region = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) region[p] = (closed ? inside[p] : stroke[p]) ? 1 : 0;
  let changed = 0;
  if (mode === 'remove') {
    const { label, comps } = components(mask, w, h);
    const hit = new Set();
    for (let p = 0; p < w * h; p++) if (region[p] && label[p] >= 0) hit.add(label[p]);
    // whole touched components go, but a huge main component only
    // loses the dragged area (never delete the whole piece by accident)
    const total = mask.reduce((a, v) => a + v, 0);
    for (let p = 0; p < w * h; p++) if (out[p]) {
      const comp = comps.find(c => c.id === label[p]);
      if ((hit.has(label[p]) && comp && comp.size < total * 0.55) || region[p]) { out[p] = 0; changed++; }
    }
    return { mask: out, changed };
  }
  const skin = skinMask(rgba, w, h);
  // piece colours sampled from existing mask inside region, else path
  const samples = [];
  for (let p = 0; p < w * h && samples.length < 4000; p += 3)
    if (region[p] && mask[p]) samples.push([rgba[p * 4], rgba[p * 4 + 1], rgba[p * 4 + 2]]);
  if (samples.length < 20) for (const q of path) {
    const x = Math.max(0, Math.min(w - 1, q.x | 0)), y = Math.max(0, Math.min(h - 1, q.y | 0)), p = y * w + x;
    if (!skin[p]) samples.push([rgba[p * 4], rgba[p * 4 + 1], rgba[p * 4 + 2]]);
  }
  if (!samples.length) return { mask: out, changed: 0 };
  const cand = new Uint8Array(w * h);
  for (let p = 0; p < w * h; p++) {
    if (!region[p] || skin[p]) continue;
    if (mask[p]) { cand[p] = 1; continue; }
    const r = rgba[p * 4], g = rgba[p * 4 + 1], b = rgba[p * 4 + 2];
    let best = 1e18;
    for (let i = 0; i < samples.length; i += Math.max(1, (samples.length / 120) | 0)) {
      const d = (r - samples[i][0]) ** 2 + (g - samples[i][1]) ** 2 + (b - samples[i][2]) ** 2;
      if (d < best) best = d;
    }
    const brightBg = Math.min(r, g, b) > 205 && Math.max(r, g, b) - Math.min(r, g, b) < 28;
    if (best < 95 * 95 && !brightBg) cand[p] = 1;
  }
  const { label, comps } = components(cand, w, h);
  const keep = new Set();
  for (const c of comps) if (c.size >= Math.max(24, w * h * 0.0004)) keep.add(c.id);
  for (let p = 0; p < w * h; p++) if (cand[p] && keep.has(label[p]) && !out[p]) { out[p] = 1; changed++; }
  return { mask: out, changed };
}


/* v2.13.0 dense points: Ahmed — programs put very many points just by
   swiping over the body, drawing its boundary with high precision and
   lifting the whole body. denseBoundaryPoints returns hundreds of
   contour points; denseSwipeSeeds samples a swipe path into many seeds. */
function denseBoundaryPoints(mask, w, h, step) {
  const pts = []; const s = Math.max(1, step || 2);
  for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
    const i = y * w + x;
    if (mask[i] && (!mask[i-1] || !mask[i+1] || !mask[i-w] || !mask[i+w])) {
      if ((x + y) % s === 0) pts.push({ x: x / w, y: y / h });
    }
  }
  return pts;
}
function denseSwipeSeeds(path, w, h, maxSeeds) {
  if (!path || path.length < 2) return [];
  const seeds = []; const spacing = Math.max(6, Math.min(w, h) * 0.03);
  let acc = spacing;
  for (let i = 1; i < path.length; i++) {
    const a = path[i-1], b = path[i];
    const d = Math.hypot(b.x - a.x, b.y - a.y); acc += d;
    if (acc >= spacing) { acc = 0; seeds.push({ x: b.x / w, y: b.y / h }); }
  }
  const cap = maxSeeds || 28;
  if (seeds.length <= cap) return seeds;
  const out = [];
  for (let i = 0; i < cap; i++) out.push(seeds[Math.floor(i * seeds.length / cap)]);
  return out;
}

const api = { denseBoundaryPoints, denseSwipeSeeds, humanMask, humanInfo, filterHumanComponents, pointsAxis, farAxisInfo, dropFarAxisComponents, headOutsideInfo, completeAxisObject, trackTemplate, wholeObjectInfo, completeWholeObject, purgeBackground, backgroundResidualInfo, polarityInfo, fixMaskPolarity, extractObjectFromBackground, borderColourModel, flatThinInfo, flatDepthCapMM, gearInfo, gearDepthCapMM, plateCapMM, targetFocus, understandObject, meshQualityGate, tablePlaneInfo, stripTablePlane, dragSelect, alignDepthTo, maskCentroid, buildVolumeMesh, coverageReport, backgroundSwallowInfo, stripBackgroundSwallow, alphaMask, inpaintAddedColors, frameSharpness, selectOrbitFrames, silhouetteProfile, orbitThicknessRatio, resizeMaskNearest, alignMaskTo, fuseSilhouettes, fuseOrbitDepths, maskBBox, dropDetachedComponents, detachedInfo, backgroundNegatives, strictSkinMask, removeFingers, dropBoundarySkin, inpaintSkin, fillInteriorHoles, handMaskFromLandmarks, mergeMasks, maskStats, maskQuality, refineMask, candidatePointsV2, segment, skinMask, candidatePoints, chooseMask, postProcess, refineSalient, fillHoles, fillSmallHoles, components, morph, keepComponent, estimateDepth, buildMesh, meshStats, EXPORTERS, crc32, zipStore };
if (typeof module !== 'undefined' && module.exports) module.exports = api;
global.SpCamEngine = api;
})(typeof window !== 'undefined' ? window : globalThis);
