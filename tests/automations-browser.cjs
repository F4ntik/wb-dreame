const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs/promises');
const {once} = require('node:events');
const {chromium} = require(process.env.DREAME_PLAYWRIGHT_MODULE || 'playwright');
const {demo} = require('./automations-demo.cjs');

const screenshots = process.argv[2];
const themeCases = [[1178, 'light'], [366, 'dark'], [320, 'bootstrap']];

async function checkMapHistory(browser, url, width, exit) {
  const mobile = width < 500;
  const page = await browser.newPage({viewport:{width, height:800}, hasTouch:mobile, isMobile:mobile});
  page.setDefaultTimeout(7500);
  try {
    const cdp = await page.context().newCDPSession(page);
    const browserBack = async () => {
      const {entries, currentIndex} = await cdp.send('Page.getNavigationHistory');
      assert(currentIndex > 0);
      await cdp.send('Page.navigateToHistoryEntry', {entryId:entries[currentIndex - 1].id});
    };
    const frame = page.frameLocator('iframe'), devicePage = new URL('/devices', url).href;
    const q = selector => frame.locator(selector);
    await page.goto(devicePage);
    await page.getByRole('link', {name:'Пылесос'}).click();
    const originalHistory = await q('html').evaluate(() => history.length);
    await q('#tab-map').click();
    await q('#tab-settings').click();
    await q('#tab-scenarios').click();
    assert.equal(await q('html').evaluate(() => history.length), originalHistory);
    await q('#automation-add').click();
    await q('#automation-form [name=name]').fill('Черновик после возврата');
    await q('#automation-form label:has([name=kind][value=zone])').click();
    await q('#automation-pick-zones').click();
    await q('#automation-map-cancel').waitFor();
    assert.equal(await q('html').evaluate(() => history.length), originalHistory + 1);
    if (exit === 'back') await browserBack();
    if (exit === 'cancel') await q('#automation-map-cancel').click();
    if (exit === 'apply') {
      await q('#zone-coordinates summary').click();
      await q('#add-zone').click();
      for (const [axis, value] of Object.entries({x1:6320, y1:-3980, x2:7130, y2:-3350})) await q('#zone-' + axis).fill(String(value));
      await q('#automation-map-accept').click();
    }
    await q('#automation-form').waitFor();
    assert.equal(page.url(), url);
    assert.equal(await q('#automation-form [name=name]').inputValue(), 'Черновик после возврата');
    if (exit === 'apply') assert.match(await q('#automation-target-note').innerText(), /Зон выбрано — 1/);
    await browserBack();
    await page.getByRole('heading', {name:'Устройства WB'}).waitFor();
    assert.equal(page.url(), devicePage);
    console.log(`Навигация в панели ${width} px: ${exit}, возврат к черновику, далее к устройствам.`);
  } finally { await page.close(); }
}

async function main() {
  if (screenshots) await fs.mkdir(screenshots, {recursive:true});
  const {server, state, store, posts, basis} = demo({empty:true});
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    browser = await chromium.launch({channel:'chrome'});
    const url = `http://127.0.0.1:${server.address().port}/host`;
    const page = await browser.newPage({viewport:{width:1178, height:990}, locale:'ru-RU', timezoneId:'Europe/Moscow'});
    page.setDefaultTimeout(7500);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const frame = page.frameLocator('iframe');
    const q = selector => frame.locator(selector.startsWith('[name=') ? '#automation-form ' + selector : selector);
    const click = selector => q(selector).click();
    const text = value => q('#automation-rooms').getByRole('button', {name:value, exact:true});
    const expectText = async (selector, pattern) => {
      await q(selector).filter({hasText:pattern}).waitFor();
      assert.match(await q(selector).innerText(), pattern);
    };
    const submit = async () => {
      await click('#automation-save');
      await expectText('#automation-list .job-result', /сохранено выключенным/);
      await q('#automation-add:enabled').waitFor();
    };
    await page.goto(url);
    await expectText('#automation-note', /Правил пока нет/);
    await q('#scene-items button').filter({hasText:'После ужина'}).waitFor();
    await click('#automation-add');
    await q('[name=name]').fill('После завтрака');
    await q('[name=time]').fill('09:15');
    await click('#automation-weekdays label:nth-child(6)');
    await click('#automation-weekdays label:nth-child(7)');
    await click('#automation-form label:has([name=kind][value=rooms])');
    await text('Кухня-столовая').click();
    await text('Гостиная').click();
    await expectText('#automation-target-note', /1\. Кухня-столовая → 2\. Гостиная/);
    await q('[name=genius]').selectOption('2');
    assert.equal(await q('#automation-tuning').isVisible(), false);
    if (screenshots) await q('#automation-form').screenshot({path:path.join(screenshots, 'automations-time.png')});
    await submit();
    assert.deepEqual(posts.at(-1), {route:'/dreame/api/automations', body:{op:'save', name:'После завтрака',
      trigger:{kind:'time', time:'09:15', weekdays:[1, 2, 3, 4, 5], timezone:'Europe/Moscow'},
      job:{...basis, kind:'rooms', rooms:[2, 1], expected_cleangenius:2, repeats:1}}});
    assert.equal(store.rules[0].enabled, false);
    await expectText('#automation-list article:first-child', /09:15 · Europe\/Moscow · UTC\+3/);

    const rule = q('#automation-list article').first();
    await rule.getByRole('button', {name:'Проверить', exact:true}).click();
    await expectText('#automation-list .job-result', /Уборка не запущена/);
    assert.equal(await rule.getByRole('button', {name:'Проверить', exact:true}).evaluate(el => el === document.activeElement), true);
    await rule.getByRole('button', {name:'Включить', exact:true}).click();
    await expectText('#confirmation-message', /После завтрака.*будет автоматически запускать уборку/s);
    assert.equal(posts.at(-1).body.op, 'preview');
    await q('#confirmation button[value=cancel]').click();
    assert.equal(store.rules[0].enabled, false);
    await rule.getByRole('button', {name:'Включить', exact:true}).click();
    await click('#confirmation-accept');
    await rule.getByRole('button', {name:'Выключить', exact:true}).waitFor();
    assert.equal(await rule.getByRole('button', {name:'Изменить', exact:true}).count(), 0);
    await rule.getByRole('button', {name:'Выключить', exact:true}).click();
    await rule.getByRole('button', {name:'Изменить', exact:true}).click();
    await q('[name=name]').fill('Кухня утром');
    await q('[name=genius]').selectOption('0');
    await q('[name=suction]').selectOption('2');
    await q('[name=water]').selectOption('1');
    await q('[name=repeats]').selectOption('2');
    await submit();
    assert.equal(store.rules[0].job.water, 1);
    assert.equal(store.rules[0].version, 4);

    await rule.getByRole('button', {name:'Изменить', exact:true}).click();
    await q('[name=name]').fill('Несохранённое название');
    const otherPage = await browser.newPage();
    otherPage.setDefaultTimeout(7500);
    const otherFrame = otherPage.frameLocator('iframe');
    await otherPage.goto(url);
    await otherFrame.locator('#automation-list article').first().getByRole('button', {name:'Изменить', exact:true}).click();
    await otherFrame.locator('#automation-form [name=name]').fill('Перед работой');
    await otherFrame.locator('#automation-save').click();
    await otherFrame.locator('#automation-list article').first().filter({hasText:'Перед работой'}).waitFor();
    await otherPage.close();
    const stale = await q('#automation-save').isEnabled();
    if (stale) await click('#automation-save');
    await expectText('#automation-conflict-note', /Правило изменилось в другом окне/);
    await click('#automation-refresh');
    await q('#automation-refresh:enabled').waitFor();
    assert.equal(await q('#automation-save').isEnabled(), false);
    assert.equal(await q('[name=name]').inputValue(), 'Несохранённое название');
    assert.equal(store.rules[0].name, 'Перед работой');
    await click('#automation-conflict-open');
    await expectText('#confirmation-message', /Несохранённые изменения/);
    await q('#confirmation button[value=cancel]').click();
    assert.equal(await q('[name=name]').inputValue(), 'Несохранённое название');
    await click('#automation-conflict-open');
    await click('#confirmation-accept');
    await q('#automation-save:enabled').waitFor();
    assert.equal(await q('[name=name]').inputValue(), 'Перед работой');
    await click('#automation-cancel');

    await click('#tab-map');
    await click('#target-selector label:has([value=rooms])');
    await click('#room-list [data-room="3"]');
    await click('#tab-scenarios');
    await click('#automation-add');
    await q('[name=name]').fill('Прихожая по кнопке');
    await click('#automation-form label:has([name=trigger][value=channel])');
    await q('[name=channel_search]').fill('кнопка');
    assert.equal(await q('[name=channel] option').count(), 2);
    await q('[name=channel]').selectOption({label:'Прихожая · Кнопка уборки'});
    assert.equal(await q('[name=value]').isVisible(), false);
    await expectText('#automation-channel-note', /Запуск при нажатии кнопки/);
    await q('[name=cooldown]').fill('45');
    await click('#automation-form label:has([name=kind][value=zone])');
    await click('#automation-pick-zones');
    await expectText('#map-title', /Зоны автоматизации/);
    assert.equal(await q('#submit-job').isVisible(), false);
    assert.equal(await q('#automation-map-accept').isEnabled(), false);
    await page.keyboard.press('Escape');
    assert.equal(await q('[name=name]').inputValue(), 'Прихожая по кнопке');
    await click('#automation-pick-zones');
    await q('#zone-coordinates summary').click();
    await click('#add-zone');
    const coords = [6320, -3980, 7130, -3350];
    for (const [index, axis] of ['x1', 'y1', 'x2', 'y2'].entries()) await q('#zone-' + axis).fill(String(coords[index]));
    if (screenshots) await q('.work-area').screenshot({path:path.join(screenshots, 'automations-map.png')});
    await click('#automation-map-accept');
    await expectText('#automation-target-note', /Зон выбрано — 1/);
    assert.equal(await q('[name=cooldown]').inputValue(), '45');
    if (screenshots) await q('#automation-form').screenshot({path:path.join(screenshots, 'automations-signal.png')});
    await submit();
    assert.deepEqual(store.rules[1].trigger, {kind:'channel', device:'entrance_panel', control:'Clean', value:1, cooldown_minutes:45});
    assert.deepEqual(store.rules[1].job.zone, coords);
    await click('#tab-map');
    assert.equal(await q('#room-list [data-room="3"]').getAttribute('aria-pressed'), 'true');

    await click('#tab-scenarios');
    await click('#automation-add');
    await q('[name=name]').fill('Вся карта');
    await q('[name=clock]').selectOption('');
    await submit();
    assert.deepEqual(store.rules[2].job, {...basis, kind:'all'});
    assert.equal(Object.hasOwn(store.rules[2].trigger, 'timezone'), false);
    const whole = q('#automation-list article').last();
    await whole.getByRole('button', {name:'Удалить', exact:true}).click();
    await click('#confirmation-accept');
    await expectText('#automation-result', /Правило удалено/);
    assert.equal(store.rules.length, 2);

    await click('#automation-add');
    await q('[name=name]').fill('После ужина по программе');
    await click('#automation-form label:has([name=kind][value=shortcut])');
    await q('[name=shortcut]').selectOption({label:'После ужина'});
    await expectText('#automation-shortcut-note', /Кухня-столовая · Этапов — 2/);
    if (screenshots) await q('#automation-form').screenshot({path:path.join(screenshots, 'automations-dreamehome.png')});
    await submit();
    assert.deepEqual(store.rules[2].job, {...basis, kind:'shortcut', shortcut_id:26, shortcut_revision:'b'.repeat(64)});
    let catalogReads = 0;
    const observeCatalog = request => { if (new URL(request.url()).pathname === '/dreame/api/shortcuts') catalogReads++; };
    page.on('request', observeCatalog);
    await page.reload();
    await expectText('#automation-list article:last-child', /Сценарий Dreamehome «После ужина»/);
    await q('#automation-list article').last().getByRole('button', {name:'Включить', exact:true}).click();
    await expectText('#confirmation-message', /Сценарий Dreamehome «После ужина»/);
    await q('#confirmation button[value=cancel]').click();
    page.off('request', observeCatalog);
    assert.equal(catalogReads, 1);
    store.shortcut.revision = 'c'.repeat(64);
    store.shortcut.steps = 3;
    await q('#automation-list article').last().getByRole('button', {name:'Изменить', exact:true}).click();
    await expectText('#automation-shortcut-note', /Сценарий изменился/);
    assert.equal(await q('#automation-save').isEnabled(), false);
    await click('#automation-shortcut-accept');
    await submit();
    assert.equal(store.rules[2].job.shortcut_revision, 'c'.repeat(64));
    store.shortcut = null;
    await q('#automation-list article').last().getByRole('button', {name:'Изменить', exact:true}).click();
    await expectText('#automation-shortcut-note', /Сценарий больше не доступен/);
    assert.equal(await q('#automation-save').isEnabled(), false);
    await click('#automation-cancel');

    store.allow_commands = false;
    await click('#automation-refresh');
    await expectText('#automation-note', /Разрешите управление/);
    assert.equal(await rule.getByRole('button', {name:'Включить', exact:true}).isEnabled(), false);
    await rule.getByRole('button', {name:'Проверить', exact:true}).click();
    await expectText('#automation-list .job-result', /Уборка не запущена/);
    await click('#automation-add');
    await q('[name=name]').fill('Переживает обрыв');
    state.online = false;
    store.offline = true;
    await click('#automation-refresh');
    await expectText('#automation-note', /Нет связи с разделом/);
    await expectText('#automation-target-note', /Карта недоступна/);
    assert.equal(await q('[name=name]').inputValue(), 'Переживает обрыв');
    assert.equal(await q('#automation-save').isEnabled(), false);
    store.offline = false;
    state.online = true;
    await click('#automation-refresh');
    await q('#automation-save:enabled').waitFor();
    await click('#automation-cancel');
    assert.deepEqual(errors, []);
    assert(posts.every(entry => entry.route === '/dreame/api/automations'));

    store.allow_commands = true;
    store.rules[1].enabled = true;
    store.rules[1].last_run = {at:'2026-12-02T08:45:00+03:00', status:'skipped', reason:'Робот уже убирает.'};
    for (const [width, theme] of themeCases) {
      await page.setViewportSize({width, height:900});
      await page.goto(url + '?theme=' + theme);
      await q('#automation-list article').first().waitFor();
      assert.equal(await q('html').getAttribute('data-theme'), theme);
      assert(await q('html').evaluate(element => element.scrollWidth <= innerWidth));
      if (screenshots) await q('#automations').screenshot({path:path.join(screenshots, `automations-${theme}.png`)});
      await click('#automation-add');
      await click('#automation-form label:has([name=trigger][value=channel])');
      await q('[name=channel]').selectOption({label:'Балкон · Датчик двери'});
      await expectText('#automation-channel-note', /Нет свежего сигнала/);
      assert(await q('html').evaluate(element => element.scrollWidth <= innerWidth));
    }

    const phone = await browser.newPage({viewport:{width:366, height:800}, locale:'ru-RU', timezoneId:'Europe/Moscow',
      hasTouch:true, isMobile:true});
    phone.setDefaultTimeout(7500);
    const mobile = phone.frameLocator('iframe');
    await phone.goto(url);
    await mobile.locator('#automation-add').tap();
    await mobile.locator('#automation-form [name=name]').fill('Телефон, 08:00 в Москве');
    await mobile.locator('#automation-form [name=time]').fill('08:00');
    await mobile.locator('#automation-form [name=time]').blur();
    assert.equal(await mobile.locator('#automation-form [name=clock]').inputValue(), 'Europe/Moscow');
    assert.match(await mobile.locator('#automation-timezone').innerText(), /10:03.*07:03 · UTC/);
    if (screenshots) await mobile.locator('#automation-form').screenshot({path:path.join(screenshots, 'automations-time-mobile.png')});
    await mobile.locator('#automation-save').tap();
    await mobile.locator('#automation-list article').filter({hasText:'Телефон, 08:00 в Москве'}).waitFor();
    assert.equal(store.rules.at(-1).trigger.timezone, 'Europe/Moscow');
    await phone.close();

    const travelPage = await browser.newPage({locale:'ru-RU', timezoneId:'Asia/Tokyo'});
    travelPage.setDefaultTimeout(7500);
    const travelFrame = travelPage.frameLocator('iframe');
    await travelPage.goto(url);
    await travelFrame.locator('#automation-list article').filter({hasText:'Телефон, 08:00 в Москве'})
      .getByRole('button', {name:'Изменить', exact:true}).click();
    assert.equal(await travelFrame.locator('#automation-form [name=clock]').inputValue(), 'Europe/Moscow');
    await travelFrame.locator('#automation-save').click();
    await travelFrame.locator('#automation-list article').filter({hasText:'Телефон, 08:00 в Москве'}).waitFor();
    assert.equal(store.rules.at(-1).trigger.timezone, 'Europe/Moscow');
    await travelPage.close();
    for (const [width, exit] of [[1178, 'back'], [366, 'back'], [1178, 'apply'], [366, 'cancel']]) {
      await checkMapHistory(browser, url, width, exit);
    }
    assert.deepEqual(errors, []);
    console.log(`Проверены ${posts.length} запросов к автоматизациям, переходы карта ↔ сценарии, обрыв связи и 3 темы.`);
  } finally {
    await browser?.close();
    server.close();
  }
}
main().catch(error => {console.error(error); process.exitCode = 1;});
