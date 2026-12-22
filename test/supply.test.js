import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSupply } from '../supply.js';

function setup(ids = ['a','b']) {
  let date = '2026-12-01';
  const data = { stores: ids.map(id => ({ id, name:id, active:true })) };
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
  const carton = { name:'توت مجمد', category:'الثلاجة', unit:'كرتون', cents:1050 };
  request('post','/items',carton,201);
  request('post','/items',carton,409);
  request('post','/items',{...carton,unit:'كيلو',cents:300},201);
  const line = { id:'0', qty:2000, cents:1050 };
  const send = (lines, status=201) => request('post','',{storeId:'a',lines},status);
  send([line,line],400);
  send([{...line,qty:0}],400);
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

test('additional supply units can be created, edited and delivered',()=>{
  for (const unit of ['رول','نص كرتون','بكت','كيس','سلة','طرفة']) {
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
  const updated=request('put','/items/:id',{...item,category:'الثلاجة'});
  assert.equal(created.id,updated.id);
  assert.equal(request('get','/items')[0].category,'الثلاجة');
  request('put','/items/:id',{...item,category:'آخر'},400);
});

test('fruit prices belong to deliveries, while other categories retain catalog prices',()=>{
  const {request}=setup();
  const fruit={name:'مانجو',category:'فواكه',unit:'كيلو'};
  assert.equal(request('post','/items',fruit,201).cents,null);
  assert.equal(request('put','/items/:id',{...fruit,cents:200}).cents,null);
  const send=(id,cents,status=201)=>request('post','',{storeId:'a',lines:[{id,qty:1500,cents}]},status);
  for(const invalid of [null,undefined,0,-1,1.5,100000000]) send('0',invalid,400);
  send('0',500);
  send('0',750);
  assert.equal(request('get','/balances')[0].total,1875);
  assert.equal(request('get','/items')[0].cents,null);
  for(const category of ['الثلاجة','بلاستيكات']) {
    const item={category,unit:'كيلو',name:category};
    request('post','/items',item,400);
    const fixed=request('post','/items',{...item,cents:400},201);
    send(fixed.id,450,409);
    send(fixed.id,400);
  }
});

test('fruit sold by the bag uses the unit price supplied each time',()=>{
  const {request}=setup();
  const fruit=request('post','/items',{name:'تفاح',unit:'كيس',category:'فواكه'},201);
  for(const cents of [1000,1500]){
    const entry=request('post','',{storeId:'a',lines:[{id:fruit.id,qty:2000,cents}]},201);
    assert.equal(entry.lines[0].cents,cents);
  }
  const [row]=request('get','/balances')[0].rows;
  assert.equal(row.unit,'كيس');
  assert.equal(row.qty,4000);
  assert.equal(row.total,5000);
});

test('half units add up at each delivery price and aggregate into packs',()=>{
  const {request}=setup();
  const item=request('post','/items',{name:'تفاح',unit:'سلة',category:'فواكه',pack:{unit:'كرتون',size:2}},201);
  const send=(qty,cents)=>request('post','',{storeId:'a',lines:[{id:item.id,qty,cents}]},201);
  send(500,2000);
  const row=()=>request('get','/balances')[0].rows[0];
  assert.equal(row().qty,500);
  assert.equal(row().total,1000);
  send(1500,1000);
  assert.equal(row().displayQuantity,'1 كرتون');
  assert.equal(row().total,2500);
});

test('six equal shares across stores conserve one bag and its price',()=>{
  const ids=['a','b','c','d','e','f'];
  const {request}=setup(ids);
  const {id}=request('post','/items',{name:'تفاح',category:'فواكه',unit:'كيس'},201);
  const send=(storeId,qty,status=201)=>request('post','',{storeId,lines:[{id,qty,cents:1000}]},status);
  for(const invalid of ['1/0','0/6','-1/6','1/2/3','1/1001','1.5/3']) send('a',invalid,400);
  ids.forEach((store,i)=>send(store,i%2?'١/٦':'1/6'));
  const stores=request('get','/balances');
  assert.ok(stores.every(s=>s.rows[0].displayQuantity==='1/6 كيس'));
  assert.equal(stores.reduce((n,s)=>n+s.total,0),1000);
  for(let i=0;i<5;i++) send('a','1/6');
  const row=request('get','/balances')[0].rows[0];
  assert.equal(row.qty,1000);
  assert.equal(row.displayQuantity,'1 كيس');
});

test('mixed shares and decimal quantities combine into whole cartons',()=>{
  const {request}=setup();
  const {id}=request('post','/items',{name:'كاسات',unit:'شدة',cents:300,pack:{unit:'كرتون',size:2}},201);
  for(const qty of [1500,'1/3','1/6']) request('post','',{storeId:'a',lines:[{id,qty,cents:300}]},201);
  assert.equal(request('get','/balances')[0].rows[0].displayQuantity,'1 كرتون');
});

test('six separate orange deliveries of one sixth become one carton in the same store row',()=>{
  const {request}=setup();
  const {id}=request('post','/items',{name:'برتقال',category:'فواكه',unit:'كرتون'},201);
  for(const quantity of ['1/6','1/3','1/2','2/3','5/6','1']){
    request('post','',{storeId:'a',lines:[{id,qty:'1/6',cents:1000}]},201);
    const [store,other]=request('get','/balances');
    assert.equal(store.rows.length,1);
    assert.equal(store.rows[0].displayQuantity,quantity+' كرتون');
    assert.equal(other.rows.length,0);
  }
  assert.equal(request('get','/balances')[0].total,1000);
});
