import {test} from 'node:test';
import assert from 'node:assert/strict';
import {alerts,documents,payroll,validExpiry} from '../employee-records.js';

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

test('monthly salary excludes previous balances and payments',()=>{
 const emp={id:'e',salary:2100};
 const data={employeeDeductions:[],payrollBalances:[{employeeId:'e',side:'due',month:'2026-12',amount:500,delta:50000}],
   payrollDeliveries:[{employeeId:'e',month:'2026-12',amount:1000}]};
 assert.equal(payroll(data,emp,'2026-12').remaining,1100);
 assert.equal(payroll(data,emp,'2027-01').remaining,2100);
 data.employeeDeductions.push({employeeId:'e',month:'2026-12',amount:100});
 assert.equal(payroll(data,emp,'2026-12').remaining,1000);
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
