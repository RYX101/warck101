import test from 'node:test';
import assert from 'node:assert/strict';
import { swapCollectionShifts } from '../collection-shifts.js';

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
