import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

test('rapid clicks, Enter and slow requests share a lock without overriding validation', async () => {
  const handlers = {}, timers = [];
  const guard = runInNewContext(readFileSync(new URL('../public/button-guard.js',import.meta.url),'utf8')+'\nbuttonGuard', {
    document:{addEventListener(type,fn){handlers[type]=fn}},
    setTimeout(fn){timers.push(fn)}
  });
  const button = {type:'submit', setAttribute(){this.busy=true},removeAttribute(){this.busy=false}};
  const form = button.form = {elements:[button]};
  function fire(type) {
    const event = {type,target:type==='submit'?form:{closest:()=>button},submitter:button,
      preventDefault(){this.cancelled=true},stopImmediatePropagation(){this.stopped=true}};
    handlers[type](event);
    return event;
  }
  assert.ok(!fire('click').cancelled);
  assert.ok(!button.busy);
  const first = fire('submit');
  const pending = Promise.withResolvers();
  guard.wrap(()=>pending.promise)(first);
  const finish = timers.shift()();
  await Promise.resolve();
  assert.ok(button.busy);
  assert.ok(fire('click').cancelled);
  assert.ok(fire('submit').stopped);
  button.disabled=true;
  pending.reject(Error('offline'));
  await finish;
  assert.ok(!button.busy);
  assert.ok(button.disabled);
  button.disabled=false;
  button.type='button';
  assert.ok(!fire('click').cancelled);
  assert.ok(fire('click').stopped);
  await timers.shift()();
  assert.ok(!fire('click').cancelled);
});
