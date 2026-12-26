(() => {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js').catch(error => console.warn(error));
  }
  const standalone = matchMedia('(display-mode: standalone)');
  const ios = /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const android = /Android/.test(navigator.userAgent);
  const buttons = document.querySelectorAll('.install-app');
  const help = document.querySelector('#installHelp');
  let promptEvent;
  let installed = false;

  function updateButtons() {
    const hide = installed || standalone.matches || navigator.standalone ||
      (!promptEvent && !ios && !android);
    buttons.forEach(button => { button.hidden = hide; });
  }
  window.addEventListener('beforeinstallprompt', event => {
    event.preventDefault();
    promptEvent = event;
    updateButtons();
  });
  window.addEventListener('appinstalled', () => {
    installed = true;
    promptEvent = null;
    updateButtons();
  });
  standalone.addEventListener('change', updateButtons);
  function showHelp() {
    help.querySelector('p').textContent = ios
      ? 'افتح الموقع في Safari واضغط زر المشاركة، ثم اختر «إضافة إلى الشاشة الرئيسية». فعّل «فتح كتطبيق ويب» إذا ظهر، ثم اضغط «إضافة».'
      : 'افتح الموقع في Chrome، واضغط قائمة ⋮ ثم «إضافة إلى الشاشة الرئيسية» واختر «تثبيت» إذا ظهر.';
    help.showModal();
  }
  buttons.forEach(button => button.addEventListener('click', buttonGuard.wrap(async () => {
    if (!promptEvent) return showHelp();
    const event = promptEvent;
    promptEvent = null;
    try {
      await event.prompt();
      installed = installed || (await event.userChoice).outcome === 'accepted';
    } catch {
      showHelp();
    }
    updateButtons();
  })));
  updateButtons();
})();
