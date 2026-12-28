import {createHmac, timingSafeEqual} from 'node:crypto';
import express from 'express';

export function settings(env = process.env, issues = []) {
  const phone = env.WHATSAPP_PHONE_NUMBER_ID?.trim();
  const to = (env.WHATSAPP_DEFAULT_RECIPIENT || '').trim().replace(/^\+/, '');
  const second = (env.WHATSAPP_SECOND_RECIPIENT || '').trim().replace(/^\+/, '');
  const recipients = {whatsapp:to};
  if (second !== to && /^[1-9]\d{6,14}$/.test(second)) recipients.whatsappSecond = second;
  const token = env.WHATSAPP_ACCESS_TOKEN?.trim();
  const version = env.WHATSAPP_GRAPH_VERSION?.trim();
  const template = env.WHATSAPP_TEMPLATE?.trim();
  const origin = env.WHATSAPP_SITE_URL?.trim().replace(/\/$/, '') || 'https://wark-collections.onrender.com';
  function check(key,value,pattern) {
    if (!value || !pattern.test(value)) issues.push({key,missing:!value});
  }
  check('WHATSAPP_ACCESS_TOKEN', token, /^\S+$/);
  check('WHATSAPP_PHONE_NUMBER_ID', phone, /^\d+$/);
  check('WHATSAPP_DEFAULT_RECIPIENT', to, /^[1-9]\d{6,14}$/);
  check('WHATSAPP_GRAPH_VERSION', version, /^v\d+\.\d+$/);
  check('WHATSAPP_TEMPLATE', template, /^[a-z0-9_]+$/);
  check('WHATSAPP_SITE_URL', origin, /^https:\/\/[a-z0-9.-]+$/i);
  if (issues.length) return null;
  return {phone,to,recipients,token,template,origin,language:env.WHATSAPP_LANGUAGE || 'ar',
    endpoint:'https://graph.facebook.com/'+version+'/'+phone,
    image:env.WHATSAPP_IMAGE_TEMPLATE,document:env.WHATSAPP_PDF_TEMPLATE};
}

export function attachment(value, config) {
  if (!value) return null;
  const match = typeof value === 'string' && value.match(/^data:(image\/jpeg|image\/png|application\/pdf);base64,([A-Za-z0-9+/]+=*)$/);
  if (!match) throw Error('مرفق غير صالح');
  const type = match[1] === 'application/pdf' ? 'document' : 'image';
  const bytes = Buffer.from(match[2],'base64');
  const signature = {'application/pdf':'255044462d','image/png':'89504e470d0a1a0a','image/jpeg':'ffd8ff'}[match[1]];
  if (!config?.[type] || bytes.length > 4*1024*1024 || !bytes.subarray(0,8).toString('hex').startsWith(signature))
    throw Error('تحقق من نوع المرفق وحجمه، الحد الأعلى ٤ ميجابايت');
  return {type, bytes, mime:match[1]};
}

const clean = v => String(v || 'غير محدد').replace(/\s+/g,' ').trim().slice(0,100) || 'غير محدد';
const amount = v => Number(v || 0).toFixed(2);
export function message(row, store, config, media) {
  const time = new Intl.DateTimeFormat('ar-SA-u-ca-gregory-nu-latn',{
    timeZone:'Asia/Riyadh', dateStyle:'medium',timeStyle:'short'
  }).format(new Date(row.createdAt));
  const values = [
    clean(row.collectorName)+' ('+clean(row.collectorUsername)+')', clean(store), clean(row.customerName),
    amount(Number(row.cash)+Number(row.network)), 'كاش '+amount(row.cash)+'، شبكة '+amount(row.network),
    amount(row.expense), clean(row.shift === 'الشفت الأول' ? 'الشفت الصباحي' : row.shift === 'الشفت الثاني' ? 'الشفت المسائي' : row.shift), row.date, row.id, time,
    config.origin+'/?collection='+encodeURIComponent(row.id)
  ];
  const components = [{type:'body',parameters:values.map(text=>({type:'text',text}))}];
  if (media) components.unshift({type:'header',parameters:[{type:media.type,[media.type]:{id:media.id}}]});
  return {messaging_product:'whatsapp',to:config.to,type:'template',
    template:{name:media ? config[media.type] : config.template,language:{code:config.language},components}};
}

// Never retry automatically when a response is lost.
export async function sendNotice(row, store, config, file, request = fetch) {
  const headers = {Authorization:'Bearer '+config.token};
  const post = (path,body,extra={}) => request(config.endpoint+path,{
    method:'POST',headers:{...headers,...extra},body,signal:AbortSignal.timeout(15000),redirect:'error'
  });
  let media;
  if (file) {
    try {
      const form = new FormData();
      form.append('messaging_product','whatsapp');
      form.append('type',file.mime);
      form.append('file',new Blob([file.bytes],{type:file.mime}),'receipt.'+file.mime.split('/')[1]);
      const response = await post('/media',form);
      const result = await response.json();
      if (!response.ok || !result.id) return {state:'upload_failed'};
      media = {type:file.type,id:result.id};
    } catch { return {state:'upload_failed'}; }
  }
  let response;
  try {
    response = await post('/messages',JSON.stringify(message(row,store,config,media)),{'Content-Type':'application/json'});
    const result = await response.json();
    if (response.ok && result.messages?.[0]?.id) return {state:'accepted',id:result.messages[0].id};
    if (response.status >= 400 && response.status < 500 && response.status !== 408 && result.error)
      return {state:'failed',code:Number(result.error.code)||undefined};
    return {state:'unknown',reason:'response',httpStatus:response.status,code:Number(result?.error?.code)||undefined};
  } catch (error) {
    const reason = error.name === 'TimeoutError' ? 'timeout' : response ? 'response' : 'connection';
    return {state:'unknown',reason,httpStatus:response?.status};
  }
}

export function updateStatus(notice, status) {
  const order = {accepted:1,sent:2,failed:3,delivered:4,read:5};
  if (!notice?.id || notice.id !== status.id || !(order[status.status] > order[notice.state])) return false;
  notice.state = status.status;
  notice.updatedAt = new Date().toISOString();
  if (status.status === 'failed') notice.code = Number(status.errors?.[0]?.code)||undefined;
  return true;
}

export function webhook(app,read,save,env=process.env) {
  const path = '/api/whatsapp/webhook';
  app.get(path,(req,res)=>{
    if (!env.WHATSAPP_VERIFY_TOKEN || req.query['hub.mode'] !== 'subscribe' ||
      req.query['hub.verify_token'] !== env.WHATSAPP_VERIFY_TOKEN) return res.sendStatus(403);
    res.type('text/plain').send(String(req.query['hub.challenge'] || ''));
  });
  app.post(path,express.raw({type:'application/json',limit:'1mb'}),async(req,res)=>{
    if (!env.WHATSAPP_APP_SECRET || !Buffer.isBuffer(req.body)) return res.sendStatus(403);
    const expected = Buffer.from('sha256='+createHmac('sha256',env.WHATSAPP_APP_SECRET).update(req.body).digest('hex'));
    const actual = Buffer.from(req.get('x-hub-signature-256')||'');
    if (actual.length!==expected.length || !timingSafeEqual(actual,expected)) return res.sendStatus(403);
    try {
      const changes = JSON.parse(req.body).entry?.flatMap(e=>e.changes || []) || [];
      const statuses = changes.filter(c=>c.value?.metadata?.phone_number_id===env.WHATSAPP_PHONE_NUMBER_ID)
        .flatMap(c=>c.value.statuses || []);
      if (statuses.length) {
        const data=read();
        let changed=false;
        for(const status of statuses) {
          if (!status.id) continue;
          const row=data.collections.find(c=>c.whatsapp?.id===status.id || c.whatsappSecond?.id===status.id);
          if (row && (updateStatus(row.whatsapp,status) || updateStatus(row.whatsappSecond,status))) changed=true;
        }
        if (changed && !(await save(data))) return res.sendStatus(503);
      }
      res.sendStatus(200);
    } catch {res.sendStatus(500);}
  });
}
