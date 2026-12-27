import { tr } from '../i18n';
import { scrollBehavior } from './reading';

interface Command {
  label: string;
  icon: string;
  keywords: string;
  run: () => void;
  current?: boolean;
}

export function installCommands(closeDrawer: () => void, toTop: () => void): void {
  const dialog = document.querySelector<HTMLDialogElement>('#commandPalette')!;
  const input = document.querySelector<HTMLInputElement>('#commandInput')!;
  const results = document.getElementById('commandResults')!;
  const empty = document.getElementById('commandEmpty')!;
  const launcher = document.getElementById('commandLauncher')!;
  const mobile = document.getElementById('mobileCommands')!;
  const modifier = /Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K';
  launcher.querySelector('kbd')!.textContent = modifier;
  launcher.title = tr('命令面板')+' ('+modifier+')';
  let matches: Command[] = [];
  let index = -1;

  const routes = (): HTMLAnchorElement[] => Array.from(
    document.querySelectorAll<HTMLAnchorElement>('#appSidebar a[data-tab]:not([hidden])')
  );
  // Honor role checks, the current settings draft and the existing navigation guard.
  async function visit(tab: string, focusId?: string): Promise<void> {
    const link = routes().find(el => el.dataset.tab === tab);
    if (!link) return;
    if (!link.classList.contains('active')) await window.switchTab?.(tab);
    if (!link.classList.contains('active')) return;
    if (!focusId) {
      toTop();
      return;
    }
    const target = document.getElementById(focusId);
    target?.focus({preventScroll:true});
    target?.scrollIntoView({block:'center', behavior:scrollBehavior()});
  }

  function groups(): [string, Command[]][] {
    const links = routes();
    const pages = links.map(link => ({
      label:link.querySelector('span')!.textContent!,
      icon:link.querySelector('use')!.getAttribute('href')!,
      keywords:link.dataset.tab!,
      current:link.classList.contains('active'),
      run:() => void visit(link.dataset.tab!),
    }));
    const actions: Command[] = [];
    if (links.some(link => link.dataset.tab === 'jobs')) {
      actions.push({label:tr('搜索账号绑定'),icon:'#i-network',keywords:'jobs applications bindings session account 账号 应用',
        run:() => void visit('jobs','jobSessionSearch')});
    }
    actions.push(
      {label:tr('搜索节点'),icon:'#i-search',keywords:'find filter nodes dashboard 节点',
        run:() => void visit('dashboard','nodeSearch')},
      {label:tr('更改外观'),icon:'#i-theme',keywords:'settings theme appearance dark light 深色 浅色 主题',
        run:() => void visit('settings','settingTheme')},
      {label:tr('更改界面语言'),icon:'#i-settings',keywords:'language locale english 中文',
        run:() => void visit('settings','settingLanguage')}
    );
    const top = document.getElementById('backToTop')!;
    if (!top.hidden) actions.push({label:tr('回到顶部'),icon:'#i-top',keywords:'top',run:toTop});
    return [[tr('页面'),pages],[tr('快捷操作'),actions]];
  }

  function highlight(next: number, scroll = true): void {
    if (!matches.length) return;
    const options = results.querySelectorAll<HTMLElement>('[role="option"]');
    options[index]?.setAttribute('aria-selected','false');
    index = (next + matches.length) % matches.length;
    options[index].setAttribute('aria-selected','true');
    input.setAttribute('aria-activedescendant',options[index].id);
    if (scroll) options[index].scrollIntoView({block:'nearest'});
  }
  function render(): void {
    const words = input.value.trim().toLocaleLowerCase().split(/\s+/);
    matches = [];
    index = -1;
    results.replaceChildren();
    input.removeAttribute('aria-activedescendant');
    for (const [label,items] of groups()) {
      const group = document.createElement('div');
      group.setAttribute('role','group');
      group.setAttribute('aria-label',label);
      const heading = document.createElement('div');
      heading.className = 'command-section';
      heading.textContent = label;
      heading.setAttribute('aria-hidden','true');
      group.append(heading);
      for (const item of items) {
        const text = (item.label+' '+item.keywords).toLocaleLowerCase();
        if (!words.every(word => text.includes(word))) continue;
        const option = document.createElement('div');
        option.id = 'command-'+matches.length;
        option.dataset.index = String(matches.length);
        option.setAttribute('role','option');
        option.setAttribute('aria-selected','false');
        option.innerHTML = '<svg class="icon" aria-hidden="true"><use/></svg><span></span><svg class="icon command-enter" aria-hidden="true"><use href="#i-enter"/></svg>';
        option.querySelector('use')!.setAttribute('href',item.icon);
        option.querySelector('span')!.textContent = item.label;
        if (item.current) option.setAttribute('aria-current','page');
        group.append(option);
        matches.push(item);
      }
      if (group.childElementCount > 1) results.append(group);
    }
    empty.hidden = matches.length > 0;
    results.hidden = !matches.length;
    results.scrollTop = 0;
    highlight(0,false);
  }
  const dismiss = (): void => { if (dialog.open) dialog.close(); };
  function toggle(): void {
    if (dialog.open) { dismiss(); return; }
    if (document.body.dataset.appReady !== 'true' || document.querySelector('.modal-overlay.show')) return;
    closeDrawer();
    input.value = '';
    render();
    dialog.showModal();
    input.focus();
  }
  function choose(i: number): void {
    const command = matches[i];
    if (!command) return;
    dismiss();
    command.run();
  }
  launcher.addEventListener('click',toggle);
  mobile.addEventListener('click',toggle);
  document.getElementById('commandClose')!.addEventListener('click',dismiss);
  dialog.addEventListener('click',event => {
    if (event.target === dialog) dismiss();
  });
  input.addEventListener('input',render);
  input.addEventListener('keydown',event => {
    if (event.isComposing) return;
    if (event.key === 'Enter') { event.preventDefault(); choose(index); }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      highlight(index + (event.key === 'ArrowDown' ? 1 : -1));
    }
  });
  results.addEventListener('mousedown',event => event.preventDefault());
  results.addEventListener('pointermove',event => {
    const option = (event.target as Element).closest<HTMLElement>('[data-index]');
    if (option && event.pointerType === 'mouse' && Number(option.dataset.index) !== index) highlight(Number(option.dataset.index),false);
  });
  results.addEventListener('click',event => {
    const option = (event.target as Element).closest<HTMLElement>('[data-index]');
    if (option) choose(Number(option.dataset.index));
  });
  document.addEventListener('keydown',event => {
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.isComposing) return;
    if (event.key.toLowerCase() !== 'k' && event.code !== 'KeyK') return;
    if (document.body.dataset.appReady !== 'true' || document.querySelector('.modal-overlay.show')) return;
    event.preventDefault();
    if (!event.repeat) toggle();
  });
  document.addEventListener('proxyfleet:auth-required',dismiss);
  document.addEventListener('proxyfleet:navigation',dismiss);
  document.addEventListener('proxyfleet:language',() => {
    launcher.title = tr('命令面板')+' ('+modifier+')';
    if (dialog.open) render();
  });
}
