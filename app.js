const $ = (id) => document.getElementById(id);
const stage = $('stage'), frame = $('frame');
const MAX_PIXELS = 50e6, MAX_PIXELS_ZIP = 150e6;
const MB = 1024 * 1024; // كما يعرضها ويندوز

const TEXT = {
  bg: { drop: 'ضع الصورة هنا لإزالة خلفيتها', run: 'أزل الخلفية', chain: 'حسّن الوجه في هذه النتيجة' },
  face: { drop: 'ضع صورة فيها وجه لتحسينه', run: 'حسّن الوجه', chain: 'أزل خلفية هذه النتيجة' },
  zip: { drop: 'ضع الصورة هنا لتصغير حجمها', run: 'اضغط الصورة' },
};
const ERRORS = {
  network: 'انقطع تحميل النموذج. تحقق من الإنترنت ثم أعد المحاولة.',
  noface: 'لم نجد وجهًا واضحًا في الصورة. جرّب صورة يظهر فيها الوجه من الأمام.',
  nosubject: 'لم نتمكن من تمييز العنصر الرئيسي. جرّب صورة يكون فيها أوضح عن الخلفية.',
  decode: 'تعذّر فتح هذا الملف. استخدم صورة JPG أو PNG أو WebP.',
  big: 'أبعاد الصورة أكبر من 50 ميغابكسل، وهو حد هذه الأداة.',
  bigZip: 'أبعاد الصورة أكبر من 150 ميغابكسل، ولا يستطيع المتصفح معالجتها.',
  target: 'اكتب حجمًا أكبر من 0.05 ميغابايت.',
  already: 'حجم صورتك أصغر من ذلك أصلًا. اكتب رقمًا أصغر ثم أعد المحاولة.',
  toosmall: 'لا يمكن الوصول إلى هذا الحجم الصغير. اكتب رقمًا أكبر.',
  format: 'متصفحك لا يدعم الحفظ بصيغة WebP. اختر JPG.',
};

let tool = 'bg';
let source = null;          // { bitmap, name, url }
let results = {};           // نتيجة كل أداة للصورة الحالية
let worker = null, workerTool = null, timer = null, loadId = 0;
const gpuOk = { bg: true, face: false };
const tooBig = () => source.bitmap.width * source.bitmap.height > (tool === 'zip' ? MAX_PIXELS_ZIP : MAX_PIXELS);
const fmt = (bytes) => { const m = bytes / MB; return (m >= 10 ? m.toFixed(1) : m.toFixed(2)) + 'MB'; };

const isPhone = matchMedia('(pointer: coarse)').matches && Math.min(screen.width, screen.height) < 820;
const startQuality = isPhone || !navigator.gpu ? 'fast' : 'high';
document.querySelector(`[name=quality][value=${startQuality}]`).checked = true;
if (!navigator.gpu) document.querySelector('[name=quality][value=high]').closest('label').hidden = true;

const picked = (name) => document.querySelector(`[name=${name}]:checked`)?.value;

/* ---------- العرض ---------- */

function setState(s) {
  stage.dataset.state = s;
  if (s !== 'busy') clearInterval(timer);
  $('run').hidden = !(s === 'ready');
  $('another').hidden = s === 'empty' || s === 'busy';
  for (const f of ['quality', 'zipSet', 'format']) $(f).disabled = s === 'busy';
}

function showError(msg) {
  $('error').textContent = msg || '';
  $('error').hidden = !msg;
}

function selectTool(t) {
  if (stage.dataset.state === 'busy') stopWorker();
  tool = t;
  for (const b of document.querySelectorAll('[data-tool]')) b.setAttribute('aria-pressed', b.dataset.tool === t);
  for (const d of document.querySelectorAll('[data-for]')) d.hidden = d.dataset.for !== t;
  $('dropTitle').textContent = TEXT[t].drop;
  $('run').textContent = TEXT[t].run;
  $('chain').textContent = TEXT[t].chain || '';
  $('chain').hidden = $('chainZip').hidden = t === 'zip';
  $('download').textContent = t === 'zip' ? 'تحميل الصورة' : 'تحميل الصورة PNG';
  showError();
  if (!source) return setState('empty');
  if (results[t]) { setState('done'); render(); } else setState('ready');
}

function backdropColor() {
  const v = picked('backdrop');
  return v === 'custom' ? $('color').value : v;
}

function outputSize() {
  if (tool === 'zip') return [results.zip.w, results.zip.h];
  const k = tool === 'face' ? +picked('scale') : 1;
  return [source.bitmap.width * k, source.bitmap.height * k];
}

function paint(canvas, w, h) {
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  if (tool === 'zip') return ctx.drawImage(results.zip.preview, 0, 0, w, h);
  if (tool === 'bg') {
    const color = backdropColor();
    if (color) { ctx.fillStyle = color; ctx.fillRect(0, 0, w, h); }
    ctx.drawImage(results.bg, 0, 0, w, h);
    return;
  }
  ctx.drawImage(source.bitmap, 0, 0, w, h);
  ctx.globalAlpha = $('strength').value / 100;
  ctx.globalCompositeOperation = 'source-atop'; // يحافظ على الشفافية إن كانت الخلفية مزالة
  const k = w / source.bitmap.width;
  for (const { bitmap, m: { a, b, tx, ty }, size } of results.face) {
    const d = a * a + b * b, u = (k * 512) / size;
    ctx.setTransform((a / d) * u, (-b / d) * u, (b / d) * u, (a / d) * u, (-(a * tx + b * ty) / d) * k, ((b * tx - a * ty) / d) * k);
    ctx.drawImage(bitmap, 0, 0);
  }
}

function render() {
  const [w, h] = outputSize();
  const k = Math.min(1, 2000 / Math.max(w, h)); // المعاينة مصغّرة، والتحميل بالحجم الكامل
  paint($('after'), Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)));
  $('strengthOut').textContent = $('strength').value + '%';
  if (tool === 'zip') {
    const now = results.zip.blob.size, was = source.file.size;
    $('dims').innerHTML = `كانت <bdi>${fmt(was)}</bdi> وأصبحت <b><bdi>${fmt(now)}</bdi></b><br>` +
      `<bdi dir="ltr">${w} × ${h}</bdi> بكسل${w < source.bitmap.width ? '، صُغّرت الأبعاد لبلوغ الحجم' : '، بالأبعاد الأصلية'}`;
    return;
  }
  $('dims').innerHTML = `<bdi dir="ltr">${w} × ${h}</bdi> بكسل، دون ضغط`;
}

/* ---------- تحميل الصورة ---------- */

async function loadFile(file) {
  if (!file) return;
  stopWorker();
  const id = ++loadId;
  showError();
  let bitmap;
  try { bitmap = await createImageBitmap(file); } catch {
    if (id === loadId) { setState(source ? (results[tool] ? 'done' : 'ready') : 'empty'); showError(ERRORS.decode); }
    return;
  }
  if (id !== loadId) return bitmap.close();
  const px = bitmap.width * bitmap.height;
  if (px > (tool === 'zip' ? MAX_PIXELS_ZIP : MAX_PIXELS)) {
    bitmap.close();
    setState(source ? (results[tool] ? 'done' : 'ready') : 'empty');
    return showError(tool === 'zip' ? ERRORS.bigZip : ERRORS.big);
  }
  if (source) URL.revokeObjectURL(source.url);
  source = { bitmap, file, name: (file.name || 'image').replace(/\.[^.]+$/, ''), url: URL.createObjectURL(file) };
  results = {};
  $('before').src = source.url;
  frame.style.setProperty('--ar', bitmap.width / bitmap.height);
  for (const r of document.querySelectorAll('[name=scale]')) {
    r.disabled = px * r.value ** 2 > MAX_PIXELS || Math.max(bitmap.width, bitmap.height) * r.value > 16000;
    r.checked = false;
  }
  const want = Math.max(bitmap.width, bitmap.height) < 1500 ? '2' : '1';
  document.querySelector(`[name=scale][value="${want}"]`).checked = true;
  // صورة أصغر من الحجم المكتوب: نقترح ربع حجمها
  if (file.size <= $('target').value * MB) $('target').value = Math.max(0.05, +(file.size / MB / 4).toFixed(2));
  process();
}

/* ---------- المعالجة ---------- */

function stopWorker() {
  worker?.terminate();
  worker = workerTool = null;
  clearInterval(timer);
}

function busy(text, note = '', value = null) {
  $('busyText').textContent = text;
  $('busyNote').textContent = note;
  if (value === null) $('bar').removeAttribute('value'); else $('bar').value = value;
}

function countUp(text) {
  clearInterval(timer);
  const t0 = Date.now();
  const tick = () => busy(text, `${Math.round((Date.now() - t0) / 1000)} ثانية`);
  tick();
  timer = setInterval(tick, 1000);
}

async function process() {
  showError();
  const target = $('target').value * MB;
  const problem = tooBig() ? (tool === 'zip' ? 'bigZip' : 'big') : tool !== 'zip' ? '' : !(target >= 0.05 * MB) ? 'target' : source.file.size <= target ? 'already' : '';
  if (problem) { setState('ready'); return showError(ERRORS[problem]); }
  setState('busy');
  busy('جارٍ التحضير');
  const t = tool, quality = picked('quality'), src = source;
  // عامل واحد في كل مرة: إغلاقه يحرر ذاكرة النموذج السابق
  const key = t === 'bg' ? t + quality : t;
  if (workerTool !== key) stopWorker();
  if (!worker) { worker = new Worker('worker.js' + new URL(import.meta.url).search, { type: 'module' }); workerTool = key; }
  const w = worker;
  let usedGpu = false;

  const fail = (code) => {
    if (w !== worker) return;
    stopWorker();
    // فشل كرت الشاشة (ذاكرة أو توافق): نعيد المحاولة بالمعالج
    if (usedGpu && !ERRORS[code]) {
      gpuOk[t] = false;
      document.querySelector('[name=quality][value=fast]').checked = true;
      return process();
    }
    setState('ready');
    showError(ERRORS[code] || 'لم تكتمل المعالجة، وغالبًا لأن الذاكرة لا تكفي. أغلق بعض التبويبات أو جرّب صورة أصغر.');
  };
  w.onerror = (e) => { e.preventDefault(); fail('worker'); };
  w.onmessage = ({ data }) => {
    if (w !== worker) return;
    if (data.type === 'device') usedGpu = data.gpu;
    else if (data.type === 'error') fail(data.code);
    else if (data.type === 'done') {
      if (src !== source || t !== tool) return;
      results[t] = data.result;
      $('split').value = 50;
      frame.style.setProperty('--x', '50%');
      setState('done');
      render();
    } else if (data.stage === 'download') {
      clearInterval(timer);
      const mb = (n) => Math.round(n / 1e6);
      busy('تحميل النموذج لأول مرة', data.total ? `${mb(data.loaded)} من ${mb(data.total)}MB` : `${mb(data.loaded)}MB`, data.total ? data.loaded / data.total : null);
    } else if (data.stage === 'compress') countUp('ضغط الصورة');
    else if (data.stage === 'load') countUp('تجهيز النموذج');
    else if (data.stage === 'detect') countUp('البحث عن الوجه');
    else if (data.stage === 'finish') countUp('تنظيف الحواف');
    else if (data.stage === 'run') countUp(t === 'bg' ? 'إزالة الخلفية' : data.count > 1 ? `تحسين الوجه ${data.index} من ${data.count}` : 'تحسين الوجه');
  };
  if (t === 'zip') w.postMessage({ tool: t, file: src.file, opts: { target, format: picked('format') } });
  else w.postMessage({ tool: t, bitmap: src.bitmap, opts: { quality, gpu: gpuOk[t] } });
}

/* ---------- الحفظ ---------- */

async function exportBlob() {
  if (tool === 'zip') return results.zip.blob;
  const c = document.createElement('canvas');
  paint(c, ...outputSize());
  const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
  c.width = c.height = 0;
  if (!blob) throw new Error('export');
  return blob;
}

async function withExport(button, use) {
  showError();
  button.disabled = true;
  try { await use(await exportBlob()); } catch { showError('تعذّر حفظ الصورة بهذا الحجم. اختر حجمًا أصغر ثم أعد المحاولة.'); }
  button.disabled = false;
}

const exportName = () => source.name + (tool === 'zip' ? (results.zip.blob.type === 'image/webp' ? '-small.webp' : '-small.jpg') : (tool === 'bg' ? '-no-bg' : '-enhanced') + '.png');

/* ---------- الأحداث ---------- */

for (const b of document.querySelectorAll('[data-tool]')) b.onclick = () => b.dataset.tool !== tool && selectTool(b.dataset.tool);
$('file').onchange = (e) => { loadFile(e.target.files[0]); e.target.value = ''; };
$('run').onclick = process;
$('cancel').onclick = () => { stopWorker(); setState('ready'); };
$('split').oninput = (e) => frame.style.setProperty('--x', e.target.value + '%');
$('strength').oninput = render;
$('scale').onchange = render;
$('backdrop').onchange = render;
$('color').onclick = () => { document.querySelector('[name=backdrop][value=custom]').checked = true; render(); };
$('color').oninput = render;
$('quality').onchange = () => { if (source) { delete results.bg; setState('ready'); } };
$('download').onclick = () => withExport($('download'), (blob) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = exportName();
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
});
$('chain').onclick = () => withExport($('chain'), (blob) => {
  const file = new File([blob], exportName(), { type: 'image/png' });
  selectTool(tool === 'bg' ? 'face' : 'bg');
  return loadFile(file);
});

$('chainZip').onclick = () => withExport($('chainZip'), (blob) => {
  const file = new File([blob], exportName(), { type: 'image/png' });
  // نتيجة شفافة: WebP يحفظ شفافيتها
  if (tool === 'bg' && !backdropColor()) document.querySelector('[name=format][value="image/webp"]').checked = true;
  selectTool('zip');
  return loadFile(file);
});
const zipChanged = () => { if (source && stage.dataset.state !== 'busy') { delete results.zip; showError(); setState('ready'); } };
$('target').oninput = $('format').onchange = zipChanged;
$('target').onkeydown = (e) => { if (e.key === 'Enter' && source && stage.dataset.state === 'ready') process(); };
for (const b of document.querySelectorAll('[data-mb]')) b.onclick = () => { $('target').value = b.dataset.mb; zipChanged(); };

addEventListener('paste', (e) => loadFile([...(e.clipboardData?.files || [])].find((f) => f.type.startsWith('image/'))));
addEventListener('dragover', (e) => { e.preventDefault(); stage.classList.add('over'); });
addEventListener('dragleave', (e) => { if (!e.relatedTarget) stage.classList.remove('over'); });
addEventListener('drop', (e) => { e.preventDefault(); stage.classList.remove('over'); loadFile(e.dataTransfer.files[0]); });

selectTool('bg');

/* ---------- تسريع المعالج على الاستضافات التي لا تدعم ملف _headers ---------- */

if (!window.crossOriginIsolated && window.isSecureContext && navigator.serviceWorker) {
  const reloadOnce = () => {
    // مرة واحدة فقط، وليس بعد أن يختار المستخدم صورة
    if (source || stage.dataset.state !== 'empty' || sessionStorage.getItem('isolated')) return;
    sessionStorage.setItem('isolated', '1');
    location.reload();
  };
  navigator.serviceWorker.addEventListener('controllerchange', reloadOnce);
  navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.controller && reloadOnce()).catch(() => {});
}
