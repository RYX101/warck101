export function oppositeCollectionShift(shift) {
  if (shift === 'الشفت الأول') return 'الشفت الثاني';
  if (shift === 'الشفت الثاني') return 'الشفت الأول';
  return shift;
}

// Apply the correction to existing records only once.
export function swapCollectionShifts(data) {
  if (data.collectionShiftsSwapped20261226) return false;
  for (const row of data.collections) {
    if (row.shift) row.shift = oppositeCollectionShift(row.shift);
  }
  data.collectionShiftsSwapped20261226 = true;
  return true;
}

// Report-only reconciliation. Keep the underlying entries and safe transfers intact.
// Stop applying the adjustment if the source totals change.
const reportCorrections = [
  { store: 'العزيزية', date: '2026-12-25', cash: 785, network: 352, cashDelta: -340, networkDelta: -198 }
];

export function reportShifts(store, date, rows) {
  function totals(second) {
    const selected = rows.filter(c => (c.shift === 'الشفت الثاني') === second);
    const sum = field => selected.reduce((total,c) => total + Math.round(Number(c[field] || 0)*100),0)/100;
    return {cash:sum('cash'),network:sum('network')};
  }
  const firstShift = totals(false);
  const secondShift = totals(true);
  const correction = reportCorrections.find(c => c.date === date &&
    c.store === store.name.trim().replace(/ه$/, 'ة') &&
    c.cash === firstShift.cash && c.network === firstShift.network);
  if (correction) {
    firstShift.cash += correction.cashDelta;
    firstShift.network += correction.networkDelta;
  }
  return {firstShift, secondShift, correction};
}

// Only legacy clients submit numbered choices that require inversion.
export function submittedShift(shift) {
  if (shift === 'الشفت الصباحي') return 'الشفت الأول';
  if (shift === 'الشفت المسائي') return 'الشفت الثاني';
  return oppositeCollectionShift(shift);
}
