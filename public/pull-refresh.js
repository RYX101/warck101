(() => {
  const status = document.getElementById('pullStatus');
  const threshold = 85;
  let start, ready = false, refreshing = false;
  const blocked = () => window.scrollY > 0 || window.visualViewport?.scale > 1 ||
    document.querySelector('.modal:not(.hidden), dialog[open], .attendance-photo-viewer:not(.hidden), [aria-disabled="true"]') ||
    Array.from(document.querySelectorAll('video')).some(video => video.srcObject);

  function cancel() {
    start = null;
    ready = false;
    if (!refreshing) status.hidden = true;
  }

  document.addEventListener('touchstart', event => {
    cancel();
    if (refreshing || event.touches.length !== 1 || blocked() ||
        event.target.closest('input, textarea, select, [contenteditable], video')) return;
    for (let el = event.target; el && el !== document.body; el = el.parentElement) {
      if (el.scrollTop > 0) return;
    }
    start = event.touches[0];
  }, {passive:true});

  document.addEventListener('touchmove', event => {
    if (!start) return;
    if (event.touches.length !== 1 || !event.cancelable) return cancel();
    const touch = event.touches[0];
    const distance = touch.clientY - start.clientY;
    if (distance <= 0 || Math.abs(touch.clientX - start.clientX) > distance) return cancel();
    event.preventDefault();
    ready = distance >= threshold;
    status.hidden = distance < 12;
    status.classList.toggle('ready', ready);
    status.textContent = ready ? 'اترك للتحديث' : '↓ اسحب للأسفل للتحديث';
  }, {passive:false});

  document.addEventListener('touchcancel', cancel);
  document.addEventListener('touchend', () => {
    if (!ready || blocked()) return cancel();
    cancel();
    status.hidden = false;
    if (!navigator.onLine) {
      status.textContent = 'تحقق من اتصال الإنترنت';
      setTimeout(() => { if (!start && !refreshing) status.hidden = true; }, 2500);
      return;
    }
    refreshing = true;
    status.textContent = 'جارٍ التحديث…';
    window.location.reload();
  });
})();
