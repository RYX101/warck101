import {validMonth} from './employee-records.js';

// Pending orders stay actionable across the boundary. Archive by delivery month.
function visibleOrders(data, month, current) {
  return (data.orders || []).filter(o => o.delivered
    ? String(o.delivered).startsWith(month)
    : month === current || String(o.date).startsWith(month));
}

const categories = ['بلاستيكات', 'فواكه', 'الثلاجة'];

// Older items have no category. Use recognizable names without changing stored data.
function categoryOf(item) {
  if (item.category === 'مجمدات') return 'الثلاجة';
  if (categories.includes(item.category)) return item.category;
  const name = item.name.replace(/[أإآ]/g,'ا').replace(/ة/g,'ه');
  if (/مجمد|مثلج|ايس كريم|ايسكريم/.test(name)) return 'الثلاجة';
  if (/بلاستيك|كاسات|اكواب|اغطيه|شفاط|مصاصات|اكياس|ملاعق|صحون/.test(name)) return 'بلاستيكات';
  if (/^(ال)?(مانجو|مانجا|منجا|منجو|برتقال|موز|تفاح|رمان|اناناس|فراوله|عنب|بطيخ|شمام|ليمون|كيوي|افوكادو|جوافه|خوخ|يوسفي|كمثرى)(\s|$)/.test(name)) return 'فواكه';
  return '';
}

const units = ['كرتون', 'حبة', 'كيلو', 'شدة', 'بالة', 'رول', 'نص كرتون', 'بكت', 'كيس', 'سلة', 'طرفة'];

function validPack(pack, unit) {
  return pack == null || (units.includes(pack.unit) && pack.unit !== unit &&
    Number.isSafeInteger(pack.size) && pack.size >= 2 && pack.size <= 99999);
}

function ratio(n,d) {
  let a=n, b=d;
  while (b) [a,b]=[b,a%b];
  return {n:n/a,d:d/a};
}

function fraction(value) {
  if (typeof value !== 'string' || value.length > 32) return null;
  const match = value.trim().replace(/[٠-٩]/g,c=>String('٠١٢٣٤٥٦٧٨٩'.indexOf(c)))
    .match(/^(\d{1,8})\s*[/⁄]\s*(\d{1,4})$/);
  if (!match) return null;
  const n=Number(match[1]), d=Number(match[2]);
  if (!n || !d || d>1000 || n>=100000*d) return null;
  return ratio(BigInt(n),BigInt(d));
}

function addQuantity(row,line) {
  const a=row.exact, b=fraction(line.fraction) || ratio(BigInt(line.qty),1000n);
  row.exact=ratio(a.n*b.d+b.n*a.d,a.d*b.d);
  row.hasFraction ||= !!line.fraction;
}

function displayBalance({exact,hasFraction,pack,...row}) {
  const {n,d}=exact;
  // Keep a numeric approximation for older clients even with large common denominators.
  row.qty=Number((n*1000000000000n+d/2n)/d)/1e9;
  if (pack) row.packInfo = 'كل ' + pack.unit + ' = ' + pack.size + ' ' + row.unit;
  const full=pack ? n/(d*BigInt(pack.size)) : 0n;
  const rest=full ? n%(d*BigInt(pack.size)) : n;
  if (!full && !hasFraction) return row;
  const parts=[];
  if (full) parts.push(full+' '+pack.unit);
  if (rest) {
    const amount=hasFraction && d!==1n ? rest+'/'+d : Number(rest)/Number(d);
    parts.push(amount+' '+row.unit);
  }
  row.displayQuantity=parts.join(' و');
  return row;
}

// Carry the rounding difference between equal shares at one price for the month.
function shareCost(data, item, cents, share, month) {
  let count=0;
  for (const delivery of data.deliveries || []) {
    if (!delivery.date.startsWith(month)) continue;
    for (const line of delivery.lines) {
      if (line.id===item.id && (!line.unit || line.unit===item.unit) &&
          line.cents===cents && line.fraction===share.n+'/'+share.d) count++;
    }
  }
  const rounded=k=>(BigInt(k)*share.n*BigInt(cents)+share.d/2n)/share.d;
  return Number(rounded(count+1)-rounded(count));
}
function validPrice(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 99999999;
}

export function registerSupply(app, { auth, admin, readData, writeData, today, uid }) {
  app.get('/api/supply/items', auth, admin, (req, res) => {
    res.json((readData().supplyItems || []).map(item=>({...item,category:categoryOf(item),cents:categoryOf(item)==='فواكه'?null:item.cents})));
  });

  app.post('/api/supply/items', auth, admin, (req, res) => {
    const { name, unit } = req.body || {};
    const label = typeof name === 'string' && name.trim().replace(/\s+/g, ' ');
    if (!label || label.length > 100 || !units.includes(unit))
      return res.status(400).json({ error: 'راجع اسم الصنف والوحدة والسعر' });
    const data = readData();
    const items = data.supplyItems ??= [];
    if (items.some(i => i.name.toLowerCase() === label.toLowerCase() && i.unit === unit))
      return res.status(409).json({ error: 'الصنف مسجل بهذه الوحدة مسبقًا' });
    const category = req.body.category ?? categoryOf({name:label});
    if (req.body.category !== undefined && !categories.includes(req.body.category))
      return res.status(400).json({error:'اختر قسم الصنف'});
    const cents = category === 'فواكه' ? null : req.body.cents;
    if (category !== 'فواكه' && !validPrice(cents)) return res.status(400).json({error:'أدخل سعر الوحدة'});
    const item = { id: uid('item'), name: label, unit, cents, category };
    if (!validPack(req.body.pack, unit)) return res.status(400).json({error:'اختر وحدة تجميع مختلفة وعددًا صحيحًا من ٢ إلى ٩٩٩٩٩'});
    if (req.body.pack) item.pack = {unit:req.body.pack.unit, size:req.body.pack.size};
    items.push(item);
    writeData(data);
    res.status(201).json(item);
  });

  app.put('/api/supply/items/:id', auth, admin, (req, res) => {
    const data = readData();
    const item = data.supplyItems?.find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: 'الصنف غير موجود' });
    const category = req.body?.category ?? categoryOf(item);
    if (category !== 'فواكه' && !validPrice(req.body?.cents)) return res.status(400).json({ error: 'السعر غير صالح' });
    const { name = item.name, unit = item.unit, pack = item.pack } = req.body;
    const label = typeof name === 'string' && name.trim().replace(/\s+/g, ' ');
    if (!label || label.length > 100 || !units.includes(unit))
      return res.status(400).json({error:'راجع اسم الصنف والوحدة'});
    if (data.supplyItems.some(i => i.id !== item.id && i.unit === unit && i.name.toLowerCase() === label.toLowerCase()))
      return res.status(409).json({error:'الصنف مسجل بهذه الوحدة مسبقًا'});
    if (!validPack(pack, unit)) return res.status(400).json({error:'اختر وحدة تجميع مختلفة وعددًا صحيحًا من ٢ إلى ٩٩٩٩٩'});
    if (req.body.category !== undefined && !categories.includes(req.body.category))
      return res.status(400).json({error:'اختر قسم الصنف'});
    const pending = (data.orders || []).filter(o => !o.delivered).flatMap(o => o.lines).filter(l => l.id === item.id);
    if (unit !== item.unit) {
      if (pending.length) return res.status(409).json({error:'أكمل الطلبات المعلقة لهذا الصنف قبل تغيير وحدته'});
      // Preserve quantities already delivered in the old unit.
      for (const delivery of data.deliveries || []) {
        for (const line of delivery.lines) {
          if (line.id !== item.id || line.unit) continue;
          line.unit = item.unit;
          if (item.pack) line.pack = item.pack;
        }
      }
    }
    item.category = category;
    for (const line of pending) {
      line.name = label;
      line.category = item.category;
    }
    item.name = label;
    item.unit = unit;
    if (pack === null) delete item.pack;
    else if (pack) item.pack = {unit:pack.unit, size:pack.size};
    item.cents = category === 'فواكه' ? null : req.body.cents;
    writeData(data);
    res.json(item);
  });

  app.post('/api/supply', auth, admin, (req, res) => {
    const { storeId, lines } = req.body || {};
    const data = readData();
    if (!data.stores.some(s => s.active && s.id === storeId) || !Array.isArray(lines) || !lines.length)
      return res.status(400).json({ error: 'اختر المحل والأصناف' });
    const date = today();
    const result = priceLines(data, lines, date.slice(0,7));
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    const entries = result.entries;
    const delivery = { storeId, date, userId: req.user.id, lines: entries };
    (data.deliveries ??= []).push(delivery);
    writeData(data);
    res.status(201).json(delivery);
  });

  app.get('/api/supply/balances', auth, admin, (req, res) => {
    const month = req.query.month || today().slice(0, 7);
    if (typeof month !== 'string' || !/^\d{4}-(0[1-9]|1[012])$/.test(month))
      return res.status(400).json({ error: 'الشهر غير صالح' });
    const data = readData();
    const stores = new Map(data.stores.filter(s => s.active).map(s =>
      [s.id, { name: s.name, code: s.code, total: 0, rows: new Map() }]));
    const catalog = new Map(data.supplyItems?.map(i => [i.id, i]));
    for (const delivery of data.deliveries || []) {
      const store = stores.get(delivery.storeId);
      if (!store || delivery.date.slice(0, 7) !== month) continue;
      for (const line of delivery.lines) {
        const item = catalog.get(line.id);
        const unit = line.unit || item.unit;
        const key = line.id + ':' + unit;
        const pack = unit === item.unit ? item.pack : line.pack;
        const row = store.rows.get(key) || { name:item.name, unit, pack, exact:{n:0n,d:1n}, total: 0 };
        addQuantity(row,line);
        row.total += line.total;
        store.total += line.total;
        store.rows.set(key, row);
      }
    }
    res.json([...stores.values()].map(s => ({ ...s, rows: [...s.rows.values()].map(displayBalance) })));
  });
}

function priceLines(data, lines, month) {
  if (!Array.isArray(lines) || !lines.length) return { error: "اختر صنفًا واحدًا على الأقل" };
  const catalog = new Map(data.supplyItems?.map(i => [i.id, i]));
  const entries = [];
  for (const line of lines) {
    const item = catalog.get(line?.id);
    if (!item) return { error: 'صنف مكرر أو غير موجود' };
    catalog.delete(item.id);
    if (line.unit && line.unit !== item.unit)
      return { status:409, error:'تغيرت الوحدة، حدّث الصفحة وراجع الكمية' };
    const fruit = categoryOf(item) === 'فواكه';
    const cents = fruit ? line.cents : item.cents;
    if (!validPrice(cents)) return {error:'أدخل سعر الوحدة للصنف ' + item.name};
    if (!fruit && line.cents !== item.cents)
      return { status: 409, error: 'تغير السعر، حدّث الصفحة وراجع التوريد' };
    // Decimal input uses existing thousandths. Preserve slash input exactly.
    const share = fraction(line.qty);
    if (share) {
      const qty = Number(share.n * 1000n) / Number(share.d);
      entries.push({id:item.id,qty,fraction:share.n+'/'+share.d,cents,
        total:shareCost(data,item,cents,share,month)});
      continue;
    }
    const qty = line.qty;
    if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 99999999 || !Number.isSafeInteger(qty * cents))
      return { error: 'أدخل كمية موجبة مثل 0.5 أو 1/6' };
    entries.push({ id: item.id, qty, cents, total: Math.round(qty * cents / 1000) });
  }
  return { entries };
}

export function registerOrders(app, { auth, admin, workerOnly, getWorkerEmployee, readData, writeData, today, uid }) {
  app.get('/api/orders/mine', auth, workerOnly, (req, res) => {
    const current = today().slice(0,7);
    const month = req.query?.month ?? current;
    if (!validMonth(month)) return res.status(400).json({error:'الشهر غير صالح'});
    const data = readData();
    const linked = getWorkerEmployee(data, req.user.id);
    if (!linked) return res.status(403).json({ error: 'حساب العامل غير نشط' });
    const items = (data.supplyItems || []).map(item => ({id:item.id,name:item.name,unit:item.unit,category:categoryOf(item)}));
    const orders = visibleOrders(data,month,current).filter(o => o.employeeId === linked.employee.id)
      .reverse().filter((o,i)=>!o.delivered || i<10).map(({ storeName, date, delivered, lines }) => ({
        storeName, date, delivered, lines: lines.map(l => ({name:l.name,unit:l.unit,category:categoryOf(l)}))
      }));
    res.json({ items, orders });
  });

  app.post('/api/orders', auth, workerOnly, (req, res) => {
    const data = readData();
    const linked = getWorkerEmployee(data, req.user.id);
    const stores = data.stores.filter(s => s.active && linked?.employee.storeIds.includes(s.id));
    if (!stores.length) return res.status(403).json({ error: 'لا يوجد محل مرتبط بحسابك. تواصل مع المدير.' });
    let store = stores[0];
    if (stores.length > 1) {
      const shift = data.attendance?.find(r => r.employeeId === linked.employee.id && r.checkInAt && !r.checkOutAt);
      store = stores.find(s => s.id === shift?.storeId);
      if (!store) return res.status(409).json({ error: 'سجّل حضورك أولًا لتحديد محل الطلب تلقائيًا.' });
    }
    if (req.body?.storeId && req.body.storeId !== store.id)
      return res.status(403).json({ error: 'المحل لا يطابق محل الدوام. حدّث الصفحة.' });
    const requested = req.body?.lines;
    if (!Array.isArray(requested) || !requested.length)
      return res.status(400).json({ error: 'اختر صنفًا واحدًا على الأقل' });
    const catalog = new Map(data.supplyItems?.map(i => [i.id, i]));
    const lines = [];
    for (const request of requested) {
      const item = catalog.get(request?.id);
      if (!item) return res.status(400).json({ error: 'صنف مكرر أو غير موجود' });
      catalog.delete(item.id);
      lines.push({ id: item.id, name: item.name, unit: item.unit, category:categoryOf(item) });
    }
    const order = { id: uid('order'), date: today(), employeeId: linked.employee.id,
      worker: linked.employee.name, storeId: store.id, storeName: store.name, lines };
    (data.orders ??= []).push(order);
    writeData(data);
    res.status(201).json({ id: order.id });
  });

  app.get('/api/orders', auth, admin, (req, res) => {
    const current = today().slice(0,7);
    const month = req.query?.month ?? current;
    if (!validMonth(month)) return res.status(400).json({error:'الشهر غير صالح'});
    const data = readData();
    const summary = new Map();
    const orders = visibleOrders(data,month,current).reverse().map(order => {
      if (order.delivered) return {...order,lines:order.lines.map(l=>({...l,category:categoryOf(l)}))};
      const lines = order.lines.map(line => {
        const item = data.supplyItems.find(i => i.id === line.id);
        const category = categoryOf(item);
        if (!order.summaryCleared) {
          const row = summary.get(line.id) || { name: line.name, unit: line.unit, category, stores: new Map() };
          row.stores.set(order.storeId, order.storeName);
          summary.set(line.id, row);
        }
        const cents = category === 'فواكه' ? null : item.cents;
        return { ...line, category, cents, total: cents ? Math.round((line.qty || 0) * cents / 1000) : 0 };
      });
      return { ...order, lines };
    });
    res.json({ orders, summary: [...summary.values()].map(row => ({ ...row, stores: [...row.stores.values()] })) });
  });

  app.post('/api/orders/summary/clear', auth, admin, (req,res) => {
    const ids = req.body?.ids;
    if (!Array.isArray(ids) || !ids.length || !ids.every(id=>typeof id === 'string' && id))
      return res.status(400).json({error:'حدّث ملخص الطلبات أولًا'});
    // Only clear the snapshot shown to the manager, preserving newer requests.
    const visible = new Set(ids);
    const data = readData();
    let cleared = 0;
    for (const order of data.orders || []) {
      if (order.delivered || order.summaryCleared || !visible.has(order.id)) continue;
      order.summaryCleared = true;
      cleared++;
    }
    if (cleared) writeData(data);
    res.json({cleared});
  });

  app.post('/api/orders/:id/deliver', auth, admin, (req, res) => {
    const data = readData();
    const order = data.orders?.find(o => o.id === req.params.id);
    if (!order) return res.status(404).json({ error: 'الطلب غير موجود' });
    if (order.delivered) return res.status(409).json({ error: 'تم تنزيل هذا الطلب مسبقًا' });
    if (!data.stores.some(s => s.active && s.id === order.storeId))
      return res.status(409).json({ error: 'المحل غير نشط' });
    const lines = order.lines.map((line, i) => ({ ...line, qty: req.body?.quantities?.[i] ?? line.qty, cents: req.body?.prices?.[i] }));
    const date = today();
    const result = priceLines(data, lines, date.slice(0,7));
    if (result.error) return res.status(result.status || 400).json({ error: result.error });
    order.delivered = date;
    order.lines = order.lines.map((line, i) => ({ ...line, ...result.entries[i] }));
    (data.deliveries ??= []).push({ orderId: order.id, storeId: order.storeId,
      date: order.delivered, userId: req.user.id, lines: result.entries });
    writeData(data);
    res.json({ date: order.delivered });
  });
}
