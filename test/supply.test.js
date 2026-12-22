import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSupply } from '../supply.js';

function setup() {
  let date = '2026-12-01';
  const data = { stores: ['a','b'].map(id => ({ id, name:id, active:true })) };
  const routes = {};
  const app = {};
  for (const method of ['get','post','put']) {
    app[method] = (path, auth, admin, handler) => {
      assert.equal(auth, 'auth');
      assert.equal(admin, 'admin');
      routes[method + path] = handler;
    };
  }
  registerSupply(app, { auth:'auth', admin:'admin', readData:()=>data, writeData:()=>{},
    today:()=>date, uid:()=>String(data.supplyItems.length) });
  function request(method, path, body, expected=200) {
    let status = 200, response;
    routes[method + '/api/supply' + path](
      { body, params:{id:'0'}, user:{id:'admin'}, query:{month:'2026-12'} },
      { status(value){ status=value; return this; }, json(value){ assert.equal(status,expected); response=value; } });
    assert.ok(response);
    return response;
  }
  return {request, changeMonth: value => {date=value;}};
}
test('monthly deliveries preserve prices, units and store separation', () => {
  const {request,changeMonth} = setup();
  const carton = { name:'برتقال', unit:'كرتون', cents:1050 };
  request('post','/items',carton,201);
  request('post','/items',carton,409);
  request('post','/items',{...carton,unit:'كيلو',cents:300},201);
  const line = { id:'0', qty:2000, cents:1050 };
  const send = (lines, status=201) => request('post','',{storeId:'a',lines},status);
  send([line,line],400);
  send([{...line,qty:500}],400);
  send([line,{id:'1',qty:1250,cents:300}]);
  request('put','/items/:id',{cents:2000});
  send([line],409);
  send([{...line,cents:2000}]);
  changeMonth('2027-01-01');
  send([{...line,cents:2000}]);
  const [a,b] = request('get','/balances');
  assert.equal(a.rows.length,2);
  assert.equal(a.rows[0].qty,4000);
  assert.equal(a.rows[0].total,6100);
  assert.equal(a.total,6475);
  assert.equal(b.total,0);
});

test('pack display sums across deliveries and keeps the remainder and actual cost',()=>{
  const {request}=setup();
  const pack={unit:'كرتون',size:20};
  const cups={name:'كاسات',unit:'شدة',cents:150,pack};
  for (const invalid of [{...pack,size:0},{...pack,size:1.5},{...pack,unit:'شدة'}])
    request('post','/items',{...cups,pack:invalid},400);
  request('post','/items',cups,201);
  const send=(qty,cents=150)=>request('post','',{storeId:'a',lines:[{id:'0',qty:qty*1000,cents}]},201);
  const row=()=>request('get','/balances')[0].rows[0];
  send(12);
  assert.equal(row().displayQuantity,undefined);
  send(8);
  assert.equal(row().displayQuantity,'1 كرتون');
  request('put','/items/:id',{cents:200});
  send(23,200);
  assert.equal(row().displayQuantity,'2 كرتون و3 شدة');
  assert.equal(row().total,7600);
  request('put','/items/:id',{cents:200,pack:null});
  assert.equal(row().displayQuantity,undefined);
  assert.equal(row().qty,43000);
  request('put','/items/:id',{cents:200,pack});
  assert.equal(row().displayQuantity,'2 كرتون و3 شدة');
});

test('edited items display capacity, protect existing deliveries and reject duplicates',()=>{
  const {request}=setup();
  const pack={unit:'كرتون',size:20};
  request('post','/items',{name:'كاسات',unit:'شدة',pack,cents:200},201);
  request('post','/items',{name:'أغطية',unit:'شدة',cents:400},201);
  const rows=()=>request('get','/balances')[0].rows;
  const send=(unit,qty,cents,status=201)=>request('post','',{storeId:'a',lines:[{id:'0',unit,qty,cents}]},status);
  send('شدة',25000,200);
  assert.equal(rows()[0].packInfo,'كل كرتون = 20 شدة');
  request('put','/items/:id',{name:' أغطية ',cents:300},409);
  request('put','/items/:id',{name:'  ',cents:300},400);
  request('put','/items/:id',{name:'كاسات كبيرة',unit:'حبة',pack:{unit:'شدة',size:10},cents:100});
  send('شدة',1000,100,409);
  send('حبة',12000,100);
  const [prior,current]=rows();
  assert.equal(prior.name,'كاسات كبيرة');
  assert.equal(prior.displayQuantity,'1 كرتون و5 شدة');
  assert.equal(prior.packInfo,'كل كرتون = 20 شدة');
  assert.equal(prior.total,5000);
  assert.equal(current.packInfo,'كل شدة = 10 حبة');
  assert.equal(current.displayQuantity,'1 شدة و2 حبة');
});

test('roll, half-carton and packet units can be created, edited and delivered',()=>{
  for (const unit of ['رول','نص كرتون','بكت']) {
    const {request}=setup();
    const item=request('post','/items',{name:'صنف',unit,cents:250},201);
    assert.equal(item.unit,unit);
    request('put','/items/:id',{unit,cents:300});
    request('post','',{storeId:'a',lines:[{id:item.id,unit,qty:2000,cents:300}]},201);
    const row=request('get','/balances')[0].rows[0];
    assert.equal(row.unit,unit);
    assert.equal(row.qty,2000);
    assert.equal(row.total,600);
  }
});

test('a manager can assign or change an item category without changing its identity',()=>{
  const {request}=setup();
  const item={name:'توت',unit:'كيلو',cents:700,category:'فواكه'};
  request('post','/items',{...item,category:'آخر'},400);
  const created=request('post','/items',item,201);
  const updated=request('put','/items/:id',{...item,category:'مجمدات'});
  assert.equal(created.id,updated.id);
  assert.equal(request('get','/items')[0].category,'مجمدات');
  request('put','/items/:id',{...item,category:'آخر'},400);
});
