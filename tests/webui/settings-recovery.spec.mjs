import { expect, test } from '@playwright/test';
import { mockAPI, navigate } from './fixtures.mjs';

test.use({locale:'en-US',contextOptions:{reducedMotion:'reduce'}});

const save = page => page.locator('.settings-save-bar [type=submit]');
const reload = page => page.locator('.settings-save-bar [type=button]');
const status = page => page.locator('#settingsSaveStatus');

async function openSettings(page, transform = r => r) {
  const writes = [];
  await mockAPI(page, async response => {
    const {request,url} = response;
    if (request.method()==='PUT') writes.push({path:url.pathname,body:request.postDataJSON()});
    return transform(response);
  });
  await page.goto('/#settings');
  await expect(page.locator('#settingsTab')).toHaveClass(/active/);
  await expect(page.locator('#settingsTab form')).toHaveJSProperty('inert',false);
  return writes;
}

test('a failed initial load locks the editor but keeps preferences and retry available',async({page})=>{
  let offline = true;
  const writes = await openSettings(page,r=>{
    if (offline && r.url.pathname==='/api/settings') r.status=503;
    return r;
  });
  await expect(status(page)).toHaveAttribute('data-tone','error');
  for(const id of ['settingExternalIP','settingSubFetchConcurrency']) {
    await expect(page.locator('#'+id)).toBeDisabled();
  }
  await expect(save(page)).toBeDisabled();
  await expect(page.locator('#settingTheme')).toBeEnabled();
  offline=false;
  await reload(page).click();
  await expect(save(page)).toBeEnabled();
  await expect(page.locator('#settingExternalIP')).toBeEditable();
  await expect(page.locator('#settingSubFetchConcurrency')).toBeEditable();
  await expect(status(page)).toBeEmpty();
  expect(writes).toEqual([]);
});

test('a failed subscription configuration load locks only subscriptions until retry',async({page})=>{
  let offline = true;
  const writes = await openSettings(page,r=>{
    if(offline && r.url.pathname==='/api/subscription/config') r.status=503;
    return r;
  });
  await expect(page.locator('#subscriptionLoadNotice')).toContainText('unavailable');
  await expect(page.locator('#settingSubFetchConcurrency')).toBeDisabled();
  await expect(page.locator('#settingSubEnabled')).toBeDisabled();
  await page.locator('#settingExternalIP').fill('198.51.100.2');
  await save(page).click();
  await expect(status(page)).toContainText('Core settings saved');
  await expect(status(page)).toHaveAttribute('data-tone','warning');
  expect(writes.map(w=>w.path)).toEqual(['/api/settings']);
  offline=false;
  await reload(page).click();
  await expect(page.locator('#settingSubFetchConcurrency')).toBeEditable();
  await expect(page.locator('#subscriptionLoadNotice')).toBeEmpty();
});

test('live status failure does not discard sources, suppress the guard or skip subscription saves',async({page})=>{
  let offline = true;
  const writes = await openSettings(page,r=>{
    if(offline && r.url.pathname==='/api/subscription/status') r.status=503;
    return r;
  });
  await expect(page.locator('#subscriptionLoadNotice')).toHaveAttribute('data-tone','warning');
  await expect(page.locator('#subscriptionSourcesMount [data-field=name]')).toHaveValue('provider-a');
  await page.locator('#settingSubFetchConcurrency').fill('9');
  await expect(status(page)).toHaveText('Unsaved changes');
  await navigate(page,'dashboard');
  await page.locator('#confirmCancel').click();
  await expect(page.locator('#settingSubFetchConcurrency')).toHaveValue('9');
  await page.locator('#settingExternalIP').fill('198.51.100.3');
  offline=false;
  await save(page).click();
  await page.locator('#confirmAccept').click();
  await expect(status(page)).toHaveText('Configuration saved');
  await expect(page.locator('#subscriptionLoadNotice')).toBeEmpty();
  expect(writes.map(w=>w.path)).toEqual(['/api/settings','/api/subscription/config']);
  expect(writes[1].body.fetch_concurrency).toBe(9);
  expect(writes[1].body.sources[0].name).toBe('provider-a');
});

test('cancelling a combined save leaves a visible pending subscription draft and retry only sends that draft',async({page})=>{
  const writes=await openSettings(page);
  await page.locator('#settingExternalIP').fill('198.51.100.4');
  await page.locator('#settingSubFetchConcurrency').fill('11');
  await save(page).click();
  await page.locator('#confirmCancel').click();
  await expect(status(page)).toHaveAttribute('data-tone','warning');
  await expect(status(page)).toContainText('Subscription changes are still unsaved');
  await expect(page.locator('#settingSubFetchConcurrency')).toHaveValue('11');
  expect(writes.map(w=>w.path)).toEqual(['/api/settings']);
  await reload(page).click();
  await page.locator('#confirmCancel').click();
  await save(page).click();
  await page.locator('#confirmAccept').click();
  await expect(status(page)).toHaveAttribute('data-tone','success');
  expect(writes.map(w=>w.path)).toEqual(['/api/settings','/api/subscription/config']);
});

test('switching modes restores saved numbers instead of submitting invalid hidden inputs',async({page})=>{
  const writes=await openSettings(page,r=>{
    if(r.url.pathname==='/api/settings' && r.request.method()==='GET')r.body.log={output:'file',max_size:212};
    return r;
  });
  const size=page.locator('#settingLogMaxSize'), budget=page.locator('#settingProbeMaxPerHour');
  await size.fill('2048');
  await page.locator('#settingLogOutput').selectOption('stdout');
  await budget.fill('999999999');
  await page.locator('#settingProbeMode').selectOption('manual');
  await expect(size).toBeDisabled();
  await expect(budget).toBeDisabled();
  await save(page).click();
  await expect(status(page)).toHaveText('Configuration saved');
  expect(writes[0].body.log.max_size).toBe(212);
  expect(writes[0].body.management.probe_max_per_hour).toBe(600);
  await page.locator('#settingLogOutput').selectOption('file');
  await expect(size).toHaveValue('212');
  await expect(size).toBeEnabled();
  await page.locator('#settingProbeMode').selectOption('adaptive');
  await expect(budget).toHaveValue('600');
});

test('file retention rejects zero explicitly and sends valid limits unchanged',async({page})=>{
  const writes=await openSettings(page);
  await page.locator('#settingLogOutput').selectOption('file');
  for(const id of ['settingLogMaxBackups','settingLogMaxAge']){
    const field=page.locator('#'+id);
    await field.fill('0');
    await save(page).click();
    await expect(field).toBeFocused();
    await expect(field).toHaveJSProperty('validationMessage',id.endsWith('Age')?'Enter a value between 1 and 365.':'Enter a value between 1 and 100.');
    expect(writes).toHaveLength(0);
    await field.fill('1');
  }
  await save(page).click();
  await expect(status(page)).toHaveText('Configuration saved');
  expect(writes[0].body.log).toMatchObject({max_backups:1,max_age:1});
});

test('dashboard clears old healthy counts and labels when status becomes unavailable or disabled',async({page})=>{
  let response='ok';
  await mockAPI(page,r=>{
    if(r.url.pathname==='/api/subscription/status'){
      if(response==='offline') r.status=503;
      if(response==='disabled') r.body={enabled:false};
    }
    return r;
  });
  await page.goto('/#dashboard');
  const trend=page.locator('#subscriptionTrend'), count=page.locator('#subscriptionStatus');
  await expect(trend).toHaveText('Up to date');
  for(const [mode,label] of [['offline','Subscription status unavailable'],['disabled','Subscriptions disabled']]){
    response=mode;
    await page.locator('#dashboardRefresh').click();
    await expect(trend).toHaveText(label);
    await expect(trend).not.toHaveAttribute('data-tone','success');
    await expect(count).toBeEmpty();
  }
  response='ok';
  await page.locator('#dashboardRefresh').click();
  await expect(trend).toHaveAttribute('data-tone','success');
  await expect(count).toContainText('14');
});

for(const denied of ['read','write']){
  test('settings and preferences work with browser storage unavailable on '+denied,async({page})=>{
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.addInitScript(denied=>{
      if(denied==='read')Object.defineProperty(window,'localStorage',{get(){throw new DOMException('Blocked','SecurityError');}});
      else Storage.prototype.setItem=()=>{throw new DOMException('Full','QuotaExceededError');};
    },denied);
    await openSettings(page);
    await expect(page.locator('#settingMode')).toHaveValue('pool');
    await page.locator('#settingTheme').selectOption('dark');
    await page.locator('#settingLanguage').selectOption('zh-CN');
    await page.emulateMedia({colorScheme:'light'});
    await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
    await expect(page.locator('#settingTheme')).toHaveValue('dark');
    await expect(page.locator('#settingsSectionLinks [aria-current]')).toHaveText('界面偏好');
    expect(errors).toEqual([]);
  });
}

test('interrupting a jump to a clipped heading does not change the next bottom highlight',async({page})=>{
  await page.setViewportSize({width:1600,height:1220});
  await page.emulateMedia({reducedMotion:'no-preference'});
  await openSettings(page);
  const main=page.locator('#mainContent'), current=page.locator('#settingsSectionLinks [aria-current]');
  await page.locator('#settingsSectionLinks').getByRole('button',{name:'Logging'}).click();
  await page.locator('#backToTop').click();
  await expect.poll(()=>main.evaluate(el=>el.scrollTop)).toBe(0);
  await expect(current).toHaveText('Interface preferences');
  await main.evaluate(el=>el.scrollTop=el.scrollHeight);
  await expect(page.locator('#readingProgress')).toHaveAttribute('aria-valuenow','100');
  await expect(current).toHaveText('Subscriptions');
});

test('the compact picker can jump back to the start of the current section',async({page})=>{
  await page.setViewportSize({width:375,height:740});
  await openSettings(page);
  const picker=page.locator('#settingsSectionPicker');
  const title=page.getByRole('heading',{name:'Probe policy'});
  await picker.selectOption({label:'Probe policy'});
  await expect(title).toBeFocused();
  await expect(title).toBeInViewport();
  await expect(page.locator('#settingsSectionLinks [aria-current]')).toHaveText('Probe policy');
  const start=(await title.boundingBox()).y;
  await page.locator('#mainContent').evaluate(el=>el.scrollBy(0,300));
  await expect(title).not.toBeInViewport();
  await expect(picker.locator('option:checked')).toHaveText('Probe policy');
  await picker.evaluate(el=>el.focus({preventScroll:true}));
  await page.keyboard.press('Space');
  await expect(page.locator('#selectMenu .is-focused')).toHaveText('Probe policy');
  await page.keyboard.press('Enter');
  await expect(title).toBeFocused();
  await expect.poll(async()=>(await title.boundingBox()).y).toBe(start);
  await expect(status(page)).toBeEmpty();
});
