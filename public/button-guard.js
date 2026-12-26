// Capture before inline, delegated and dynamically created handlers. Keep native
// disabled states owned by the individual forms (validation, permissions, etc.).
const buttonGuard = (() => {
  const locks = new WeakMap();
  const events = new WeakMap();

  function capture(event) {
    const submit = event.type === 'submit';
    const button = submit ? event.submitter : event.target.closest?.('button,input[type=submit],input[type=button]');
    if (!submit && !button) return;
    const form = submit ? event.target : button.type === 'submit' && button.form;
    const key = form || button;
    if (locks.has(key)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return;
    }
    // Let native validation run first. A valid click triggers submit, as does Enter.
    if (form && !submit) return;
    const controls = form ? Array.from(form.elements).filter(el => el.type === 'submit') : [button];
    const tasks = [];
    locks.set(key, tasks);
    events.set(event, tasks);
    for (const control of controls) control.setAttribute('aria-disabled','true');
    setTimeout(async () => {
      await Promise.allSettled(tasks);
      locks.delete(key);
      for (const control of controls) control.removeAttribute('aria-disabled');
    }, 650);
  }

  document.addEventListener('click', capture, true);
  document.addEventListener('submit', capture, true);

  function wait(event, task) {
    if (task?.then) events.get(event)?.push(task);
    return task;
  }

  function wrap(handler) {
    return function(event) {
      return wait(event, handler.call(this, event));
    };
  }
  return {wait, wrap};
})();
