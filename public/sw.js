// Only handle navigations. Leave authenticated data and all writes to the network.
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.mode !== 'navigate' || request.method !== 'GET' ||
      new URL(request.url).pathname !== '/') return;
  event.respondWith(fetch(request).catch(() => new Response(
    `<!doctype html><html lang="ar" dir="rtl"><meta charset="utf-8">
    <meta name="viewport" content="width=device-width,initial-scale=1">
    <title>فيتامين دي للعصائر</title>
    <body style="text-align:center;padding:15vh 20px;background:#fff8f0;color:#154b2d;font-family:Tahoma,Arial">
    <strong>فيتامين دي للعصائر</strong>
    <h2>تعذّر الاتصال بالموقع</h2><p>تحقق من اتصال الإنترنت ثم حاول مرة أخرى.</p>
    <a style="display:inline-block;padding:14px 26px;background:#286b19;color:white;border-radius:24px" href="/">إعادة المحاولة</a></body></html>`,
    { headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
  )));
});
