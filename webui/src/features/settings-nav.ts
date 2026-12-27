import { scrollBehavior } from './reading';

export function installSettingsNavigation(main: HTMLElement): void {
  const tab = document.getElementById('settingsTab')!;
  const nav = document.getElementById('settingsSections')!;
  const links = document.getElementById('settingsSectionLinks')!;
  const picker = document.getElementById('settingsSectionPicker') as HTMLSelectElement;
  const previous = document.getElementById('previousSection') as HTMLButtonElement;
  const next = document.getElementById('nextSection') as HTMLButtonElement;
  // The endpoint, profile and job editors have mounted their headings by now.
  const headings = [...tab.querySelectorAll<HTMLElement>('.settings-content .panel-header .panel-title')];
  let current = -1;
  let frame = 0;
  let endTarget: number | undefined;

  const buttons = headings.map((heading, index) => {
    heading.id ||= 'settings-heading-' + index;
    heading.tabIndex = -1;
    if (heading.tagName !== 'H2') {
      heading.setAttribute('role', 'heading');
      heading.setAttribute('aria-level', '2');
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.setAttribute('aria-controls', heading.id);
    button.addEventListener('click', () => jump(index));
    links.append(button);
    const option = new Option('', heading.id);
    option.translate = false;
    picker.add(option);
    return button;
  });

  function syncLabels(): void {
    headings.forEach((heading, index) => {
      const text = heading.textContent!.trim();
      buttons[index].textContent = text;
      picker.options[index].text = text;
    });
    schedule();
  }

  function mark(index: number): void {
    if (picker.selectedIndex !== index) picker.selectedIndex = index;
    if (index === current) return;
    buttons[current]?.removeAttribute('aria-current');
    current = index;
    const active = buttons[index];
    active.setAttribute('aria-current', 'location');
    previous.disabled = index === 0;
    next.disabled = index === headings.length - 1;
    // Scroll only the index if large text makes it taller than the available space.
    if (nav.scrollHeight > nav.clientHeight && links.offsetHeight) {
      const top = active.offsetTop;
      if (top < nav.scrollTop) nav.scrollTop = top;
      else if (top + active.offsetHeight > nav.scrollTop + nav.clientHeight) {
        nav.scrollTop = top + active.offsetHeight - nav.clientHeight;
      }
    }
  }

  function measure(): void {
    frame = 0;
    if (nav.hidden || !tab.classList.contains('active')) return;
    const rect = main.getBoundingClientRect();
    const scale = main.currentCSSZoom || 1;
    const line = rect.top + (inset() + 12) * scale;
    const remaining = main.scrollHeight - main.clientHeight - main.scrollTop;
    if (remaining <= 2 && main.scrollTop > 0) {
      // Several short sections can share the last scroll position on a tall screen.
      mark(endTarget ?? headings.length - 1);
      return;
    }
    if (current === endTarget) endTarget = undefined;
    let index = 0;
    while (index + 1 < headings.length && headings[index + 1].getBoundingClientRect().top <= line) index++;
    mark(index);
  }

  function schedule(): void {
    if (!frame) frame = requestAnimationFrame(measure);
  }

  function inset(): number {
    return parseFloat(getComputedStyle(main).scrollPaddingTop) || 0;
  }

  function jump(index: number): void {
    const heading = headings[index];
    if (!heading) return;
    // Stay within the current form and route, including any unsaved draft.
    heading.focus({preventScroll:true});
    const rect = main.getBoundingClientRect();
    const scale = main.currentCSSZoom || 1;
    const top = index ? main.scrollTop + (heading.getBoundingClientRect().top - rect.top) / scale - inset() : 0;
    endTarget = top >= main.scrollHeight - main.clientHeight - 2 ? index : undefined;
    main.scrollTo({top, behavior:scrollBehavior()});
    schedule();
  }

  const jumpToSelection = (): void => jump(picker.selectedIndex);
  picker.addEventListener('change', jumpToSelection);
  picker.addEventListener('proxyfleet:reselect', jumpToSelection);
  previous.addEventListener('click', () => jump(current - 1));
  next.addEventListener('click', () => jump(current + 1));
  main.addEventListener('scroll', schedule, {passive:true});
  // An interrupted smooth jump must not reserve the bottom of the next scroll.
  // Back to top focuses main, while manual scrolling can leave the old heading focused.
  const clearDestination = (): void => { endTarget = undefined; };
  main.addEventListener('focus', clearDestination);
  for (const event of ['wheel', 'touchmove', 'pointerdown', 'keydown']) {
    main.addEventListener(event, () => {
      if (current !== endTarget) clearDestination();
    }, {passive:true});
  }
  const resize = new ResizeObserver(schedule);
  resize.observe(main);
  resize.observe(nav);
  for (const heading of headings) resize.observe(heading.closest('.panel')!);
  document.addEventListener('proxyfleet:navigation', () => { clearDestination(); schedule(); });
  document.addEventListener('proxyfleet:language', syncLabels);
  syncLabels();
}
