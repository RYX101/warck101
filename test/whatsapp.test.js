import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHmac} from 'node:crypto';
import {settings,sendNotice,attachment,updateStatus} from '../whatsapp.js';

const env={WHATSAPP_SECOND_RECIPIENT:'15555550456',WHATSAPP_PHONE_NUMBER_ID:'12345',WHATSAPP_DEFAULT_RECIPIENT:'15555550123',
  WHATSAPP_TEMPLATE:'collection_notice_ar',WHATSAPP_ACCESS_TOKEN:'fake',WHATSAPP_GRAPH_VERSION:'v23.0',
  WHATSAPP_APP_SECRET:'secret',WHATSAPP_VERIFY_TOKEN:'test',WHATSAPP_PDF_TEMPLATE:'pdf_test'};
const config=settings(env);
const sample={id:'c-test',createdAt:'2026-12-26T12:00:00Z',date:'2026-12-25',cash:40,network:10};

test('reject missing config, prevent unsafe retries and support media',async()=>{
  assert.equal(settings({}),null);
  assert.deepEqual(settings({...env,WHATSAPP_SECOND_RECIPIENT:'+'+env.WHATSAPP_DEFAULT_RECIPIENT}).recipients,{whatsapp:env.WHATSAPP_DEFAULT_RECIPIENT});
  const result=await sendNotice(sample,'test',config,null,async()=>{throw Error('timeout')});
  assert.equal(result.state,'unknown');
  assert.equal(result.reason,'connection');
  const file=attachment('data:application/pdf;base64,JVBERi0=',config);
  let count=0;
  const sent=await sendNotice(sample,'test',config,file,async(url,opts)=>{
    count++;
    if(url.endsWith('/media'))return Response.json({id:'test-pdf'});
    const body=JSON.parse(opts.body);
    assert.equal(body.template.components[0].parameters[0].document.id,'test-pdf');
    return Response.json({messages:[{id:'ok'}]});
  });
  assert.equal(sent.state,'accepted');
  assert.equal(count,2);
  assert.ok(updateStatus(sent,{id:'ok',status:'delivered'}));
  assert.equal(updateStatus(sent,{id:'ok',status:'sent'}),false);
});

test('worker and admin submit once, safe receipt does not resend, signed webhook and retry',async t=>{
  const cwd=await mkdtemp(join(tmpdir(),'wa-test-'));
  const port=String(40000+Math.floor(Math.random()*8000));
  await writeFile(join(cwd,'mock.mjs'),`
    import {appendFileSync} from 'node:fs';
    let n=0;
    globalThis.fetch=async(url,opts)=>{
      appendFileSync('calls',opts.body+'\\n');
      if ([2,4].includes(++n)) return Response.json({error:{code:100}},{status:400});
      if (n===7) throw new Error('connection');
      return Response.json({messages:[{id:'id'+n}]});
    };
  `);
  const server=spawn(process.execPath,['--import',join(cwd,'mock.mjs'),fileURLToPath(new URL('../server.js',import.meta.url))],{
    cwd,env:{...env,PORT:port,JWT_SECRET:'temporary-local-test'},stdio:['ignore','pipe','inherit']
  });
  t.after(async()=>{
    if (server.exitCode===null) {server.kill();await once(server,'exit');}
    await rm(cwd,{recursive:true,force:true});
  });
  await Promise.race([once(server.stdout,'data'),once(server,'exit').then(()=>{throw Error('server stopped')})]);
  let cookie='';
  async function call(path,body,status=200,method=body?'POST':'GET',headers={}) {
    const res=await fetch('http://127.0.0.1:'+port+'/api/'+path,{method,headers:{cookie,'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
    assert.equal(res.status,status,path);
    cookie=res.headers.get('set-cookie')?.split(';')[0]??cookie;
    return res.json().catch(()=>null);
  }
  await call('login',{username:'ff',password:'1234'});
  const admin=cookie;
  const [store]=await call('stores');
  const worker=await call('employees',{name:'test',username:'workerA',password:'6789',salary:1000,shiftStart:'08:00',shiftEnd:'16:00',storeIds:[store.id],photo:'data:image/jpeg;base64,YQ=='},201);
  await call('employees/'+worker.id+'/collection-access',{enabled:true},200,'PUT');
  await call('login',{username:'workerA',password:'6789'});
  const draft={submissionId:'test',customerName:'عميل',cash:45,network:5,storeId:store.id};
  const row=await call('collections',draft,201);
  const path='collections/'+row.id;
  assert.equal((await call('collections',draft)).id,row.id);
  await call(path+'/whatsapp',{attempts:1},403);
  cookie=admin;
  await call(path+'/receive',draft);
  const event={entry:[{changes:[{value:{metadata:{phone_number_id:'12345'},statuses:[{id:'id1',status:'delivered'}]}}]}]};
  await call('whatsapp/webhook',event,403);
  const signature='sha256='+createHmac('sha256','secret').update(JSON.stringify(event)).digest('hex');
  await call('whatsapp/webhook',event,200,'POST',{'x-hub-signature-256':signature});
  assert.equal((await call(path)).whatsapp.state,'delivered');
  await call(path+'/whatsapp',{attempts:1},409);
  const retry={target:'whatsappSecond',attempts:1};
  assert.equal((await call(path)).whatsappSecond.state,'failed');
  await call(path+'/whatsapp',retry);
  await call(path+'/whatsapp',retry,409);
  assert.equal((await call(path)).whatsappSecond.attempts,2);
  assert.equal((await call(path)).whatsapp.state,'delivered');
  event.entry[0].changes[0].value.statuses[0].id='id3';
  const secondSignature='sha256='+createHmac('sha256','secret').update(JSON.stringify(event)).digest('hex');
  await call('whatsapp/webhook',event,200,'POST',{'x-hub-signature-256':secondSignature});
  assert.equal((await call(path)).whatsappSecond.state,'delivered');
  const direct=await call('collections',draft,201);
  const next='collections/'+direct.id;
  assert.equal((await call(next)).whatsapp.state,'failed');
  await call(next+'/whatsapp',{attempts:1});
  await call(next+'/whatsapp',{attempts:1},409);
  assert.equal((await call(next)).whatsapp.attempts,2);
  const calls=(await readFile(join(cwd,'calls'),'utf8')).trim().split('\n').map(JSON.parse);
  const a=env.WHATSAPP_DEFAULT_RECIPIENT,b=env.WHATSAPP_SECOND_RECIPIENT;
  assert.deepEqual(calls.map(c=>c.to),[a,b,b,a,b,a]);
  assert.deepEqual(calls[0].template,calls[1].template);
  assert.equal(calls[0].to,env.WHATSAPP_DEFAULT_RECIPIENT);
  const values=calls[0].template.components[0].parameters.map(p=>p.text);
  assert.match(values[0],/workerA/);
  assert.deepEqual(values.slice(1,4),[store.name,'عميل','50.00']);
  assert.ok(values[10].endsWith('?collection='+row.id));

  const lost=await call('collections',{...draft,submissionId:'lost'},201);
  const lostPath='collections/'+lost.id;
  assert.equal((await call(lostPath)).whatsapp.state,'unknown');
  await call(lostPath+'/whatsapp',{attempts:1},409);
  const manual={attempts:1,confirmDuplicateRisk:true};
  await call(lostPath+'/whatsapp',manual);
  await call(lostPath+'/whatsapp',manual,409);
  await call(lostPath+'/whatsapp',{...manual,attempts:2},409);
  assert.equal((await call(lostPath)).whatsappSecond.attempts,1);
});

test('WhatsApp setup reports only field names and accepts harmless whitespace',()=>{
  const issues=[];
  assert.equal(settings({...env,WHATSAPP_ACCESS_TOKEN:' ',WHATSAPP_PHONE_NUMBER_ID:'bad'},issues),null);
  assert.deepEqual(issues,[{key:'WHATSAPP_ACCESS_TOKEN',missing:true},{key:'WHATSAPP_PHONE_NUMBER_ID',missing:false}]);
  assert.equal(settings({...env,WHATSAPP_SITE_URL:' https://example.com/ ',WHATSAPP_TEMPLATE:' collection_notice_ar '}).origin,'https://example.com');
});
