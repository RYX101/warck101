import test from 'node:test';
import assert from 'node:assert/strict';
import { registerOrders, registerSupply } from '../supply.js';

test('worker requests, unique store totals, manager pricing and one-time delivery', () => {
  const data = {
    stores: ['a','b','c'].map(id => ({ id, name:id, active:true })),
    supplyItems: [{ id:'m', name:'مانجو', unit:'كيلو', cents:500 }]
  };
  const routes = new Map();
  const app = {};
  for (const method of ['get','post','put']) {
    app[method] = (path, auth, role, handle) => {
      assert.equal(auth,'auth');
      routes.set(method + path,{role,handle});
    };
  }
  let counter = 0;
  const deps = { auth:'auth', admin:'admin', workerOnly:'worker', today:()=> '2026-12-21',
    uid:()=>String(++counter), readData:()=>data, writeData:()=>{},
    getWorkerEmployee:(_,id)=>({ employee:{ id, name:'worker'+id, storeIds:id === 'multi' ? ['a','b'] : [id] } }) };
  registerOrders(app,deps);
  registerSupply(app,deps);
  function call(path,role,user,body,status=200) {
    const route = routes.get(path);
    assert.equal(route.role,role);
    let actual = 200, output;
    route.handle({user:{id:user},params:{id:'1'},body,query:{}},{
      status(value){actual=value;return this;},json(value){output=value;}
    });
    assert.equal(actual,status);
    return output;
  }
  const send = (user,storeId,status=201) => call('post/api/orders','worker',user,{
    storeId,worker:'fake',lines:[{id:'m'}]
  },status);
  const list = () => call('get/api/orders','admin','manager');
  const balances = () => call('get/api/supply/balances','admin','manager');
  send('a','b',403);
  send('a');
  send('a');
  send('b');
  const mine = call('get/api/orders/mine','worker','a');
  assert.equal(mine.orders.length,2);
  assert.equal(JSON.stringify(mine).includes('cents'),false);
  assert.equal(list().orders[0].worker,'workerb');
  assert.equal(list().summary[0].stores.length,2);
  assert.ok(!('qty' in list().orders[0].lines[0]));
  assert.equal(balances()[0].total,0);
  data.supplyItems[0].cents = 600;
  const deliver = (price,status,quantities=[1500]) => call('post/api/orders/:id/deliver','admin','manager',
    {quantities,prices:[price],storeId:'c'},status);
  deliver(600,400,[]);
  deliver(600,400,[0]);
  assert.equal(list().orders[0].lines[0].cents,null);
  deliver(null,400);
  deliver(0,400);
  data.supplyItems[0].cents = 500;
  deliver(600,200);
  deliver(600,409);
  assert.equal(data.deliveries.length,1);
  assert.deepEqual(balances().map(s=>s.total),[900,0,0]);
  assert.equal(list().orders.filter(o=>!o.delivered).length,2);
  assert.equal(list().summary[0].stores.length,2);
  data.supplyItems[0].cents = 800;
  assert.equal(list().orders.find(o=>o.delivered).lines[0].total,900);
  send('none',undefined,403);
  send('multi',undefined,409);
  data.attendance = [{employeeId:'multi',storeId:'b',checkInAt:'2026-12-21T07:00:00Z'}];
  send('multi');
  assert.equal(list().orders[0].storeId,'b');
  data.attendance[0].checkOutAt='2026-12-21T15:00:00Z';
  send('multi',undefined,409);
  const ids = list().orders.map(o=>o.id);
  const clear = ids => call('post/api/orders/summary/clear','admin','manager',{ids});
  send('a');
  const before = balances();
  assert.equal(clear(ids).cleared,3);
  assert.equal(clear(ids).cleared,0);
  assert.deepEqual(list().summary[0].stores,['a']);
  assert.equal(list().orders.length,5);
  assert.deepEqual(balances(),before);
  clear(list().orders.map(o=>o.id));
  assert.deepEqual(list().summary,[]);
  assert.equal(list().orders.filter(o=>!o.delivered).length,4);
  send('b');
  send('b');
  send('a');
  assert.deepEqual(list().summary[0].stores,['a','b']);
  data.supplyItems.push({id:'c',name:'كاسات',unit:'شدة',cents:150},
    {id:'f',name:'توت',unit:'كرتون',cents:1000,category:'مجمدات'});
  call('post/api/orders','worker','a',{lines:[{id:'f'},{id:'m',category:'مجمدات'},{id:'c'}]},201);
  const mixed=list();
  assert.deepEqual(mixed.orders[0].lines.map(l=>l.category),['الثلاجة','فواكه','بلاستيكات']);
  assert.equal(mixed.summary.find(l=>l.name==='كاسات').category,'بلاستيكات');
  const worker=call('get/api/orders/mine','worker','a');
  assert.deepEqual(worker.items.map(i=>i.category),['فواكه','بلاستيكات','الثلاجة']);
  assert.equal(JSON.stringify(worker).includes('cents'),false);
  const pending=mixed.orders[0];
  let status=200;
  routes.get('post/api/orders/:id/deliver').handle({
    params:{id:pending.id},user:{id:'manager'},
    body:{quantities:["1/6",250,1500],prices:[1000,800,150]}
  },{status(code){status=code;return this;},json(){}});
  assert.equal(status,200);
  assert.deepEqual(data.deliveries.at(-1).lines.map(l=>l.total),[167,200,225]);
});

test('January keeps pending orders and allows December history without changing orders',()=>{
  const data={orders:[
    {id:'p',employeeId:'w',date:'2026-12-31',lines:[]},
    {id:'d',employeeId:'w',date:'2026-12-29',delivered:'2026-12-30',lines:[]}
  ]};
  const handlers={};
  registerOrders({get(path,a,b,h){handlers[path]=h;},post(){}},{
    today:()=>'2027-01-01',readData:()=>data,getWorkerEmployee:()=>({employee:{id:'w'}})
  });
  for(const path of ['/api/orders','/api/orders/mine']) {
    function dates(month) {
      let result;
      handlers[path]({user:{id:'u'},query:{month}},{json(v){result=v;}});
      return result.orders.map(o=>o.date);
    }
    assert.deepEqual(dates(),['2026-12-31']);
    assert.deepEqual(dates('2026-12'),['2026-12-29','2026-12-31']);
  }
  assert.equal(data.orders.length,2);
});
