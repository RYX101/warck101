import {test} from 'node:test';
import assert from 'node:assert/strict';
import {workerDebts,alerts,documents,payroll,validExpiry} from '../employee-records.js';

test('calendar reminder clamps short months and crosses year boundaries',()=>{
 const e={active:true,expiry:{iqama:'2027-03-31',healthCard:'2027-01-20'}};
 assert.equal(documents(e,'2027-02-27')[0].alert,false);
 assert.equal(documents(e,'2027-02-28')[0].alert,true);
 assert.equal(documents(e,'2026-12-20')[1].alert,true);
 assert.equal(documents(e,'2026-12-19')[1].alert,false);
 assert.equal(documents(e,'2027-01-20')[1].days,0);
 assert.equal(documents(e,'2027-01-22')[1].days,-2);
 assert.equal(documents({},'2027-01-20')[0].alert,false);
 assert.equal(alerts({employees:[e,{...e,active:false}]},'2027-01-20').length,1);
 assert.equal(validExpiry('2027-02-29'),false);
 assert.equal(validExpiry('2028-02-29'),true);
 assert.equal(validExpiry(''),true);
 assert.equal(validExpiry(123),false);
});
test('worker payroll excludes other employees, other months, photos and private notes',()=>{
 const a={employeeId:'a',month:'2026-12',amount:15.25,description:'test',photo:'private'};
 const data={employeeDeductions:[a,{...a,employeeId:'b'},{...a,month:'2026-11'}],payrollDeliveries:[{...a,amount:45.30,note:'private'}]};
 const result=payroll(data,{id:'a',salary:1000},'2026-12');
 assert.equal(result.deductionsTotal,15.25);
 assert.equal(result.net,984.75);
 assert.equal(result.remaining,939.45);
 assert.equal(JSON.stringify(result).includes('private'),false);
});

test('carry unpaid salary, excluding retired manual balances',()=>{
 const emp={id:'e',salary:2100};
 const data={employeeDeductions:[],payrollBalances:[{employeeId:'e',side:'due',month:'2026-12',amount:500,delta:50000}],
   payrollDeliveries:[{employeeId:'e',month:'2026-12',amount:1000}]};
 assert.equal(payroll(data,emp,'2026-12').remaining,1100);
 assert.equal(payroll(data,emp,'2027-01').remaining,3200);
 data.employeeDeductions.push({employeeId:'e',month:'2026-12',amount:100});
 assert.equal(payroll(data,emp,'2026-12').remaining,1000);
 assert.equal(payroll(data,emp,'2027-01').carryForward,1000);
});

test('one-time salary additions are scoped to the employee and month',()=>{
 const employee={id:'e',salary:2100};
 const data={employeeDeductions:[],payrollDeliveries:[{employeeId:'e',month:'2026-12',amount:250}],
   payrollExtras:{'2026-12':[{employeeId:'e',amount:950}]}};
 const dec=payroll(data,employee,'2026-12');
 assert.equal(dec.salary,3050);
 assert.equal(dec.remaining,2800);
 assert.equal(payroll(data,employee,'2027-01').salary,2100);
 assert.equal(payroll(data,{...employee,id:'other'},'2026-12').salary,2100);
 assert.equal(employee.salary,2100);
});

test('each debt remains separate until settled, private to its worker and outside payroll',()=>{
 const record={id:'one',amount:50.25,employeeId:'a',reason:'سلفة',date:'2026-12-05',photo:'private'};
 const data={employeeDeductions:[],payrollDeliveries:[],workerDebts:[
   record,{...record,id:'two',amount:10.10,reason:'نقل'},
   {...record,id:'three',employeeId:'b'},{...record,id:'four',settledAt:'2026-12-10'}]};
 const summary=workerDebts(data,'a');
 assert.equal(summary.owed,60.35);
 assert.deepEqual(summary.debts.map(d=>d.reason),['نقل','سلفة']);
 assert.equal(JSON.stringify(summary).includes('private'),false);
 assert.equal(workerDebts(data,'a',true).debts[0].hasPhoto,true);
 record.settledAt='2026-12-21';
 assert.equal(workerDebts(data,'a').owed,10.10);
 assert.equal(payroll(data,{id:'a',salary:2100},'2026-12').remaining,2100);
});

test('partial repayment and waiver reduce only the selected outstanding balance',()=>{
 const entry={employeeId:'a',amount:100.25,reason:'سلفة',id:'x',payments:[
   {amount:10.25,method:'manual',createdAt:'2026-12-20'},
   {amount:30,method:'salary',month:'2026-12',createdAt:'2026-12-21'},
   {amount:10,method:'waiver',createdAt:'2026-12-22'}]};
 const result=workerDebts({workerDebts:[entry,{employeeId:'a',amount:5.75,id:'y'}]},'a');
 assert.equal(result.owed,55.75);
 assert.equal(result.debts.find(d=>d.id==='x').amount,50);
 assert.deepEqual(result.settlements.map(s=>s.method),['waiver','salary','manual']);
});

test('unpaid salary continues across years and gaps without duplicating payouts',()=>{
 const emp={id:'a',salary:2100};
 const data={employeeDeductions:[],payrollDeliveries:[]};
 assert.equal(payroll(data,emp,'2027-01').remaining,4200);
 assert.equal(payroll(data,emp,'2027-02').remaining,6300);
 data.payrollDeliveries.push({employeeId:'a',month:'2026-12',amount:1050});
 assert.equal(payroll(data,emp,'2027-01').carryForward,1050);
 data.payrollDeliveries.push({employeeId:'a',month:'2027-01',amount:3150});
 assert.equal(payroll(data,emp,'2027-01').remaining,0);
 assert.equal(payroll(data,emp,'2026-12').payable,0);
 assert.equal(payroll(data,emp,'2027-02').remaining,2100);
 assert.equal(data.payrollDeliveries.length,2);
 data.payrollDeliveries.pop();
 assert.equal(payroll(data,emp,'2027-02').carryForward,3150);
});

test('carry starts at Riyadh hiring month and honors salary changes, extras and deductions',()=>{
 const emp={id:'a',createdAt:'2026-12-31T21:01:00Z',salary:2300,initialSalary:2100,salaryHistory:{'2027-02':2300}};
 const data={employeeDeductions:[{employeeId:'a',month:'2027-01',amount:75.25}],
  payrollDeliveries:[{employeeId:'a',month:'2027-01',amount:500.50}],
  payrollExtras:{'2027-01':[{employeeId:'a',amount:100}]}};
 assert.equal(payroll(data,emp,'2027-01').carryForward,0);
 const feb=payroll(data,emp,'2027-02');
 assert.equal(feb.salary,2300);
 assert.equal(feb.carryForward,1624.25);
 assert.equal(feb.remaining,3924.25);
 assert.equal(payroll(data,emp,'2027-04').remaining,8524.25);
});
