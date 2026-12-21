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
export function payroll(data, employee, month) {
  const matches = record => record.employeeId === employee.id && record.month === month;
  const deductions = data.employeeDeductions.filter(matches);
  const deliveries = data.payrollDeliveries.filter(matches);
  const total = rows => rows.reduce((sum,r) => sum + Math.round(Number(r.amount) * 100), 0) / 100;
  const deductionsTotal = total(deductions);
  const paid = total(deliveries);
  const rate = Object.keys(employee.salaryHistory || {}).filter(key => key <= month).sort().at(-1);
  const baseSalary = Number(employee.salaryHistory?.[rate] ?? employee.initialSalary ?? employee.salary);
  const extra = data.payrollExtras?.[month]?.find(row => row.employeeId === employee.id)?.amount ?? 0;
  const salary = Math.round((baseSalary + extra) * 100) / 100;
  const net = Math.round((salary - deductionsTotal) * 100) / 100;
  return { month, salary, deductionsTotal, net, paid, remaining: Math.max(0, Math.round((net - paid) * 100) / 100),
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
