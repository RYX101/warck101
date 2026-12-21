const units = ['كرتون', 'حبة', 'كيلو', 'شدة', 'بالة'];

function validPrice(value) {
  return Number.isSafeInteger(value) && value > 0 && value <= 99999999;
}

export function registerSupply(app, { auth, admin, readData, writeData, today, uid }) {
  app.get('/api/supply/items', auth, admin, (req, res) => {
    res.json(readData().supplyItems || []);
  });

  app.post('/api/supply/items', auth, admin, (req, res) => {
    const { name, unit, cents } = req.body || {};
    const label = typeof name === 'string' && name.trim().replace(/\s+/g, ' ');
    if (!label || label.length > 100 || !units.includes(unit) || !validPrice(cents))
      return res.status(400).json({ error: 'راجع اسم الصنف والوحدة والسعر' });
    const data = readData();
    const items = data.supplyItems ??= [];
    if (items.some(i => i.name.toLowerCase() === label.toLowerCase() && i.unit === unit))
      return res.status(409).json({ error: 'الصنف مسجل بهذه الوحدة مسبقًا' });
    const item = { id: uid('item'), name: label, unit, cents };
    items.push(item);
    writeData(data);
    res.status(201).json(item);
  });

  app.put('/api/supply/items/:id', auth, admin, (req, res) => {
    const data = readData();
    const item = data.supplyItems?.find(i => i.id === req.params.id);
    if (!item) return res.status(404).json({ error: 'الصنف غير موجود' });
    if (!validPrice(req.body?.cents)) return res.status(400).json({ error: 'السعر غير صالح' });
    item.cents = req.body.cents;
    writeData(data);
    res.json(item);
  });

  app.post('/api/supply', auth, admin, (req, res) => {
    const { storeId, lines } = req.body || {};
    const data = readData();
    if (!data.stores.some(s => s.active && s.id === storeId) || !Array.isArray(lines) || !lines.length)
      return res.status(400).json({ error: 'اختر المحل والأصناف' });
    const catalog = new Map(data.supplyItems?.map(i => [i.id, i]));
    const entries = [];
    for (const line of lines) {
      const item = catalog.get(line?.id);
      if (!item) return res.status(400).json({ error: 'صنف مكرر أو غير موجود' });
      catalog.delete(item.id);
      if (line.cents !== item.cents)
        return res.status(409).json({ error: 'تغير السعر، حدّث الصفحة وراجع التوريد' });
      // Quantities are thousandths of the unit. Round each delivery line to halalas.
      const qty = line.qty;
      if (!Number.isSafeInteger(qty) || qty <= 0 || qty > 99999999 ||
          (item.unit !== 'كيلو' && qty % 1000) || !Number.isSafeInteger(qty * item.cents))
        return res.status(400).json({ error: 'كمية غير صالحة، الكسور للكيلو فقط' });
      entries.push({ id: item.id, qty, cents: item.cents, total: Math.round(qty * item.cents / 1000) });
    }
    const delivery = { storeId, date: today(), userId: req.user.id, lines: entries };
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
        const { name, unit } = catalog.get(line.id);
        const row = store.rows.get(line.id) || { name, unit, qty: 0, total: 0 };
        row.qty += line.qty;
        row.total += line.total;
        store.total += line.total;
        store.rows.set(line.id, row);
      }
    }
    res.json([...stores.values()].map(s => ({ ...s, rows: [...s.rows.values()] })));
  });
}
