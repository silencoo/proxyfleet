import { expect, test } from '@playwright/test';
import { mockAPI, navigate } from './fixtures.mjs';

async function boot(page,{role='admin',route='settings',locale='en',theme='light'}={}) {
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.addInitScript(({locale,theme})=>{
    localStorage.setItem('uiLanguage',locale);
    localStorage.setItem('themeMode',theme);
  },{locale,theme});
  await mockAPI(page,response=>{
    if(response.url.pathname==='/api/session')response.body={role};
    if(response.url.pathname==='/api/jobs')response.body={jobs:[]};
    if(response.url.pathname==='/api/jobs/sessions')response.body={sessions:[],pagination:{page:1,total_items:0,total_pages:1}};
    return response;
  });
  await page.goto('/#'+route);
  await expect(page.locator('body')).toHaveAttribute('data-app-ready','true');
  await expect(page.locator('#'+route+'Tab')).toHaveClass(/active/);
  if(role==='admin' && route==='settings')await expect(page.locator('#settingMode')).toHaveValue('pool');
}

test('the custom picker follows native state and commits one input and change',async({page})=>{
  await boot(page);
  const select=page.locator('#settingTheme'), menu=page.locator('#selectMenu');
  await select.evaluate(el=>{
    window.events=[];
    for(const name of ['input','change'])el.addEventListener(name,e=>window.events.push(e.type));
  });
  await select.click();
  await expect(menu).toBeVisible();
  await expect(select).toBeFocused();
  await expect(menu.locator('[aria-selected="true"]')).toHaveText('Light');
  await page.keyboard.press('ArrowDown');
  await expect(menu.locator('.is-focused')).toHaveText('Dark');
  await page.keyboard.press('Escape');
  await expect(select).toHaveValue('light');
  await expect(menu).toBeHidden();
  await select.press('Space');
  await page.keyboard.press('d');
  await page.keyboard.press('Enter');
  await expect(select).toHaveValue('dark');
  await expect(page.locator('html')).toHaveAttribute('data-theme','dark');
  expect(await page.evaluate(()=>window.events)).toEqual(['input','change']);
  await select.selectOption('light');
  await select.click();
  await expect(menu.locator('[aria-selected="true"]')).toHaveText('Light');
  await page.keyboard.press('Tab');
  await expect(menu).toBeHidden();
  await expect(select).not.toBeFocused();
});

test('picker handles changing options, disabled rows and literal text',async({page})=>{
  await boot(page);
  const select=page.locator('#settingTheme'), menu=page.locator('#selectMenu');
  await select.click();
  await select.evaluate(el=>{
    el.options[1].disabled=true;
    el.options[1].textContent='<i>Test</i>';
  });
  await expect(menu.locator('[aria-disabled="true"]')).toHaveText('<i>Test</i>');
  await expect(menu.locator('i')).toHaveCount(0);
  const disabled=menu.locator('[aria-disabled="true"]');
  await expect(disabled).toBeDisabled();
  await disabled.dispatchEvent('click');
  await expect(menu).toBeVisible();
  await select.press('Home');
  await select.press('ArrowDown');
  await expect(menu.locator('.is-focused')).toHaveText('Dark');
  await page.locator('#commandLauncher').click();
  await expect(menu).toBeHidden();
  await expect(page.locator('#commandInput')).toBeFocused();
});

test('dropdown follows its trigger at 200% CSS zoom',async({page})=>{
  await boot(page);
  await page.evaluate(()=>document.documentElement.style.zoom='2');
  const theme=page.locator('#settingTheme'), menu=page.locator('#selectMenu');
  await theme.scrollIntoViewIfNeeded();
  await theme.click();
  await expect(menu).toBeVisible();
  const box=await menu.boundingBox(), trigger=await theme.boundingBox();
  expect(Math.abs(box.x-trigger.x)).toBeLessThan(2);
  expect(box.y+box.height).toBeLessThanOrEqual(page.viewportSize().height);
  await menu.getByText('Dark',{exact:true}).click();
  await expect(theme).toHaveValue('dark');
});

test('both shortcuts, arrows, empty state, route history and search focus',async({page})=>{
  await boot(page,{route:'dashboard'});
  const input=page.locator('#commandInput');
  await page.keyboard.press('Control+k');
  await expect(input).toBeFocused();
  await input.fill('absent-command');
  await expect(page.locator('#commandEmpty')).toBeVisible();
  await input.press('Enter');
  await expect(input).toBeFocused();
  await input.fill('');
  await input.press('ArrowDown');
  await expect(page.locator('#commandResults [aria-selected="true"]')).toHaveText('Nodes');
  await input.press('Enter');
  await expect(page).toHaveURL(/#manage$/);
  await page.keyboard.press('Meta+k');
  await input.fill('bindings');
  await input.press('Enter');
  await expect(page).toHaveURL(/#jobs$/);
  await expect(page.locator('#jobSessionSearch')).toBeFocused();
  await page.keyboard.press('Control+k');
  await page.keyboard.press('Escape');
  await expect(page.locator('#jobSessionSearch')).toBeFocused();
  await page.goBack();
  await expect(page.locator('#manageTab')).toHaveClass(/active/);
});

test('palette preserves dirty settings and does not stack above confirmation',async({page})=>{
  await boot(page);
  await page.locator('#settingExternalIP').fill('198.51.100.39');
  await page.locator('#commandLauncher').click();
  await page.locator('#commandInput').fill('dashboard');
  await page.keyboard.press('Enter');
  await expect(page.locator('#confirmCancel')).toBeFocused();
  await page.keyboard.press('Control+k');
  await expect(page.locator('#commandPalette')).toBeHidden();
  await page.keyboard.press('Escape');
  await expect(page).toHaveURL(/#settings$/);
  await expect(page.locator('#settingExternalIP')).toHaveValue('198.51.100.39');
});

test('palette respects viewer permissions and login prompts',async({page})=>{
  await boot(page,{role:'viewer'});
  await page.keyboard.press('Control+k');
  const items=page.locator('#commandResults [role=option]');
  await expect(items.getByText('Applications',{exact:true})).toHaveCount(0);
  await expect(items.getByText('Nodes',{exact:true})).toHaveCount(0);
  await expect(items.getByText('Search account bindings')).toHaveCount(0);
  await expect(page.locator('#commandInput')).toBeFocused();
  await page.evaluate(()=>window.showLoginOverlay());
  await expect(page.locator('#commandPalette')).toBeHidden();
  await page.keyboard.press('Meta+k');
  await expect(page.locator('#commandPalette')).toBeHidden();
});

for(const theme of ['light','dark']){
  test('accent choices persist locally without changing status colors or the settings draft in '+theme,async({page})=>{
    await boot(page,{theme});
    const choices=page.getByRole('radiogroup',{name:'Accent color'});
    await expect(choices.getByRole('radio',{name:'Blue'})).toBeChecked();
    const stateColors=()=>page.evaluate(()=>{
      const styles=getComputedStyle(document.documentElement);
      return ['--success','--warning','--error'].map(key=>styles.getPropertyValue(key));
    });
    const initial=await stateColors();
    expect(new Set(initial).size).toBe(3);
    const accents=new Set();
    for (const name of ['Blue','Violet','Teal','Pink']) {
      const option=choices.getByRole('radio',{name});
      await option.check();
      const color=await option.evaluate(el=>getComputedStyle(el).backgroundColor);
      await expect(page.locator('.nav-item.active')).toHaveCSS('color',color);
      await expect(page.locator('.settings-save-bar [type=submit]')).toHaveCSS('background-color',color);
      expect(await stateColors()).toEqual(initial);
      accents.add(color);
    }
    expect(accents.size).toBe(4);
    await expect(page.locator('#settingsSaveStatus')).toBeEmpty();
    await page.reload();
    await expect(choices.getByRole('radio',{name:'Pink'})).toBeChecked();
    await choices.getByRole('radio',{name:'Pink'}).press('ArrowLeft');
    await expect(choices.getByRole('radio',{name:'Teal'})).toBeChecked();
    await page.locator('#settingLanguage').selectOption('zh-CN');
    await expect(page.getByRole('radio',{name:'青色'})).toBeChecked();
    await expect(page.locator('#settingsSaveStatus')).toBeEmpty();
  });
}

test('settings index follows scrolling, targets headings and preserves the settings draft',async({page})=>{
  await page.setViewportSize({width:1366,height:830});
  await boot(page);
  const nav=page.getByRole('navigation',{name:'Settings sections'});
  const current=nav.locator('[aria-current="location"]');
  const main=page.locator('#mainContent');
  const headings=page.locator('.settings-content .panel-header .panel-title');
  await expect(nav.getByRole('button')).toHaveText(await headings.allTextContents());
  await expect(current).toHaveText('Interface preferences');
  const top=(await nav.boundingBox()).y;
  const draft=page.locator('#settingExternalIP');
  await draft.fill('198.51.100.21');
  await nav.getByRole('button',{name:'Application configuration'}).click();
  await expect(current).toHaveText('Application configuration');
  const heading=page.locator('#jobSettingsMount .panel-title');
  await expect(heading).toBeFocused();
  expect(Math.abs((await heading.boundingBox()).y-top)).toBeLessThan(2);
  await expect(page).toHaveURL(/#settings$/);
  await expect(draft).toHaveValue('198.51.100.21');
  await expect(page.locator('#settingsSaveStatus')).not.toBeEmpty();
  await expect(page.locator('#settingsSaveStatus')).toHaveAttribute('data-tone','warning');
  await page.locator('#endpointSettingsMount .panel-title').evaluate(el=>el.scrollIntoView({block:'start'}));
  await expect(current).toHaveText('Endpoint manager');
  await main.evaluate(el=>el.scrollTop=el.scrollHeight);
  await expect(current).toHaveText('Subscriptions');
  expect((await nav.boundingBox()).y).toBe(top);
  await page.locator('#backToTop').click();
  await expect(current).toHaveText('Interface preferences');
});

test('short sections can share the last scroll position and remain individually reachable',async({page})=>{
  await page.setViewportSize({width:1480,height:1500});
  await boot(page);
  const nav=page.locator('#settingsSectionLinks');
  for(const name of ['Logging','Subscriptions','Logging','General']){
    await nav.getByRole('button',{name,exact:true}).click();
    await expect(nav.locator('[aria-current]')).toHaveText(name);
    await expect(page.getByRole('heading',{name,exact:true})).toBeInViewport();
  }
  await page.locator('#mainContent').evaluate(el=>el.scrollTop=el.scrollHeight);
  await expect(nav.locator('[aria-current]')).toHaveText('Subscriptions');
});

test('section jumps align through fractional header sizes and browser magnification',async({page})=>{
  await page.setViewportSize({width:1440,height:820});
  await boot(page);
  await page.addStyleTag({content:'.main { padding-top:36.5px; }'});
  for(const zoom of [1,1.25]){
    await page.evaluate(value=>document.documentElement.style.zoom=String(value),zoom);
    const nav=page.locator('#settingsSections');
    await nav.getByRole('button',{name:'Application configuration'}).click();
    const heading=page.locator('#jobSettingsMount .panel-title');
    await expect(heading).toBeFocused();
    expect(Math.abs((await heading.boundingBox()).y-(await nav.boundingBox()).y)).toBeLessThan(1.5);
    await nav.getByRole('button',{name:'Interface preferences'}).click();
  }
});

test('compact section picker stays above the jump target and follows language and scroll changes',async({page})=>{
  await page.setViewportSize({width:320,height:650});
  await boot(page,{theme:'dark'});
  const nav=page.locator('#settingsSections'), picker=page.locator('#settingsSectionPicker');
  const selected=picker.locator('option:checked');
  await expect(picker).toHaveAccessibleName('Jump to section');
  await expect(page.locator('#previousSection')).toBeDisabled();
  await picker.click();
  await page.locator('#selectMenu').getByRole('option',{name:'Application configuration'}).click();
  const heading=page.locator('#jobSettingsMount .panel-title');
  await expect(heading).toBeFocused();
  const box=await nav.boundingBox();
  expect((await heading.boundingBox()).y).toBeGreaterThan(box.y+box.height);
  await page.locator('#previousSection').click();
  await expect(selected).toHaveText('Access Assistant');
  await page.locator('#nextSection').click();
  await expect(selected).toHaveText('Application configuration');
  await page.locator('#mainContent').evaluate(el=>el.scrollTop=el.scrollHeight);
  await expect(selected).toHaveText('Subscriptions');
  await expect(page.locator('#nextSection')).toBeDisabled();
  expect((await nav.boundingBox()).y).toBe(box.y);
  await page.locator('#backToTop').click();
  await page.locator('#settingLanguage').selectOption('zh-CN');
  await expect(selected).toHaveText('界面偏好');
  await expect(picker).toHaveAccessibleName('跳转到设置分区');
  await page.setViewportSize({width:1280,height:720});
  await expect(picker).toBeHidden();
  await nav.getByRole('button',{name:'应用配置'}).click();
  await expect(nav.locator('[aria-current]')).toHaveText('应用配置');
  await expect(heading).toBeInViewport();
});

for (const role of ['viewer','operator']) {
  test(role+' sees only interface preferences and no settings index',async({page})=>{
    await boot(page,{role});
    await expect(page.locator('.preferences-panel')).toBeVisible();
    await expect(page.locator('#adminSettings')).toBeHidden();
    await expect(page.locator('#settingsSections')).toBeHidden();
  });
}

test('reading progress tracks the active scroller, clears on navigation and respects the save bar',async({page})=>{
  await boot(page);
  const main=page.locator('#mainContent'), bar=page.locator('#readingProgress'), top=page.locator('#backToTop');
  await expect(top).toBeHidden();
  await main.evaluate(el=>el.scrollTop=(el.scrollHeight-el.clientHeight)/2);
  await expect(bar).toHaveAttribute('aria-valuenow','50');
  await expect(top).toBeVisible();
  const box=await top.boundingBox(), footer=await page.locator('.settings-save-bar').boundingBox();
  const reload=await page.locator('.settings-save-bar button[type=button]').boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(footer.y);
  expect(box.x+box.width).toBeLessThanOrEqual(reload.x);
  await main.evaluate(el=>el.scrollTop=el.scrollHeight);
  await expect(bar).toHaveAttribute('aria-valuenow','100');
  await top.click();
  await expect(main).toBeFocused();
  await expect(top).toBeHidden();
  await expect(bar).toHaveAttribute('aria-valuenow','0');
  await main.evaluate(el=>el.scrollTop=900);
  await expect(top).toBeVisible();
  await navigate(page,'debug');
  await expect(top).toBeHidden();
  await expect(bar).toHaveAttribute('aria-valuenow','0');
  await expect(page.locator('#debugTab .page-heading')).toHaveCSS('height','0px');
  await page.locator('#sidebarToggle').click();
  const title=page.locator('#debugTab h1');
  expect((await title.boundingBox()).height).toBeGreaterThan(12);
  await page.locator('#commandLauncher').click();
  await expect(page.locator('#commandInput')).toBeFocused();
});

for (const width of [320,390,1024,1440]) {
  test('settings footer reserves its space at '+width+'px even with a status message',async({page})=>{
    const height=740;
    await page.setViewportSize({width,height});
    await boot(page,{theme:width===390?'dark':'light'});
    const main=page.locator('#mainContent');
    const footer=page.locator('.settings-save-bar');
    const reload=footer.locator('[type="button"]');
    const save=footer.locator('[type="submit"]');
    const check=async()=>{
      await expect.poll(()=>footer.evaluate(el=>{
        const box=el.getBoundingClientRect(), main=document.getElementById('mainContent').getBoundingClientRect();
        return Math.abs(box.bottom-innerHeight)<1 && Math.abs(main.bottom-box.top)<1 &&
          Math.abs(box.left-main.left)<1 && Math.abs(box.right-main.right)<1;
      })).toBe(true);
      const a=await reload.boundingBox(), b=await save.boundingBox();
      expect(a.y).toBe(b.y);
      expect(a.x+a.width).toBeLessThanOrEqual(b.x);
      expect(b.x+b.width).toBeLessThanOrEqual(width);
      await expect(save).toBeInViewport({ratio:1});
    };
    await check();
    await main.evaluate(el=>el.scrollTop=el.scrollHeight/2);
    await check();
    await page.locator('#settingExternalIP').fill('198.51.100.9');
    await expect(page.locator('#settingsSaveStatus')).not.toBeEmpty();
    await main.evaluate(el=>el.scrollTop=el.scrollHeight);
    await expect(page.locator('#backToTop')).toBeVisible();
    await check();
    const top=await page.locator('#backToTop').boundingBox(), a=await reload.boundingBox();
    expect(top.x+top.width).toBeLessThanOrEqual(a.x);
    const last=await page.locator('#subscriptionSourcesMount').boundingBox();
    expect(last.y+last.height).toBeLessThanOrEqual((await footer.boundingBox()).y+1);
    await page.locator('#backToTop').click();
    await expect(page.locator('#backToTop')).toBeHidden();
    await check();
  });
}

test('switches support label clicks and keyboard operation, with no number spinners',async({page})=>{
  await boot(page);
  await expect(page.locator('input[type=number], input[type=checkbox]:not([role=switch])')).toHaveCount(0);
  const ssl=page.getByRole('switch',{name:'Skip SSL certificate verification'});
  const initial=await ssl.isChecked();
  await page.locator('label[for="settingSkipCertVerify"] span').click();
  await expect(ssl).toBeChecked({checked:!initial});
  await ssl.press('Space');
  await expect(ssl).toBeChecked({checked:initial});
  const retry=page.locator('#settingPoolRetry');
  await retry.uncheck();
  await expect(page.locator('#settingPoolRetryAttempts')).toBeDisabled();
  await retry.check();
  await expect(page.locator('#settingPoolRetryAttempts')).toBeEnabled();
});

test('text fields enforce numeric bounds and decimals and keep valid settings submittable',async({page})=>{
  await boot(page);
  const count=page.locator('#settingProbeConcurrency'), ratio=page.locator('#settingAlertMinRatio');
  await expect(count).toHaveAttribute('inputmode','numeric');
  await expect(ratio).toHaveAttribute('inputmode','decimal');
  for(const invalid of ['0','1025','1.2','1e3','2nodes']) {
    await count.fill(invalid);
    expect(await count.evaluate(el=>el.checkValidity())).toBe(false);
  }
  await page.locator('.settings-save-bar button[type=submit]').click();
  await expect(count).toBeFocused();
  await count.fill('1024');
  expect(await count.evaluate(el=>el.checkValidity())).toBe(true);
  for(const invalid of ['-0.1','1.01','0.125','NaN']) {
    await ratio.fill(invalid);
    expect(await ratio.evaluate(el=>el.checkValidity())).toBe(false);
  }
  await ratio.fill('0,75');
  await expect(ratio).toHaveValue('0.75');
  expect(await ratio.evaluate(el=>el.checkValidity())).toBe(true);
  const port=page.locator('[data-endpoint-row] [data-field=port]').first();
  await port.fill('65536');
  expect(await port.evaluate(el=>el.checkValidity())).toBe(false);
  await port.fill('6123');
  expect(await port.evaluate(el=>el.checkValidity())).toBe(true);
});

test.describe('phone',()=>{
  test.use({viewport:{width:320,height:650},hasTouch:true,isMobile:true});
  test('touch menus stay in bounds and use the active language',async({page})=>{
    await boot(page,{locale:'zh-CN',theme:'dark'});
    await page.locator('#mobileCommands').tap();
    await expect(page.locator('#commandInput')).toHaveAttribute('placeholder','搜索页面或操作');
    await page.locator('#commandResults').getByText('更改界面语言',{exact:true}).tap();
    await expect(page.locator('#settingLanguage')).toBeFocused();
    await page.locator('#settingLanguage').tap();
    await page.locator('#selectMenu').getByText('English',{exact:true}).tap();
    await expect(page.locator('#mobileRoute')).toHaveText('System settings');
    await page.locator('#settingSubNodeFailurePolicy').tap();
    const menu=page.locator('#selectMenu');
    await expect(menu).toBeVisible();
    const box=await menu.boundingBox();
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.x+box.width).toBeLessThanOrEqual(320);
    expect(box.y+box.height).toBeLessThanOrEqual(650);
    await page.locator('#mobileCommands').tap();
    await expect(menu).toBeHidden();
    await expect(page.locator('#commandInput')).toHaveAttribute('placeholder','Search pages or actions');
  });
});
