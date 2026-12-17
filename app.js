const $ = (id) => document.getElementById(id);
const stage = $('stage'), frame = $('frame');
const MAX_PIXELS = 50e6;

const TEXT = {
  bg: { drop: 'ضع الصورة هنا لإزالة خلفيتها', run: 'أزل الخلفية', chain: 'حسّن الوجه في هذه النتيجة' },
  face: { drop: 'ضع صورة فيها وجه لتحسينه', run: 'حسّن الوجه', chain: 'أزل خلفية هذه النتيجة' },
};
const ERRORS = {
  network: 'انقطع تحميل النموذج. تحقق من الإنترنت ثم أعد المحاولة.',
  noface: 'لم نجد وجهًا واضحًا في الصورة. جرّب صورة يظهر فيها الوجه من الأمام.',
  nosubject: 'لم نتمكن من تمييز العنصر الرئيسي. جرّب صورة يكون فيها أوضح عن الخلفية.',
  decode: 'تعذّر فتح هذا الملف. استخدم صورة JPG أو PNG أو WebP.',
  big: 'الصورة أكبر من 50 ميغابكسل. صغّرها ثم أعد المحاولة.',
};

let tool = 'bg';
let source = null;          // { bitmap, name, url }
let results = {};           // نتيجة كل أداة للصورة الحالية
let worker = null, workerTool = null, timer = null, loadId = 0;
const gpuOk = { bg: true, face: false };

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
  $('quality').disabled = s === 'busy';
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
  $('chain').textContent = TEXT[t].chain;
  showError();
  if (!source) return setState('empty');
  if (results[t]) { setState('done'); render(); } else setState('ready');
}

function backdropColor() {
  const v = picked('backdrop');
  return v === 'custom' ? $('color').value : v;
}

function outputSize() {
  const k = tool === 'face' ? +picked('scale') : 1;
  return [source.bitmap.width * k, source.bitmap.height * k];
}

function paint(canvas, w, h) {
  canvas.width = w; canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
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
  if (px > MAX_PIXELS) {
    bitmap.close();
    setState(source ? (results[tool] ? 'done' : 'ready') : 'empty');
    return showError(ERRORS.big);
  }
  if (source) URL.revokeObjectURL(source.url);
  source = { bitmap, name: (file.name || 'image').replace(/\.[^.]+$/, ''), url: URL.createObjectURL(file) };
  results = {};
  $('before').src = source.url;
  frame.style.setProperty('--ar', bitmap.width / bitmap.height);
  for (const r of document.querySelectorAll('[name=scale]')) {
    r.disabled = px * r.value ** 2 > MAX_PIXELS || Math.max(bitmap.width, bitmap.height) * r.value > 16000;
    r.checked = false;
  }
  const want = Math.max(bitmap.width, bitmap.height) < 1500 ? '2' : '1';
  document.querySelector(`[name=scale][value="${want}"]`).checked = true;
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
  setState('busy');
  busy('جارٍ التحضير');
  const t = tool, quality = picked('quality'), src = source;
  // عامل واحد في كل مرة: إغلاقه يحرر ذاكرة النموذج السابق
  const key = t === 'bg' ? t + quality : t;
  if (workerTool !== key) stopWorker();
  if (!worker) { worker = new Worker('worker.js', { type: 'module' }); workerTool = key; }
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
    } else if (data.stage === 'load') countUp('تجهيز النموذج');
    else if (data.stage === 'detect') countUp('البحث عن الوجه');
    else if (data.stage === 'finish') countUp('تنظيف الحواف');
    else if (data.stage === 'run') countUp(t === 'bg' ? 'إزالة الخلفية' : data.count > 1 ? `تحسين الوجه ${data.index} من ${data.count}` : 'تحسين الوجه');
  };
  w.postMessage({ tool: t, bitmap: src.bitmap, opts: { quality, gpu: gpuOk[t] } });
}

/* ---------- الحفظ ---------- */

async function exportBlob() {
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

const exportName = () => source.name + (tool === 'bg' ? '-no-bg' : '-enhanced') + '.png';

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
