// The dashboard scrolls inside mainContent, independently of the sidebar and log viewers.
export function scrollBehavior(): ScrollBehavior {
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
}

export function installReadingProgress(main: HTMLElement): () => void {
  const track = document.getElementById('readingProgress')!;
  const fill = track.querySelector('span')!;
  const button = document.getElementById('backToTop')!;
  const saveBar = document.querySelector<HTMLElement>('.settings-save-bar')!;
  // Leave the last row and pager above the floating button without making
  // a short tab scrollable just to accommodate it.
  const clearance = document.createElement('div');
  clearance.className = 'reading-clearance';
  clearance.hidden = true;
  main.append(clearance);
  let frame = 0;
  let footerHeight = -1;

  function measure(): void {
    frame = 0;
    // Resizing the scrollport from inside ResizeObserver causes a feedback
    // loop in WebKit. Apply the new height once in the next animation frame.
    const height = saveBar.offsetHeight;
    if (height !== footerHeight) {
      footerHeight = height;
      document.body.style.setProperty('--settings-footer-height',height+'px');
      button.classList.toggle('in-footer',height > 0);
    }
    const overflow = main.scrollHeight - main.clientHeight - clearance.offsetHeight;
    const needsSpace = overflow > 1 && !height;
    if (clearance.hidden === needsSpace) clearance.hidden = !needsSpace;
    const range = main.scrollHeight - main.clientHeight;
    const scrolled = Math.max(0,main.scrollTop);
    const progress = range > 0 ? Math.min(1,scrolled / range) : 0;
    track.hidden = range <= 1;
    track.setAttribute('aria-valuenow',String(Math.round(progress*100)));
    fill.style.transform = 'scaleX('+progress+')';
    button.hidden = range <= 1 || scrolled < Math.min(220,main.clientHeight / 2,range - 1);
  }
  function schedule(): void {
    if (!frame) frame = requestAnimationFrame(measure);
  }
  const resize = new ResizeObserver(schedule);
  resize.observe(main);
  main.querySelectorAll('.tab-content, #dashboardFailure, .settings-save-bar').forEach(el => resize.observe(el));
  main.addEventListener('scroll',schedule,{passive:true});
  document.addEventListener('proxyfleet:navigation',schedule);
  const toTop = (): void => {
    main.focus({preventScroll:true});
    main.scrollTo({top:0,behavior:scrollBehavior()});
  };
  button.addEventListener('click',toTop);
  schedule();
  return toTop;
}
