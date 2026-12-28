const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
let me = null;
let dashboardData = null;
let privacyMode = false;
let collectionSubmitting = false;
const viewRefreshTimes = new Map();
const pendingViewRefreshes = new Map();
const VIEW_FRESH_MS = 20_000;
let reportFiltersInitialized = false;
let reportRequestVersion = 0;

function markViewFresh(name) {
  viewRefreshTimes.set(name, Date.now());
}

function refreshViewIfNeeded(name, loader) {
  if (pendingViewRefreshes.has(name)) return pendingViewRefreshes.get(name);
  if (Date.now() - (viewRefreshTimes.get(name) || 0) < VIEW_FRESH_MS) return Promise.resolve();
  const hasExistingContent = viewRefreshTimes.has(name);
  if (!hasExistingContent) {
    const targets = { stores:'storesTable', safe:'safeContent', reports:'reportContent', employees:'employeesContent', users:'usersTable' };
    const target = targets[name] ? $(`#${targets[name]}`) : null;
    if (target && !target.innerHTML.trim()) target.innerHTML = `<div class="panel empty">${name === 'reports' ? 'جارٍ تحميل التقارير...' : 'جارٍ تحميل البيانات...'}</div>`;
  }
  const request = Promise.resolve().then(loader)
    .then(() => markViewFresh(name))
    .catch(error => { if (!hasExistingContent) toast(error.message); })
    .finally(() => pendingViewRefreshes.delete(name));
  pendingViewRefreshes.set(name, request);
  return request;
}

function shiftLabel(shift) {
  if (shift === 'الشفت الأول') return 'الشفت الصباحي';
  if (shift === 'الشفت الثاني') return 'الشفت المسائي';
  return shift;
}

function applyPrivacy() {
  const elements = [...$$('.weekly-box > strong'), $('#safeCash'), $('#dailyCashTotal'), $('#networkTotal'), $('#receivedCashTotal'), $('#receivedNetworkTotal')];
  elements.forEach((element) => {
    if (!element) return;
    if (privacyMode) {
      if (!element.dataset.privateOriginal) element.dataset.privateOriginal = element.innerHTML;
      element.textContent = '••••••';
    } else if (element.dataset.privateOriginal) {
      element.innerHTML = element.dataset.privateOriginal;
      delete element.dataset.privateOriginal;
    }
  });
}
const riyadhDate = () => new Intl.DateTimeFormat('en-CA', { timeZone:'Asia/Riyadh' }).format(new Date()).replace(/\//g,'-');
function previousDay(date) {
  const [year, month, day] = date.split('-').map(Number);
  return new Date(Date.UTC(year,month-1,day-1)).toISOString().slice(0,10);
}
function defaultBusinessDate(date) {
  // Expense and withdrawal forms stay in the open month.
  return date.endsWith('-01') ? date : previousDay(date);
}
let today = riyadhDate();
for (const [id,load] of Object.entries({ordersMonth:loadOrders,mineMonth:loadMyOrders,safeMonth:loadSafe,salaryMonth:loadStatement})) {
  const input = document.getElementById(id);
  input.value = today.slice(0,7);
  input.onchange = () => {
    if (!input.value) input.value = today.slice(0,7);
    load().catch(error=>toast(error.message));
  };
}
const money = (n) => new Intl.NumberFormat('ar-SA', { style: 'currency', currency: 'SAR', maximumFractionDigits: 0 }).format(Number(n) || 0);
const formatDateTime = (value) => value ? new Intl.DateTimeFormat('ar-SA', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Riyadh' }).format(new Date(value)) : '—';
const formatShiftHours = (start, end) => start && end ? `${start} – ${end}${end <= start ? ' (اليوم التالي)' : ''}` : 'غير محدد';
let workerAttendanceStores = [];
let workerAttendanceSubmitting = false;
let workerCameraStream = null;
let heic2anyLoading = null;

function loadHeic2any() {
  if (typeof window.heic2any === 'function') return Promise.resolve();
  if (!heic2anyLoading) {
    heic2anyLoading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = '/vendor/heic2any/heic2any.min.js?v=0.0.4';
      script.onload = resolve;
      script.onerror = () => {
        heic2anyLoading = null;
        reject(new Error('تعذر تحميل محول صور HEIC'));
      };
      document.head.appendChild(script);
    });
  }
  return heic2anyLoading;
}

async function api(url, options = {}) {
  if (String(options.method || 'GET').toUpperCase() !== 'GET') viewRefreshTimes.clear();
  const response = await fetch(url, { ...options, headers: { 'Content-Type': 'application/json', ...(options.headers || {}) } });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'حدث خطأ غير متوقع');
  return data;
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
}

function hasUsableImageSource(value) {
  const source = String(value || '').trim();
  if (source.startsWith('data:image/')) return /^data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/]+={0,2}$/i.test(source);
  return /^https?:\/\//i.test(source) || source.startsWith('/');
}

async function isHeicPhoto(file) {
  if (/\.(heic|heif)$/i.test(file.name || '') || /image\/hei[cf](?:-sequence)?/i.test(file.type || '')) return true;
  try {
    const bytes = new Uint8Array(await file.slice(0, 24).arrayBuffer());
    const header = String.fromCharCode(...bytes);
    return /ftyp(?:heic|heix|hevc|hevx|mif1|msf1|heim|heis)/i.test(header);
  } catch {
    return false;
  }
}

function readPhotoAsDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('تعذر قراءة الصورة، اختر صورة بصيغة JPG أو PNG'));
    reader.onload = () => resolve(reader.result);
    reader.readAsDataURL(blob);
  });
}

function decodePhotoSource(source) {
  const image = new Image();
  return new Promise((resolve, reject) => {
    image.onerror = () => reject(new Error('تعذر فتح الصورة'));
    image.onload = () => resolve(image);
    image.src = source;
  });
}

async function convertHeicPhoto(file) {
  await loadHeic2any();
  if (typeof window.heic2any !== 'function') throw new Error('تعذر تشغيل تحويل HEIC؛ حدّث الصفحة ثم أعد المحاولة');
  let converted = await window.heic2any({ blob: file, toType: 'image/jpeg', quality: 0.86 });
  if (Array.isArray(converted)) converted = converted[0];
  if (!(converted instanceof Blob) || converted.size === 0) throw new Error('تعذر تحويل صورة HEIC');
  return converted;
}

async function readEmployeePhoto(file, maxSide = 1200) {
  let sourceFile = file;
  let convertedHeic = false;
  if (await isHeicPhoto(file)) {
    try {
      sourceFile = await convertHeicPhoto(file);
      convertedHeic = true;
    } catch {
      throw new Error('تعذر تحويل صورة HEIC؛ اختر صورة أخرى أو أعد حفظها بصيغة JPG');
    }
  }

  let image;
  try {
    image = await decodePhotoSource(await readPhotoAsDataUrl(sourceFile));
  } catch (error) {
    if (convertedHeic) throw new Error('تم تحويل الصورة لكن تعذر فتحها؛ اختر صورة HEIC أخرى');
    try {
      sourceFile = await convertHeicPhoto(file);
      image = await decodePhotoSource(await readPhotoAsDataUrl(sourceFile));
    } catch {
      throw new Error('تعذر فتح الصورة أو تحويلها؛ اختر صورة JPG أو PNG أو HEIC أخرى');
    }
  }
  if (!image.naturalWidth || !image.naturalHeight) throw new Error('الصورة غير صالحة، اختر صورة أخرى');
  const scale = Math.min(1, maxSide / Math.max(image.naturalWidth, image.naturalHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('تعذر تجهيز الصورة، اختر صورة أخرى');
  context.drawImage(image, 0, 0, canvas.width, canvas.height);
  const photo = canvas.toDataURL('image/jpeg', 0.86);
  if (!hasUsableImageSource(photo)) throw new Error('تعذر تجهيز الصورة، اختر صورة أخرى');
  return photo;
}

document.addEventListener('error', (event) => {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  if (image.id === 'workerProfilePhoto') {
    image.classList.add('hidden');
    $('#workerAvatar')?.classList.remove('hidden');
  } else if (image.classList.contains('employee-profile-photo')) {
    image.classList.add('hidden');
    image.previousElementSibling?.classList.remove('hidden');
  }
}, true);

function toast(message) {
  const element = $('#toast');
  element.textContent = message;
  element.classList.add('show');
  setTimeout(() => element.classList.remove('show'), 2600);
}

$('#privacyToggle').onclick = () => {
  privacyMode = !privacyMode;
  const button = $('#privacyToggle');
  if (!button) return;
  button.classList.toggle('active', privacyMode);
  button.title = privacyMode ? 'إظهار الأرقام' : 'إخفاء الأرقام';
  button.setAttribute('aria-label', privacyMode ? 'إظهار الأرقام' : 'إخفاء الأرقام');
  applyPrivacy();
};

$('#togglePassword').onclick = () => {
  const input = $('#password');
  input.type = input.type === 'password' ? 'text' : 'password';
  $('#togglePassword').textContent = input.type === 'password' ? 'عرض' : 'إخفاء';
};

$('#loginForm').onsubmit = buttonGuard.wrap(async (event) => {
  event.preventDefault();
  $('#loginError').textContent = '';
  try {
    const user = await api('/api/login', { method: 'POST', body: JSON.stringify({ username: $('#username').value, password: $('#password').value }) });
    await initApp(user);
  } catch (error) { $('#loginError').textContent = error.message; }
});

async function initApp(sessionUser = null) {
  me = sessionUser || await api('/api/me');
  $('#loginScreen').classList.add('hidden');
  if (me.role === 'worker') {
    $('#app').classList.add('hidden');
    $('#workerPortal').classList.remove('hidden');
    await loadWorkerPortal();
    return;
  }
  $('#workerPortal').classList.add('hidden');
  $('#app').classList.remove('hidden');
  $('#userName').textContent = me.name;
  $('#userRole').textContent = me.role === 'admin' ? 'مدير النظام' : 'عامل تحصيل';
  $('#avatar').textContent = me.name.slice(0, 1);
  dashboardDate.value = previousDay(riyadhDate());
  $$('.admin-only').forEach((element) => element.style.display = me.role === 'admin' ? '' : 'none');
  await loadDashboard();
  const collection = new URLSearchParams(location.search).get('collection');
  if (collection && me.role === 'admin') await showCollectionNotice(collection);
}

function stopWorkerCamera() {
  if (workerCameraStream) workerCameraStream.getTracks().forEach(track => track.stop());
  workerCameraStream = null;
  const video = $('#workerCamera');
  if (video) {
    video.pause();
    video.srcObject = null;
    video.classList.add('hidden');
  }
  $('#workerCancelCamera').classList.add('hidden');
  $('#checkInLabel').textContent = 'صور حضورك';
}

async function startWorkerCamera() {
  if (!navigator.mediaDevices?.getUserMedia) {
    toast('هذا المتصفح لا يدعم التصوير المباشر. افتح الموقع بمتصفح حديث وآمن.');
    return;
  }
  try {
    stopWorkerCamera();
    workerCameraStream = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:{ ideal:'user' }, width:{ ideal:1280 }, height:{ ideal:1280 } }, audio:false });
    const video = $('#workerCamera');
    video.srcObject = workerCameraStream;
    await video.play();
    video.classList.remove('hidden');
    $('#checkInLabel').textContent = 'التقاط الصورة وتسجيل الحضور';
    $('#workerCancelCamera').classList.remove('hidden');
  } catch (error) {
    stopWorkerCamera();
    toast(error.name === 'NotAllowedError' ? 'اسمح للموقع باستخدام الكاميرا لتسجيل التحضير.' : 'تعذر تشغيل الكاميرا. تحقق من إعدادات الجهاز وحاول مجددًا.');
  }
}

function captureWorkerAttendancePhoto() {
  const video = $('#workerCamera');
  if (!video.videoWidth || !video.videoHeight) {
    toast('انتظر حتى تظهر صورة الكاميرا ثم التقط الصورة.');
    return;
  }
  const scale = Math.min(1, 1400 / Math.max(video.videoWidth, video.videoHeight));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(video.videoWidth * scale);
  canvas.height = Math.round(video.videoHeight * scale);
  canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
  return canvas.toDataURL('image/jpeg', 0.82);
}

let workerCollectionStore;
function correctionNote(c) {
  return c ? `<small class="muted">تسوية تقرير الشفت الصباحي · الكاش <bdi>${money(c.cashDelta)}</bdi> · الشبكة <bdi>${money(c.networkDelta)}</bdi></small>` : '';
}

let workerReceiptTypes = [];
function receiptInput() {
  const types = me.role === 'worker' ? workerReceiptTypes : dashboardData?.receiptTypes || [];
  const accept = [types.includes('image') && 'image/jpeg,image/png',types.includes('document') && 'application/pdf'].filter(Boolean);
  return accept.length ? `<label class="field full">إيصال واتساب اختياري · حتى ٤ ميجابايت<input type="file" id="waReceipt" accept="${accept.join(',')}"></label>` : '';
}

function noticeStatus(c) {
  const issues = (c.whatsappIssues || []).map(item =>
    `<li><bdi dir="ltr">${escapeHtml(item.key)}</bdi> · ${item.missing ? 'القيمة مفقودة' : 'صيغة غير صحيحة'}</li>`).join('');
  const warning = issues ? `<div class="deleted-notice" role="alert">راجع إعدادات واتساب في Render<ul>${issues}</ul></div>` : '';
  return warning + ['whatsapp','whatsappSecond'].map(key=>recipientStatus(c,key)).join('');
}

function recipientStatus(c,key) {
  const n = c[key];
  if (me.role !== 'admin' || !n) return '';
  const labels = {unconfigured:'غير مفعّل', sending:'جارٍ الإرسال',accepted:'قبلت ميتا الطلب',sent:'تم الإرسال',
    delivered:'تم التسليم على واتساب',read:'تمت القراءة',failed:'فشل الإرسال',upload_failed:'فشل رفع الإيصال',unknown:'تعذّر تأكيد الإرسال'};
  const stalled = n.state==='sending' && Date.now()-Date.parse(n.updatedAt)>60000;
  const text = labels[stalled ? 'unknown' : n.state] || 'قيد التحقق';
  const uncertain = !n.id && (stalled || n.state === 'unknown');
  const ready = c.whatsappReady ?? dashboardData?.whatsappReady;
  const retry = ready && (uncertain || ['failed','upload_failed','unconfigured'].includes(n.state));
  const reason = {timeout:'انتهت مهلة الاتصال',connection:'تعذّر إكمال طلب الإرسال',response:'رد غير مؤكد من ميتا'}[n.reason];
  const detail = uncertain ? (reason || 'لم يصل تأكيد للموقع') + (n.httpStatus ? ' (HTTP '+Number(n.httpStatus)+')' : '') : '';
  return `<div class="wa-status"><small>واتساب ${n.suffix ? '••••'+escapeHtml(n.suffix) : ''} · ${text}${n.attempts>1?' · تمت إعادة المحاولة':''}${n.code?' · '+Number(n.code):''}${detail ? " · "+escapeHtml(detail) : ""}${ready ? "" : " · إعداد واتساب غير مكتمل"}</small>
    <button type="button" class="secondary" data-wa-view="${escapeHtml(c.id)}">تحديث الحالة</button>
    ${retry ? `<button type="button" class="secondary" data-wa-retry="${escapeHtml(c.id)}" data-target="${key}" data-risk="${uncertain}" data-suffix="${escapeHtml(n.suffix || '')}" data-attempts="${Number(n.attempts)}">${uncertain?'إعادة إرسال يدوي':n.attempts?'إعادة المحاولة':'إرسال الآن'}</button>` : ''}</div>`;
}

async function showCollectionNotice(id) {
  try {
    const c = await api('/api/collections/'+encodeURIComponent(id));
    openModal('تفاصيل التحصيل',`<p>رقم العملية <bdi>${escapeHtml(c.id)}</bdi></p>
      <p>المحصّل ${escapeHtml(c.collectorName)} · ${escapeHtml(c.collectorUsername)}</p>
      <p>المحل ${escapeHtml(c.storeName)} · العميل ${escapeHtml(c.customerName || 'غير محدد')}</p>
      <p>${escapeHtml(c.date)} · ${escapeHtml(shiftLabel(c.shift))}</p>
      <p>وقت التسجيل ${escapeHtml(new Date(c.createdAt).toLocaleString('ar-SA-u-ca-gregory',{timeZone:'Asia/Riyadh'}))}</p>
      <p>الإجمالي ${payMoney(Number(c.cash)+Number(c.network))} · الخرج ${payMoney(c.expense)}</p>
      ${receiptRows([c], false)}
      ${noticeStatus(c)}`);
  } catch(error) { toast(error.message); }
}

document.addEventListener('click',buttonGuard.wrap(async event=>{
  const button = event.target.closest('[data-wa-view],[data-wa-retry]');
  if (!button || me?.role !== 'admin') return;
  const id = button.dataset.waView || button.dataset.waRetry;
  if (button.dataset.waRetry) {
    const confirmDuplicateRisk = button.dataset.risk === 'true';
    const warning = confirmDuplicateRisk ? 'قد تكون الرسالة السابقة وصلت. تأكد من عدم وصولها حتى لا تتكرر.\n' : '';
    if (!confirm(warning + 'إرسال إشعار نصي بدون مرفق للرقم المنتهي بـ ' + button.dataset.suffix + '؟')) return;
    try {
      await api('/api/collections/'+encodeURIComponent(id)+'/whatsapp',{method:'POST',body:JSON.stringify({target:button.dataset.target,confirmDuplicateRisk,attempts:Number(button.dataset.attempts)})});
    } catch(error) { toast(error.message); return; }
  }
  await showCollectionNotice(id);
  if (button.dataset.waView) toast('تم تحديث الحالة فقط دون إرسال رسالة');
  else toast('طُلب الإرسال. اضغط تحديث الحالة بعد قليل لمعرفة النتيجة');
}));

function showDeletionNotices(container, rows = []) {
  $(container).innerHTML = rows.map(c=>`<div class="notice-track"><div class="deleted-notice" data-notice="${escapeHtml(c.id)}">
    <strong>تم حذف التحصيل من قِبل المدير</strong>
    <div>${escapeHtml(c.storeName)} · ${escapeHtml(c.date)} · ${escapeHtml(shiftLabel(c.shift))}</div>
    <div>الكاش ${payMoney(c.cash)} · الشبكة ${payMoney(c.network)}</div>
    <small>رقم العملية <bdi>${escapeHtml(c.id)}</bdi></small>
    <button type="button" class="dismiss-notice">اسحب لليمين أو اضغط لحذف الإشعار →</button>
  </div></div>`).join('');
  $(container).querySelectorAll('.deleted-notice').forEach(bindNoticeSwipe);
}

function bindNoticeSwipe(card) {
  let start, busy = false;
  const limit = Math.min(100, card.offsetWidth * 0.32) || 90;
  function reset() {
    start = null;
    card.style.transform = '';
    card.classList.remove('dragging');
  }
  async function dismiss() {
    if (busy) return;
    busy = true;
    reset();
    card.style.transform = 'translateX(100%)';
    try {
      await api('/api/collection-notices/' + encodeURIComponent(card.dataset.notice), {method:'DELETE'});
      card.parentElement?.remove();
      toast('تم حذف الإشعار');
    } catch (error) {
      busy = false;
      reset();
      toast(error.message);
    }
  }
  const button = card.querySelector('button');
  button.onclick = dismiss;
  card.onpointerdown = e => {
    if (busy || !e.isPrimary || e.button !== 0) return;
    start = e;
  };
  card.onpointermove = e => {
    if (!start || e.pointerId !== start.pointerId) return;
    const dx = e.clientX - start.clientX;
    const dy = Math.abs(e.clientY - start.clientY);
    if (Math.max(Math.abs(dx), dy) < 8) return;
    if (dx < dy * 1.3) return reset();
    card.setPointerCapture(e.pointerId);
    card.classList.add('dragging');
    card.style.transform = `translateX(${Math.min(dx, card.offsetWidth)}px)`;
  };
  card.onpointerup = e => {
    if (!start || e.pointerId !== start.pointerId) return;
    const dx = e.clientX - start.clientX;
    if (dx >= limit && dx > Math.abs(e.clientY - start.clientY) * 1.3) dismiss();
    else reset();
  };
  card.onpointercancel = reset;
  card.onlostpointercapture = e => { if (e.target === card && start) reset(); };
}

function collectionModeField(weekly = false) {
  return `<label class="field full">طريقة استلام الكاش<select name="collectionMode">
    <option value="daily">يومي</option>
    <option value="weekly" ${weekly ? 'selected' : ''}>أسبوعي · صندوق للمحل</option>
  </select></label>`;
}

function pendingCash(store) {
  const rows = store.entries.filter(c => c.pendingHandover && c.cash > 0);
  const cents = rows.reduce((sum,c) => sum + Math.round(c.cash * 100), 0);
  return {rows, amount:supplyMoney(cents)};
}

function storeReceipts(store) {
  if (!store.weeklyCash || me.role !== 'admin') return receiptRows(store.entries);
  const {rows,amount} = pendingCash(store);
  return `<section class="weekly-box">
    <div>صندوق المحل · كاش بانتظار الاستلام</div>
    <strong>${amount}</strong>
    <small>رصيد جميع الأيام حتى الآن</small>
    ${rows.length ? `<details><summary>تفاصيل التحصيلات (${rows.length})</summary>
      ${receiptRows(rows)}</details>
      <button type="button" class="primary full" data-transfer-box="${escapeHtml(store.id)}">استلام وترحيل للصندوق الأساسي</button>`
    : '<small>لا يوجد كاش معلّق</small>'}
  </section>${receiptRows(store.entries.filter(c => !c.pendingHandover || !c.cash))}`;
}

document.addEventListener('click',buttonGuard.wrap(async event => {
  const button = event.target.closest('[data-transfer-box]');
  if (!button) return;
  const store = dashboardData.stores.find(s => s.id === button.dataset.transferBox);
  if (!store?.weeklyCash) return;
  const {rows,amount} = pendingCash(store);
  if (!rows.length || !confirm(`هل استلمت ${amount} من ${store.name}؟ سيتم ترحيل كاش ${rows.length} تحصيلات للصندوق الأساسي.`)) return;
  const entries = rows.map(({id,cash,date,updatedAt}) => ({id,cash,date,updatedAt}));
  let message;
  try {
    await api('/api/stores/'+encodeURIComponent(store.id)+'/receive-cash',{method:'POST',body:JSON.stringify({entries})});
    message = 'تم ترحيل ' + amount + ' للصندوق الأساسي';
  } catch (error) { message = error.message; }
  try { await loadDashboard(); }
  catch { message += ' · حدّث الصفحة لمراجعة الرصيد'; }
  toast(message);
}));

function receiptRows(entries = [], showDetails = true) {
  return entries.map(c => {
    const status = c.pendingHandover ? 'بانتظار التسليم' : c.inSafe ? 'أُضيف للصندوق' : c.cash ? 'لا توجد حركة مرتبطة' : 'بدون كاش';
    const details = [c.storeName,c.date,shiftLabel(c.shift),c.collectorUsername || 'غير معروف'].filter(Boolean).join(' · ');
    return `<div class="receipt-row">
      <div><small>${escapeHtml(details)}</small>
        <div>الكاش ${payMoney(c.cash)} · الشبكة ${payMoney(c.network)}</div>
        ${showDetails && me.role === 'admin' ? `<div><small>رقم العملية <bdi>${escapeHtml(c.id)}</bdi></small>
          <button type="button" class="secondary" data-wa-view="${escapeHtml(c.id)}">تفاصيل التحصيل</button></div>` : ''}
        <strong class="receipt-state ${c.pendingHandover ? 'waiting' : c.inSafe ? 'paid' : ''}">${status}</strong>
      </div>
      ${c.pendingHandover && me.role === 'admin' ? `<div class="receipt-actions"><button class="primary" data-receive="${escapeHtml(c.id)}" data-store="${escapeHtml(c.storeId)}" data-cash="${Number(c.cash)}" data-details="${escapeHtml(details)}">تم التسليم</button>
        <button type="button" class="danger-button" data-delete-pending="${escapeHtml(c.id)}" data-updated="${escapeHtml(c.updatedAt || '')}" data-network="${Number(c.network)}">حذف</button></div>` : ''}
    </div>`;
  }).join('');
}

document.addEventListener('click', buttonGuard.wrap(async event => {
  const button = event.target.closest('[data-receive],[data-delete-pending]');
  if (!button || button.disabled) return;
  const actions = button.closest('.receipt-actions');
  const {receive,store,cash,details} = actions.querySelector('[data-receive]').dataset;
  const deleting = button.hasAttribute('data-delete-pending');
  const network = Number(button.dataset.network);
  const prompt = deleting
    ? `حذف هذا التحصيل المعلّق فقط؟\n${details}\nالكاش ${payMoney(Number(cash))} · الشبكة ${payMoney(network)}\nرقم العملية ${receive}\nسيظهر للعامل إشعار بالحذف.`
    : `تأكيد استلام ${payMoney(Number(cash))} كاش؟\n${details}`;
  if (!confirm(prompt)) return;
  const buttons = actions.querySelectorAll('button');
  buttons.forEach(b=>b.disabled=true);
  try {
    const path = '/api/collections/'+encodeURIComponent(receive);
    if (deleting) {
      await api(path+'?pendingOnly=1',{method:'DELETE',body:JSON.stringify({
        cash:Number(cash),network,storeId:store,updatedAt:button.dataset.updated
      })});
    } else {
      await api(path+'/receive',{method:'POST',body:JSON.stringify({cash:Number(cash),storeId:store})});
    }
    if (button.closest('#modal')) closeModal();
    await loadDashboard();
    if ($('#reportsView').classList.contains('active')) await loadReport();
    toast(deleting ? 'تم حذف التحصيل وإشعار العامل' : 'تم تأكيد التسليم');
  } catch (error) { toast(error.message); buttons.forEach(b=>b.disabled=false); }
}));

document.addEventListener('change', async event => {
  const input = event.target;
  if (!input.matches('[data-collection-access]')) return;
  input.disabled = true;
  try {
    await api('/api/employees/'+encodeURIComponent(input.dataset.collectionAccess)+'/collection-access',{
      method:'PUT',body:JSON.stringify({enabled:input.checked})
    });
    toast('تم تحديث صلاحية التحصيل');
  } catch (error) { input.checked = !input.checked; toast(error.message); }
  finally { input.disabled = false; }
});

function renderWorkerCollections(access) {
  const panel = $('#workerCollections');
  workerCollectionStore = access?.store;
  panel.classList.toggle('hidden',!access);
  panel.innerHTML = access ? `<div class="toolbar"><h3>التحصيل</h3><button class="secondary" id="refreshReceipts">تحديث</button></div>
    ${access.store ? `<button class="primary" onclick="openCollection()">تسجيل تحصيل · ${escapeHtml(access.store.name)}</button>` : '<p>يلزم تحديد محل واحد للعامل أو تسجيل الحضور في المحل.</p>'}
    ${receiptRows(access.entries)}` : '';
  if (access) $('#refreshReceipts').onclick = buttonGuard.wrap(async () => {
    try { await refreshWorkerCollections(); }
    catch (error) { toast(error.message); }
  });
}

async function refreshWorkerCollections() {
  const state = await api('/api/attendance/me');
  showDeletionNotices('#workerCollectionsDeletions',state.deletions);
  renderWorkerCollections(state.collectionAccess);
}

async function loadWorkerPortal() {
  const state = await api('/api/attendance/me');
  renderWorkerDocuments(state.documents);
  showDeletionNotices('#workerCollectionsDeletions',state.deletions);
  workerReceiptTypes = state.receiptTypes || [];
  renderWorkerCollections(state.collectionAccess);
  workerAttendanceStores = state.stores || [];
  loadMyOrders();
  $('#workerName').textContent = state.employee.name;
  $('#workerAvatar').textContent = state.employee.name.slice(0, 1);
  if (hasUsableImageSource(state.employee.photo)) {
    $('#workerProfilePhoto').src = state.employee.photo;
    $('#workerProfilePhoto').classList.remove('hidden');
    $('#workerAvatar').classList.add('hidden');
  } else {
    $('#workerProfilePhoto').classList.add('hidden');
    $('#workerAvatar').classList.remove('hidden');
  }
  $('#workerAssignedStores').textContent = workerAttendanceStores.length
    ? `يعمل في: ${workerAttendanceStores.map(store => store.name).join('، ')}`
    : 'لا يوجد فرع محدد';
  $('#workerShiftHours').textContent = `الدوام: ${formatShiftHours(state.employee.shiftStart, state.employee.shiftEnd)}`;
  $('#workerDate').textContent = new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn', { dateStyle: 'full', timeZone: 'Asia/Riyadh' }).format(new Date());
  const storeSelect = $('#workerAttendanceStore');
  const multipleStores = workerAttendanceStores.length > 1;
  $('#attendanceStoreField').classList.toggle('hidden', !multipleStores);
  storeSelect.innerHTML = (multipleStores ? '<option value="">اختر المحل</option>' : '') +
    workerAttendanceStores.map(store => `<option value="${escapeHtml(store.id)}">${escapeHtml(store.name)}</option>`).join('');
  stopWorkerCamera();

  const attendance = state.attendance;
  const checkInForm = $('#workerCheckInForm');
  const checkOutButton = $('#workerCheckOut');
  const submitButton = $('#workerCheckIn');
  if (attendance?.checkInAt) {
    $('#workerAttendanceStatus').textContent = `تم التحضير ${formatDateTime(attendance.checkInAt)}${attendance.checkOutAt ? `، والمغادرة ${formatDateTime(attendance.checkOutAt)}` : ''}`;
    checkInForm.classList.add('hidden');
    checkOutButton.classList.toggle('hidden', Boolean(attendance.checkOutAt));
    checkOutButton.disabled = false;
  } else if (workerAttendanceStores.length) {
    $('#workerAttendanceStatus').textContent = 'يُسجّل حضورك تلقائيًا عند التقاط الصورة.';
    checkInForm.classList.remove('hidden');
    checkOutButton.classList.add('hidden');
    submitButton.disabled = false;
  } else {
    $('#workerAttendanceStatus').textContent = 'لا يوجد محل مرتبط بحسابك. تواصل مع المدير.';
    checkInForm.classList.add('hidden');
    checkOutButton.classList.add('hidden');
  }

  $('#workerCancelCamera').onclick = stopWorkerCamera;
  storeSelect.onchange = stopWorkerCamera;
  checkInForm.onsubmit = buttonGuard.wrap(async event => {
    event.preventDefault();
    if (workerAttendanceSubmitting || !storeSelect.value) return;
    workerAttendanceSubmitting = true;
    submitButton.disabled = true;
    storeSelect.disabled = true;
    try {
      if (!workerCameraStream) {
        $('#checkInLabel').textContent = 'جارٍ فتح الكاميرا…';
        await startWorkerCamera();
        return;
      }
      const photo = captureWorkerAttendancePhoto();
      if (!photo) return;
      stopWorkerCamera();
      $('#checkInLabel').textContent = 'جارٍ تسجيل الحضور…';
      await api('/api/attendance/check-in', { method:'POST', body:JSON.stringify({ storeId:storeSelect.value, photo }) });
      await loadWorkerPortal();
    } catch (error) {
      stopWorkerCamera();
      toast(error.message);
    } finally {
      if (!workerCameraStream) $('#checkInLabel').textContent = 'صور حضورك';
      storeSelect.disabled = false;
      submitButton.disabled = false;
      workerAttendanceSubmitting = false;
    }
  });
  checkOutButton.onclick = buttonGuard.wrap(async () => {
    if (workerAttendanceSubmitting) return;
    workerAttendanceSubmitting = true;
    checkOutButton.disabled = true;
    try {
      await api('/api/attendance/check-out', { method:'POST', body:'{}' });
      await loadWorkerPortal();
    } catch (error) {
      toast(error.message);
      checkOutButton.disabled = false;
    } finally {
      workerAttendanceSubmitting = false;
    }
  });
}

const dashboardDate = $('#dashboardDate');
let dashboardRequest = 0;
dashboardDate.onchange = async () => {
  if (!dashboardDate.value) dashboardDate.value = previousDay(today);
  try { await loadDashboard(); }
  catch (error) {
    dashboardDate.value = dashboardData?.date || previousDay(today);
    toast(error.message);
  }
};

async function loadDashboard(date = dashboardDate.value || previousDay(today)) {
  const request = ++dashboardRequest;
  const data = await api(`/api/dashboard?date=${encodeURIComponent(date)}`);
  if (request !== dashboardRequest) return;
  dashboardData = data;
  dashboardDate.value = data.date;
  updateBusinessLabel(data.date);
  for (const el of document.querySelectorAll('#dashboardView [data-private-original]')) delete el.dataset.privateOriginal;
  showDeletionNotices('#storeCardsDeletions',dashboardData.deletions);
  renderAlerts(dashboardData.documentAlerts);
  $('#safeCash').textContent = money(dashboardData.safeCash);
  $('#dailyCashTotal').textContent = money(dashboardData.dailyCashTotal);
  for (const label of document.querySelectorAll('.received-stores')) {
    label.textContent = 'المستلم من المحلات (' + dashboardData.receivedStores + ')';
  }
  $('#receivedNetworkTotal').textContent = payMoney(dashboardData.receivedNetworkTotal);
  $('#receivedCashTotal').textContent = payMoney(dashboardData.receivedCashTotal);
  $('#networkTotal').textContent = money(dashboardData.dailyNetworkTotal);
  $('#activeStores').textContent = dashboardData.stores.length;
  const cards = dashboardData.stores.map((store) => {
    const last = store.latestCollection;
    return `
    <article class="store-card">
      <div class="store-head">
        <div class="store-name"><div class="store-logo">${escapeHtml(store.name.slice(0, 1))}</div><div><strong>${escapeHtml(store.name)}</strong><p>${escapeHtml(store.code)}</p></div></div>
      </div>
      ${last ? `<p class="muted">آخر تحصيل · <bdi>${escapeHtml(last.date)}</bdi>${last.shift && last.shift !== 'مفتوح' ? ' · ' + escapeHtml(shiftLabel(last.shift)) : ''}</p>
      <div class="store-values">
        <div><span>الكاش</span><strong>${payMoney(last.cash)}</strong></div>
        <div><span>الشبكة</span><strong>${payMoney(last.network)}</strong></div>
        <div><span>المصروفات</span><strong>${payMoney(last.expense)}</strong></div>
      </div>` : '<p class="muted">لا توجد تحصيلات لهذا الشهر</p>'}
      ${storeReceipts(store)}
      <div class="store-actions" style="margin-top:14px">
        <button class="primary" style="width:100%" onclick="openCollection('${store.id}')">تحصيل</button>
      </div>
    </article>`;
  }).join('');
  $('#storeCards').innerHTML = cards || '<div class="panel empty">لا توجد محلات متاحة لك</div>';
  applyPrivacy();
  markViewFresh('dashboard');
}

$$('.nav-item').forEach((button) => button.onclick = buttonGuard.wrap(() => switchView(button.dataset.view)));
function switchView(name) {
  $$('.nav-item').forEach((item) => item.classList.toggle('active', item.dataset.view === name));
  $$('.view').forEach((view) => view.classList.remove('active'));
  $(`#${name}View`).classList.add('active');
  $('#viewTitle').textContent = { orders: 'الطلبات', supply: 'توريد البضائع', dashboard: 'لوحة المتابعة', stores: 'المحلات', safe: 'الصندوق', reports: 'التقارير اليومية', employees: 'العمال والرواتب', users: 'المستخدمون والصلاحيات' }[name];
  const loaders = {
    dashboard: () => loadDashboard(),
    stores: () => loadStores(true),
    safe: loadSafe,
    reports: async () => { await populateReportFilters(); await loadReport(); },
    users: loadUsers,
    employees: loadEmployees
  };
  if (name === 'orders') return loadOrders();
  if (name === "supply") return loadSupply().catch(error => toast(error.message));
  if (loaders[name]) return refreshViewIfNeeded(name, loaders[name]);
}

async function loadStores(refresh = false) {
  if (refresh || !dashboardData) await loadDashboard();
  $('#storesTable').innerHTML = `<div class="panel table-wrap"><table class="table"><thead><tr><th>المحل</th><th>الرمز</th><th>نوع العمل</th><th>استلام الكاش</th><th>الكاش اليومي</th><th>الشبكة اليومية</th><th>المصروفات</th><th>الإجراءات</th></tr></thead><tbody>${dashboardData.stores.map((store) => `<tr><td><strong>${escapeHtml(store.name)}</strong></td><td>${escapeHtml(store.code)}</td><td>${escapeHtml(store.shiftType || 'شفت واحد')}</td><td>${store.weeklyCash ? 'أسبوعي' : 'يومي'}</td><td>${money(store.cash)}</td><td>${money(store.network)}</td><td>${money(store.expense)}</td><td><button class="secondary" onclick="buttonGuard.wait(event, editStore('${store.id}'))">تعديل</button> <button class="secondary" onclick="buttonGuard.wait(event, deleteStore('${store.id}','${escapeHtml(store.name)}'))">حذف</button></td></tr>`).join('')}</tbody></table></div>`;
  if (me.role === 'admin') await loadBalances();
  markViewFresh('stores');
}

let safeVersion = 0;
async function loadSafe() {
  const version = ++safeVersion;
  const month = $('#safeMonth').value || today.slice(0,7);
  const [data, transactions, destinations] = await Promise.all([
    api(`/api/dashboard?date=${month}-01`),
    api('/api/safe/transactions?month='+encodeURIComponent(month)),
    me?.role === 'admin' ? api('/api/safe/destinations') : Promise.resolve([])
  ]);
  if (version !== safeVersion) return;
  const withdrawals = transactions.filter(transaction => transaction.type === 'withdrawal').sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const tables = destinations.map(destination => {
    const rows = withdrawals.filter(transaction => transaction.destination === destination);
    const total = rows.reduce((sum, transaction) => sum + Number(transaction.amount), 0);
    const body = rows.map(transaction => `<tr><td>${escapeHtml(transaction.date)}</td><td><strong>${money(transaction.amount)}</strong></td><td>${escapeHtml(transaction.recipient || '—')}</td><td>${escapeHtml(transaction.note || '—')}</td><td><button class="secondary" onclick="buttonGuard.wait(event, editWithdrawal('${transaction.id}'))">تعديل</button> <button class="secondary" onclick="buttonGuard.wait(event, deleteWithdrawal('${transaction.id}'))">حذف</button></td></tr>`).join('');
    const emptyRow = '<tr><td colspan="5" class="empty">لا توجد سحبيات مسجلة لهذه الجهة</td></tr>';
    return `<div class="panel table-wrap" style="margin-top:16px"><div style="padding:14px 16px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between;align-items:center;gap:12px"><strong>${escapeHtml(destination)}</strong><div style="display:flex;align-items:center;gap:12px"><strong>${money(total)}</strong>${me?.role === 'admin' ? `<button class="primary" type="button" data-withdrawal-destination="${escapeHtml(destination)}">سحبية</button>` : ''}</div></div><table class="table"><thead><tr><th>التاريخ</th><th>المبلغ المسحوب</th><th>المستلم</th><th>الملاحظات</th><th>الإجراءات</th></tr></thead><tbody>${body || emptyRow}</tbody><tfoot><tr><th>الإجمالي</th><th>${money(total)}</th><th colspan="3"></th></tr></tfoot></table></div>`;
  }).join('');
  const unspecified = withdrawals.filter(transaction => !transaction.destination);
  let unspecifiedTable = '';
  if (unspecified.length) {
    const total = unspecified.reduce((sum, transaction) => sum + Number(transaction.amount), 0);
    const body = unspecified.map(transaction => `<tr><td>${escapeHtml(transaction.date)}</td><td><strong>${money(transaction.amount)}</strong></td><td>${escapeHtml(transaction.recipient || '—')}</td><td>${escapeHtml(transaction.note || '—')}</td><td><button class="secondary" onclick="buttonGuard.wait(event, editWithdrawal('${transaction.id}'))">تعديل</button> <button class="secondary" onclick="buttonGuard.wait(event, deleteWithdrawal('${transaction.id}'))">حذف</button></td></tr>`).join('');
    unspecifiedTable = `<div class="panel table-wrap" style="margin-top:16px"><div style="padding:14px 16px;border-bottom:1px solid var(--line);display:flex;justify-content:space-between"><strong>غير محدد</strong><strong>${money(total)}</strong></div><table class="table"><thead><tr><th>التاريخ</th><th>المبلغ المسحوب</th><th>المستلم</th><th>الملاحظات</th><th>الإجراءات</th></tr></thead><tbody>${body}</tbody></table></div>`;
  }
  const emptyContent = me?.role === 'admin' ? 'اضغط «سحب من الصندوق» لإنشاء جهة سحب جديدة.' : 'لا توجد سحوبات مسجلة';
  $('#safeContent').innerHTML = `<div class="summary-grid"><article class="stat-card"><span class="icon green">₪</span><div><p>رصيد الصندوق الحالي</p><strong>${payMoney(data.safeCash)}</strong></div></article><article class="stat-card"><span class="icon blue">▣</span><div><p>إجمالي الشبكة للشهر المحدد</p><strong>${money(data.networkTotal)}</strong></div></article></div>${tables || unspecifiedTable || `<div class="panel empty" style="margin-top:16px">${emptyContent}</div>`}${tables ? unspecifiedTable : ''}`;
  $$('#safeContent [data-withdrawal-destination]').forEach(button => {
    button.onclick = () => window.openWithdrawal(button.dataset.withdrawalDestination);
  });
  markViewFresh('safe');
}

async function populateReportFilters() {
  const stores = dashboardData?.stores || await api('/api/stores');
  const selectedStore = $('#reportStore').value;
  $('#reportStore').innerHTML = '<option value="">كل المحلات</option>' + stores.map(store => `<option value="${store.id}">${escapeHtml(store.name)}</option>`).join('');
  if (stores.some(store => store.id === selectedStore)) $('#reportStore').value = selectedStore;
  if (!reportFiltersInitialized) {
    if (!$('#reportDate').value) $('#reportDate').value = today;
    if (!$('#reportMonth').value) $('#reportMonth').value = today.slice(0, 7);
    $('#reportStore').onchange = loadReport;
    $('#reportDate').onchange = loadReport;
    $('#reportMonth').onchange = loadReport;
    reportFiltersInitialized = true;
  }
}

async function loadReport() {
  if (!$('#reportMonth').value) await populateReportFilters();
  const requestVersion = ++reportRequestVersion;
  const month = $('#reportMonth').value || today.slice(0, 7);
  const date = $('#reportDate').value || today;
  const storeId = $('#reportStore').value || '';
  const [daily, data] = await Promise.all([
    api(`/api/reports/daily?date=${encodeURIComponent(date)}`),
    api(`/api/reports/monthly?month=${encodeURIComponent(month)}&storeId=${encodeURIComponent(storeId)}`)
  ]);
  if (requestVersion !== reportRequestVersion) return;
  const filteredDaily = daily.report.filter(row => !storeId || row.store.id === storeId);
  const dailySections = filteredDaily.map(row => {
    const {firstShift,secondShift} = row;
    const expense = row.expense;
    const expenseDescription = [
      ...row.collections.map(collection => collection.expenseDescription),
      ...row.expenses.map(item => item.note || item.category)
    ].filter(Boolean).join('، ') || '—';
    const resetButton = me?.role === 'admin' ? ` <button class="secondary" onclick="buttonGuard.wait(event, resetStoreDay('${row.store.id}', '${date}'))">تصفير اليوم</button>` : '';
    return `<div class="panel report-store-panel" style="margin-bottom:16px"><div class="report-store-heading"><strong>${escapeHtml(row.store.name)}</strong><strong>${escapeHtml(date)}</strong></div><div class="table-wrap report-table-scroll"><table class="table"><thead><tr><th>التاريخ</th><th>اليوم</th><th>كاش الصباحي</th><th>شبكة الصباحي</th><th>كاش المسائي</th><th>شبكة المسائي</th><th>الخرج</th><th>وصف الخرج</th></tr></thead><tbody><tr><td>${escapeHtml(date)}</td><td>${escapeHtml(new Intl.DateTimeFormat('ar-SA', { weekday:'long', timeZone:'Asia/Riyadh' }).format(new Date(`${date}T12:00:00`)))}</td><td>${money(firstShift.cash || 0)}</td><td>${money(firstShift.network || 0)}</td><td>${money(secondShift.cash || 0)}</td><td>${money(secondShift.network || 0)}</td><td>${money(expense)}</td><td>${escapeHtml(expenseDescription)}</td></tr></tbody></table></div>${correctionNote(row.correction)}${receiptRows(row.collections)}<div class="report-table-actions"><button class="secondary" onclick="buttonGuard.wait(event, chooseCollectionToEdit('${row.store.id}'))">التعديل</button>${resetButton}</div></div>`;
  }).join('');
  const sections = data.report.map(section => {
    const rows = section.rows.map(row => `<tr><td>${escapeHtml(row.date)}</td><td>${escapeHtml(row.day)}</td><td>${money(row.cash1)}</td><td>${money(row.network1)}</td><td>${money(row.cash2)}</td><td>${money(row.network2)}</td><td>${money(row.expense)}</td><td>${escapeHtml(row.expenseDescription)}${correctionNote(row.correction)}</td></tr>`).join('');
    const resetButton = me?.role === 'admin' ? ` <button class="secondary" onclick="chooseStoreDayToReset('${section.store.id}', '${month}')">تصفير اليوم</button>` : '';
    return `<div class="panel report-store-panel" style="margin-bottom:16px"><div class="report-store-heading"><strong>${escapeHtml(section.store.name)}</strong></div><div class="table-wrap report-table-scroll"><table class="table"><thead><tr><th>التاريخ</th><th>اليوم</th><th>كاش الصباحي</th><th>شبكة الصباحي</th><th>كاش المسائي</th><th>شبكة المسائي</th><th>الخرج</th><th>وصف الخرج</th></tr></thead><tbody>${rows}</tbody><tfoot><tr><th colspan="2">الإجمالي</th><th>${money(section.totals.cash1)}</th><th>${money(section.totals.network1)}</th><th>${money(section.totals.cash2)}</th><th>${money(section.totals.network2)}</th><th>${money(section.totals.expense)}</th><th>—</th></tr></tfoot></table></div><details><summary>تفاصيل التحصيل والتسليم</summary>${receiptRows(data.collections.filter(c => c.storeId === section.store.id))}</details><div class="report-table-actions"><button class="secondary" onclick="buttonGuard.wait(event, chooseCollectionToEdit('${section.store.id}', '${month}'))">التعديل</button>${resetButton}<button class="secondary" onclick="downloadMonthlyPdf('${section.store.id}')">تنزيل جدول المحل PDF</button></div></div>`;
  }).join('');
  window.monthlyPdfData = { month, report: data.report, collections: data.collections || [] };
  $('#reportContent').innerHTML = `<div class="toolbar" style="margin-top:0"><div><h3>التقرير اليومي</h3></div></div>${dailySections || '<div class="panel empty">لا توجد تحصيلات في هذا اليوم</div>'}<div class="toolbar"><div><h3>الملخص الشهري</h3><p class="muted">تفصيل الشفتات خلال الشهر المحدد</p></div><button class="primary" onclick="downloadMonthlyPdf()">تنزيل الجداول كاملة PDF</button></div>${sections}`;
  markViewFresh('reports');
}

window.downloadMonthlyPdf = (storeId = '') => {
  const reportData = window.monthlyPdfData;
  if (!reportData) { toast('حمّل التقرير الشهري أولاً'); return; }
  const sections = reportData.report.filter(section => !storeId || section.store.id === storeId);
  if (!sections.length) { toast('لا توجد جداول للتنزيل'); return; }
  const summaryTables = sections.map(section => {
    const rows = section.rows.map(row => `<tr><td>${escapeHtml(row.date)}</td><td>${escapeHtml(row.day)}</td><td>${money(row.cash1)}</td><td>${money(row.network1)}</td><td>${money(row.cash2)}</td><td>${money(row.network2)}</td><td>${money(row.expense)}</td><td>${escapeHtml(row.expenseDescription)}${correctionNote(row.correction)}</td></tr>`).join('');
    return `<section><h2>${escapeHtml(section.store.name)} — الملخص الشهري</h2><table><thead><tr><th>التاريخ</th><th>اليوم</th><th>كاش الصباحي</th><th>شبكة الصباحي</th><th>كاش المسائي</th><th>شبكة المسائي</th><th>الخرج</th><th>وصف الخرج</th></tr></thead><tbody>${rows || '<tr><td colspan="8">لا توجد سجلات</td></tr>'}</tbody><tfoot><tr><th colspan="2">الإجمالي</th><th>${money(section.totals.cash1)}</th><th>${money(section.totals.network1)}</th><th>${money(section.totals.cash2)}</th><th>${money(section.totals.network2)}</th><th>${money(section.totals.expense)}</th><th>—</th></tr></tfoot></table></section>`;
  }).join('');
  const collectionRows = reportData.collections
    .filter(collection => !storeId || collection.storeId === storeId)
    .map(collection => {
      const storeName = sections.find(section => section.store.id === collection.storeId)?.store.name || '—';
      return `<tr><td>${escapeHtml(storeName)}</td><td>${escapeHtml(collection.collectorUsername || "—")}</td><td>${collection.pendingHandover ? "بانتظار التسليم" : collection.inSafe ? "أُضيف للصندوق" : "—"}</td><td>${escapeHtml(collection.date)}</td><td>${escapeHtml(shiftLabel(collection.shift || 'مفتوح'))}</td><td>${money(collection.cash)}</td><td>${money(collection.network)}</td><td>${money(collection.expense)}</td><td>${escapeHtml(collection.expenseDescription || '—')}</td></tr>`;
    }).join('');
  const detailsTable = `<section><h2>${storeId ? 'سجلات التحصيل' : 'سجلات التحصيل لكل المحلات'}</h2><table><thead><tr><th>المحل</th><th>المستخدم</th><th>التسليم</th><th>التاريخ</th><th>الشفت</th><th>الكاش</th><th>الشبكة</th><th>الخرج</th><th>الوصف</th></tr></thead><tbody>${collectionRows || '<tr><td colspan="9">لا توجد سجلات تحصيل</td></tr>'}</tbody></table></section>`;
  const title = `التقرير الشهري ${reportData.month}${storeId ? ` - ${sections[0].store.name}` : ''}`;
  const printWindow = window.open('', '_blank');
  if (!printWindow) { toast('اسمح بفتح النافذة لطباعة التقرير وحفظه PDF'); return; }
  printWindow.document.open();
  printWindow.document.write(`<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font-family:Arial,sans-serif;color:#172538;margin:24px;direction:rtl}h1{font-size:22px;margin-bottom:8px}h2{font-size:17px;margin:24px 0 10px}p{color:#667085;font-size:13px}table{width:100%;border-collapse:collapse;margin-bottom:20px;font-size:11px}th,td{border:1px solid #cbd5e1;padding:7px 6px;text-align:right}th{background:#edf2f7;font-weight:bold}tfoot th{background:#f7f9fb}thead{display:table-header-group}tr{break-inside:avoid}section{break-inside:avoid-page}@page{size:A4 landscape;margin:12mm}@media print{body{margin:0}}</style></head><body><h1>${escapeHtml(title)}</h1><p>تاريخ التقرير: ${escapeHtml(reportData.month)}</p>${summaryTables}${detailsTable}</body></html>`);
  printWindow.document.close();
  setTimeout(() => { printWindow.focus(); printWindow.print(); }, 300);
};

function setupTransfer(employees, stores) {
  const form = $('#transferForm');
  const worker = $('#transferWorker');
  const from = $('#transferFrom');
  const to = $('#transferTo');
  const submit = form.querySelector('button');
  const option = item => `<option value="${escapeHtml(item.id)}">${escapeHtml(item.name)}${item.code ? ' · ' + escapeHtml(item.code) : ''}</option>`;
  worker.innerHTML = '<option value="">اختر العامل</option>' + employees.map(option).join('');
  function updateStores() {
    const employee = employees.find(e => e.id === worker.value);
    const current = employee?.storeIds || [];
    const sources = current.map(id => stores.find(s => s.id === id) || { id, name:'محل غير نشط' });
    const targets = stores.filter(s => !current.includes(s.id));
    from.innerHTML = (sources.length === 1 ? '' : '<option value="">اختر المحل الحالي</option>') + sources.map(option).join('');
    to.innerHTML = `<option value="">${targets.length ? 'اختر المحل الجديد' : 'لا يوجد محل آخر متاح'}</option>` + targets.map(option).join('');
    from.disabled = !sources.length;
    to.disabled = !sources.length || !targets.length;
    submit.disabled = to.disabled;
  }
  worker.onchange = updateStores;
  updateStores();
  form.onsubmit = buttonGuard.wrap(async event => {
    event.preventDefault();
    if (submit.disabled) return;
    const message = `نقل ${worker.selectedOptions[0].text} من ${from.selectedOptions[0].text} إلى ${to.selectedOptions[0].text}؟`;
    if (!confirm(message)) return;
    submit.disabled = true;
    try {
      await api('/api/employees/' + encodeURIComponent(worker.value) + '/transfer', {
        method:'POST', body:JSON.stringify({ from:from.value, to:to.value })
      });
    } catch (error) {
      toast(error.message);
      submit.disabled = to.disabled;
      return;
    }
    $('#transferPanel').open = false;
    toast('تم نقل العامل بنجاح');
    try { await loadEmployees(); }
    catch { toast('تم النقل. حدّث الصفحة لعرض بيانات العامل الجديدة.'); }
  });
}

async function loadEmployees() {
  if (me.role !== 'admin') return;
  if (!$('#employeesMonth').value) $('#employeesMonth').value = today.slice(0, 7);
  const month = $('#employeesMonth').value;
  const [employees, attendance, stores] = await Promise.all([
    api(`/api/employees?month=${encodeURIComponent(month)}`),
    api(`/api/attendance?month=${encodeURIComponent(month)}`),
    api('/api/stores')
  ]);
  setupTransfer(employees, stores);
  const sections = await Promise.all(employees.map(async employee => {
    const details = await api(`/api/employees/${employee.id}/details?month=${encodeURIComponent(month)}`);
    const deductionsRows = details.deductions.map(d => `<tr><td>${escapeHtml(d.date)}</td><td>${payMoney(d.amount)}</td><td>${escapeHtml(d.description)}</td><td>${d.photo ? `<img src="${d.photo}" alt="صورة الخصم" style="width:54px;height:54px;border-radius:8px;object-fit:cover">` : '—'}</td><td>${d.settlementId ? "سداد مسجّل" : `<button class="secondary" onclick="buttonGuard.wait(event, editDeduction('${d.id}'))">تعديل</button> <button class="secondary" onclick="buttonGuard.wait(event, deleteDeduction('${d.id}'))">حذف</button>`}</td></tr>`).join('');
    const deliveryRows = details.deliveries.map(p => `<tr><td>${payMoney(p.amount)}</td><td>${p.paymentMethod === 'transfer' ? 'تحويل' : 'كاش'}${p.note ? ` · ${escapeHtml(p.note)}` : ''}</td><td><button class="secondary" onclick="buttonGuard.wait(event, deletePayrollDelivery('${p.id}'))">حذف</button></td></tr>`).join('');
    const branchNames = (employee.storeIds || []).map(id => stores.find(store => store.id === id)?.name).filter(Boolean);
    const photoZoom = Number(employee.photoZoom || 1);
    const initial = escapeHtml(employee.name.slice(0, 1));
    const photo = hasUsableImageSource(employee.photo)
      ? `<div style="width:64px;height:64px;border-radius:50%;overflow:hidden;flex:0 0 64px"><div class="avatar employee-photo-fallback hidden" style="width:64px;height:64px">${initial}</div><img class="employee-profile-photo" src="${escapeHtml(employee.photo)}" alt="${escapeHtml(employee.name)}" style="width:64px;height:64px;border-radius:50%;object-fit:cover;transform:scale(${photoZoom});border:2px solid #e7ecf1"></div>`
      : `<div class="avatar" style="width:64px;height:64px;flex:0 0 64px">${initial}</div>`;
    const employeeAttendance = attendance.filter(record => record.employeeId === employee.id);
    const renderAttendanceTable = records => `<div class="employee-table-scroll"><table class="table employee-attendance-table"><thead><tr><th>التاريخ</th><th>المحل</th><th>وقت التحضير</th><th>الصورة</th><th>المغادرة</th></tr></thead><tbody>${records.map(record => {
      const storeName = stores.find(store => store.id === record.storeId)?.name || '—';
      const checkInPhoto = record.checkInPhotoUrl
        ? `<button class="attendance-photo-button" type="button" data-attendance-photo="${escapeHtml(record.checkInPhotoUrl)}" data-attendance-name="${escapeHtml(employee.name)}" data-attendance-date="${escapeHtml(record.date)}" data-attendance-time="${escapeHtml(record.checkInAt || '')}" aria-label="تكبير صورة تحضير ${escapeHtml(employee.name)}"><img src="${escapeHtml(record.checkInPhotoUrl)}" alt="صورة تحضير ${escapeHtml(employee.name)}" loading="lazy" style="width:40px;height:40px;border-radius:7px;object-fit:cover"></button>`
        : '—';
      return `<tr><td>${escapeHtml(record.date)}</td><td>${escapeHtml(storeName)}</td><td>${escapeHtml(formatDateTime(record.checkInAt))}</td><td>${checkInPhoto}</td><td>${escapeHtml(formatDateTime(record.checkOutAt))}</td></tr>`;
    }).join('')}</tbody></table></div>`;
    const recentAttendance = employeeAttendance.slice(0, 3);
    const olderAttendance = employeeAttendance.slice(3);
    const attendanceContent = employeeAttendance.length
      ? `${renderAttendanceTable(recentAttendance)}${olderAttendance.length ? `<details class="employee-fold employee-older-attendance"><summary>عرض بقية السجل (${olderAttendance.length})</summary>${renderAttendanceTable(olderAttendance)}</details>` : ''}`
      : '<p class="employee-empty-note">لا يوجد حضور مسجل لهذا الشهر</p>';
    const id = escapeHtml(employee.id);
    const controls = [['attendance', 'الحضور'], ['deductions', 'الخصومات'], ['salary', 'الراتب']];
    return `<article class="employee-card">
      <div class="staff-heading">
        ${photo}
        <div><strong>${escapeHtml(employee.name)}</strong>
          <small>${escapeHtml(branchNames.join('، ') || 'لم يحدد المحل')}</small>
          <small>${escapeHtml(formatShiftHours(employee.shiftStart, employee.shiftEnd))}</small>
        </div>
      </div>
      <details class="staff-settings employee-fold">
        <summary>إدارة العامل</summary>
        <label class="access-check"><input type="checkbox" data-collection-access="${id}" ${employee.canCollect ? "checked" : ""}> إظهار التحصيل للعامل في محله</label>
        <div class="employee-meta">اسم الدخول: ${escapeHtml(employee.loginUsername || 'لا يوجد حساب')}</div>
        <div class="employee-actions">
          <button class="secondary" onclick="buttonGuard.wait(event, editEmployee('${id}'))">تعديل العامل</button>
          <button class="secondary" onclick="buttonGuard.wait(event, editEmployeeLogin('${id}'))">بيانات الدخول</button>
          <button class="danger-button" onclick="buttonGuard.wait(event, deleteEmployee('${id}'))">حذف العامل</button>
        </div>
      </details>
      <div class="staff-documents" data-employee="${id}">${documentEditor(employee.documents)}</div>
      <div class="staff-controls" role="group" aria-label="سجلات ${escapeHtml(employee.name)}">
        ${controls.map(([key, label]) => `<button type="button" aria-expanded="false" aria-controls="${key}-${id}">${label}</button>`).join('')}
      </div>
      <section hidden id="attendance-${id}">
        <div class="employee-section-title"><strong>الحضور والمغادرة</strong><span>${escapeHtml(month)} · ${employeeAttendance.length} سجل</span></div>
        ${attendanceContent}
      </section>
      <section hidden id="deductions-${id}">
        <div class="employee-section-title"><strong>إجمالي الخصومات · ${money(details.deductionsTotal)}</strong>
          <button class="primary" onclick="buttonGuard.wait(event, openDeduction('${id}'))">إضافة خصم</button></div>
        <div class="employee-table-scroll"><table class="table"><thead><tr><th>التاريخ</th><th>المبلغ</th><th>السبب</th><th>الصورة</th><th>الإجراء</th></tr></thead><tbody>${deductionsRows || '<tr><td colspan="5" class="empty">لا توجد خصومات</td></tr>'}</tbody></table></div>
      </section>
      <section hidden id="salary-${id}">
        ${carrySummary(details)}
        <div class="employee-stats">
          <div class="employee-stat"><span>الراتب</span><strong>${payMoney(details.salary)}</strong></div>
          <div class="employee-stat"><span>المسلّم</span><strong>${payMoney(details.paid)}</strong></div>
          <div class="employee-stat"><span>المتبقي</span><strong>${payMoney(details.remaining)}</strong></div>
        </div>
        <button class="primary" ${details.payable > 0 ? '' : 'disabled'} onclick="buttonGuard.wait(event, openPayrollDelivery('${id}'))">تسليم راتب</button>
        ${deliveryRows ? `<details class="employee-fold"><summary>إدارة الدفعات</summary><div class="employee-table-scroll"><table class="table"><thead><tr><th>المبلغ</th><th>طريقة التسليم / البيان</th><th>الإجراء</th></tr></thead><tbody>${deliveryRows}</tbody></table></div></details>` : ''}
        <div class="staff-debts" data-worker="${id}">${debtList(details,id)}</div>
      </section>
    </article>`;
  }));
  const expanded = new Set($$('.staff-controls [aria-expanded="true"]').map(b => b.getAttribute('aria-controls')));
  $('#employeesContent').innerHTML = sections.join('') || '<div class="panel empty">لا يوجد عمال مسجلون</div>';
  for (const group of $$('.staff-controls')) {
    const buttons = [...group.querySelectorAll('button')];
    function selectPanel(selected) {
      for (const button of buttons) {
        const active = button === selected;
        button.setAttribute('aria-expanded', String(active));
        document.getElementById(button.getAttribute('aria-controls')).hidden = !active;
      }
    }
    selectPanel(buttons.find(b => expanded.has(b.getAttribute('aria-controls'))));
    for (const button of buttons) {
      button.onclick = () => selectPanel(button.getAttribute('aria-expanded') === 'true' ? null : button);
    }
  }
  markViewFresh('employees');
}

async function loadUsers() {
  if (me.role !== 'admin') return;
  const users = await api('/api/users');
  $('#usersTable').innerHTML = `<div class="panel table-wrap"><table class="table"><thead><tr><th>الاسم</th><th>اسم المستخدم</th><th>الدور</th><th>الحالة</th><th>الإجراءات</th></tr></thead><tbody>${users.map((user) => `<tr><td><strong>${escapeHtml(user.name)}</strong></td><td>${escapeHtml(user.username)}</td><td>${user.role === 'admin' ? 'مدير' : user.role === 'worker' ? 'عامل دوام' : 'عامل تحصيل'}</td><td><span class="badge">${user.active ? 'نشط' : 'متوقف'}</span></td><td><button class="secondary" onclick="buttonGuard.wait(event, editUser('${user.id}'))">تعديل</button> <button class="secondary" onclick="buttonGuard.wait(event, deleteUser('${user.id}','${escapeHtml(user.name)}'))">حذف</button></td></tr>`).join('')}</tbody></table></div>`;
  markViewFresh('users');
}

function openModal(title, body) {
  $('#modalTitle').textContent = title;
  $('#modalBody').innerHTML = body;
  $('#modal').classList.remove('hidden');
}

function closeAttendancePhoto() {
  $('#attendancePhotoViewer').classList.add('hidden');
  $('#attendancePhotoImage').src = '';
}

document.addEventListener('click', event => {
  const photoButton = event.target.closest('.attendance-photo-button');
  if (photoButton) {
    const checkInAt = photoButton.dataset.attendanceTime;
    const dateValue = photoButton.dataset.attendanceDate;
    const day = dateValue
      ? new Date(`${dateValue}T12:00:00+03:00`)
      : new Date(checkInAt);
    const dateLabel = new Intl.DateTimeFormat('ar-SA', {
      weekday:'long', year:'numeric', month:'long', day:'numeric', timeZone:'Asia/Riyadh'
    }).format(day);
    const timeLabel = checkInAt
      ? new Intl.DateTimeFormat('ar-SA', { hour:'numeric', minute:'2-digit', timeZone:'Asia/Riyadh' }).format(new Date(checkInAt))
      : '—';
    $('#attendancePhotoImage').src = photoButton.dataset.attendancePhoto;
    $('#attendancePhotoImage').alt = `صورة تحضير ${photoButton.dataset.attendanceName}`;
    $('#attendancePhotoCaption').textContent = `${dateLabel} — الساعة ${timeLabel}`;
    $('#attendancePhotoViewer').classList.remove('hidden');
    $('#closeAttendancePhoto').focus();
    return;
  }
  if (event.target.id === 'attendancePhotoViewer' || event.target.closest('#closeAttendancePhoto')) closeAttendancePhoto();
});

document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !$('#attendancePhotoViewer').classList.contains('hidden')) closeAttendancePhoto();
});

$('#closeModal').onclick = () => $('#modal').classList.add('hidden');
$('#modal').onclick = (event) => { if (event.target === $('#modal')) $('#modal').classList.add('hidden'); };

window.openCollection = (storeId = '') => {
  if (collectionSubmitting) return toast('جارٍ إرسال التحصيل، انتظر حتى يكتمل');
  const worker = me.role === 'worker';
  const pending = me.role !== 'admin';
  if (worker && !workerCollectionStore) return;
  const stores = worker ? [workerCollectionStore] : (dashboardData?.stores || []);
  const options = stores.map((store) => `<option value="${store.id}" ${store.id === storeId ? 'selected' : ''}>${escapeHtml(store.name)}</option>`).join('');
  const submissionId = globalThis.crypto?.randomUUID?.() || `collection-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  openModal('تسجيل تحصيل', `<form id="collectionForm"><input type="hidden" name="submissionId" value="${submissionId}"><div class="form-grid"><label class="field">المحل<select id="collectionStoreId" name="storeId" ${worker ? "disabled" : ""} required>${options}</select></label><label class="field">التاريخ<input name="date" type="date" value="${riyadhDate()}" required></label><label class="field">الشفت<select id="collectionShift" name="shift" required></select></label><label class="field">الكاش<input name="cash" type="number" min="0" step="0.01" placeholder="أدخل المبلغ" required></label><label class="field">الشبكة (فيزا)<input name="network" type="number" min="0" step="0.01" placeholder="أدخل المبلغ" required></label><label class="field">الخرج<input name="expense" type="number" min="0" step="0.01" placeholder="أدخل المبلغ" required></label><label class="field">وصف الخرج<input name="expenseDescription" placeholder="مثال: مشتريات أو رواتب"></label><label class="field full">اسم العميل<input name="customerName" maxlength="100" placeholder="اختياري"></label>${receiptInput()}<label class="field full">ملاحظة<input name="note" placeholder="اختياري"></label></div><p class="muted" style="font-size:13px"><span id="cashDestination"></span> الشبكة والخرج لا يضافان لرصيد الصندوق.</p><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary" type="submit">حفظ التحصيل</button></div></form>`);
  const updateCollectionShifts = () => {
    const store = stores.find(item => item.id === $('#collectionStoreId').value);
    $('#cashDestination').textContent = store?.weeklyCash
      ? 'يبقى الكاش في صندوق المحل حتى يستلمه المدير.'
      : pending ? 'يبقى الكاش معلّقًا حتى يؤكد المدير الاستلام.' : 'يُرحّل الكاش فقط إلى الصندوق تلقائياً.';
    $('#collectionForm button[type="submit"]').textContent = pending ? 'إرسال التحصيل' : store?.weeklyCash ? 'حفظ في صندوق المحل' : 'حفظ وترحيل الكاش';
    $('#collectionShift').innerHTML = store?.shiftType === 'شفتين'
      ? '<option>الشفت الصباحي</option><option>الشفت المسائي</option>'
      : '<option value="مفتوح">مفتوح</option>';
  };
  $('#collectionStoreId').onchange = updateCollectionShifts;
  updateCollectionShifts();
  $('#collectionForm').onsubmit = buttonGuard.wrap(async (event) => {
    event.preventDefault();
    if (collectionSubmitting || event.currentTarget.dataset.sent) return;
    collectionSubmitting = true;
    const formElement = event.target;
    const submitButton = formElement.querySelector('button[type="submit"]');
    const originalText = submitButton.textContent;
    submitButton.disabled = true;
    submitButton.textContent = worker ? 'جارٍ الإرسال…' : 'جارٍ الحفظ…';
    submitButton.style.opacity = '0.55';
    try {
      const payload = Object.fromEntries(new FormData(formElement));
      const file = formElement.querySelector('#waReceipt')?.files[0];
      if (file) {
        if (file.size > 4*1024*1024) throw Error('الحد الأعلى للإيصال ٤ ميجابايت');
        payload.receipt = await readPhotoAsDataUrl(file);
      }
      if (worker) payload.storeId = $('#collectionStoreId').value;
      await api('/api/collections', { method: 'POST', body: JSON.stringify(payload) });
      formElement.dataset.sent = 'true';
      submitButton.textContent = 'تم الإرسال';
      if (formElement.isConnected) $('#modal').classList.add('hidden');
      if (worker) await loadWorkerPortal();
      else await loadDashboard();
      toast('تم حفظ التحصيل بنجاح');
    } catch (error) {
      toast(formElement.dataset.sent ? 'تم حفظ التحصيل. حدّث الصفحة لعرضه.' : error.message);
    } finally {
      collectionSubmitting = false;
      if (!formElement.dataset.sent && formElement.isConnected && submitButton.isConnected) {
        submitButton.style.opacity = '';
        submitButton.disabled = false;
        submitButton.textContent = originalText;
      }
    }
  });
};

window.openExpense = (storeId = '') => {
  const options = (dashboardData?.stores || []).map((store) => `<option value="${store.id}" ${store.id === storeId ? 'selected' : ''}>${escapeHtml(store.name)}</option>`).join('');
  openModal('تسجيل مصروف للمحل', `<form id="expenseForm"><div class="form-grid"><label class="field">المحل<select name="storeId">${options}</select></label><label class="field">التاريخ<input name="date" type="date" value="${defaultBusinessDate(today)}" required></label><label class="field">المبلغ<input name="amount" type="number" min="0.01" step="0.01" required></label><label class="field">النوع<select name="category"><option>مصروف يومي</option><option>مشتريات</option><option>رواتب العمال</option><option>للمندوب</option></select></label><label class="field full">البيان<input name="note"></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary" type="submit">حفظ المصروف</button></div></form>`);
  $('#expenseForm').onsubmit = buttonGuard.wrap(async (event) => { event.preventDefault(); try { await api('/api/expenses',{method:'POST',body:JSON.stringify(Object.fromEntries(new FormData(event.target)))}); $('#modal').classList.add('hidden'); await loadDashboard(); toast('تم تسجيل المصروف'); } catch(error){toast(error.message)} });
};

window.openTransfer = (storeId = '') => {
  const options = (dashboardData?.stores || []).map((store) => `<option value="${store.id}" ${store.id === storeId ? 'selected' : ''}>${escapeHtml(store.name)}</option>`).join('');
  openModal('ترحيل الكاش للصندوق', `<form id="transferForm"><div class="form-grid"><label class="field">المحل<select name="storeId">${options}</select></label><label class="field">التاريخ<input name="date" type="date" value="${today}" required></label><label class="field full">المبلغ بالكاش<input name="amount" type="number" min="0.01" step="0.01" required></label><label class="field full">ملاحظة<input name="note" placeholder="مثال: تسليم نهاية الدوام"></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary" type="submit">ترحيل للصندوق</button></div></form>`);
  $('#transferForm').onsubmit = buttonGuard.wrap(async (event) => { event.preventDefault(); const form=Object.fromEntries(new FormData(event.target));form.type='transfer'; try { await api('/api/safe/transaction',{method:'POST',body:JSON.stringify(form)}); $('#modal').classList.add('hidden'); await loadDashboard(); toast('تم ترحيل الكاش للصندوق'); } catch(error){toast(error.message)} });
};

window.closeModal = () => $('#modal').classList.add('hidden');

window.editStore = async (id) => {
  try {
    const store = await api(`/api/stores/${id}`);
    openModal('تعديل المحل', `<form id="editStoreForm"><div class="form-grid"><label class="field">اسم المحل<input name="name" value="${escapeHtml(store.name)}" required></label><label class="field">رمز المحل<input name="code" value="${escapeHtml(store.code)}" required></label><label class="field full">نوع العمل<select name="shiftType"><option ${store.shiftType !== 'شفتين' ? 'selected' : ''}>شفت واحد</option><option ${store.shiftType === 'شفتين' ? 'selected' : ''}>شفتين</option></select></label>${collectionModeField(store.weeklyCash)}</div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ التعديل</button></div></form>`);
    $('#editStoreForm').onsubmit = buttonGuard.wrap(async (event) => { event.preventDefault(); const body = Object.fromEntries(new FormData(event.target)); body.active = true; body.collectors = store.collectors || []; try { await api(`/api/stores/${id}`, { method:'PUT', body:JSON.stringify(body) }); closeModal(); await loadDashboard(); await loadStores(); toast('تم تعديل المحل'); } catch(error){toast(error.message)} });
  } catch(error){toast(error.message)}
};
window.deleteStore = async (id, name) => {
  if (!confirm(`حذف المحل${name ? ` ${name}` : ''}؟`)) return;
  try { await api(`/api/stores/${id}`, { method:'DELETE' }); await loadDashboard(); await loadStores(); toast('تم حذف المحل'); } catch(error){toast(error.message)}
};

window.editWithdrawal = async (id) => {
  try {
    const transaction = await api(`/api/safe/transactions/${id}`);
    const destinations = await api('/api/safe/destinations');
    if (transaction.destination && !destinations.includes(transaction.destination)) destinations.push(transaction.destination);
    const destinationOptions = destinations.map(item => `<option value="${escapeHtml(item)}" ${transaction.destination === item ? 'selected' : ''}>${escapeHtml(item)}</option>`).join('');
    openModal('تعديل السحب', `<form id="editWithdrawalForm"><div class="form-grid"><label class="field">المبلغ<input name="amount" type="number" min="0.01" step="0.01" value="${transaction.amount}" required></label><label class="field">التاريخ<input name="date" type="date" value="${transaction.date}" required></label><label class="field">جهة السحب<select name="destination" required>${destinationOptions}</select></label><label class="field">المستلم<input name="recipient" value="${escapeHtml(transaction.recipient || '')}" required></label><label class="field full">الملاحظات<input name="note" value="${escapeHtml(transaction.note || '')}" placeholder="اختياري"></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ التعديل</button></div></form>`);
    $('#editWithdrawalForm').onsubmit = buttonGuard.wrap(async (event) => { event.preventDefault(); const body = Object.fromEntries(new FormData(event.target)); body.type = 'withdrawal'; try { await api(`/api/safe/transactions/${id}`, { method:'PUT', body:JSON.stringify(body) }); closeModal(); await loadSafe(); toast('تم تعديل السحب'); } catch(error){toast(error.message)} });
  } catch(error){toast(error.message)}
};

window.createWithdrawalDestination = () => {
  if (me?.role !== 'admin') return;
  openModal('إضافة جهة سحب', `<form id="withdrawalDestinationForm"><label class="field">اسم الجهة<input name="name" maxlength="60" placeholder="مثال: مشتريات المستودع" required></label><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary" type="submit">إنشاء الجهة</button></div></form>`);
  $('#withdrawalDestinationForm').onsubmit = buttonGuard.wrap(async event => {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    try {
      const name = new FormData(form).get('name');
      await api('/api/safe/destinations', { method:'POST', body:JSON.stringify({ name }) });
      closeModal();
      await loadSafe();
      toast('تم إنشاء جهة السحب وجدولها');
    } catch (error) {
      toast(error.message);
      button.disabled = false;
    }
  });
};

window.openWithdrawal = (destination) => {
  if (me?.role !== 'admin') return;
  openModal(`سحبية — ${destination}`, `<form id="withdrawalForm"><input type="hidden" name="destination" value="${escapeHtml(destination)}"><div class="form-grid"><label class="field">تاريخ السحبية<input name="date" type="date" value="${defaultBusinessDate(today)}" required></label><label class="field">مبلغ السحبية<input name="amount" type="number" min="0.01" step="0.01" required></label><label class="field">المستلم<input name="recipient" required></label><label class="field full">الملاحظات<input name="note" placeholder="اختياري"></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary" type="submit">حفظ السحبية</button></div></form>`);
  $('#withdrawalForm').onsubmit = buttonGuard.wrap(async event => {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector('button[type="submit"]');
    button.disabled = true;
    const body = Object.fromEntries(new FormData(form));
    body.type = 'withdrawal';
    try {
      await api('/api/safe/transaction', { method:'POST', body:JSON.stringify(body) });
      closeModal();
      $('#safeMonth').value = body.date.slice(0,7);
      await loadDashboard();
      await loadSafe();
      toast('تم تسجيل السحبية');
    } catch (error) {
      toast(error.message);
      button.disabled = false;
    }
  });
};

window.deleteWithdrawal = async (id) => {
  if (!confirm('حذف هذا السحب؟')) return;
  try { await api(`/api/safe/transactions/${id}`, { method:'DELETE' }); await loadSafe(); toast('تم حذف السحب'); } catch(error){toast(error.message)}
};

window.chooseCollectionToEdit = async (storeId, month = '') => {
  try {
    const collections = (await api('/api/collections'))
      .filter(collection => collection.storeId === storeId && (!month || collection.date.startsWith(month)))
      .sort((a, b) => b.date.localeCompare(a.date) || String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    if (!collections.length) { toast(month ? 'لا توجد تحصيلات لهذا المحل في الشهر المحدد' : 'لا توجد تحصيلات لهذا المحل'); return; }

    const dates = [...new Set(collections.map(collection => collection.date))].sort((a, b) => b.localeCompare(a));
    const shiftOptionsForDate = date => {
      const dayCollections = collections.filter(collection => collection.date === date);
      const counts = dayCollections.reduce((result, collection) => {
        const shift = collection.shift || 'مفتوح';
        result[shift] = (result[shift] || 0) + 1;
        return result;
      }, {});
      const indexes = {};
      return dayCollections.map(collection => {
        const shift = collection.shift || 'مفتوح';
        indexes[shift] = (indexes[shift] || 0) + 1;
        const duplicateLabel = counts[shift] > 1 ? ` (${indexes[shift]})` : '';
        return `<option value="${collection.id}">${escapeHtml(shiftLabel(shift) + duplicateLabel + ' · ' + (collection.collectorUsername || '—'))}</option>`;
      }).join('');
    };
    const dateOptions = dates.map(date => `<option value="${escapeHtml(date)}">${escapeHtml(date)}</option>`).join('');
    openModal('اختر اليوم والشفت', `<form id="chooseCollectionForm"><div class="form-grid"><label class="field">اليوم<select id="collectionEditDate" name="date" required>${dateOptions}</select></label><label class="field">الشفت<select id="collectionEditId" name="collectionId" required>${shiftOptionsForDate(dates[0])}</select></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">متابعة التعديل</button></div></form>`);
    $('#collectionEditDate').onchange = event => { $('#collectionEditId').innerHTML = shiftOptionsForDate(event.target.value); };
    $('#chooseCollectionForm').onsubmit = buttonGuard.wrap(event => {
      event.preventDefault();
      const collectionId = new FormData(event.target).get('collectionId');
      closeModal();
      window.editCollection(collectionId);
    });
  } catch (error) { toast(error.message); }
};

window.chooseStoreDayToReset = (storeId, month) => {
  if (me?.role !== 'admin') return;
  const section = window.monthlyPdfData?.report.find(item => item.store.id === storeId);
  if (!section) { toast('حمّل التقرير الشهري أولاً'); return; }
  const dates = section.rows.map(row => row.date).filter(date => date.startsWith(month)).sort((a, b) => b.localeCompare(a));
  if (!dates.length) { toast('لا توجد أيام مسجلة لهذا المحل في الشهر المحدد'); return; }
  const options = dates.map(date => `<option value="${escapeHtml(date)}">${escapeHtml(date)}</option>`).join('');
  openModal('اختر اليوم المراد تصفيره', `<form id="resetStoreDayForm"><label class="field">اليوم<select name="date" required>${options}</select></label><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">متابعة</button></div></form>`);
  $('#resetStoreDayForm').onsubmit = buttonGuard.wrap(async event => {
    event.preventDefault();
    const date = new FormData(event.target).get('date');
    closeModal();
    await window.resetStoreDay(storeId, date);
  });
};

window.resetStoreDay = async (storeId, date) => {
  if (me?.role !== 'admin') return;
  const storeName = dashboardData?.stores.find(store => store.id === storeId)?.name
    || window.monthlyPdfData?.report.find(section => section.store.id === storeId)?.store.name
    || 'المحل المحدد';
  if (!confirm(`سيتم تصفير ${storeName} بتاريخ ${date} وحذف تحصيلات ومصروفات هذا اليوم وإلغاء ترحيلات الكاش المرتبطة بها. هل تريد المتابعة؟`)) return;
  try {
    const result = await api(`/api/stores/${encodeURIComponent(storeId)}/day/${encodeURIComponent(date)}`, { method:'DELETE' });
    await loadDashboard();
    await loadReport();
    if (!result.collections && !result.expenses) toast('هذا اليوم فارغ بالفعل');
    else toast('تم تصفير اليوم وتحديث رصيد الصندوق');
  } catch (error) { toast(error.message); }
};

window.editCollection = async (id) => {
  try {
    const collection = await api(`/api/collections/${id}`);
    const options = (dashboardData?.stores || []).map(store => `<option value="${store.id}" ${store.id === collection.storeId ? 'selected' : ''}>${escapeHtml(store.name)}</option>`).join('');
    const shifts = ['الشفت الأول','الشفت الثاني','مفتوح'];
    const shiftOptions = shifts.map(shift => `<option value="${shift}" ${collection.shift === shift ? 'selected' : ''}>${shiftLabel(shift)}</option>`).join('');
    openModal('تعديل التحصيل', `<form id="editCollectionForm"><div class="form-grid"><label class="field">المحل<select name="storeId">${options}</select></label><label class="field">التاريخ<input name="date" type="date" value="${collection.date}" required></label><label class="field">الشفت<select name="shift" required>${shiftOptions}</select></label><label class="field">الكاش إلى الصندوق<input name="cash" type="number" min="0" step="0.01" value="${collection.cash}" required></label><label class="field">الشبكة<input name="network" type="number" min="0" step="0.01" value="${collection.network}" required></label><label class="field">الخرج<input name="expense" type="number" min="0" step="0.01" value="${collection.expense || 0}" required></label><label class="field">وصف الخرج<input name="expenseDescription" value="${escapeHtml(collection.expenseDescription || '')}"></label><label class="field full">ملاحظة<input name="note" value="${escapeHtml(collection.note || '')}"></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ التعديل</button></div></form>`);
    $('#editCollectionForm').onsubmit = buttonGuard.wrap(async (event) => { event.preventDefault(); try { await api(`/api/collections/${id}`, { method:'PUT', body:JSON.stringify(Object.fromEntries(new FormData(event.target))) }); closeModal(); await loadDashboard(); await loadReport(); toast('تم تعديل التحصيل'); } catch(error){toast(error.message)} });
  } catch(error){toast(error.message)}
};
window.deleteCollection = async (id) => {
  if (!confirm('حذف سجل التحصيل؟ سيتم تعديل رصيد الصندوق تلقائيًا.')) return;
  try { await api(`/api/collections/${id}`, { method:'DELETE' }); await loadDashboard(); await loadReport(); toast('تم حذف التحصيل'); } catch(error){toast(error.message)}
};

window.editUser = async (id) => {
  try {
    const user = await api(`/api/users/${id}`);
    const stores = await api('/api/stores');
    const workerAccount = user.role === 'worker';
    const options = stores.map(store => `<label><input type="checkbox" name="storeIds" value="${store.id}" ${(user.storeIds || []).includes(store.id) ? 'checked' : ''}> ${escapeHtml(store.name)}</label>`).join('');
    const passwordRules = 'minlength="4" maxlength="4" pattern="[0-9]{4}" inputmode="numeric"';
    const passwordHint = 'اتركها فارغة للإبقاء على الحالية';
    openModal('تعديل المستخدم', `<form id="editUserForm"><div class="form-grid"><label class="field">الاسم<input name="name" value="${escapeHtml(user.name)}" required></label><label class="field">اسم المستخدم<input name="username" value="${escapeHtml(user.username)}" required></label><label class="field">كلمة مرور جديدة (4 أرقام)<input name="password" type="password" ${passwordRules} placeholder="${passwordHint}"></label><label class="field">الدور<select name="role"><option value="collector" ${user.role === 'collector' ? 'selected' : ''}>عامل تحصيل</option><option value="worker" ${workerAccount ? 'selected' : ''} ${workerAccount ? '' : 'disabled'}>عامل دوام</option><option value="admin" ${user.role === 'admin' ? 'selected' : ''}>مدير</option></select></label><label class="field full">الحالة<select name="active"><option value="true" ${user.active ? 'selected' : ''}>نشط</option><option value="false" ${!user.active ? 'selected' : ''}>متوقف</option></select></label><label class="field full">المحلات المصرح بها<div style="display:grid;gap:8px;margin-top:8px">${options}</div></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ التعديل</button></div></form>`);
    $('#editUserForm').onsubmit = buttonGuard.wrap(async (event) => { event.preventDefault(); const fields = new FormData(event.target); const body = { name:fields.get('name'), username:fields.get('username'), password:fields.get('password'), role:fields.get('role'), active:fields.get('active') === 'true', storeIds:fields.getAll('storeIds') }; try { await api(`/api/users/${id}`, { method:'PUT', body:JSON.stringify(body) }); closeModal(); await loadUsers(); toast('تم تعديل المستخدم'); } catch(error){toast(error.message)} });
  } catch(error){toast(error.message)}
};
window.deleteUser = async (id, name) => {
  if (!confirm(`حذف المستخدم ${name || ''}؟`)) return;
  try { await api(`/api/users/${id}`, { method:'DELETE' }); await loadUsers(); toast('تم حذف المستخدم'); } catch(error){toast(error.message)}
};

window.editEmployeeLogin = async (employeeId) => {
  try {
    const month = $('#employeesMonth').value || today.slice(0, 7);
    const employee = (await api(`/api/employees?month=${encodeURIComponent(month)}`)).find(item => item.id === employeeId);
    if (!employee) throw new Error('العامل غير موجود');
    const hasLogin = Boolean(employee.loginUsername);
    openModal('بيانات دخول العامل', `<form id="employeeLoginForm"><div class="form-grid"><label class="field">اسم المستخدم<input name="username" value="${escapeHtml(employee.loginUsername || '')}" required autocomplete="username"></label><label class="field">${hasLogin ? 'كلمة مرور جديدة (اختياري)' : 'كلمة المرور'}<input name="password" type="password" minlength="4" maxlength="4" pattern="[0-9]{4}" inputmode="numeric" ${hasLogin ? '' : 'required'} autocomplete="new-password" placeholder="${hasLogin ? 'اتركها فارغة للإبقاء على الحالية' : 'أربعة أرقام'}"></label></div><p class="muted">يسجل العامل بهذا الحساب للدخول إلى التحضير والمغادرة فقط. كلمة المرور أربعة أرقام.</p><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ بيانات الدخول</button></div></form>`);
    $('#employeeLoginForm').onsubmit = buttonGuard.wrap(async event => {
      event.preventDefault();
      const fields = new FormData(event.target);
      try {
        await api(`/api/employees/${employeeId}/login`, { method:'PUT', body:JSON.stringify({ username:fields.get('username'), password:fields.get('password') }) });
        closeModal();
        await loadEmployees();
        toast('تم حفظ بيانات دخول العامل');
      } catch (error) { toast(error.message); }
    });
  } catch (error) { toast(error.message); }
};

$('#openStore').onclick = () => openModal('إضافة محل جديد', `<form id="storeForm"><div class="form-grid"><label class="field">اسم المحل<input name="name" required></label><label class="field">رمز المحل<input name="code" placeholder="S-003"></label><label class="field full">نوع العمل<select name="shiftType" required><option>شفت واحد</option><option>شفتين</option></select></label>${collectionModeField()}</div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ المحل</button></div></form>`);
$('#openStoreQuick').onclick = () => $('#openStore').click();

$('#openWithdrawal').onclick = window.createWithdrawalDestination;

$('#employeesMonth').onchange = loadEmployees;
$('#openEmployee').onclick = () => {
  const storeOptions = (dashboardData?.stores || []).map(store => `<label><input type="checkbox" name="storeIds" value="${store.id}"> ${escapeHtml(store.name)}</label>`).join('');
  openModal('عامل جديد', `<form id="employeeForm"><div style="display:flex;justify-content:center;margin-bottom:12px"><div id="employeePhotoPreview" class="avatar" style="width:72px;height:72px;font-size:24px">ع</div></div><input id="employeePhotoData" name="photoData" type="hidden"><div class="form-grid"><label class="field">اسم العامل<input name="name" required></label><label class="field">الراتب الشهري<input name="salary" type="number" min="0" step="0.01" required></label><label class="field">اسم المستخدم<input name="username" required autocomplete="username"></label><label class="field">كلمة المرور<input name="password" type="password" minlength="4" maxlength="4" pattern="[0-9]{4}" inputmode="numeric" required autocomplete="new-password"></label><label class="field full">صورة العامل<input id="employeePhotoFile" name="photoFile" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/heic-sequence,image/heif-sequence,.heic,.heif" required></label><label class="field full">الفروع التي يعمل بها<div style="display:grid;gap:8px;margin-top:8px">${storeOptions}</div></label></div><p class="muted">بيانات دخول العامل مخصصة له، وكلمة المرور أربعة أرقام.</p><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ العامل</button></div></form>`);
  $('#employeeForm input[name="salary"]').closest('label').insertAdjacentHTML('afterend', '<label class="field">بداية الدوام<input name="shiftStart" type="time" required></label><label class="field">نهاية الدوام<input name="shiftEnd" type="time" required></label>');
  $('#employeeForm .form-grid').insertAdjacentHTML('afterend', '<p class="muted">إذا انتهى الدوام بعد منتصف الليل، أدخل وقت النهاية في اليوم التالي.</p>');
  $('#employeePhotoFile').onchange = async event => {
    const file = event.target.files[0];
    if (!file) return;
    const photoData = $('#employeePhotoData');
    const saveButton = $('#employeeForm .primary');
    photoData.value = '';
    if (file.size > 8 * 1024 * 1024) {
      event.target.value = '';
      toast('حجم الصورة كبير؛ اختر صورة أقل من 8 ميغابايت');
      return;
    }
    saveButton.disabled = true;
    saveButton.textContent = 'جار تجهيز الصورة…';
    try {
      const photo = await readEmployeePhoto(file);
      photoData.value = photo;
      $('#employeePhotoPreview').innerHTML = `<img src="${photo}" alt="معاينة العامل" style="width:72px;height:72px;border-radius:50%;object-fit:cover">`;
    } catch (error) {
      event.target.value = '';
      toast(error.message);
    } finally {
      saveButton.disabled = false;
      saveButton.textContent = 'حفظ العامل';
    }
  };
};

window.openDeduction = async (employeeId) => {
  openModal('إضافة خصم على العامل', `<form id="deductionForm"><div style="display:flex;justify-content:center;margin-bottom:12px"><div id="deductionPhotoPreview" class="avatar" style="width:72px;height:72px;font-size:24px">ص</div></div><div class="form-grid"><label class="field">المبلغ<input name="amount" type="number" min="0.01" step="0.01" required></label><label class="field">التاريخ<input name="date" type="date" value="${today}" required></label><label class="field full">سبب الخصم<input name="description" required></label><label class="field full">صورة الخصم<input id="deductionPhotoFile" name="photoFile" type="file" accept="image/*" required></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ الخصم</button></div></form>`);
  $('#deductionPhotoFile').onchange = event => {
    const file = event.target.files[0];
    if (!file) return;
    if (file.size > 8 * 1024 * 1024) { event.target.value = ''; toast('حجم الصورة كبير؛ اختر صورة أقل من 8 ميغابايت'); return; }
    const reader = new FileReader();
    reader.onload = () => { $('#deductionPhotoPreview').innerHTML = `<img src="${reader.result}" alt="معاينة الخصم" style="width:72px;height:72px;border-radius:50%;object-fit:cover">`; };
    reader.readAsDataURL(file);
  };
  $('#deductionForm').onsubmit = buttonGuard.wrap(async event => { event.preventDefault(); const fields = new FormData(event.target); const photoFile = fields.get('photoFile'); if (!photoFile || !photoFile.size) { toast('صورة الخصم مطلوبة'); return; } const photo = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(photoFile); }); const body = { amount: fields.get('amount'), date: fields.get('date'), description: fields.get('description'), month: $('#employeesMonth').value || today.slice(0,7), photo }; try { await api(`/api/employees/${employeeId}/deductions`, {method:'POST', body:JSON.stringify(body)}); closeModal(); await loadEmployees(); toast('تم تسجيل الخصم'); } catch(error){toast(error.message)} });
};

window.editEmployee = async (employeeId) => {
  try {
    const month = $('#employeesMonth').value || today.slice(0,7);
    const employee = await api(`/api/employees?month=${encodeURIComponent(month)}`).then(items => items.find(item => item.id === employeeId));
    const stores = await api('/api/stores');
    const storeOptions = stores.map(store => `<label><input type="checkbox" name="storeIds" value="${store.id}" ${(employee.storeIds || []).includes(store.id) ? 'checked' : ''}> ${escapeHtml(store.name)}</label>`).join('');
    const zoom = Number(employee.photoZoom || 1);
    const employeeInitial = escapeHtml(employee.name.slice(0, 1));
    const employeePhotoPreview = hasUsableImageSource(employee.photo)
      ? `<div class="avatar employee-photo-fallback hidden" style="width:72px;height:72px">${employeeInitial}</div><img id="editEmployeePhotoImg" class="employee-profile-photo" src="${escapeHtml(employee.photo)}" alt="صورة العامل" style="width:72px;height:72px;border-radius:50%;object-fit:cover;transform:scale(${zoom})">`
      : `<div class="avatar" style="width:72px;height:72px">${employeeInitial}</div>`;
    const missingPhotoNote = hasUsableImageSource(employee.photo) ? '' : '<p class="muted" style="text-align:center;margin:0 0 12px">لا توجد صورة محفوظة؛ اختر صورة جديدة</p>';
    openModal('تعديل العامل', `<form id="editEmployeeForm"><div style="display:flex;justify-content:center;margin-bottom:12px"><div id="editEmployeePhotoPreview" style="width:72px;height:72px;border-radius:50%;overflow:hidden;background:#edf2f7">${employeePhotoPreview}</div></div><input id="editEmployeePhotoData" name="photoData" type="hidden">${missingPhotoNote}<div class="form-grid"><label class="field">اسم العامل<input name="name" value="${escapeHtml(employee.name)}" required></label><label class="field">الراتب الشهري<input name="salary" type="number" min="0" step="0.01" value="${employee.baseSalary ?? employee.salary}" required></label><label class="field full">تغيير الصورة<input id="editEmployeePhotoFile" name="photoFile" type="file" accept="image/jpeg,image/png,image/webp,image/heic,image/heif,image/heic-sequence,image/heif-sequence,.heic,.heif"></label><label class="field full">تكبير الصورة داخل الإطار<input name="photoZoom" type="range" min="1" max="2.5" step="0.05" value="${zoom}"></label><label class="field full">الفروع التي يعمل بها<div style="display:grid;gap:8px;margin-top:8px">${storeOptions}</div></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ التعديل</button></div></form>`);
    $('#editEmployeeForm input[name="salary"]').closest('label').insertAdjacentHTML('afterend', `<label class="field">بداية الدوام<input name="shiftStart" type="time" value="${escapeHtml(employee.shiftStart || '')}" required></label><label class="field">نهاية الدوام<input name="shiftEnd" type="time" value="${escapeHtml(employee.shiftEnd || '')}" required></label>`);
    $('#editEmployeeForm .form-grid').insertAdjacentHTML('afterend', '<p class="muted">إذا انتهى الدوام بعد منتصف الليل، أدخل وقت النهاية في اليوم التالي.</p>');
    const form = $('#editEmployeeForm');
    const zoomInput = form.elements.photoZoom;
    zoomInput.oninput = () => { const image = $('#editEmployeePhotoImg'); if (image) image.style.transform = `scale(${zoomInput.value})`; };
    $('#editEmployeePhotoFile').onchange = async event => {
      const file = event.target.files[0]; if (!file) return;
      const photoData = $('#editEmployeePhotoData');
      const saveButton = $('#editEmployeeForm .primary');
      photoData.value = '';
      if (file.size > 8 * 1024 * 1024) { event.target.value = ''; toast('حجم الصورة كبير؛ اختر صورة أقل من 8 ميغابايت'); return; }
      saveButton.disabled = true;
      saveButton.textContent = 'جار تجهيز الصورة…';
      try {
        const photo = await readEmployeePhoto(file);
        photoData.value = photo;
        $('#editEmployeePhotoPreview').innerHTML = `<div class="avatar employee-photo-fallback hidden" style="width:72px;height:72px">${employeeInitial}</div><img id="editEmployeePhotoImg" class="employee-profile-photo" src="${photo}" alt="صورة العامل" style="width:72px;height:72px;border-radius:50%;object-fit:cover;transform:scale(${zoomInput.value})">`;
      } catch (error) {
        event.target.value = '';
        toast(error.message);
      } finally {
        saveButton.disabled = false;
        saveButton.textContent = 'حفظ التعديل';
      }
    };
    form.onsubmit = buttonGuard.wrap(async event => {
      event.preventDefault();
      const fields = new FormData(form); let photo = employee.photo || '';
      const photoFile = fields.get('photoFile');
      if (photoFile && typeof photoFile === 'object' && photoFile.size > 0) {
        photo = String(fields.get('photoData') || '');
        if (!hasUsableImageSource(photo)) { toast('انتظر تجهيز الصورة ثم احفظ التعديل'); return; }
      }
      if (!hasUsableImageSource(photo)) { toast('لم تُحفظ صورة لهذا العامل؛ اختر صورة جديدة'); return; }
      const body = { name: fields.get('name'), salary: fields.get('salary'), shiftStart: fields.get('shiftStart'), shiftEnd: fields.get('shiftEnd'), storeIds: fields.getAll('storeIds'), photo: hasUsableImageSource(photo) ? photo : '', photoZoom: fields.get('photoZoom') };
      try { await api(`/api/employees/${employeeId}`, { method:'PUT', body:JSON.stringify(body) }); closeModal(); await loadEmployees(); toast('تم تعديل العامل وصورته'); } catch(error){toast(error.message)}
    });
  } catch(error){toast(error.message)}
};

window.editDeduction = async (deductionId) => {
  try {
    const deduction = await api(`/api/employee-deductions/${deductionId}`);
    openModal('تعديل الخصم', `<form id="editDeductionForm"><div style="display:flex;justify-content:center;margin-bottom:12px"><div id="editDeductionPhotoPreview" style="width:72px;height:72px;border-radius:50%;overflow:hidden;background:#edf2f7">${deduction.photo ? `<img id="editDeductionPhotoImg" src="${deduction.photo}" alt="صورة الخصم" style="width:72px;height:72px;object-fit:cover">` : '<div class="avatar" style="width:72px;height:72px">ص</div>'}</div></div><div class="form-grid"><label class="field">المبلغ<input name="amount" type="number" min="0.01" step="0.01" value="${deduction.amount}" required></label><label class="field">التاريخ<input name="date" type="date" value="${deduction.date}" required></label><label class="field full">سبب الخصم<input name="description" value="${escapeHtml(deduction.description)}" required></label><label class="field full">تغيير صورة الخصم<input id="editDeductionPhotoFile" name="photoFile" type="file" accept="image/*"></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">حفظ التعديل</button></div></form>`);
    $('#editDeductionPhotoFile').onchange = event => {
      const file = event.target.files[0]; if (!file) return;
      if (file.size > 8 * 1024 * 1024) { event.target.value = ''; toast('حجم الصورة كبير؛ اختر صورة أقل من 8 ميغابايت'); return; }
      const reader = new FileReader(); reader.onload = () => { $('#editDeductionPhotoPreview').innerHTML = `<img src="${reader.result}" alt="صورة الخصم الجديدة" style="width:72px;height:72px;border-radius:50%;object-fit:cover">`; }; reader.readAsDataURL(file);
    };
    $('#editDeductionForm').onsubmit = buttonGuard.wrap(async event => {
      event.preventDefault(); const fields = new FormData(event.target); let photo = deduction.photo || '';
      const photoFile = fields.get('photoFile'); if (photoFile && typeof photoFile === 'object' && photoFile.size > 0) photo = await new Promise((resolve, reject) => { const reader = new FileReader(); reader.onload = () => resolve(reader.result); reader.onerror = reject; reader.readAsDataURL(photoFile); });
      const body = { amount:fields.get('amount'), date:fields.get('date'), description:fields.get('description'), photo }; try { await api(`/api/employee-deductions/${deductionId}`, {method:'PUT', body:JSON.stringify(body)}); closeModal(); await loadEmployees(); toast('تم تعديل الخصم وصورته'); } catch(error){toast(error.message)}
    });
  } catch(error){toast(error.message)}
};

window.openPayrollDelivery = async (employeeId) => {
  const month = $('#employeesMonth').value || today.slice(0,7);
  const details = await api(`/api/employees/${employeeId}/details?month=${encodeURIComponent(month)}`);
  openModal('تسليم راتب', `<form id="payrollDeliveryForm">${carrySummary(details)}<div class="form-grid"><label class="field">المتاح للتسليم<input value="${details.payable}" disabled></label><label class="field">المبلغ المسلّم<input name="amount" type="number" min="0.01" max="${details.payable}" step="0.01" required></label><label class="field">طريقة التسليم<select name="paymentMethod" required><option value="cash">كاش من الصندوق</option><option value="transfer">تحويل بنكي</option></select></label><label class="field">التاريخ<input name="date" type="date" value="${today}" required></label><label class="field full">البيان<input name="note" placeholder="اختياري"></label></div><p class="muted">الكاش يُخصم من الصندوق، والتحويل يُسجّل كراتب مسلّم دون تغيير رصيد الصندوق.</p><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">تسليم الراتب</button></div></form>`);
  $('#payrollDeliveryForm').onsubmit = buttonGuard.wrap(async event => { event.preventDefault(); const body = Object.fromEntries(new FormData(event.target)); body.month = month; try { await api(`/api/employees/${employeeId}/payroll-deliveries`, {method:'POST', body:JSON.stringify(body)}); closeModal(); await loadEmployees(); await loadDashboard(); toast('تم تسليم الراتب'); } catch(error){toast(error.message)} });
};

window.deleteDeduction = async id => { if (!confirm('حذف هذا الخصم؟')) return; try { await api(`/api/employee-deductions/${id}`, {method:'DELETE'}); await loadEmployees(); toast('تم حذف الخصم'); } catch(error){toast(error.message)} };
window.deleteEmployee = async id => {
  if (!confirm('حذف العامل؟ سيتم إيقاف حسابه وإخفاؤه من القائمة مع الاحتفاظ بسجلات حضوره ورواتبه.')) return;
  try {
    await api(`/api/employees/${id}`, { method:'DELETE' });
    await loadEmployees();
    await loadUsers();
    toast('تم حذف العامل وإيقاف حسابه');
  } catch (error) { toast(error.message); }
};
window.deletePayrollDelivery = async id => { if (!confirm('حذف تسليم الراتب؟ سيتم إرجاع المبلغ للصندوق.')) return; try { await api(`/api/payroll-deliveries/${id}`, {method:'DELETE'}); await loadEmployees(); await loadDashboard(); toast('تم حذف التسليم وإرجاع المبلغ للصندوق'); } catch(error){toast(error.message)} };

$('#openUser').onclick = () => {
  const options = (dashboardData?.stores || []).map((store) => `<label><input type="checkbox" name="storeIds" value="${store.id}"> ${escapeHtml(store.name)}</label>`).join('');
  openModal('مستخدم جديد', `<form id="userForm"><div class="form-grid"><label class="field">الاسم الكامل<input name="name" required></label><label class="field">اسم المستخدم<input name="username" required></label><label class="field">كلمة المرور (4 أرقام)<input name="password" type="password" minlength="4" maxlength="4" pattern="[0-9]{4}" inputmode="numeric" required></label><label class="field">الدور<select name="role"><option value="collector">عامل تحصيل</option><option value="admin">مدير</option></select></label><label class="field full">المحلات المصرح بها<div style="display:grid;gap:8px;margin-top:8px">${options}</div></label></div><div class="form-actions"><button type="button" class="secondary" onclick="closeModal()">إلغاء</button><button class="primary">إنشاء المستخدم</button></div></form>`);
};

const logoutCurrentSession = async () => { stopWorkerCamera(); try { await api('/api/logout',{method:'POST',body:'{}'}); } catch {} location.reload(); };
$('#logoutBtn').onclick = buttonGuard.wrap(logoutCurrentSession);
$('#workerLogoutBtn').onclick = buttonGuard.wrap(logoutCurrentSession);
const logoutBtnMobile = $('#logoutBtnMobile');
if (logoutBtnMobile) logoutBtnMobile.onclick = $('#logoutBtn').onclick;

(async () => {
  try { await initApp(await api('/api/me')); }
  catch { $('#loginScreen').classList.remove('hidden'); $('#app').classList.add('hidden'); $('#workerPortal').classList.add('hidden'); }
})();

document.addEventListener('submit', buttonGuard.wrap(async (event) => {
  if (event.target.id === 'employeeForm') {
    event.preventDefault();
    const fields = new FormData(event.target);
    let photo = String(fields.get('photoData') || '');
    const photoFile = fields.get('photoFile');
    if (!photoFile || typeof photoFile !== 'object' || photoFile.size === 0) { toast('اختر صورة للعامل'); return; }
    if (photoFile.size > 8 * 1024 * 1024) { toast('حجم الصورة كبير؛ اختر صورة أقل من 8 ميغابايت'); return; }
    if (!hasUsableImageSource(photo)) { toast('انتظر تجهيز الصورة ثم احفظ العامل'); return; }
    const body = { name: fields.get('name'), salary: fields.get('salary'), shiftStart: fields.get('shiftStart'), shiftEnd: fields.get('shiftEnd'), username: fields.get('username'), password: fields.get('password'), storeIds: fields.getAll('storeIds'), photo };
    try {
      await api('/api/employees', { method: 'POST', body: JSON.stringify(body) });
      closeModal(); await loadEmployees(); toast('تم إضافة العامل');
    } catch (error) { toast(error.message); }
  }
  if (event.target.id === 'storeForm') {
    event.preventDefault();
    try {
      await api('/api/stores', { method: 'POST', body: JSON.stringify(Object.fromEntries(new FormData(event.target))) });
      closeModal(); await loadDashboard(); await loadStores(); toast('تم إضافة المحل بنجاح');
    } catch (error) { toast(error.message); }
  }
  if (event.target.id === 'userForm') {
    event.preventDefault();
    const fields = new FormData(event.target);
    const body = { name: fields.get('name'), username: fields.get('username'), password: fields.get('password'), role: fields.get('role'), storeIds: fields.getAll('storeIds') };
    try {
      await api('/api/users', { method: 'POST', body: JSON.stringify(body) });
      closeModal(); await loadUsers(); toast('تم إنشاء المستخدم');
    } catch (error) { toast(error.message); }
  }
}));

const supplyMoney = cents => (cents / 100).toLocaleString('ar-SA', { minimumFractionDigits: 2, maximumFractionDigits: 2 }) + ' ر.س';
let supplyItems = [];
let sendingDelivery = false;
let balanceVersion = 0;

$('#balanceMonth').value = today.slice(0, 7);
$('#balanceMonth').onchange = loadBalances;
async function loadBalances() {
  const version = ++balanceVersion;
  const output = $('#balances');
  output.textContent = 'جارٍ تحميل الأرصدة…';
  try {
    const stores = await api('/api/supply/balances?month=' + encodeURIComponent($('#balanceMonth').value));
    if (version !== balanceVersion) return;
    output.innerHTML = stores.map(store => `
      <details class="panel supply-balance">
        <summary>${escapeHtml(store.name)} · ${escapeHtml(store.code)} <strong>${supplyMoney(store.total)}</strong></summary>
        ${store.rows.length ? `<div class="table-wrap"><table class="table"><thead><tr><th>الصنف</th><th>الكمية والوحدة</th><th>القيمة</th></tr></thead>
          <tbody>${store.rows.map(row => `<tr><td>${escapeHtml(row.name)}</td><td>${escapeHtml(row.displayQuantity || (row.qty / 1000 + " " + row.unit))}${row.packInfo ? `<small class="pack-info">${escapeHtml(row.packInfo)}</small>` : ''}</td><td>${supplyMoney(row.total)}</td></tr>`).join('')}</tbody></table></div>`
          : '<p class="empty">لم تُورّد بضائع لهذا المحل خلال الشهر</p>'}
      </details>`).join('') || 'لا توجد محلات مسجلة';
  } catch (error) {
    if (version === balanceVersion) output.textContent = error.message;
  }
}

async function loadSupply() {
  const [items, stores] = await Promise.all([api('/api/supply/items'), api('/api/stores')]);
  supplyItems = items;
  const select = $('#supplyStore');
  const previous = select.value;
  select.innerHTML = '<option value="">اختر المحل</option>' + stores.map(s =>
    `<option value="${escapeHtml(s.id)}">${escapeHtml(s.name)} · ${escapeHtml(s.code)}</option>`).join('');
  select.value = stores.some(s => s.id === previous) ? previous : '';
  renderCatalog();
}

const categorySelect = $('#itemForm select[name="category"]');
const productGroups = [...categorySelect.options].map(o => o.value).filter(Boolean);
function groupedItems(list, render, container, empty = 'لا توجد أصناف في هذا القسم') {
  const groups = new Map(productGroups.map(name => [name, []]));
  list.forEach((item,index) => {
    const name = productGroups.includes(item.category) ? item.category : 'غير مصنّف';
    if (!groups.has(name)) groups.set(name,[]);
    groups.get(name).push({item,index});
  });
  const previous = new Map(container ? [...container.querySelectorAll('details.product-group')].map(el=>[el.dataset.group,el.dataset.wasOpen === undefined ? el.open : el.dataset.wasOpen === 'true']) : []);
  return [...groups].map(([name,entries])=>{
    const content = entries.map(({item,index})=>render(item,index)).join('');
    if (!container) return entries.length ? `<h4 class="line-category">${name}</h4>${content}` : '';
    const open = previous.get(name) ?? (entries.length > 0 && list.length <= 12);
    return `<details class="product-group" data-group="${name}" ${open?'open':''}>
      <summary>${name}<span>${entries.length}</span></summary>
      ${content || `<p class="empty">${empty}</p>`}</details>`;
  }).join('');
}

function setupCatalogPrice(form) {
  const {category,price} = form.elements;
  function sync() {
    const fruit = category.value === 'فواكه';
    price.disabled = price.closest('label').hidden = fruit;
    price.required = !fruit;
    if (fruit) price.value = '';
  }
  category.onchange = sync;
  sync();
}
setupCatalogPrice($('#itemForm'));

function fruitPriceField(item, required = false) {
  return `<label class="fruit-price">سعر ${escapeHtml(item.unit)} بالريال
    <input type="number" inputmode="decimal" min="0.01" step="0.01" max="999999.99"
      data-fruit="${escapeHtml(item.id)}" aria-label="سعر ${escapeHtml(item.name)}" placeholder="السعر" ${required?'required':''}></label>`;
}

function deliveryCents(item, row) {
  const price = row.querySelector('[data-fruit]');
  return price ? (price.validity.valid && price.value ? Math.round(price.valueAsNumber * 100) : 0) : item.cents;
}

function draftKey(input) {
  return input.dataset.fruit ? 'price-'+input.dataset.fruit : input.dataset.line || input.id;
}

function renderCatalog() {
  const quantities = new Map($$('#catalog input').map(input => [draftKey(input), input.value]));
  $('#catalog').innerHTML = groupedItems(supplyItems,item => `
    <div class="panel supply-line" data-product="${escapeHtml(item.name)}">
      <label for="${item.id}"><strong>${escapeHtml(item.name)}</strong><small>${item.category === 'فواكه' ? 'السعر عند التوريد' : supplyMoney(item.cents)} / ${item.unit}</small>${item.pack ? `<small>كل ${item.pack.size} ${item.unit} = ١ ${item.pack.unit}</small>` : ""}</label>
      <button type="button" class="secondary" data-price="${item.id}">تعديل الصنف</button>
      ${item.category === 'فواكه' ? fruitPriceField(item) : ''}
      <input id="${item.id}" type="text" dir="ltr" maxlength="32" aria-label="كمية ${escapeHtml(item.name)}" placeholder="الكمية">
      <output></output>
    </div>`, $('#catalog'));
  for (const input of $$('#catalog input')) input.value = quantities.get(draftKey(input)) || '';
  searchSupplyItems();
  updateDelivery();
}

function readQuantity(input) {
  const value = input.value.trim().replace(/[٠-٩]/g,c=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .replace('٫','.').replace('⁄','/');
  input.setCustomValidity('');
  if (!value && !input.required) return 0;
  const parts = value.match(/^(\d{1,8})\s*\/\s*(\d{1,4})$/);
  if (parts) {
    const n=Number(parts[1]), d=Number(parts[2]);
    if (n>0 && d>0 && d<=1000 && n<100000*d) return n+'/'+d;
  } else if (/^(?:\d{1,5}(?:\.\d{0,3})?|\.\d{1,3})$/.test(value)) {
    const qty=Math.round(Number(value)*1000);
    if (qty || !input.required) return qty;
  }
  input.setCustomValidity('أدخل كمية مثل 0.5 أو 1/6 بمقام من 1 إلى 1000');
  return 0;
}

function lineCost(qty,cents) {
  if (typeof qty==='number') return Math.round(cents*qty/1000);
  const [n,d]=qty.split('/').map(Number);
  return Math.round(cents*n/d);
}

function updateDelivery() {
  let total = 0;
  const lines = [];
  for (const item of supplyItems) {
    const input = document.getElementById(item.id);
    const qty = readQuantity(input);
    const row = input.closest('.supply-line');
    const price = row.querySelector('[data-fruit]');
    if (price) price.required = !!qty;
    const cents = deliveryCents(item,row);
    const amount = lineCost(qty,cents);
    input.nextElementSibling.textContent = !input.validity.valid ? 'راجع الكمية' : qty && !cents ? 'أدخل السعر' : supplyMoney(amount);
    if (qty) lines.push({ id: item.id, unit:item.unit, qty, cents });
    total += amount;
  }
  $('#deliveryTotal').textContent = (lines.some(l=>typeof l.qty==='string') ? 'الإجمالي التقريبي ' : 'الإجمالي ') + supplyMoney(total);
  const submit = $('#deliveryForm button.primary');
  submit.disabled = sendingDelivery || !lines.length;
  submit.textContent = lines.length ? 'تأكيد التوريد ('+lines.length+')' : 'تأكيد التوريد';
  return lines;
}

function packFields(box, unit, pack) {
  const choices = [...$('#itemForm select[name="unit"]').options].map(o=>o.value).filter(u=>u!==unit);
  box.innerHTML = `<label class="field">تجميع الرصيد إلى (اختياري)<select>
    <option value="">بدون تجميع</option>${choices.map(u=>`<option ${u===pack?.unit?'selected':''}>${u}</option>`).join('')}
    </select></label><label class="field"><span></span><input type="number" min="2" max="99999" step="1" placeholder="مثال، 20" value="${pack?.size ?? ''}"></label><small></small>`;
  const select = box.querySelector('select'), count = box.querySelector('input');
  function update() {
    count.disabled = count.parentElement.hidden = !select.value;
    count.required = !!select.value;
    box.querySelector('span').textContent = 'كم ' + unit + ' في كل ' + select.value + '؟';
    box.querySelector('small').textContent = select.value && count.validity.valid
      ? `كل ${count.value} ${unit} تظهر في رصيد المحل كـ ١ ${select.value}، والسعر يبقى لكل ${unit}.` : '';
  }
  select.onchange = count.oninput = update;
  update();
}
function readPack(box) {
  const unit = box.querySelector('select').value;
  return unit ? {unit, size:Number(box.querySelector('input').value)} : null;
}
const baseUnit = $('#itemForm select[name="unit"]');
baseUnit.onchange = () => packFields($('#newPack'), baseUnit.value);
baseUnit.onchange();

$('#itemForm').onsubmit = buttonGuard.wrap(async event => {
  event.preventDefault();
  const form = event.target;
  const body = Object.fromEntries(new FormData(form));
  if (body.category !== 'فواكه') body.cents = Math.round(Number(body.price) * 100);
  body.pack = readPack($('#newPack'));
  try {
    const item = await api('/api/supply/items', { method: 'POST', body: JSON.stringify(body) });
    supplyItems.push(item);
    form.reset();
    baseUnit.onchange();
    categorySelect.onchange();
    renderCatalog();
    toast('تم حفظ الصنف');
  } catch (error) { toast(error.message); }
});

$('#catalog').onclick = event => {
  const item = supplyItems.find(i => i.id === event.target.dataset.price);
  if (!item) return;
  openModal('تعديل الصنف', `<form id="priceForm">
    <label class="field">اسم الصنف<input name="name" maxlength="100" required value="${escapeHtml(item.name)}"></label>
    <label class="field">قسم الصنف<select name="category" required>${categorySelect.innerHTML}</select></label>
    <label class="field">الوحدة<select name="unit">${baseUnit.innerHTML}</select></label>
    <label class="field">سعر الوحدة بالريال<input name="price" type="number" required min="0.01" max="999999.99" step="0.01" value="${item.cents / 100}"></label>
    <div class="pack-fields" id="editPack"></div>
    <p class="muted">تحتفظ التوريدات السابقة بسعرها ووحدتها. يتغيّر التجميع لكل أرصدة الوحدة المختارة.</p>
    <button class="primary">حفظ التعديل</button></form>`);
  const form = $('#priceForm');
  form.elements.category.value = item.category || '';
  setupCatalogPrice(form);
  const unitField = form.elements.unit;
  unitField.value = item.unit;
  unitField.onchange = () => packFields($('#editPack'),unitField.value,unitField.value === item.unit ? item.pack : null);
  unitField.onchange();
  form.onsubmit = buttonGuard.wrap(async e => {
    e.preventDefault();
    const cents = form.elements.price.disabled ? null : Math.round(Number(form.elements.price.value) * 100);
    const body = {name:form.elements.namedItem('name').value, category:form.elements.category.value, unit:unitField.value, cents, pack:readPack($('#editPack'))};
    try {
      const saved = await api('/api/supply/items/' + item.id, { method: 'PUT', body: JSON.stringify(body) });
      if (item.unit !== saved.unit) document.getElementById(item.id).value = '';
      supplyItems[supplyItems.indexOf(item)] = saved;
      closeModal();
      renderCatalog();
      toast('تم تعديل الصنف');
    } catch (error) { toast(error.message); }
  });
};

$('#supplySearch').onkeydown = event => {
  if (event.key === 'Enter') event.preventDefault();
};
$('#deliveryForm').addEventListener('invalid',event=>{
  const group = event.target.closest('.product-group');
  if (!group) return;
  if (event.target.closest('.supply-line').hidden) {
    $('#supplySearch').value = '';
    searchSupplyItems();
  }
  group.open = true;
},true);
$('#deliveryForm').oninput = updateDelivery;
$('#deliveryForm').onsubmit = buttonGuard.wrap(async event => {
  event.preventDefault();
  const lines = updateDelivery();
  if (sendingDelivery || !lines.length || !event.target.reportValidity()) return;
  sendingDelivery = true;
  updateDelivery();
  try {
    const result = await api('/api/supply', { method: 'POST', body: JSON.stringify({ storeId: $('#supplyStore').value, lines }) });
    $('#deliveryForm').reset();
    searchSupplyItems();
    $('#balanceMonth').value = result.date.slice(0, 7);
    viewRefreshTimes.delete('stores');
    await loadBalances();
    toast('تم التوريد وتحديث رصيد المحل');
  } catch (error) { toast(error.message); }
  finally { sendingDelivery = false; updateDelivery(); }
});

function normalizeItemName(value) {
  return value.toLowerCase().replace(/[\u064b-\u065fـ\u0670]/g,'')
    .replace(/[أإآٱ]/g,'ا').replace(/ة/g,'ه').replace(/ى/g,'ي')
    .replace(/[٠-٩]/g,c=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(c))).trim();
}
function itemMatcher(field) {
  const words = normalizeItemName(field.value).split(/\s+/).filter(Boolean);
  field.nextElementSibling.hidden = !field.value;
  return words.length ? row => {
    const name = normalizeItemName(row.dataset.product);
    return words.every(word=>name.includes(word));
  } : null;
}
function filterGroups(container,field,status) {
  const match = itemMatcher($(field));
  let count = 0;
  for (const group of $$(container+' .product-group')) {
    const rows = [...group.querySelectorAll('[data-product]')];
    let shown = 0;
    for (const row of rows) {
      row.hidden = !!match && !match(row);
      if (!row.hidden) shown++;
    }
    count += shown;
    group.querySelector('summary span').textContent = shown;
    group.hidden = !!match && !shown;
    if (match) {
      group.dataset.wasOpen ??= String(group.open);
      group.open = !!shown;
    } else if (group.dataset.wasOpen !== undefined) {
      group.open = group.dataset.wasOpen === 'true';
      delete group.dataset.wasOpen;
    }
  }
  $(status).textContent = match ? (count ? 'الأصناف المطابقة · '+count : 'لا يوجد صنف بهذا الاسم') : '';
}
function searchSupplyItems() {
  filterGroups('#catalog','#supplySearch','#supplyMatches');
}
function searchWorkerItems() {
  filterGroups('#orderItems','#workerSearch','#workerMatches');
  const selected = $$('#orderItems input:checked').length;
  $('#orderForm button').textContent = selected ? 'إرسال الطلب ('+selected+')' : 'إرسال الطلب';
}
function searchManagerOrders() {
  const match = itemMatcher($('#managerSearch'));
  function filterCards(root) {
    let count = 0;
    for (const card of $$(root+' .order-card')) {
      let found = false;
      for (const row of card.querySelectorAll('[data-product]')) {
        const hit = !!match && match(row);
        row.classList.toggle('search-hit',hit);
        if (hit) found = true;
      }
      card.hidden = !!match && !found;
      if (found) count++;
    }
    return count;
  }
  const pending = filterCards('#ordersList');
  const completed = filterCards('#completedOrders');
  $('#managerMatches').textContent = !match ? '' : pending || completed
    ? 'طلبات بانتظار التنزيل · '+pending+'   |   طلبات منزّلة · '+completed
    : 'لا توجد طلبات بهذا الصنف';
  const summary = $('#ordersSummary');
  let heading;
  for (const child of summary.children) {
    if (child.matches('.line-category')) {
      heading = child;
      heading.hidden = !!match;
    } else if (child.hasAttribute('data-product')) {
      child.hidden = !!match && !match(child);
      if (!child.hidden && heading) heading.hidden = false;
    }
  }
  $('#summaryMatches').textContent = match && !summary.querySelector('[data-product]:not([hidden])') ? 'لا توجد نتائج في الملخص' : '';
  $('#clearOrdersSummary').hidden = !!match || !summary.querySelector('[data-product]');
}
for (const [id,filter] of [['supplySearch',searchSupplyItems],['workerSearch',searchWorkerItems],['managerSearch',searchManagerOrders]]) {
  const field = $('#'+id);
  field.oninput = filter;
  field.nextElementSibling.onclick = () => { field.value=''; filter(); field.focus(); };
}
$('#orderItems').addEventListener('change',searchWorkerItems);

let mineVersion = 0;
async function loadMyOrders() {
  const version = ++mineVersion;
  const submit = $('#orderForm button');
  try {
    const { items, orders } = await api('/api/orders/mine?month='+encodeURIComponent($('#mineMonth').value));
    if (version !== mineVersion) return;
    const selected = new Set($$('#orderItems input:checked').map(i => i.dataset.item));
    $('#orderItems').innerHTML = groupedItems(items,item => `
      <label class="order-row" data-product="${escapeHtml(item.name)}"><strong>${escapeHtml(item.name)} <small>· ${escapeHtml(item.unit)}</small></strong>
        <input type="checkbox" data-item="${escapeHtml(item.id)}" ${selected.has(item.id) ? 'checked' : ''}>
      </label>`, $('#orderItems'));
    searchWorkerItems();
    submit.disabled = !items.length || !workerAttendanceStores.length;
    $('#myOrders').innerHTML = orders.map(o => `
      <details class="employee-fold"><summary>${escapeHtml(o.storeName)} · ${escapeHtml(o.date)}
      <span>${o.delivered ? 'تم التنزيل' : 'قيد الانتظار'}</span></summary>
      ${groupedItems(o.lines,l => `<div class="order-row">${escapeHtml(l.name)} · ${escapeHtml(l.unit)}</div>`)}</details>`).join('') || 'لم ترسل أي طلب بعد';
  } catch (error) { toast(error.message); }
}

$('#refreshMine').onclick = buttonGuard.wrap(() => loadMyOrders());
$('#orderForm').onsubmit = buttonGuard.wrap(async event => {
  event.preventDefault();
  const submit = $('#orderForm button');
  if (submit.disabled) return;
  const lines = $$('#orderItems input:checked').map(i => ({ id: i.dataset.item }));
  if (!lines.length) return toast('اختر صنفًا واحدًا على الأقل');
  submit.disabled = true;
  try {
    await api('/api/orders', { method:'POST', body:JSON.stringify({ lines }) });
    for (const input of $$('#orderItems input')) input.checked = false;
    $('#workerSearch').value = '';
    searchWorkerItems();
    $('#mineMonth').value = riyadhDate().slice(0,7);
    toast('تم إرسال الطلب للمدير');
    await loadMyOrders();
  } catch (error) { toast(error.message); }
  finally { submit.disabled = false; }
});

function orderCard(order) {
  const total = order.lines.reduce((sum, line) => sum + line.total, 0);
  return `<article class="panel order-card">
    <div class="order-row"><div><strong>${escapeHtml(order.worker)}</strong> · ${escapeHtml(order.storeName)}</div>
      <small>${escapeHtml(order.date)}</small></div>
    ${groupedItems(order.lines,(line,index) => `<div class="order-row" data-product="${escapeHtml(line.name)}">
      <div><strong>${escapeHtml(line.name)}</strong><small>${order.delivered ? escapeHtml(line.fraction || line.qty / 1000) : ''} ${escapeHtml(line.unit)}${line.cents ? ' × ' + supplyMoney(line.cents) : ''}</small></div>
      ${!order.delivered && line.category === 'فواكه' ? fruitPriceField(line,true) : ''}
      ${order.delivered ? '' : `<input required type="text" dir="ltr" maxlength="32" data-index="${index}" data-line="${escapeHtml(line.id)}" aria-label="كمية ${escapeHtml(line.name)}" placeholder="الكمية" value="${line.qty ? line.qty / 1000 : ''}">`}
      <strong>${supplyMoney(line.total)}</strong></div>`)}
    <div class="order-row"><strong>الإجمالي <output>${supplyMoney(total)}</output></strong>
      ${order.delivered ? `<small>تم التنزيل ${escapeHtml(order.delivered)}</small>` :
        `<button class="primary" data-deliver="${escapeHtml(order.id)}">تنزيل البضاعة</button>`}</div>
  </article>`;
}

let ordersVersion = 0;
async function loadOrders() {
  const version = ++ordersVersion;
  try {
    const { orders, summary } = await api('/api/orders?month='+encodeURIComponent($('#ordersMonth').value));
    if (version !== ordersVersion) return;
    const drafts = new Map($$('#ordersList [data-deliver]').map(button => [
      button.dataset.deliver, new Map([...button.closest('.order-card').querySelectorAll('input')].map(input => [draftKey(input),input.value]))
    ]));
    const pending = orders.filter(o => !o.delivered);
    $('#ordersList').innerHTML = pending.map(orderCard).join('') || '<div class="panel empty">لا توجد طلبات بانتظار التنزيل</div>';
    $('#completedOrders').innerHTML = orders.filter(o => o.delivered).map(orderCard).join('') || '<p class="empty">لا توجد طلبات منزّلة</p>';
    const clear = $('#clearOrdersSummary');
    const ids = pending.filter(o => !o.summaryCleared).map(o => o.id);
    clear.hidden = !summary.length;
    clear.onclick = buttonGuard.wrap(async () => {
      if (!confirm('محو الملخص الحالي فقط؟ ستبقى الطلبات متاحة للتنزيل، وستظهر الطلبات الجديدة في الملخص.')) return;
      clear.disabled = true;
      try {
        await api('/api/orders/summary/clear',{method:'POST',body:JSON.stringify({ids})});
        await loadOrders();
        toast('تم محو الملخص');
      } catch(error) { toast(error.message); }
      finally { clear.disabled = false; }
    });
    $('#ordersSummary').innerHTML = groupedItems(summary,row => `
      <div class="order-row" data-product="${escapeHtml(row.name)}"><div><strong>${escapeHtml(row.name)} · ${escapeHtml(row.unit)}</strong>
        <small class="summary-stores">المحلات · ${row.stores.map(escapeHtml).join('، ')}</small></div>
        <strong>عدد المحلات ${row.stores.length}</strong></div>`) || '<p class="empty">الملخص فارغ، وستظهر هنا الطلبات الجديدة</p>';
    searchManagerOrders();
    for (const button of $$('#ordersList button')) {
      const order = pending.find(o => o.id === button.dataset.deliver);
      const card = button.closest('.order-card');
      const inputs = [...card.querySelectorAll('input[data-index]')].sort((a,b)=>Number(a.dataset.index)-Number(b.dataset.index));
      function updateTotals() {
        let total = 0;
        for (const [i, input] of inputs.entries()) {
          const qty = readQuantity(input);
          const amount = lineCost(qty,deliveryCents(order.lines[i],input.closest('.order-row')));
          input.nextElementSibling.textContent = supplyMoney(amount);
          total += amount;
        }
        card.querySelector('output').textContent = (inputs.some(i=>/[/⁄]/.test(i.value)) ? '≈ ' : '') + supplyMoney(total);
      }
      const draft = drafts.get(order.id);
      if (draft) card.querySelectorAll('input').forEach(input => { input.value = draft.get(draftKey(input)) ?? ''; });
      updateTotals();
      card.oninput = updateTotals;
      button.onclick = buttonGuard.wrap(async () => {
        updateTotals();
        if (![...card.querySelectorAll('input')].every(input => input.reportValidity())) return;
        const prices = inputs.map((input,i) => deliveryCents(order.lines[i],input.closest('.order-row')));
        const quantities = inputs.map(readQuantity);
        button.disabled = true;
        try {
          const result = await api('/api/orders/' + order.id + '/deliver', {
            method:'POST', body:JSON.stringify({ quantities, prices })
          });
          $('#balanceMonth').value = result.date.slice(0, 7);
          viewRefreshTimes.delete('stores');
          toast('تم تنزيل البضاعة في رصيد ' + order.storeName);
          await Promise.all([loadOrders(), loadBalances()]);
        } catch (error) {
          toast(error.message);
          button.disabled = false;
          await loadOrders();
        }
      });
    }
  } catch (error) { toast(error.message); }
}
$('#refreshOrders').onclick = buttonGuard.wrap(loadOrders);

function documentTiles(list = []) {
  return `<div class="document-grid">${list.map(d => `
    <div class="document-tile ${d.days == null ? 'undated' : d.days < 0 ? 'expired' : 'valid'}">
      <button type="button" class="doc-open" ${d.photoUrl ? `data-photo="${escapeHtml(d.photoUrl)}" aria-haspopup="dialog" aria-label="عرض صورة ${escapeHtml(d.label)}"` : 'disabled'}>
        ${escapeHtml(d.label)}
      </button>
      ${d.photoUrl ? '' : '<small>لا توجد صورة</small>'}
      <span>${escapeHtml(d.text)}</span>
      ${d.date ? `<time dir="ltr">${escapeHtml(d.date)}</time>` : ''}
    </div>`).join('')}</div>`;
}
function documentEditor(list = []) {
  return `${documentTiles(list)}
    <details class="employee-fold">
      <summary>تعديل تواريخ الانتهاء والصور</summary>
      <form class="expiry-form">
        ${list.map(d => `<div class="doc-fields">
          <label class="field">انتهاء ${escapeHtml(d.label)} (ميلادي)
            <input type="date" name="${d.key}" value="${escapeHtml(d.date)}"></label>
          <label class="field">${d.photoUrl ? 'استبدال' : 'إضافة'} صورة ${escapeHtml(d.label)}
            <input type="file" accept="image/*" data-document="${d.key}"></label>
          <img class="doc-preview hidden" alt="معاينة ${escapeHtml(d.label)}">
          ${d.photoUrl ? '<label class="remove-doc"><input type="checkbox"> حذف الصورة عند الحفظ</label>' : ''}
        </div>`).join('')}
        <button class="primary">حفظ التواريخ والصور</button>
      </form>
    </details>`;
}
function renderWorkerDocuments(list = []) {
  $('#workerDocuments').innerHTML = `<h3>${list.some(d => d.alert) ? 'تنبيه تجديد الوثائق' : 'صلاحية وثائقي'}</h3>${documentTiles(list)}`;
}
function renderAlerts(list = []) {
  const box = $('#documentAlerts');
  box.classList.toggle('hidden', !list.length);
  box.innerHTML = list.length ? `<strong>تنبيه تجديد الوثائق</strong>${list.map(d =>
    `<button type="button" data-worker="${escapeHtml(d.id)}">${escapeHtml(d.name)} · ${escapeHtml(d.label)} · ${escapeHtml(d.text)} ‹</button>`).join('')}` : '';
}
$('#documentAlerts').onclick = buttonGuard.wrap(async event => {
  const id = event.target.dataset.worker;
  if (!id) return;
  switchView('employees');
  await pendingViewRefreshes.get('employees');
  const target = $$('.staff-documents').find(el => el.dataset.employee === id);
  if (target) {
    target.querySelector('details').open = true;
    target.scrollIntoView({block:'center',behavior:'smooth'});
  }
});
document.addEventListener('click', event => {
  const button = event.target.closest('.doc-open[data-photo]');
  if (!button) return;
  const title = 'صورة ' + button.textContent.trim();
  openModal(title,`<img class="doc-full" src="${escapeHtml(button.dataset.photo)}" alt="${escapeHtml(title)}">`);
});
$('#employeesContent').addEventListener('change', async event => {
  const input = event.target;
  const group = input.closest('.doc-fields');
  if (!group || input.type === 'date') return;
  const preview = group.querySelector('.doc-preview');
  const file = group.querySelector('[type=file]');
  const remove = group.querySelector('[type=checkbox]');
  if (input === remove && remove.checked) file.value = '';
  if (input === file && remove) remove.checked = false;
  preview.removeAttribute('src');
  preview.classList.add('hidden');
  const selected = file.files[0];
  if (!selected) return;
  try {
    const src = await readEmployeePhoto(selected,2000);
    if (file.files[0] !== selected) return;
    preview.src = src;
    preview.classList.remove('hidden');
  } catch(error) {
    if (file.files[0] === selected) { file.value = ''; toast(error.message); }
  }
});
$('#employeesContent').addEventListener('submit', buttonGuard.wrap(async event => {
  const form = event.target;
  if (!form.matches('.expiry-form')) return;
  event.preventDefault();
  const box = form.closest('.staff-documents');
  const button = form.querySelector('button');
  button.disabled = true;
  try {
    const photos = {};
    for (const input of form.querySelectorAll('[data-document]')) {
      const group = input.closest('.doc-fields');
      if (group.querySelector('[type=checkbox]')?.checked) photos[input.dataset.document] = null;
      else if (input.files.length) {
        const preview = group.querySelector('.doc-preview');
        if (!preview.hasAttribute('src')) return toast('انتظر ظهور معاينة الصورة ثم احفظ');
        photos[input.dataset.document] = preview.src;
      }
    }
    const docs = await api('/api/employees/' + encodeURIComponent(box.dataset.employee) + '/documents', {
      method:'PUT', body:JSON.stringify({...Object.fromEntries(new FormData(form)),photos})
    });
    box.innerHTML = documentEditor(docs);
    toast('تم حفظ الوثائق');
    await refreshDocuments();
  } catch(error) { toast(error.message); }
  finally { button.disabled = false; }
}));
async function refreshDocuments() {
  if (!['admin','worker'].includes(me?.role)) return;
  try {
    const list = await api('/api/document-status');
    if (me.role === 'worker') renderWorkerDocuments(list);
    else renderAlerts(list);
  } catch { /* Keep the last visible status on intermittent connections. */ }
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refreshDocuments();
  if (!document.hidden && me?.role==='worker' && today===riyadhDate()) refreshWorkerCollections().catch(()=>{});
});
setInterval(() => { if (!document.hidden) refreshDocuments(); }, 3600000);

let statementVersion = 0;
function carrySummary(statement) {
  const carry = statement.carryForward > 0
    ? `<div class="pay-row"><span>متبقي الرواتب السابقة</span><strong>${payMoney(statement.carryForward)}</strong></div>
       <div class="pay-row"><span>المستحق بعد الخصومات وقبل التسليم</span><strong>${payMoney(statement.net)}</strong></div>` : '';
  const settled = statement.remaining > statement.payable
    ? `<small>تمت تسوية ${payMoney(statement.remaining-statement.payable)} في أشهر لاحقة. المتاح للتسليم ${payMoney(statement.payable)}</small>` : '';
  return carry + settled;
}

async function loadStatement() {
  const version = ++statementVersion;
  const box = $('#salaryStatement');
  box.textContent = 'جارٍ تحميل كشف الراتب…';
  try {
    const statement = await api('/api/payroll/me?month='+encodeURIComponent($('#salaryMonth').value));
    if (version !== statementVersion) return;
    const entries = [['الراتب',statement.salary],['المسلّم',statement.paid],['المتبقي',statement.remaining]];
    box.innerHTML = carrySummary(statement) + entries.map(([name,amount]) =>
      `<div class="pay-row"><span>${name}</span><strong>${supplyMoney(Math.round(amount*100))}</strong></div>`).join('') +
      (statement.deductions.length ? `<details><summary>الخصومات · ${payMoney(statement.deductionsTotal)}</summary>${statement.deductions.map(d =>
        `<div class="pay-row">${escapeHtml(d.description)}<strong>${payMoney(d.amount)}</strong></div>`).join('')}</details>` : '');
    if (statement.debts?.length || statement.settlements?.length) box.insertAdjacentHTML('beforeend',debtList(statement));
  } catch(error) { if(version===statementVersion) box.textContent = error.message; }
}
$('#salaryDetails').ontoggle = event => {
  if (event.target.open) loadStatement();
  else { statementVersion++; $('#salaryStatement').replaceChildren(); }
};

function payMoney(value) {
  return supplyMoney(Math.round(Number(value) * 100));
}

const settlementLabels = {salary:'من الراتب',manual:'استلام يدوي',waiver:'إعفاء'};
function debtList(state, workerId) {
  const debts = state.debts || [];
  return `<div class="debt-header">
    <strong>${workerId ? 'إجمالي المتبقي على العامل' : 'إجمالي المتبقي عليك'} · ${payMoney(state.owed || 0)}</strong>
    ${workerId ? '<button class="secondary" type="button" data-add-debt>＋ إضافة مبلغ</button>' : ''}</div>
    ${debts.length ? '<small class="muted">لا تُخصم هذه المبالغ من الراتب تلقائيًا.</small>' : ''}
    ${debts.map(d=>`<div class="debt-entry">
      <div><strong>${payMoney(d.amount)}</strong><small>${escapeHtml(d.date)}</small></div>
      <span>${escapeHtml(d.reason)}</span>
      ${d.original > d.amount ? `<small>من أصل ${payMoney(d.original)}</small>` : ''}
      ${workerId && d.hasPhoto ? `<button type="button" class="secondary" data-proof="${escapeHtml(d.id)}">عرض الصورة</button>` : ''}
      ${workerId ? `<button type="button" class="secondary" data-settle="${escapeHtml(d.id)}" data-amount="${d.amount}">سداد</button>` : ''}
    </div>`).join('')}
    ${state.settlements?.length ? `<details class="employee-fold"><summary>سجل السداد والإعفاء</summary>
      ${state.settlements.map(p=>`<div class="debt-entry"><strong>${payMoney(p.amount)}</strong>
        <span>${escapeHtml(p.reason)}</span><small>${settlementLabels[p.method]} ${escapeHtml(p.month || '')} · ${escapeHtml(p.date)}</small></div>`).join('')}</details>` : ''}`;
}

$('#employeesContent').addEventListener('click', buttonGuard.wrap(async event => {
  const button = event.target.closest('.staff-debts button');
  if (!button) return;
  const box = button.closest('.staff-debts');
  const worker = box.dataset.worker;
  const path = '/api/employees/' + encodeURIComponent(worker) + '/debts';
  if (button.dataset.proof) {
    openModal('صورة التوثيق',`<img class="debt-proof" alt="صورة التوثيق" src="${path}/${encodeURIComponent(button.dataset.proof)}/photo">`);
    return;
  }
  if (button.dataset.settle) {
    const row = button.closest('.debt-entry');
    const expected = Number(button.dataset.amount);
    const reason = row.querySelector('span').textContent;
    const month = $('#employeesMonth').value || today.slice(0,7);
    openModal('سداد مبلغ على العامل',`<form class="form-grid" id="settleDebt">
      <strong class="full">${escapeHtml(reason)} · المتبقي ${payMoney(expected)}</strong>
      <label class="field full">طريقة السداد<select name="methodKey" required><option value="">اختر طريقة السداد</option>
      <option value="salary">من راتب ${month}</option><option value="manual">استلام يدوي</option><option value="waiver">إعفاء</option></select></label>
      <label class="field full">المبلغ كاملًا أو جزء منه<input name="amount" type="number" min="0.01" max="${expected}" step="0.01" required value="${expected}"></label>
      <small id="settleHint" class="full muted"></small><button class="primary full">تأكيد</button></form>`);
    const form = $('#settleDebt');
    const hints = {salary:'يُسجّل خصم على راتب '+month,manual:'يُسجّل استلامك للمبلغ دون تعديل الراتب أو رصيد الصندوق.',waiver:'يسقط المبلغ دون استلام نقدي أو خصم من الراتب.'};
    form.elements.methodKey.onchange = () => { $('#settleHint').textContent = hints[form.elements.methodKey.value] || ''; };
    form.onsubmit = buttonGuard.wrap(async e => {
      e.preventDefault();
      const method = form.elements.methodKey.value;
      const amount = Number(form.elements.amount.value);
      const submit = form.querySelector('button');
      if (submit.disabled || !confirm(`تأكيد ${settlementLabels[method]} بمبلغ ${payMoney(amount)} عن «${reason}»؟\n${hints[method]}`)) return;
      submit.disabled = true;
      try {
        const result = await api(path+'/'+encodeURIComponent(button.dataset.settle)+'/settle',{method:'POST',body:JSON.stringify({method,amount,expected,month})});
        box.innerHTML = debtList(result,worker);
        if (form.isConnected) closeModal();
        toast('تم حفظ العملية');
        await loadEmployees();
      } catch(error) { toast(error.message); }
      finally { submit.disabled = false; }
    });
    return;
  }
  openModal('إضافة مبلغ على العامل',`<form id="addDebt" class="form-grid">
    <label class="field full">المبلغ بالريال<input name="amount" type="number" required min="0.01" step="0.01" max="99999999"></label>
    <label class="field full">سبب المبلغ (إلزامي)<textarea name="reason" required maxlength="500" rows="3" placeholder="مثال، سلفة نقدية"></textarea></label>
    <label class="field full">صورة للتوثيق (اختيارية)<input name="photo" type="file" accept="image/*"></label>
    <small class="full muted">يظهر المبلغ والسبب للعامل. الصورة للمدير فقط. لا يُخصم المبلغ من الراتب.</small>
    <button class="primary full">حفظ المبلغ</button></form>`);
  $('#addDebt').onsubmit = buttonGuard.wrap(async e => {
    e.preventDefault();
    const form = e.target;
    const fields = new FormData(form);
    const reason = fields.get('reason').trim();
    if (!reason) return toast('اكتب سبب المبلغ');
    const file = fields.get('photo');
    const submit = form.querySelector('button');
    if (submit.disabled) return;
    submit.disabled = true;
    try {
      const photo = file?.size ? await readEmployeePhoto(file) : '';
      const result = await api(path,{method:'POST',body:JSON.stringify({amount:Number(fields.get('amount')),reason,photo})});
      if (form.isConnected) closeModal();
      const current = document.querySelector('.staff-debts[data-worker="'+CSS.escape(worker)+'"]');
      if (current) current.innerHTML = debtList(result,worker);
      toast('تمت إضافة المبلغ');
    } catch(error) { toast(error.message); }
    finally { submit.disabled = false; }
  });
}));


function updateBusinessLabel(date) {
  $('#todayLabel').textContent = `يوم العمل: ${new Intl.DateTimeFormat('ar-SA', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric', timeZone: 'Asia/Riyadh' }).format(new Date(`${date}T12:00:00Z`))}`;
}

// Advance the defaults of a tab left open overnight without closing a draft or camera.
async function refreshCalendar() {
  const next = riyadhDate();
  if (next === today || document.hidden) return;
  const month = next.slice(0,7);
  const monthChanged = today.slice(0,7) !== month;
  const previousBusinessDate = today;
  if (dashboardDate.value === previousDay(today)) dashboardDate.value = previousDay(next);
  today = next;
  if (monthChanged) {
    for (const id of ['reportMonth','employeesMonth','balanceMonth','ordersMonth','mineMonth','salaryMonth','safeMonth']) {
      $('#'+id).value = month;
    }
  }
  if (monthChanged || $('#reportDate').value === previousBusinessDate) $('#reportDate').value = today;
  viewRefreshTimes.clear();
  if (!me) return;
  try {
    if (me.role === 'worker') {
      if (!workerCameraStream && !workerAttendanceSubmitting) await loadWorkerPortal();
      else { await refreshWorkerCollections(); await loadMyOrders(); }
      if ($('#salaryDetails').open) await loadStatement();
    } else {
      await loadDashboard();
      const active = $('.view.active')?.id;
      if (active === 'storesView') await loadStores();
      if (active === 'reportsView') await loadReport();
      if (active === 'safeView') await loadSafe();
      if (active === 'ordersView') await loadOrders();
      if (active === 'employeesView') await loadEmployees();
    }
  } catch(error) { toast(error.message); }
}
setInterval(refreshCalendar, 30000);
document.addEventListener('visibilitychange',refreshCalendar);
