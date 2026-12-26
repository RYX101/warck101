import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('worker cash enters the safe only once after manager receipt',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'worker-cash-'));
  const port=String(30000+Math.floor(Math.random()*10000));
  const server=spawn(process.execPath,[fileURLToPath(new URL('../server.js',import.meta.url))],{
    cwd,env:{PORT:port,JWT_SECRET:'temporary-local-test'},stdio:['ignore','pipe','inherit']
  });
  t.after(async()=>{
    if (server.exitCode===null) {server.kill(); await once(server,'exit');}
    await rm(cwd,{recursive:true,force:true});
  });
  await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('test server stopped')})]);
  let cookie='';
  async function call(path,body,method=body?'POST':'GET',expected=200) {
    const res=await fetch('http://127.0.0.1:'+port+path,{method,headers:{cookie,'Content-Type':'application/json'},body:JSON.stringify(body)});
    assert.equal(res.status,expected,path);
    cookie=res.headers.get('set-cookie')?.split(';')[0]??cookie;
    if (!res.ok) return;
    return res.json();
  }
  await call('/api/login',{username:'ff',password:'1234'});
  const store=await call('/api/stores',{name:'اختبار',shiftType:'شفتين'},'POST',201);
  const create=username=>call('/api/employees',{name:username,username,password:'6789',salary:1000,shiftStart:'08:00',shiftEnd:'16:00',storeIds:[store.id],photo:'data:image/jpeg;base64,YQ=='},'POST',201);
  const owner=await create('workerA');
  const adminCookie=cookie;
  const access='/api/employees/'+owner.id+'/collection-access';
  const dashboard=()=>call('/api/dashboard');
  const before=(await dashboard()).safeCash;
  await call('/api/login',{username:'workerA',password:'6789'});
  const workerCookie=cookie;
  const draft={storeId:store.id,shift:'الشفت الأول',cash:105.25,network:85,expense:5,submissionId:'first',pendingHandover:false,collectorUsername:'ff'};
  assert.equal((await call('/api/attendance/me')).collectionAccess,null);
  await call('/api/collections',draft,'POST',403);
  await call(access,{enabled:true},'PUT',403);
  cookie=adminCookie;
  await call(access,{enabled:true},'PUT');
  cookie=workerCookie;
  assert.equal((await call('/api/attendance/me')).collectionAccess.store.id,store.id);
  await call('/api/collections',{...draft,storeId:'other'},'POST',403);
  const row=await call('/api/collections',draft,'POST',201);
  assert.equal(row.shift,'الشفت الثاني');
  assert.equal(row.pendingHandover,true);
  assert.equal(row.collectorUsername,'workerA');
  assert.equal((await call('/api/collections',draft)).id,row.id);
  const path='/api/collections/'+row.id;
  const receive=()=>call(path+'/receive',draft);
  await call(path+'/receive',draft,'POST',403);
  cookie=adminCookie;
  assert.equal((await call(path,{note:'check'},'PUT')).shift,'الشفت الثاني');
  assert.equal((await dashboard()).safeCash,before);
  await call(path+'/receive',{...draft,cash:99},'POST',409);
  await Promise.all([receive(),receive()]);
  assert.equal((await dashboard()).safeCash,before+105.25);
  assert.equal((await call('/api/safe/transactions')).filter(t=>t.collectionId===row.id).length,1);
  await call(access,{enabled:false},'PUT');
  cookie=workerCookie;
  await call('/api/collections',{...draft,submissionId:'second'},'POST',403);
  cookie=adminCookie;
  const direct=await call('/api/collections',{...draft,cash:20,shift:'الشفت الثاني'},'POST',201);
  assert.equal(direct.shift,'الشفت الأول');
  assert.equal(direct.pendingHandover,false);
  const daily=await call('/api/reports/daily?date='+row.date);
  assert.equal(daily.report.find(r=>r.store.id===store.id).firstShift.cash,20);
  assert.equal(daily.report.find(r=>r.store.id===store.id).secondShift.cash,105.25);
  const result=await dashboard();
  assert.equal(result.safeCash,before+125.25);
  assert.equal(result.stores.find(s=>s.id===store.id).entries.find(c=>c.id===row.id).inSafe,true);
});
