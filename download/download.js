// Disables the download button, with a reason, when no APK has been published
// yet. Without this the button would lead to a bare 404.
(async () => {
  const btn = document.getElementById('get');
  const status = document.getElementById('status');
  try {
    const res = await fetch(btn.getAttribute('href'), { method: 'HEAD', cache: 'no-store' });
    if (!res.ok) throw new Error(String(res.status));
    const mb = Number(res.headers.get('content-length')) / (1024 * 1024);
    if (mb > 0) status.textContent = `حجم الملف ${mb.toFixed(1)} ميغابايت`;
  } catch {
    btn.setAttribute('aria-disabled', 'true');
    btn.removeAttribute('href');
    btn.textContent = 'النسخة قيد التجهيز';
    status.textContent = 'لسا ما نزلت نسخة أندرويد. استخدم الموقع حالياً، وارجع لهون بعدين.';
  }
})();
