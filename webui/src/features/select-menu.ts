// Keep the real select as the focusable control and form value. One shared popup
// also covers controls added by the jobs, endpoints and profile editors.
export function installSelectMenu(): void {
  const menu = document.createElement('div');
  menu.id = 'selectMenu';
  menu.hidden = true;
  menu.setAttribute('role','listbox');
  menu.setAttribute('translate','no');
  document.body.append(menu);
  let control: HTMLSelectElement | null = null;
  let options: HTMLOptionElement[] = [];
  let active = -1;
  let prefix = '';
  let lastKey = 0;
  const selectFor = (target: EventTarget | null): HTMLSelectElement | null =>
    target instanceof HTMLSelectElement && target.matches('.setting-input:enabled:not([multiple])') && target.size <= 1 ? target : null;

  function close(): void {
    if (!control) return;
    observer.disconnect();
    control.removeAttribute('aria-activedescendant');
    control.removeAttribute('aria-controls');
    control.setAttribute('aria-expanded','false');
    control = null;
    menu.hidden = true;
    menu.replaceChildren();
    options = [];
    active = -1;
    prefix = '';
  }
  function position(): void {
    if (!control) return;
    const box = control.getBoundingClientRect();
    // Client rectangles include CSS zoom, while fixed-position lengths do not.
    const root = document.documentElement;
    const scale = root.getBoundingClientRect().width / root.offsetWidth || 1;
    const vw = innerWidth / scale, vh = innerHeight / scale;
    const gap = 6, edge = 10;
    const below = vh - box.bottom / scale - gap - edge;
    const above = box.top / scale - gap - edge;
    const width = Math.min(vw - 2*edge, Math.max(168,box.width / scale));
    menu.style.width = width+'px';
    const up = below < Math.min(menu.scrollHeight + 2,300) && above > below;
    menu.dataset.side = up ? 'top' : 'bottom';
    menu.style.left = Math.max(edge,Math.min(vw-width-edge,box.left / scale))+'px';
    menu.style.maxHeight = Math.min(300,up ? above : below)+'px';
    menu.style.top = up ? 'auto' : box.bottom / scale + gap+'px';
    menu.style.bottom = up ? vh - box.top / scale + gap+'px' : 'auto';
  }
  function highlight(option: HTMLOptionElement, scroll = true): void {
    if (!control || option.matches(':disabled')) return;
    menu.querySelector('.is-focused')?.classList.remove('is-focused');
    active = options.indexOf(option);
    const row = menu.children[active] as HTMLElement;
    row.classList.add('is-focused');
    control.setAttribute('aria-activedescendant',row.id);
    if (scroll) row.scrollIntoView({block:'nearest'});
  }
  function render(): void {
    if (!control || !control.isConnected || !selectFor(control)) { close(); return; }
    options = Array.from(control.options).filter(o => !o.hidden && !o.closest('optgroup[hidden]'));
    if (!options.length) { close(); return; }
    const rows = options.map((option,idx) => {
      const row = document.createElement('div');
      row.id = 'selectChoice-'+idx;
      row.setAttribute('role','option');
      row.setAttribute('aria-selected',String(option.selected));
      if (option.matches(':disabled')) row.setAttribute('aria-disabled','true');
      row.textContent = option.label;
      return row;
    });
    menu.replaceChildren(...rows);
    menu.hidden = false;
    position();
    const initial = options.find(o => o.selected && !o.matches(':disabled')) ?? options.find(o => !o.matches(':disabled'));
    if (initial) highlight(initial);
    else close();
  }
  const observer = new MutationObserver(render);
  function open(select: HTMLSelectElement): void {
    close();
    select.focus({preventScroll:true});
    control = select;
    select.setAttribute('aria-expanded','true');
    select.setAttribute('aria-controls',menu.id);
    const label = select.labels?.[0];
    const name = select.getAttribute('aria-label') || label?.firstChild?.textContent?.trim() || select.selectedOptions[0]?.label;
    if (name) menu.setAttribute('aria-label',name);
    else menu.removeAttribute('aria-label');
    observer.observe(select,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['disabled','hidden','label','selected']});
    render();
  }
  function choose(index: number): void {
    const select = control, option = options[index];
    if (!select || !option || option.matches(':disabled')) return;
    close();
    if (!selectFor(select) || !select.contains(option)) return;
    if (option.selected) {
      // A navigation picker can re-run an action without changing a form value.
      select.dispatchEvent(new Event('proxyfleet:reselect'));
      return;
    }
    select.selectedIndex = option.index;
    select.dispatchEvent(new Event('input',{bubbles:true}));
    select.dispatchEvent(new Event('change',{bubbles:true}));
  }

  // Stop the platform picker while retaining native focus, validation and
  // external .value updates. Touch taps and label activation also produce click.
  document.addEventListener('mousedown',event => {
    if (event.button === 0 && (selectFor(event.target) || menu.contains(event.target as Node))) event.preventDefault();
  });
  document.addEventListener('click',event => {
    const select = selectFor(event.target);
    if (!select) return;
    event.preventDefault();
    if (select === control) close();
    else open(select);
  });
  document.addEventListener('pointerdown',event => {
    if (control && event.target !== control && !menu.contains(event.target as Node)) close();
  },true);
  menu.addEventListener('pointermove',event => {
    const row = (event.target as HTMLElement).closest('[role="option"]');
    if (event.pointerType === 'mouse' && row && !row.classList.contains('is-focused')) highlight(options[Array.from(menu.children).indexOf(row)],false);
  });
  menu.addEventListener('click',event => {
    const row = (event.target as HTMLElement).closest('[role="option"]');
    if (row) choose(Array.from(menu.children).indexOf(row));
  });
  document.addEventListener('keydown',event => {
    const select = selectFor(event.target);
    if (!select || event.isComposing || event.ctrlKey || event.metaKey) return;
    const key = event.key;
    if (key === 'Tab') { close(); return; }
    if (key === 'Escape' && control) { event.preventDefault(); close(); return; }
    if (['Enter',' ','F4'].includes(key) || (event.altKey && ['ArrowUp','ArrowDown'].includes(key))) {
      event.preventDefault();
      if (select !== control) open(select);
      else if (key === 'F4') close();
      else choose(active);
      return;
    }
    if (event.altKey) return;
    const move = ['Home','End','ArrowDown','ArrowUp','PageDown','PageUp'].includes(key);
    if (!move && key.length !== 1) return;
    event.preventDefault();
    if (control !== select) open(select);
    if (!control) return;
    const enabled = options.filter(o => !o.matches(':disabled'));
    const at = enabled.indexOf(options[active]);
    if (move) {
      const step = key === 'Home' ? -enabled.length : key === 'End' ? enabled.length :
        key === 'PageDown' ? 6 : key === 'PageUp' ? -6 : key === 'ArrowDown' ? 1 : -1;
      highlight(enabled[Math.max(0,Math.min(enabled.length-1,at+step))]);
    } else {
      const now = performance.now(), letter = key.toLocaleLowerCase();
      prefix = now - lastKey < 700 && prefix !== letter ? prefix + letter : letter;
      lastKey = now;
      const start = prefix.length === 1 ? at + 1 : at;
      const next = enabled.slice(start).concat(enabled.slice(0,start)).find(o => o.label.trim().toLocaleLowerCase().startsWith(prefix));
      if (next) highlight(next);
    }
  });
  document.addEventListener('focusout',event => { if (event.target === control) close(); });
  document.addEventListener('scroll',event => { if (control && event.target !== menu) close(); },true);
  window.addEventListener('resize',close);
  window.addEventListener('blur',close);
  for (const name of ['proxyfleet:navigation','proxyfleet:auth-required','proxyfleet:language']) document.addEventListener(name,close);
}
