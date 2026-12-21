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

test('manual November closing and December wages remain separate and roll forward once',()=>{
 const emp={id:'e',salary:2000};
 const data={payrollStartMonth:'2026-12',employeeDeductions:[],payrollDeliveries:[],
   payrollBalances:[{employeeId:'e',month:'2026-11',date:'2026-12-21',side:'due',amount:1000,delta:-100000}]};
 const get=month=>payroll(data,emp,month,'2026-12');
 assert.equal(get('2026-11').due,1000);
 assert.equal(get('2026-12').remaining,3000);
 assert.deepEqual(get('2026-12').breakdown,[{month:'2026-12',amount:2000},{month:'2026-11',amount:1000}]);
 data.payrollDeliveries.push({employeeId:'e',month:'2026-12',amount:400});
 assert.equal(get('2027-01').carry,2600);
 assert.equal(get('2026-12').breakdown[1].amount,600);
 data.payrollDeliveries.push({employeeId:'e',month:'2026-12',amount:2600});
 assert.equal(get('2027-01').carry,0);
 assert.deepEqual(get('2026-12').breakdown,[]);
});
test('partial salary carries through a year change, including retroactive payment corrections',()=>{
 const emp={id:'e',salary:2100};
 const data={payrollStartMonth:'2026-12',employeeDeductions:[],payrollDeliveries:[{employeeId:'e',month:'2026-12',amount:1000}]};
 assert.equal(payroll(data,emp,'2026-12').due,1100);
 assert.equal(payroll(data,emp,'2027-01').carry,1100);
 assert.equal(payroll(data,emp,'2027-01').remaining,3200);
 data.payrollDeliveries.pop();
 assert.equal(payroll(data,emp,'2027-01').remaining,4200);
 emp.initialSalary=2100;emp.salaryHistory={'2027-01':2500};emp.salary=2500;
 assert.equal(payroll(data,emp,'2027-01').remaining,4600);
});
test('manual debt stays separate from current and subsequent wages including legacy entries',()=>{
 const emp={id:'e',salary:2100};
 const data={payrollStartMonth:'2026-12',employeeDeductions:[],payrollDeliveries:[],payrollBalances:[
 {employeeId:'e',month:'2026-11',side:'owed',amount:250.25,delta:-235025},
 {employeeId:'someone-else',month:'2026-11',side:'due',amount:500,delta:50000}]};
 assert.equal(payroll(data,emp,'2026-11').owed,250.25);
 const dec=payroll(data,emp,'2026-12');
 assert.equal(dec.carry,0);
 assert.equal(dec.owed,250.25);
 assert.equal(dec.due,2100);
 assert.deepEqual(dec.breakdown,[{month:'2026-12',amount:2100}]);
});
test('only an explicit repayment reduces debt and is deducted once from wages',()=>{
 const employee={id:'e',salary:2100};
 const data={payrollStartMonth:'2026-12',employeeDeductions:[],payrollDeliveries:[],payrollBalances:[
   {employeeId:'e',month:'2026-12',side:'owed',amount:500,delta:0},
   {employeeId:'e',month:'2026-11',side:'due',amount:1000,delta:-110000}
 ]};
 const current=()=>payroll(data,employee,'2026-12');
 assert.equal(current().due,3100);
 assert.equal(current().owed,500);
 data.employeeDeductions.push({employeeId:'e',month:'2026-12',amount:50});
 assert.equal(current().due,3050);
 assert.equal(current().owed,500);
 const payment={employeeId:'e',month:'2026-12',amount:150.25,repayDebt:true};
 data.employeeDeductions.push(payment);
 assert.equal(current().due,2899.75);
 assert.equal(current().owed,349.75);
 assert.equal(payroll(data,employee,'2027-01').due,4999.75);
 assert.equal(payroll(data,employee,'2027-01').owed,349.75);
 payment.amount=501;
 assert.throws(current,RangeError);
 data.employeeDeductions.pop();
 assert.equal(current().owed,500);
});
