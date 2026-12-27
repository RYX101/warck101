import test from 'node:test';
import assert from 'node:assert/strict';
import { submittedShift, reportShifts, swapCollectionShifts } from '../collection-shifts.js';

test('swap both shift labels across stores once, preserving receipts and new entries', () => {
  const data = {
    collections: [
      {id:'a',storeId:'1',shift:'الشفت الأول',cash:50,pendingHandover:true},
      {id:'b',storeId:'2',shift:'الشفت الثاني',cash:80,network:25,receivedBy:'admin'},
      {id:'c',storeId:'1',shift:'مفتوح',cash:10},
      {id:'d',storeId:'2',cash:12}
    ],
    safeTransactions:[{collectionId:'b',amount:80}]
  };
  const expected = structuredClone(data);
  expected.collections[0].shift = 'الشفت الثاني';
  expected.collections[1].shift = 'الشفت الأول';
  expected.collectionShiftsSwapped20261226 = true;
  assert.equal(swapCollectionShifts(data),true);
  assert.deepEqual(data,expected);
  const restarted = JSON.parse(JSON.stringify(data));
  const next = {id:'e',shift:'الشفت الأول'};
  restarted.collections.push({...next});
  expected.collections.push(next);
  assert.equal(swapCollectionShifts(restarted),false);
  assert.deepEqual(restarted,expected);
});

test('Aziziyah correction applies only to the specified first shift and original totals', () => {
  const store = {name:'العزيزيه'};
  const day = '2026-12-25';
  const rows = [
    {shift:'الشفت الأول',cash:445,network:154},
    {shift:'مفتوح',cash:340,network:198},
    {shift:'الشفت الثاني',cash:675,network:514}
  ];
  const snapshot = structuredClone(rows);
  const result = reportShifts(store,day,rows);
  assert.deepEqual(result.firstShift,{cash:445,network:154});
  assert.deepEqual(result.secondShift,{cash:675,network:514});
  assert.deepEqual(rows,snapshot);
  assert.equal(reportShifts({name:'المعابدة'},day,rows).firstShift.cash,785);
  assert.equal(reportShifts(store,'2026-12-26',rows).firstShift.network,352);
  assert.equal(reportShifts(store,day,[rows[0],rows[2]]).correction,undefined);
});

test('named shifts keep morning and evening report columns', () => {
  const rows = ['الشفت الصباحي','الشفت المسائي'].map((name,i) => ({shift:submittedShift(name),cash:i+1}));
  const report = reportShifts({name:'test'},'2026-12-27',rows);
  assert.equal(report.firstShift.cash,1);
  assert.equal(report.secondShift.cash,2);
});
