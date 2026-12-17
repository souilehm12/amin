// يعمل الذكاء الاصطناعي هنا، في خيط منفصل، حتى لا تتجمد الصفحة.
const ORT = 'https://cdn.jsdelivr.net/npm/onnxruntime-web@1.27.0/dist/';
const HF = 'https://huggingface.co/';
const MODELS = {
  high: { url: HF + 'runes/birefnet-lite-webgpu/resolve/d553b221039609f1ab170e3c2e651b59f363c98a/birefnet_lite_webgpu_fp16.onnx', gpuOnly: true },
  fast: { url: HF + 'onnx-community/ormbg-ONNX/resolve/034e2d884afbab897e10e78fc5bb566b29533fd6/onnx/model_fp16.onnx' },
  // cpu: GFPGAN returns a corrupted grey image on some WebGPU devices (seen on Intel UHD 730)
  face: { cpu: true, url: HF + 'sidkonduru/gfpgan-v1.4-onnx/resolve/3777aaa98f90f704884e977670d8abfc15ede03f/gfpgan14-fp16.onnx' },
  detect: { url: HF + 'opencv/face_detection_yunet/resolve/3cc26e7f1014a5ee5d74a42acee58bafc9d0a310/face_detection_yunet_2023mar.onnx', cpu: true },
};

let ort;
const sessions = {};
const say = (stage, extra) => postMessage({ type: 'progress', stage, ...extra });

async function fetchModel(url) {
  const cache = await caches.open('safaa-models-v1').catch(() => null);
  const hit = await cache?.match(url);
  if (hit) return new Uint8Array(await hit.arrayBuffer());
  let res;
  try { res = await fetch(url); } catch { throw new Error('network'); }
  if (!res.ok) throw new Error('network');
  const total = +res.headers.get('content-length') || 0;
  const chunks = [];
  let loaded = 0, last = 0;
  const reader = res.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      loaded += value.length;
      if (loaded - last > 5e5) { last = loaded; say('download', { loaded, total }); }
    }
  } catch { throw new Error('network'); }
  if (total && loaded !== total) throw new Error('network');
  const buf = new Uint8Array(loaded);
  let o = 0;
  for (const c of chunks) { buf.set(c, o); o += c.length; }
  // إن لم تكفِ مساحة التخزين نكمل دون حفظ
  await cache?.put(url, new Response(buf)).catch(() => {});
  return buf;
}

async function session(name, gpu) {
  if (sessions[name]) return sessions[name];
  if (!ort) {
    try { ort = await import(ORT + 'ort.webgpu.min.mjs'); } catch { throw new Error('network'); }
    ort.env.wasm.wasmPaths = ORT;
    ort.env.wasm.numThreads = self.crossOriginIsolated ? Math.min(8, navigator.hardwareConcurrency || 4) : 1;
    ort.env.logLevel = 'error';
  }
  const m = MODELS[name];
  const bytes = await fetchModel(m.url);
  say('load');
  const useGpu = gpu && !m.cpu;
  const s = await ort.InferenceSession.create(bytes, { executionProviders: [useGpu ? 'webgpu' : 'wasm'], logSeverityLevel: 3 });
  return (sessions[name] = s);
}

const canvas = (w, h) => {
  const c = new OffscreenCanvas(w, h);
  const ctx = c.getContext('2d', { willReadFrequently: true });
  ctx.imageSmoothingQuality = 'high';
  return ctx;
};
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

function toCHW(px, n, f) {
  const out = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) for (let c = 0; c < 3; c++) out[c * n + i] = f(px[i * 4 + c], c);
  return out;
}

async function infer(s, data, dims) {
  const input = new ort.Tensor('float32', data, dims);
  const res = await s.run({ [s.inputNames[0]]: input });
  return res;
}

/* ---------- إزالة الخلفية ---------- */

function boxBlur(src, w, h, r) {
  const tmp = new Float32Array(src.length), out = new Float32Array(src.length);
  const pass = (a, b, n, lines, step, lineStep) => {
    for (let l = 0; l < lines; l++) {
      const o = l * lineStep;
      let sum = 0, cnt = 0;
      for (let i = 0; i < Math.min(r, n); i++) { sum += a[o + i * step]; cnt++; }
      for (let i = 0; i < n; i++) {
        if (i + r < n) { sum += a[o + (i + r) * step]; cnt++; }
        if (i - r - 1 >= 0) { sum -= a[o + (i - r - 1) * step]; cnt--; }
        b[o + i * step] = sum / cnt;
      }
    }
  };
  pass(src, tmp, w, h, 1, w);
  pass(tmp, out, h, w, w, 1);
  return out;
}

// لون الجسم ولون الخلفية قرب كل حافة، لإزالة بقايا لون الخلفية من الشعر
function edgeColors(bmp, alphaCanvas) {
  const k = Math.min(1, 1024 / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * k)), h = Math.max(1, Math.round(bmp.height * k)), n = w * h;
  const c = canvas(w, h);
  c.drawImage(bmp, 0, 0, w, h);
  const px = c.getImageData(0, 0, w, h).data;
  c.drawImage(alphaCanvas, 0, 0, w, h);
  const ap = c.getImageData(0, 0, w, h).data;
  const a = new Float32Array(n), b = new Float32Array(n);
  for (let i = 0; i < n; i++) { a[i] = ap[i * 4] / 255; b[i] = 1 - a[i]; }
  const r = Math.max(3, Math.round(Math.max(w, h) / 60));
  const ba = boxBlur(a, w, h, r), bb = boxBlur(b, w, h, r);
  const F = [], B = [], t = new Float32Array(n);
  for (let ch = 0; ch < 3; ch++) {
    for (let i = 0; i < n; i++) t[i] = px[i * 4 + ch] * a[i];
    const f = boxBlur(t, w, h, r);
    for (let i = 0; i < n; i++) t[i] = px[i * 4 + ch] * b[i];
    const g = boxBlur(t, w, h, r);
    for (let i = 0; i < n; i++) { f[i] /= ba[i] + 1e-4; g[i] /= bb[i] + 1e-4; }
    F.push(f); B.push(g);
  }
  return { w, h, F, B };
}

async function removeBackground(bmp, { quality, gpu }) {
  const name = quality === 'high' && gpu ? 'high' : 'fast';
  const s = await session(name, gpu);
  say('run');
  const S = 1024, n = S * S;
  const c = canvas(S, S);
  c.fillStyle = '#fff';
  c.fillRect(0, 0, S, S);
  c.drawImage(bmp, 0, 0, S, S);
  const px = c.getImageData(0, 0, S, S).data;
  const mean = [0.485, 0.456, 0.406], std = [0.229, 0.224, 0.225];
  const data = toCHW(px, n, name === 'high' ? (v, ch) => (v / 255 - mean[ch]) / std[ch] : (v) => v / 255);
  const res = await infer(s, data, [1, 3, S, S]);
  const raw = res[s.outputNames[0]].data;

  const mask = c.createImageData(S, S);
  let peak = 0;
  for (let i = 0; i < n; i++) {
    let a = raw[i];
    if (Number.isNaN(a)) throw new Error('nan');
    if (name === 'high') a = 1 / (1 + Math.exp(-a));
    a = clamp((a - 0.02) / 0.96, 0, 1);
    if (a > peak) peak = a;
    mask.data[i * 4] = mask.data[i * 4 + 1] = mask.data[i * 4 + 2] = a * 255;
    mask.data[i * 4 + 3] = 255;
  }
  if (peak < 0.3) throw new Error('nosubject');
  c.putImageData(mask, 0, 0);

  say('finish');
  const { width: W, height: H } = bmp;
  const e = edgeColors(bmp, c.canvas);
  const out = canvas(W, H), ac = canvas(W, H);
  out.drawImage(bmp, 0, 0);
  ac.drawImage(c.canvas, 0, 0, W, H);
  // شرائح أفقية لتوفير الذاكرة مع الصور الكبيرة
  for (let y0 = 0; y0 < H; y0 += 512) {
    const hh = Math.min(512, H - y0);
    const img = out.getImageData(0, y0, W, hh), p = img.data, al = ac.getImageData(0, y0, W, hh).data;
    for (let y = 0, i = 0; y < hh; y++) {
      const ey = Math.min(e.h - 1, ((y + y0) * e.h / H) | 0) * e.w;
      for (let x = 0; x < W; x++, i += 4) {
        const a8 = al[i];
        if (a8 > 0 && a8 < 255) {
          const j = ey + Math.min(e.w - 1, (x * e.w / W) | 0), a = a8 / 255;
          for (let ch = 0; ch < 3; ch++) {
            const f = e.F[ch][j];
            p[i + ch] = f + a * (p[i + ch] - a * f - (1 - a) * e.B[ch][j]);
          }
        }
        p[i + 3] = (p[i + 3] * a8) / 255;
      }
    }
    out.putImageData(img, 0, y0);
  }
  const result = out.canvas.transferToImageBitmap();
  postMessage({ type: 'done', result }, [result]);
}

/* ---------- تحسين الوجه ---------- */

async function detectFaces(bmp, shrink = 1) {
  const s = await session('detect', false);
  const S = 640, k = (S / Math.max(bmp.width, bmp.height)) * shrink;
  const c = canvas(S, S);
  c.fillStyle = '#fff';
  c.fillRect(0, 0, S, S);
  const off = (S * (1 - shrink)) / 2;
  c.drawImage(bmp, off, off, bmp.width * k, bmp.height * k);
  const px = c.getImageData(0, 0, S, S).data, n = S * S, data = new Float32Array(3 * n);
  for (let i = 0; i < n; i++) for (let ch = 0; ch < 3; ch++) data[ch * n + i] = px[i * 4 + 2 - ch]; // BGR
  const r = await infer(s, data, [1, 3, S, S]);
  const found = [];
  for (const st of [8, 16, 32]) {
    const cls = r['cls_' + st].data, obj = r['obj_' + st].data, box = r['bbox_' + st].data, kps = r['kps_' + st].data, cols = S / st;
    for (let i = 0; i < cls.length; i++) {
      const score = Math.sqrt(clamp(cls[i], 0, 1) * clamp(obj[i], 0, 1));
      if (score < 0.6) continue;
      const cx = i % cols, cy = (i / cols) | 0;
      const w = Math.exp(box[i * 4 + 2]) * st, h = Math.exp(box[i * 4 + 3]) * st;
      const x = (cx + box[i * 4]) * st - w / 2, y = (cy + box[i * 4 + 1]) * st - h / 2;
      const pts = [];
      for (let p = 0; p < 5; p++) pts.push([((kps[i * 10 + p * 2] + cx) * st - off) / k, ((kps[i * 10 + p * 2 + 1] + cy) * st - off) / k]);
      found.push({ score, x, y, w, h, pts });
    }
  }
  found.sort((a, b) => b.score - a.score);
  const keep = [];
  for (const f of found) {
    const overlaps = keep.some((g) => {
      const iw = Math.min(f.x + f.w, g.x + g.w) - Math.max(f.x, g.x), ih = Math.min(f.y + f.h, g.y + g.h) - Math.max(f.y, g.y);
      if (iw <= 0 || ih <= 0) return false;
      return (iw * ih) / (f.w * f.h + g.w * g.h - iw * ih) > 0.3;
    });
    if (!overlaps) keep.push(f);
  }
  return keep.slice(0, 20);
}

// مواضع العينين والأنف والفم التي تدرّب عليها النموذج
const TEMPLATE = [[192.98138, 239.94708], [318.90277, 240.1936], [256.63416, 314.01935], [201.26117, 371.41043], [313.08905, 371.15118]];

// تحويل تشابه (تدوير وتكبير وإزاحة) من الصورة إلى القالب: x' = a x - b y + tx , y' = b x + a y + ty
function align(pts) {
  const mean = (ps, i) => ps.reduce((s, p) => s + p[i], 0) / ps.length;
  const mx = mean(pts, 0), my = mean(pts, 1), ux = mean(TEMPLATE, 0), uy = mean(TEMPLATE, 1);
  let a = 0, b = 0, d = 0;
  pts.forEach(([x, y], i) => {
    const X = x - mx, Y = y - my, U = TEMPLATE[i][0] - ux, V = TEMPLATE[i][1] - uy;
    a += X * U + Y * V; b += X * V - Y * U; d += X * X + Y * Y;
  });
  a /= d; b /= d;
  return { a, b, tx: ux - a * mx + b * my, ty: uy - b * mx - a * my };
}

function crop(bmp, m, size) {
  const k = size / 512, c = canvas(size, size);
  c.fillStyle = '#808080';
  c.fillRect(0, 0, size, size);
  c.setTransform(m.a * k, m.b * k, -m.b * k, m.a * k, m.tx * k, m.ty * k);
  c.drawImage(bmp, 0, 0);
  c.setTransform(1, 0, 0, 1, 0, 0);
  return c;
}

async function enhanceFaces(bmp, { gpu }) {
  say('detect');
  let faces = await detectFaces(bmp);
  if (!faces.length) faces = await detectFaces(bmp, 0.5); // وجه يملأ الصورة كلها
  if (!faces.length) throw new Error('noface');
  const s = await session('face', gpu);
  const patches = [], S = 512, n = S * S;
  for (let fi = 0; fi < faces.length; fi++) {
    say('run', { index: fi + 1, count: faces.length });
    const m = align(faces[fi].pts);
    const small = crop(bmp, m, S), px = small.getImageData(0, 0, S, S).data;
    const res = await infer(s, toCHW(px, n, (v) => v / 127.5 - 1), [1, 3, S, S]);
    const o = res[s.outputNames[0]].data;
    const img = small.createImageData(S, S), d = img.data;
    for (let i = 0; i < n; i++) {
      if (Number.isNaN(o[i])) throw new Error('nan');
      for (let ch = 0; ch < 3; ch++) d[i * 4 + ch] = (clamp(o[ch * n + i], -1, 1) + 1) * 127.5;
      d[i * 4 + 3] = 255;
    }
    const restored = canvas(S, S);
    restored.putImageData(img, 0, 0);

    // الوجه أكبر من 512 بكسل: نعيد إليه التفاصيل الدقيقة الأصلية كي لا يفقد حدّته
    const P = clamp(Math.ceil(512 / Math.hypot(m.a, m.b)), 512, 2048);
    const big = canvas(P, P);
    big.drawImage(restored.canvas, 0, 0, P, P);
    const out = big.getImageData(0, 0, P, P), q = out.data;
    if (P > 560) {
      const orig = crop(bmp, m, P).getImageData(0, 0, P, P).data;
      big.drawImage(small.canvas, 0, 0, P, P);
      const low = big.getImageData(0, 0, P, P).data;
      for (let i = 0; i < q.length; i += 4) for (let ch = 0; ch < 3; ch++) q[i + ch] = q[i + ch] + orig[i + ch] - low[i + ch];
    }
    // حافة ناعمة حتى يندمج الوجه مع بقية الصورة
    const ramp = new Float32Array(P);
    for (let i = 0; i < P; i++) {
      const t = clamp(((Math.min(i, P - 1 - i) / P) * 512 - 12) / 68, 0, 1);
      ramp[i] = t * t * (3 - 2 * t);
    }
    for (let y = 0, i = 3; y < P; y++) for (let x = 0; x < P; x++, i += 4) q[i] = 255 * ramp[x] * ramp[y];
    big.putImageData(out, 0, 0);
    patches.push({ bitmap: big.canvas.transferToImageBitmap(), m, size: P });
  }
  postMessage({ type: 'done', result: patches }, patches.map((p) => p.bitmap));
}

/* ---------- ضغط الصورة ---------- */

// أعلى جودة لا يتجاوز ملفها الحجم المطلوب. لا نصغّر الأبعاد إلا إذا لم تكفِ الجودة وحدها.
async function compress(file, { target, format }) {
  say('compress');
  const bmp = await createImageBitmap(file);
  const LOW = 0.55;
  let k = 1, best = null, w, h;
  for (let round = 0; round < 8 && !best; round++) {
    w = Math.max(1, Math.round(bmp.width * k));
    h = Math.max(1, Math.round(bmp.height * k));
    const c = new OffscreenCanvas(w, h), ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    if (format === 'image/jpeg') { ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, w, h); }
    ctx.drawImage(bmp, 0, 0, w, h);
    const encode = async (quality) => {
      const blob = await c.convertToBlob({ type: format, quality });
      if (blob.type !== format) throw new Error('format'); // متصفح لا يكتب WebP
      return blob;
    };
    const top = await encode(0.95);
    if (top.size <= target) { best = top; break; }
    const low = await encode(LOW);
    if (low.size > target) {
      k *= Math.min(0.9, Math.sqrt(target / low.size) * 0.98);
      continue;
    }
    best = low;
    let lo = LOW, hi = 0.95;
    for (let i = 0; i < 5; i++) {
      const q = (lo + hi) / 2, blob = await encode(q);
      if (blob.size <= target) { best = blob; lo = q; } else hi = q;
    }
  }
  bmp.close();
  if (!best) throw new Error('toosmall');
  const p = Math.min(1, 2000 / Math.max(w, h));
  const preview = await createImageBitmap(best, { resizeWidth: Math.max(1, Math.round(w * p)), resizeHeight: Math.max(1, Math.round(h * p)), resizeQuality: 'high' });
  postMessage({ type: 'done', result: { blob: best, preview, w, h } }, [preview]);
}

onmessage = async ({ data: { tool, bitmap, file, opts } }) => {
  try {
    if (tool === 'zip') return await compress(file, opts);
    const gpu = opts.gpu && !!(await navigator.gpu?.requestAdapter().catch(() => null));
    opts = { ...opts, gpu };
    postMessage({ type: 'device', gpu });
    await (tool === 'bg' ? removeBackground(bitmap, opts) : enhanceFaces(bitmap, opts));
  } catch (e) {
    console.error(e);
    postMessage({ type: 'error', code: e?.message || String(e) });
  }
};
