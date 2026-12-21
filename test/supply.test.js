import test from 'node:test';
import assert from 'node:assert/strict';
import { registerSupply } from '../supply.js';

test('monthly deliveries preserve prices, units and store separation', () => {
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
  date='2027-01-01';
  send([{...line,cents:2000}]);
  const [a,b] = request('get','/balances');
  assert.equal(a.rows.length,2);
  assert.equal(a.rows[0].qty,4000);
  assert.equal(a.rows[0].total,6100);
  assert.equal(a.total,6475);
  assert.equal(b.total,0);
});
