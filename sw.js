// لاستضافات مثل GitHub Pages لا تسمح بضبط الترويسات: نضيفها هنا كي يستخدم النموذج كل أنوية المعالج.
// لا يخزّن هذا الملف شيئًا ولا يلمس الطلبات إلى المواقع الأخرى.
addEventListener('install', () => skipWaiting());
addEventListener('activate', (e) => e.waitUntil(clients.claim()));
addEventListener('fetch', (e) => {
  if (new URL(e.request.url).origin !== location.origin) return;
  e.respondWith((async () => {
    const res = await fetch(e.request);
    const headers = new Headers(res.headers);
    headers.set('Cross-Origin-Opener-Policy', 'same-origin');
    headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
    headers.set('Cross-Origin-Resource-Policy', 'same-origin');
    const empty = [204, 205, 304].includes(res.status);
    return new Response(empty ? null : res.body, { status: res.status, statusText: res.statusText, headers });
  })());
});
