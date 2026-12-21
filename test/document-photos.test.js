import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';

test('document images are independent, private, and survive expiry-only edits',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'worker-docs-'));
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
    if (res.headers.get('content-type')==='image/jpeg') {
      assert.match(res.headers.get('cache-control'),/no-store/);
      return Buffer.from(await res.arrayBuffer()).toString('base64');
    }
    return res.json();
  }
  await call('/api/login',{username:'ff',password:'1234'});
  const [store]=await call('/api/stores');
  const create=username=>call('/api/employees',{name:username,username,password:'6789',salary:1000,shiftStart:'08:00',shiftEnd:'16:00',storeIds:[store.id],photo:'data:image/jpeg;base64,YQ=='},'POST',201);
  const owner=await create('workerA');
  await create('workerB');
  const path='/api/employees/'+owner.id+'/documents';
  const dates={iqama:'2027-01-12',healthCard:'2027-03-11'};
  const jpg='data:image/jpeg;base64,';
  const photos={iqama:jpg+'/9j/4AAQ',healthCard:jpg+'/9j/4AAR'};
  await call(path,{...dates,photos:{iqama:'invalid'}},'PUT',400);
  const [first,second]=await call(path,{...dates,photos},'PUT');
  assert.equal(await call(first.photoUrl),'/9j/4AAQ');
  const edited=await call(path,{...dates,iqama:'2028-01-12'},'PUT');
  assert.equal(edited[0].photoUrl,first.photoUrl);
  const replaced=await call(path,{...dates,photos:{iqama:photos.healthCard}},'PUT');
  assert.notEqual(replaced[0].photoUrl,first.photoUrl);
  const cleared=await call(path,{...dates,photos:{iqama:null}},'PUT');
  assert.equal(cleared[0].photoUrl,undefined);
  await call(first.photoUrl,undefined,'GET',404);
  assert.equal(cleared[1].photoUrl,second.photoUrl);
  await call('/api/logout',{});
  await call(second.photoUrl,undefined,'GET',401);
  await call('/api/login',{username:'workerA',password:'6789'});
  const {documents}=await call('/api/attendance/me');
  assert.equal(await call(documents[1].photoUrl),'/9j/4AAR');
  await call(path,{...dates,photos},'PUT',403);
  await call('/api/logout',{});
  await call('/api/login',{username:'workerB',password:'6789'});
  await call(second.photoUrl,undefined,'GET',403);
});
