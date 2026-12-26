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
