// The server may refresh a list or the stage while a keyboard user is on a control.
export function rememberControl(container) {
  const el = document.activeElement;
  if (!container?.contains(el) || el === container) return null;
  let selector = el.localName;
  if (el.id) selector += '#' + CSS.escape(el.id);
  else {
    for (const attr of el.attributes) {
      if (/^(name|data-(action|tab|song|id|direction|user|preset|guide-public|guide-personal))$/.test(attr.name))
        selector += '[' + attr.name + '="' + CSS.escape(attr.value) + '"]';
    }
    if (el.type === 'radio') selector += '[value="' + CSS.escape(el.value) + '"]';
  }
  return {el, selector, index:[...container.querySelectorAll(selector)].indexOf(el)};
}

export function focusControl(container, saved) {
  if (!saved || saved.el === document.activeElement) return;
  const el = saved.el.isConnected ? saved.el : container.querySelectorAll(saved.selector)[saved.index]
    ?? (['play','pause'].includes(saved.el.dataset.action) && container.querySelector('.playback .primary'));
  if (el && el.getClientRects().length) el.focus({preventScroll:true});
}

function tabs(container) {
  for (const tab of container.querySelectorAll('[role=tab]')) tab.tabIndex = tab.getAttribute('aria-selected') === 'true' ? 0 : -1;
}

export function bindNavigation(root) {
  let returnTo, previousTab;
  const background = inert => {
    for (const el of root.querySelectorAll(':scope > header, :scope > main, :scope > footer')) el.inert = inert;
  };
  document.addEventListener('keydown', event => {
    if (event.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    const guide = document.querySelector('.first-use-guide');
    const panel = document.getElementById('layer');
    if (event.key === 'Escape' && (guide || panel)) {
      event.preventDefault();
      (guide?.querySelector('[data-tour=skip]') || panel?.querySelector('.layer-head [data-action=close]'))?.click();
      return;
    }
    if (event.target.id === 'nickname' && event.key === 'Enter') {
      // With no invite code yet, Enter moves on to it; otherwise the form submits.
      const code = event.target.form?.elements.namedItem('code');
      if (code && !code.value.trim() && event.target.reportValidity()) {
        event.preventDefault();
        code.focus();
        return;
      }
    }
    if (event.target.matches('[role=tab]') && ['ArrowRight','ArrowLeft','Home','End'].includes(event.key)) {
      event.preventDefault();
      const group = [...event.target.closest('[role=tablist]').querySelectorAll('[role=tab]')];
      const i = group.indexOf(event.target);
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? group.length-1 :
        (i + (event.key === 'ArrowRight' ? 1 : -1) + group.length) % group.length;
      group[next].focus();
      group[next].click();
      return;
    }
    if (event.key !== 'Tab' || !panel || guide || event.target.matches('audio,video')) return;
    const items = [...panel.querySelectorAll('input, select, textarea, button, summary, a[href], audio[controls], video[controls], [tabindex]')]
      .filter(el=>el.tabIndex >= 0 && !el.matches(':disabled') && el.getClientRects().length);
    if (!items.length) return;
    if (event.shiftKey && event.target === items[0]) {event.preventDefault(); items.at(-1).focus();}
    else if (!event.shiftKey && event.target === items.at(-1)) {event.preventDefault(); items[0].focus();}
  });
  root.addEventListener('click', event => {
    // Let the whole track row pick its song, except for embedded actions.
    if (event.target.closest('button,label,input,a,select')) return;
    event.target.closest('.song-item')?.querySelector('button.song-main')?.click();
  });
  return {
    home() {tabs(root);},
    beforeOpen() {
      if (!root.querySelector('#layer')) returnTo = rememberControl(root);
      previousTab = document.activeElement.matches('#layer [role=tab]');
    },
    open(panel) {
      background(true);
      tabs(panel);
      const tab = previousTab && panel.querySelector('[role=tab][aria-selected=true]');
      (tab || panel.querySelector('.layer-title button')).focus({preventScroll:true});
    },
    close() {
      background(false);
      focusControl(root,returnTo);
      returnTo = null;
    }
  };
}
