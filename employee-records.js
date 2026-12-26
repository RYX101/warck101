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
// December is the first open payroll. Earlier arrears were handled separately.
const firstPayrollMonth = '2026-12';
const cents = amount => Math.round(Number(amount) * 100);
function monthNumber(key) {
  return Number(key.slice(0,4))*12 + Number(key.slice(5));
}

export function payroll(data, employee, month) {
  const matches = record => record.employeeId === employee.id && record.month === month;
  const deductions = data.employeeDeductions.filter(matches);
  const deliveries = data.payrollDeliveries.filter(matches);
  const total = rows => rows.reduce((sum,r) => sum + cents(r.amount), 0);
  const deductionsTotal = total(deductions);
  const paid = total(deliveries);
  const joined = employee.createdAt ? new Date(employee.createdAt) : null;
  const joinedMonth = joined && Number.isFinite(joined.getTime())
    ? new Date(joined.getTime()+3*3600000).toISOString().slice(0,7) : firstPayrollMonth;
  const start = joinedMonth > firstPayrollMonth ? joinedMonth : firstPayrollMonth;
  const history = employee.salaryHistory || {};
  const rates = Object.keys(history).filter(validMonth).sort();
  const initial = employee.initialSalary ?? employee.salary;
  const rateAt = key => cents(history[rates.filter(d => d <= key).at(-1)] ?? initial);
  const extra = key => cents(data.payrollExtras?.[key]?.find(r=>r.employeeId===employee.id)?.amount ?? 0);
  const salary = rateAt(month) + extra(month);

  // Recompute from recorded movements, never insert a second salary or cash movement.
  const movements = new Map();
  let laterPayments = 0;
  const laterDeductions = new Map();
  const payments = new Set(data.payrollDeliveries);
  for (const row of [...data.payrollDeliveries,...data.employeeDeductions]) {
    if (row.employeeId !== employee.id || !validMonth(row.month) || row.month < start) continue;
    if (row.month > month) {
      if (payments.has(row)) laterPayments += cents(row.amount);
      else laterDeductions.set(row.month,(laterDeductions.get(row.month)||0)+cents(row.amount));
    }
    if (row.month < month) movements.set(row.month,(movements.get(row.month)||0)+cents(row.amount));
  }
  for (const [key,amount] of laterDeductions) {
    laterPayments += Math.max(0,amount-rateAt(key)-extra(key));
  }
  let carry = 0;
  if (month > start) {
    // Accrue unchanged months in a single step, including months without any payment.
    const changes = new Set([start,...rates,...Object.keys(data.payrollExtras || {}),...movements.keys()]);
    const periods = [...changes].filter(key=>validMonth(key) && key>=start && key<month).sort();
    periods.forEach((key,i)=>{
      const rate = rateAt(key);
      carry = Math.max(0,carry + rate + extra(key) - (movements.get(key)||0));
      carry += rate * (monthNumber(periods[i+1] || month)-monthNumber(key)-1);
    });
  }
  const net = salary + carry - deductionsTotal;
  const remaining = Math.max(0,net-paid);
  // Later disbursements settle the oldest outstanding salary first.
  const payable = month < start ? remaining : Math.max(0,remaining-laterPayments);
  return { month, salary:salary/100, carryForward:carry/100, deductionsTotal:deductionsTotal/100,
    net:net/100, paid:paid/100, remaining:remaining/100, payable:payable/100,
    deductions: deductions.map(({date,amount,description}) => ({date,amount,description})),
    deliveries: deliveries.map(({date,amount,paymentMethod}) => ({date,amount,paymentMethod})) };
}

// Outstanding amounts are independent of payroll periods and wage deductions.
export function workerDebts(data, employeeId, manager = false) {
  const records = (data.workerDebts || []).filter(d => d.employeeId === employeeId);
  const debts = [], settlements = [];
  let total = 0;
  for (const d of records) {
    let balance = Math.round(d.amount*100);
    for (const payment of d.payments || []) {
      balance -= Math.round(payment.amount*100);
      const {date,amount,method,month} = payment;
      settlements.push({date,amount,method,month,reason:d.reason,createdAt:payment.createdAt});
    }
    if (d.settledAt || balance <= 0) continue;
    total += balance;
    debts.push({id:d.id,date:d.date,reason:d.reason,original:d.amount,amount:balance/100,
      ...(manager ? {hasPhoto:!!d.photo} : {})});
  }
  settlements.sort((a,b)=>b.createdAt.localeCompare(a.createdAt));
  return {owed:total/100, debts:debts.reverse(), settlements};
}
