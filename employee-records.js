export const documentNames = { iqama: 'الإقامة', healthCard: 'الكرت الصحي' };

export function validExpiry(value) {
  if (value === '') return true;
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function documents(employee, today) {
  return Object.entries(documentNames).map(([key, label]) => {
    const date = employee.expiry?.[key] || '';
    if (!date) return { key, label, date, days: null, alert: false, text: 'لم يُحدّد التاريخ' };
    const days = (Date.parse(date) - Date.parse(today)) / 86400000;
    // Clamp the previous calendar month to its last day, e.g. Mar 31 -> Feb 28.
    const [year, month, day] = date.split('-').map(Number);
    const previousEnd = new Date(Date.UTC(year, month - 1, 0)).getUTCDate();
    const start = Date.UTC(year, month - 2, Math.min(day, previousEnd));
    const count = Math.abs(days);
    const duration = count === 1 ? 'يوم واحد' : count === 2 ? 'يومان' : count + (count <= 10 ? ' أيام' : ' يومًا');
    const text = days < 0 ? 'انتهت الصلاحية منذ ' + (count === 2 ? 'يومين' : duration)
      : days === 0 ? 'تنتهي الصلاحية اليوم' : 'باقي ' + duration;
    return { key, label, date, days, alert: Date.parse(today) >= start, text };
  });
}

export function alerts(data, today) {
  return data.employees.filter(e => e.active).flatMap(e =>
    documents(e, today).filter(d => d.alert).map(d => ({ ...d, name:e.name, id:e.id }))
  ).sort((a,b) => a.days - b.days);
}

export function validMonth(value) {
  return typeof value === 'string' && /^[1-9]\d{3}-(0[1-9]|1[0-2])$/.test(value);
}
const cents = amount => Math.round(Number(amount) * 100);
function nextMonth(value) {
  const [year, month] = value.split('-').map(Number);
  return month === 12 ? (year + 1) + '-01' : year + '-' + String(month + 1).padStart(2,'0');
}

// Rebuild balances from source records. Never post a carry as a new payment.
// Debt is a separate running balance. Only explicit repayments reduce it.
export function debtLedger(data, employeeId) {
  const events = [
    ...(data.payrollBalances || []).filter(b=>b.employeeId===employeeId && b.side==='owed'),
    ...data.employeeDeductions.filter(d=>d.employeeId===employeeId && d.repayDebt)
  ].sort((a,b)=>a.month.localeCompare(b.month) || (a.createdAt||'').localeCompare(b.createdAt||''));
  let amount = 0;
  const byMonth = new Map();
  for (const event of events) {
    amount = event.repayDebt ? amount-cents(event.amount) : cents(event.amount);
    if (amount < 0) throw new RangeError('مبلغ السداد يتجاوز المتبقي على العامل');
    byMonth.set(event.month,amount/100);
  }
  return byMonth;
}

export function payroll(data, employee, month, currentMonth = month) {
  if (!validMonth(month)) throw new Error('Invalid payroll month');
  const own = record => record.employeeId === employee.id;
  const deductions = data.employeeDeductions.filter(own);
  const deliveries = data.payrollDeliveries.filter(own);
  const balances = (data.payrollBalances || []).filter(own);
  const ledger = new Map();
  function entry(key) {
    if (!ledger.has(key)) ledger.set(key,{paid:0,deducted:0,adjustment:0});
    return ledger.get(key);
  }
  for (const d of deductions) entry(d.month).deducted += cents(d.amount);
  for (const d of deliveries) entry(d.month).paid += cents(d.amount);
  const debts = debtLedger(data,employee.id);
  const salaryBalances = balances.filter(b=>b.side==='due');
  for (const b of salaryBalances) entry(b.month).adjustment += b.delta;
  // Don't infer a debt for blank months before payroll tracking or hiring.
  const hire = employee.createdAt ? new Date(Date.parse(employee.createdAt) + 10800000).toISOString().slice(0,7) : '';
  const activation = data.payrollStartMonth || currentMonth;
  const start = [activation, hire].sort().pop();
  // Legacy records can be incomplete. Only roll them forward once deliberately entered.
  const explicit = new Set([...salaryBalances,...deliveries.filter(d=>d.carryForward)].map(r=>r.month));
  for (const key of ledger.keys()) {
    if (key < activation && key !== month && !explicit.has(key)) ledger.delete(key);
  }
  for (let m = start; m < month && m <= currentMonth; m = nextMonth(m)) entry(m);
  entry(month);
  const history = [];
  const debtMonths = [...debts.keys()].reverse();
  const portions = [];
  // Offset opposite balances oldest first, retaining the month of unpaid wages.
  function apply(key, amount, newestFirst = false) {
    while (amount && portions.length && Math.sign(portions[0].amount) !== Math.sign(amount)) {
      const part = newestFirst ? portions.at(-1) : portions[0];
      const used = Math.sign(amount) * Math.min(Math.abs(part.amount),Math.abs(amount));
      part.amount += used;
      amount -= used;
      if (!part.amount) {
        if (newestFirst) portions.pop();
        else portions.shift();
      }
    }
    if (!amount) return;
    if (portions.at(-1)?.month === key) portions.at(-1).amount += amount;
    else portions.push({month:key,amount});
  }
  let carry = 0;
  const rates = Object.entries(employee.salaryHistory || {}).sort(([a],[b]) => b.localeCompare(a));
  for (const key of [...ledger.keys()].filter(m => validMonth(m) && m <= month).sort()) {
    const row = ledger.get(key);
    const salary = cents(rates.find(([date]) => date <= key)?.[1] ?? employee.initialSalary ?? employee.salary);
    const net = salary - row.deducted;
    const remaining = carry + net + row.adjustment - row.paid;
    apply(key,net);
    apply(key,row.adjustment,true);
    apply(key,-row.paid);
    history.push({month:key,salary:salary/100,net:net/100,paid:row.paid/100,deductionsTotal:row.deducted/100,
      carry:carry/100,adjustment:row.adjustment/100,remaining:remaining/100,
      due:Math.max(remaining,0)/100,owed:debts.get(debtMonths.find(m=>m<=key)) ?? 0});
    carry = remaining;
  }
  const matches = r => r.month === month;
  const breakdown = portions.reverse().map(p=>({month:p.month,amount:p.amount/100}));
  return { ...history.at(-1), history, breakdown,
    balances:balances.filter(b=>b.month<=month).map(({month,date,amount,side,delta})=>({month,date,amount,side,delta:side==='owed'?0:delta/100})),
    deductions: deductions.filter(matches).map(({date,amount,description,repayDebt}) => ({date,amount,description,repayDebt})),
    deliveries: deliveries.filter(matches).map(({date,amount,paymentMethod}) => ({date,amount,paymentMethod})) };
}
