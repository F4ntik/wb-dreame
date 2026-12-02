import { jobRequest } from './controls.js';
import { fetchScenario } from './scenarios.js';

const byId = name => document.getElementById('automation-' + name);
const weekdays = ['Пн', 'Вт', 'Ср', 'Чт', 'Пт', 'Сб', 'Вс'];
const tuningNames = ['suction', 'water', 'repeats'];
const browserZone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
const runLabels = {sent: 'Команда отправлена', acknowledged: 'Команда принята', skipped: 'Пропущено',
  refused: 'Запуск отклонён', unknown: 'Исход неизвестен', starting: 'Проверяем условия',
  failed: 'Ошибка запуска', error: 'Ошибка запуска', interrupted: 'Запуск прерван'};

function node(tag, text = '', className = '') {
  const element = document.createElement(tag);
  element.textContent = text;
  if (className) element.className = className;
  return element;
}

function button(text, action) {
  const element = node('button', text);
  element.type = 'button';
  element.addEventListener('click', action);
  return element;
}

const channelKey = channel => JSON.stringify([channel.device, channel.control]);
const sameMap = (map, basis) => Boolean(map && basis && map.id === basis.id && map.revision === basis.revision);
const jobZones = job => job?.zones || (job?.zone ? [job.zone] : []);
const mapBasis = map => map && {id: map.id, revision: map.revision};

function zoneLabel(zone, date) {
  try {
    const offset = new Intl.DateTimeFormat('en', {timeZone:zone, timeZoneName:'shortOffset'})
      .formatToParts(date).find(part => part.type === 'timeZoneName').value.replace('GMT', 'UTC');
    return offset === zone ? zone : `${zone} · ${offset}`;
  } catch { return zone; }
}

async function request(payload) {
  const options = {cache: 'no-store', signal: AbortSignal.timeout(15000)};
  if (payload) Object.assign(options, {method: 'POST', headers: {'Content-Type': 'application/json',
    'X-Dreame-Request': '1'}, body: JSON.stringify(payload)});
  const response = await fetch('./api/automations', options);
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || 'Не удалось сохранить или проверить правило.');
  return result;
}

export function automations(ui) {
  const host = document.getElementById('view-scenarios');
  const form = byId('form'), fields = form.elements;
  const mapAccept = byId('map-accept'), mapCancel = byId('map-cancel');
  let data, draft, mapVisit, reading, writing = false, unavailable = false, loadedAt = 0;
  let mapVisitSequence = 0, pendingMapExit;
  let cardFeedback;
  let rulesKey, roomsKey, channelsKey, shortcutOptionsKey;
  const shortcutNames = new Map();

  weekdays.forEach((day, index) => {
    const label = node('label'), input = document.createElement('input');
    input.type = 'checkbox'; input.name = 'weekday'; input.value = String(index + 1);
    input.defaultChecked = true;
    label.append(input, node('span', day));
    byId('weekdays').append(label);
  });
  for (const name of tuningNames) {
    const label = document.getElementById(name).closest('label').cloneNode(true);
    const select = label.querySelector('select');
    select.removeAttribute('id'); select.name = name;
    byId('tuning').append(label);
  }

  function report(message = '', error = false, target = 'result') {
    const feedback = byId(target);
    feedback.hidden = !message;
    feedback.textContent = message;
    feedback.dataset.error = String(error);
  }

  function triggerText(trigger) {
    if (trigger.kind === 'time') {
      const days = trigger.weekdays.length === 7 ? 'каждый день' : trigger.weekdays.map(day => weekdays[day - 1]).join(', ');
      const zone = trigger.timezone ? zoneLabel(trigger.timezone, controllerNow()) : `по часам WB${data.timezone ? ' · ' + data.timezone : ''}`;
      return `${days} в ${trigger.time} · ${zone}`;
    }
    const channel = data.channels.find(item => channelKey(item) === channelKey(trigger));
    const name = channel?.label || (trigger.device + ' · ' + trigger.control);
    const change = channel?.activity_ready ? 'после периода тишины'
      : channel?.type === 'pushbutton' ? 'нажатие' : `переход в ${trigger.value}`;
    return `${name} · ${change}`;
  }

  function targetText(job, map) {
    if (job.kind === 'all') return 'Вся карта';
    if (job.kind === 'zone') return `Зон на карте — ${jobZones(job).length}`;
    if (job.kind === 'shortcut') {
      const name = shortcutNames.get(job.shortcut_id);
      return name ? `Сценарий Dreamehome «${name}»` : `Сценарий Dreamehome № ${job.shortcut_id}`;
    }
    const names = map?.id === job.map_id ? map.rooms : {};
    return job.rooms.map((id, index) => `${index + 1}. ${names[id] || 'Комната № ' + id}`).join(' → ');
  }

  function runTime(value) {
    if (typeof value !== 'string') return '';
    const date = new Date(value);
    if (!Number.isFinite(date.getTime())) return '';
    return new Intl.DateTimeFormat('ru-RU', {dateStyle:'short', timeStyle:'short'}).format(date);
  }

  function controllerNow() {
    const time = Date.parse(data?.controller_time);
    return Number.isFinite(time) ? new Date(time) : new Date();
  }

  function clockOptions(trigger) {
    const stored = trigger?.kind === 'time' ? trigger.timezone || '' : browserZone;
    const zones = [...new Set([stored, browserZone].filter(Boolean))];
    fields.clock.replaceChildren(...zones.map(zone => new Option(zoneLabel(zone, controllerNow()), zone)),
      new Option('По часам контроллера WB', ''));
    fields.clock.value = stored;
  }

  function clockReading() {
    const zone = fields.clock.value;
    const boardTime = data?.controller_time?.slice(11, 16);
    if (!boardTime) return zone ? `Время запуска в часовом поясе ${zone}.` : 'Время берётся с контроллера WB.';
    const board = `На контроллере сейчас ${boardTime}${data.timezone ? ' · ' + data.timezone : ''}`;
    if (!zone) return board;
    try {
      const time = new Intl.DateTimeFormat('ru-RU', {hour:'2-digit', minute:'2-digit', timeZone:zone}).format(controllerNow());
      return `В выбранном поясе сейчас ${time}. ${board}.`;
    } catch { return board; }
  }

  function lastResult(last) {
    if (!last) return 'Запусков пока не было.';
    const detail = [runTime(last.at), runLabels[last.status], last.reason].filter(Boolean).join(' · ');
    return detail ? `Последний результат — ${detail}` : 'Последний результат пока недоступен.';
  }

  function renderRules() {
    const map = ui.map(), locked = writing || Boolean(draft) || unavailable;
    const key = JSON.stringify([data?.rules, data?.channels, data?.allow_commands, data?.timezone, mapBasis(map), map?.rooms,
      [...shortcutNames], locked, cardFeedback]);
    if (rulesKey === key) return;
    rulesKey = key;
    const list = byId('list');
    const active = document.activeElement;
    const activeRule = list.contains(active) && active.closest('.automation-rule');
    const activeAction = active?.dataset.op;
    list.replaceChildren();
    for (const rule of data?.rules || []) {
      const item = node('article', '', 'automation-rule');
      item.id = `automation-rule-${rule.id}`;
      const heading = node('div', '', 'automation-rule-heading');
      heading.append(node('h4', rule.name), node('span', rule.enabled ? 'Включено' : 'Выключено',
        rule.enabled ? 'schedule-state-on' : 'muted'));
      item.append(heading, node('p', triggerText(rule.trigger) + ' · ' + targetText(rule.job, map)),
        node('p', lastResult(rule.last_run), 'muted'));
      if (rule.enabled) item.append(node('p', 'Выключите правило, чтобы изменить его.', 'muted'));
      const actions = node('div', '', 'automation-actions');
      const change = button(rule.enabled ? 'Выключить' : 'Включить', () => changeRule(rule, 'enable'));
      change.dataset.op = 'enable';
      change.disabled = locked || (!rule.enabled && data.allow_commands !== true);
      const preview = button('Проверить', () => changeRule(rule, 'preview'));
      preview.dataset.op = 'preview';
      preview.title = 'Проверить условия без запуска уборки';
      preview.disabled = locked;
      actions.append(change, preview);
      if (!rule.enabled) {
        const edit = button('Изменить', () => openEditor(rule));
        edit.dataset.op = 'edit';
        edit.disabled = locked;
        actions.append(edit);
      }
      const remove = button('Удалить', () => changeRule(rule, 'delete'));
      remove.dataset.op = 'delete';
      remove.disabled = locked;
      actions.append(remove);
      item.append(actions);
      if (cardFeedback?.id === rule.id) {
        const status = node('p', cardFeedback.message, 'job-result');
        status.setAttribute('role', 'status');
        status.dataset.error = String(cardFeedback.error);
        status.tabIndex = -1;
        item.append(status);
      }
      list.append(item);
    }
    if (activeRule && activeAction) document.getElementById(activeRule.id)
      ?.querySelector(`[data-op=${activeAction}]:enabled`)?.focus({preventScroll:true});
  }

  function channelChoices() {
    const all = data?.channels || [], select = fields.channel;
    const selected = draft.channel;
    const channel = all.find(item => channelKey(item) === selected);
    const filter = fields.channel_search.value.trim().toLocaleLowerCase('ru');
    const key = JSON.stringify([all, selected, filter]);
    if (key !== channelsKey) {
      channelsKey = key;
      select.replaceChildren(new Option('Выберите канал', ''));
      if (selected && !channel) {
        const [device, control] = JSON.parse(selected);
        select.append(new Option(`${device} · ${control} (недоступен)`, selected));
      }
      for (const item of all) {
        const value = channelKey(item), name = item.label || `${item.device} · ${item.control}`;
        if (value !== selected && !`${name} ${item.device} ${item.control}`.toLocaleLowerCase('ru').includes(filter)) continue;
        const option = new Option(name, value);
        option.disabled = item.eligible === false && value !== selected;
        select.append(option);
      }
      select.value = selected;
    }
    const pushbutton = channel?.type === 'pushbutton';
    const fixedEvent = pushbutton || channel?.activity_ready === true;
    byId('channel-event').hidden = fixedEvent;
    if (fixedEvent) fields.value.value = '1';
    byId('channel-note').textContent = channel?.eligible === false || (selected && !channel) ? 'Выберите другой канал. Этот канал недоступен.'
      : channel && (channel.error || channel.online === false || channel.fresh === false) ? 'Нет свежего сигнала. Правило сможет сработать после восстановления связи с каналом.'
      : channel?.activity_ready ? 'Запуск после активности, когда в комнате снова тихо и двери разрешают уборку.'
      : pushbutton ? 'Запуск при нажатии кнопки.' : channel ? 'Правило срабатывает после изменения сигнала.'
      : !all.length ? 'Контроллер пока не нашёл доступных переключателей, кнопок и датчиков.'
      : select.options.length === 1 ? 'По этому запросу ничего не найдено.' : '';
  }

  function roomChoices(map) {
    const list = byId('rooms'), names = Object.entries(map.rooms);
    const key = JSON.stringify(names);
    if (key !== roomsKey) {
      roomsKey = key;
      list.replaceChildren(...names.map(([id, name]) => {
        const field = button(name, () => {
          const room = Number(id);
          if (draft.rooms.has(room)) draft.rooms.delete(room);
          else draft.rooms.add(room);
          renderEditor();
        });
        field.dataset.room = id;
        field.prepend(node('span', '', 'automation-order'));
        return field;
      }));
    }
    const order = new Map([...draft.rooms].map((id, index) => [id, index + 1]));
    for (const field of list.children) {
      const position = order.get(Number(field.dataset.room));
      field.setAttribute('aria-pressed', String(Boolean(position)));
      if (position) field.setAttribute('aria-description', `Номер в задании — ${position}`);
      else field.removeAttribute('aria-description');
      field.firstChild.textContent = position || '';
      field.firstChild.hidden = !position;
    }
  }

  function renderShortcuts(map) {
    const items = (draft.shortcuts || []).filter(item => item.map_id === map?.id);
    const {shortcutID, shortcutRevision, shortcutDetail, shortcutError, shortcutLoading} = draft;
    const key = JSON.stringify([items, shortcutID]);
    if (key !== shortcutOptionsKey) {
      shortcutOptionsKey = key;
      const options = items.map(item => new Option(item.name, String(item.id)));
      if (shortcutID && !items.some(item => item.id === shortcutID))
        options.unshift(new Option('Ранее выбранный сценарий', String(shortcutID)));
      fields.shortcut.replaceChildren(new Option('Выберите сценарий', ''), ...options);
      fields.shortcut.value = String(shortcutID || '');
    }
    const changed = Boolean(shortcutDetail && shortcutDetail.revision !== shortcutRevision);
    const targets = shortcutDetail ? [...(shortcutDetail.whole ? ['Вся карта'] : []),
      ...shortcutDetail.rooms.map(id => map.rooms[id] || 'Комната № ' + id),
      ...(shortcutDetail.zones.length ? [`Зон — ${shortcutDetail.zones.length}`] : []),
      `Этапов — ${shortcutDetail.steps}`].join(' · ') : '';
    byId('shortcut-note').textContent = shortcutLoading ? 'Читаем сценарии Dreamehome…'
      : shortcutError || (changed ? 'Сценарий изменился в Dreamehome. Проверьте его этапы и подтвердите новую версию. ' + targets
        : targets || (items.length ? '' : 'Для этой карты пока нет сценариев. Создайте сценарий в Dreamehome и обновите список.'));
    fields.shortcut.disabled = shortcutLoading;
    byId('shortcut-refresh').disabled = shortcutLoading;
    byId('shortcut-accept').hidden = !changed;
    return Boolean(shortcutDetail && !changed && !shortcutLoading);
  }

  async function loadShortcuts(reload = false) {
    const current = draft, map = ui.map();
    if (!current || !sameMap(map, current.basis) || current.shortcutLoading) return;
    current.shortcutLoading = true;
    current.shortcutDetail = null;
    current.shortcutError = '';
    render();
    try {
      if (reload || !current.shortcuts) {
        const {items} = await fetchScenario('shortcuts');
        current.shortcuts = items;
        updateShortcutNames(items);
      }
      if (!current.shortcutID) return;
      const item = current.shortcuts.find(item => item.id === current.shortcutID && item.map_id === map.id);
      if (!item) throw new Error('Сценарий больше не доступен для этой карты. Выберите другой.');
      const detail = await fetchScenario('shortcuts/' + item.id);
      if (detail.map_id !== map.id || detail.name !== item.name || !detail.revision || !sameMap(ui.map(), current.basis))
        throw new Error('Карта или сценарий изменились. Обновите список сценариев.');
      current.shortcutDetail = detail;
      current.shortcutRevision ||= detail.revision;
    } catch (error) {
      current.shortcutError = error instanceof TypeError || error.name === 'TimeoutError'
        ? 'Нет ответа от Dreamehome. Обновите список сценариев.' : error.message;
    } finally {
      current.shortcutLoading = false;
      render();
    }
  }

  function updateShortcutNames(items) {
    shortcutNames.clear();
    for (const item of items) shortcutNames.set(item.id, item.name);
    render();
  }

  function latestRule() {
    return data?.rules.find(rule => rule.id === draft?.rule?.id);
  }

  function draftConflicts() {
    return Boolean(draft?.rule && latestRule()?.version !== draft.rule.version);
  }

  function renderEditor() {
    if (!draft) return;
    const map = ui.map(), kind = fields.kind.value;
    if (map && !draft.basis) draft.basis = mapBasis(map);
    const ready = sameMap(map, draft.basis);
    const otherMap = Boolean(draft.rule && map && draft.rule.job.map_id !== map.id);
    const useTime = fields.trigger.value === 'time';
    byId('time').hidden = !useTime;
    byId('channel').hidden = useTime;
    byId('timezone').textContent = clockReading();
    if (!useTime) channelChoices();
    byId('current-map').hidden = !map || ready || otherMap;
    byId('rooms').hidden = !ready || kind !== 'rooms';
    if (!byId('rooms').hidden) roomChoices(map);
    byId('shortcuts').hidden = !ready || kind !== 'shortcut';
    const shortcutReady = !byId('shortcuts').hidden && renderShortcuts(map);
    const pick = byId('pick-zones');
    pick.hidden = !ready || kind !== 'zone';
    pick.textContent = mapVisit ? 'Вернуться к выбору зон' : draft.zones.length ? 'Изменить зоны на карте' : 'Выбрать зоны на карте';
    pick.disabled = Boolean(pendingMapExit) || (!mapVisit && !ui.canPickZones());
    byId('target-note').textContent = !map ? 'Карта недоступна. Выбранные ранее комнаты и зоны сохранены в черновике.'
      : otherMap ? 'Правило относится к другой карте. Для этой карты добавьте новое правило.'
      : !ready ? 'Карта изменилась. Выберите задание на текущей карте.'
      : mapVisit ? 'Выбор зон открыт на вкладке «Карта». Примените зоны или вернитесь без изменений.'
      : kind === 'rooms' ? (draft.rooms.size ? targetText({kind, map_id:map.id, rooms:[...draft.rooms]}, map)
        : 'Нажимайте комнаты в порядке уборки. Повторное нажатие снимает выбор.')
      : kind === 'zone' ? (draft.zones.length ? `Зон выбрано — ${draft.zones.length}` : 'Нарисуйте одну или несколько зон.') : '';
    const manual = kind === 'zone' || (kind === 'rooms' && fields.genius.value === '0');
    byId('genius').hidden = kind !== 'rooms';
    byId('tuning').hidden = !manual;
    byId('tuning-note').textContent = kind === 'all' ? 'Робот использует настройки Dreamehome на момент запуска.'
      : kind === 'shortcut' ? 'Этапы, режим уборки и параметры заданы в выбранном сценарии Dreamehome.'
      : kind === 'zone' ? 'Для уборки зон выключите CleanGenius в настройках робота.'
      : manual ? 'Правило проверяет, что CleanGenius выключен к моменту запуска.'
      : 'Робот сам выбирает параметры уборки. Правило проверяет, что выбранный режим CleanGenius включён к моменту запуска.';
    byId('fields').disabled = writing;
    fields.trigger[0].disabled = fields.trigger[1].disabled = Boolean(mapVisit);
    for (const input of fields.kind) input.disabled = Boolean(mapVisit);
    const conflict = draftConflicts(), latest = latestRule();
    byId('conflict').hidden = !conflict;
    if (conflict) {
      const note = latest?.enabled ? 'Правило включили в другом окне. Чтобы изменить его, вернитесь к правилу и выключите его.'
        : latest ? 'Правило изменилось в другом окне. Ваш черновик открыт. Можно вернуться к актуальной версии.'
        : 'Правило удалили в другом окне. Ваш черновик открыт.';
      const feedback = byId('conflict-note');
      if (feedback.textContent !== note) feedback.textContent = note;
      const open = byId('conflict-open');
      open.textContent = latest?.enabled ? 'Показать актуальное правило' : latest ? 'Открыть актуальную версию' : 'Вернуться к списку';
      open.disabled = writing || unavailable || Boolean(mapVisit);
    }
    byId('save').disabled = writing || unavailable || !ready || Boolean(mapVisit) || conflict || (kind === 'shortcut' && !shortcutReady);
    byId('cancel').disabled = writing;
  }

  function render() {
    if (mapVisit) {
      mapAccept.disabled = Boolean(pendingMapExit) || !sameMap(ui.map(), draft.basis) || !ui.canAcceptZones() || !ui.zones()?.length;
      mapCancel.disabled = Boolean(pendingMapExit);
      byId('map-note').textContent = ui.map() ? 'Эти зоны будут перенесены в правило. Уборка не начнётся.'
        : 'Карта недоступна. Можно вернуться в черновик правила.';
    }
    if (host.hidden) return;
    byId('refresh').disabled = Boolean(reading) || writing;
    const add = byId('add');
    add.hidden = Boolean(draft);
    add.disabled = !data || unavailable || writing;
    byId('note').textContent = unavailable ? 'Нет связи с разделом автоматизаций WB. Нажмите «Обновить».'
      : !data ? 'Загружаем правила с контроллера…'
      : data.allow_commands !== true ? 'Разрешите управление в настройках драйвера WB, чтобы включать правила.'
      : data.rules.length ? '' : 'Правил пока нет. Добавьте запуск по времени или по сигналу WB.';
    byId('note').hidden = !byId('note').textContent;
    renderRules();
    renderEditor();
  }

  async function load() {
    if (reading) return;
    reading = request();
    render();
    try {
      const result = await reading;
      if (!Array.isArray(result.rules) || !Array.isArray(result.channels)) throw new Error('rules');
      data = result;
      unavailable = false;
    } catch { unavailable = true; }
    finally { reading = null; loadedAt = Date.now(); render(); }
  }

  async function perform(payload, done, feedback) {
    if (writing || unavailable) return;
    writing = true;
    feedback(({save:'Сохраняем правило…', preview:'Проверяем условия…', enable:'Меняем состояние правила…',
      delete:'Удаляем правило…'})[payload.op], false);
    render();
    let response;
    try { response = await request(payload); }
    catch (error) {
      const message = error instanceof TypeError || ['TimeoutError', 'SyntaxError'].includes(error.name)
        ? 'Нет ответа от WB. Обновите список и проверьте правило перед повтором.' : error.message;
      feedback(message, true);
    } finally {
      if (reading) await reading.catch(() => {});
      await load();
      writing = false;
      if (response) done(response);
      render();
    }
  }

  function focusRule(id, op = 'preview') {
    const item = byId(`rule-${id}`), status = item?.querySelector('[role=status]');
    const control = item?.querySelector(`[data-op=${op}]:enabled`) || status;
    (status || item)?.scrollIntoView({block:'nearest'});
    if (control) control.focus({preventScroll:true});
    else {
      const feedback = byId('result');
      feedback.tabIndex = -1;
      if (feedback.hidden) byId('add').focus();
      else feedback.focus();
    }
  }

  async function changeRule(rule, op) {
    if (writing || unavailable || draft) return;
    const {id, version, name, enabled} = rule;
    if (op === 'enable' && !enabled && !await ui.confirm('Включить правило?',
      `«${name}» будет автоматически запускать уборку.\n${triggerText(rule.trigger)} · ${targetText(rule.job, ui.map())}`, 'Включить')) return;
    if (op === 'delete' && !await ui.confirm('Удалить правило?', `«${name}» будет удалено с контроллера.`, 'Удалить', true)) return;
    report();
    const feedback = (message, error = false) => { cardFeedback = {id, message, error}; };
    await perform({op, id, version, ...(op === 'enable' ? {enabled: !enabled} : {})}, result => {
      const message = op === 'preview' ? result.message || 'Условия проверены. Уборка не запускалась.'
        : op === 'delete' ? 'Правило удалено.' : enabled ? 'Правило выключено.' : 'Правило включено.';
      if (op === 'delete') { cardFeedback = null; report(message); }
      else feedback(message);
    }, feedback);
    focusRule(id, op);
  }

  function openEditor(rule) {
    if (draft || writing || unavailable || rule?.enabled) return;
    form.reset();
    const job = rule?.job, trigger = rule?.trigger;
    draft = {rule, basis: job ? {id:job.map_id, revision:job.revision} : mapBasis(ui.map()),
      rooms: new Set(job?.rooms || []), zones: jobZones(job), channel: trigger?.kind === 'channel' ? channelKey(trigger) : '',
      shortcutID:job?.shortcut_id, shortcutRevision:job?.shortcut_revision};
    fields.name.value = rule?.name || '';
    fields.kind.value = job?.kind || 'all';
    fields.trigger.value = trigger?.kind || 'time';
    clockOptions(trigger);
    if (trigger?.kind === 'time') {
      fields.time.value = trigger.time;
      for (const weekday of fields.weekday) weekday.checked = trigger.weekdays.includes(Number(weekday.value));
    }
    if (trigger?.kind === 'channel') {
      fields.value.value = trigger.value;
      fields.cooldown.value = trigger.cooldown_minutes;
    }
    fields.genius.value = job?.expected_cleangenius ?? ui.cleanGenius() ?? 0;
    for (const name of tuningNames) fields[name].value = job?.[name] ?? (name === 'repeats' ? 1 : '');
    byId('editor-title').textContent = rule ? 'Изменить правило' : 'Новое правило';
    form.hidden = false;
    cardFeedback = null;
    report();
    report('', false, 'form-result');
    render();
    if (fields.kind.value === 'shortcut') void loadShortcuts();
    fields.name.focus();
  }

  function closeEditor(focus = true) {
    draft = null;
    form.hidden = true;
    if (focus) requestAnimationFrame(() => (byId('add').disabled ? byId('refresh') : byId('add')).focus());
  }

  byId('conflict-open').addEventListener('click', async () => {
    if (byId('conflict-open').disabled || !draftConflicts()) return;
    const current = draft;
    if (!await ui.confirm('Закрыть черновик?', 'Несохранённые изменения в черновике будут отброшены.', 'Закрыть черновик')) return;
    if (current !== draft || unavailable) return;
    const latest = latestRule();
    closeEditor(false);
    if (latest && !latest.enabled) openEditor(latest);
    else {
      render();
      if (latest) focusRule(latest.id, 'enable');
      else byId('add').focus();
    }
  });

  function triggerRequest() {
    if (fields.trigger.value === 'time') {
      const days = [...fields.weekday].filter(day => day.checked).map(day => Number(day.value));
      if (!fields.time.value || !days.length) throw new Error('Укажите время и хотя бы один день недели.');
      const timezone = fields.clock.value;
      return {kind:'time', time:fields.time.value, weekdays:days, ...(timezone ? {timezone} : {})};
    }
    const channel = data.channels.find(item => channelKey(item) === draft.channel && item.eligible !== false);
    if (!channel) throw new Error('Выберите доступный канал WB.');
    const pause = fields.cooldown.valueAsNumber;
    if (!Number.isInteger(pause) || pause < 1 || pause > 1440) throw new Error('Укажите паузу от 1 до 1440 минут.');
    return {kind:'channel', device:channel.device, control:channel.control, value:Number(fields.value.value), cooldown_minutes:pause};
  }

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!draft || byId('save').disabled) return;
    try {
      const name = fields.name.value.trim(), kind = fields.kind.value;
      if (!name) throw new Error('Введите название правила.');
      const trigger = triggerRequest();
      const tuning = Object.fromEntries(tuningNames.map(key => [key, fields[key].value]));
      const mode = kind === 'rooms' ? Number(fields.genius.value) : null;
      const job = kind === 'shortcut' ? {kind, map_id:draft.basis.id, revision:draft.basis.revision,
        shortcut_id:draft.shortcutID, shortcut_revision:draft.shortcutRevision}
        : jobRequest('start', ui.map(), {kind, rooms:draft.rooms, zones:draft.zones}, tuning, mode);
      if (!job) throw new Error(kind === 'rooms' ? 'Выберите хотя бы одну комнату в списке.' : 'Выберите зоны на карте.');
      delete job.action;
      const current = draft, rule = current.rule;
      void perform({op:'save', name, trigger, job, ...(rule ? {id:rule.id, version:rule.version} : {})}, result => {
        closeEditor(false);
        cardFeedback = {id:result.rule.id, message:'Правило сохранено выключенным. Можно проверить условия и включить.', error:false};
        requestAnimationFrame(() => focusRule(result.rule.id));
      }, (message, error) => report(message, error, 'form-result')).then(() => {
        if (draft === current && draftConflicts()) byId('conflict-open').focus();
      });
    } catch (error) { report(error.message, true, 'form-result'); }
  });

  function finishMapVisit({zones, changed, tab, discardRule, fromBack}) {
    if (zones && !changed && sameMap(ui.map(), draft.basis)) draft.zones = zones;
    const {previous} = mapVisit;
    mapVisit = null;
    ui.restore(previous, !changed);
    tab.click();
    if (discardRule) { closeEditor(); render(); }
    else if (tab.id === 'tab-scenarios') {
      requestAnimationFrame(() => {
        const action = changed ? byId('current-map') : byId('pick-zones');
        const focused = action.hidden || action.disabled ? fields.name : action;
        focused.scrollIntoView({block:'nearest'});
        focused.focus({preventScroll:true});
      });
    }
    report(changed ? 'Карта изменилась. Выберите зоны на текущей карте.'
      : fromBack ? 'Выбор зон закрыт. Черновик правила сохранён.' : '', changed, 'form-result');
  }

  function endVisit(useZones, changed = false, discardRule = false) {
    if (!mapVisit) return;
    if (pendingMapExit) {
      if (changed) pendingMapExit.changed = true;
      if (discardRule) pendingMapExit.discardRule = true;
      return;
    }
    const currentTab = document.querySelector('.view-tabs [aria-selected=true]');
    const tab = currentTab?.id !== 'tab-map' && currentTab ? currentTab : document.getElementById('tab-scenarios');
    const exit = {zones:useZones ? ui.zones() : null, changed, tab, discardRule};
    if (history.state?.dreameAutomationZone === mapVisit.sequence) {
      pendingMapExit = exit;
      render();
      history.back();
    } else finishMapVisit(exit);
  }

  function replaceExpiredMapVisit() {
    if (!history.state?.dreameAutomationZone) return;
    const {dreameAutomationZone, ...state} = history.state;
    history.replaceState(state, '', '#scenarios');
  }

  replaceExpiredMapVisit();
  window.addEventListener('popstate', () => {
    if (mapVisit) {
      if (history.state?.dreameAutomationZone === mapVisit.sequence) return;
      const exit = pendingMapExit || {tab:document.getElementById('tab-scenarios'), fromBack:true};
      pendingMapExit = null;
      finishMapVisit(exit);
    } else if (history.state?.dreameAutomationZone) {
      replaceExpiredMapVisit();
      document.getElementById('tab-scenarios').click();
    }
  });

  byId('pick-zones').addEventListener('click', () => {
    if (pendingMapExit) return;
    if (mapVisit) { ui.openMap(); return; }
    if (!sameMap(ui.map(), draft?.basis) || !ui.canPickZones()) return;
    mapVisit = {previous:ui.draft(), sequence:++mapVisitSequence};
    if (!ui.pickZones(draft.zones)) {
      endVisit(false);
      report('Сохранённые зоны не помещаются на карте. Выберите задание на текущей карте.', true, 'form-result');
      draft.basis = null;
      draft.zones = [];
      renderEditor();
      return;
    }
    // Keep temporary map navigation within the iframe's own history.
    history.pushState({...history.state, dreameAutomationZone:mapVisit.sequence}, '', '#map');
    ui.openMap();
  });
  byId('current-map').addEventListener('click', () => {
    draft.basis = mapBasis(ui.map());
    draft.rooms.clear(); draft.zones = [];
    report('', false, 'form-result');
    renderEditor();
    if (fields.kind.value === 'shortcut') void loadShortcuts(true);
  });
  byId('shortcut-refresh').addEventListener('click', () => loadShortcuts(true));
  byId('shortcut-accept').addEventListener('click', () => {
    draft.shortcutRevision = draft.shortcutDetail.revision;
    renderEditor();
  });
  mapAccept.addEventListener('click', () => { if (!mapAccept.disabled) endVisit(true); });
  mapCancel.addEventListener('click', () => endVisit(false));
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.defaultPrevented || !mapVisit || document.getElementById('view-map').hidden ||
        document.querySelector('dialog[open]')) return;
    event.preventDefault();
    endVisit(false);
  });
  byId('cancel').addEventListener('click', () => {
    if (mapVisit) endVisit(false, false, true);
    else { closeEditor(); render(); }
  });
  byId('add').addEventListener('click', () => openEditor());
  byId('refresh').addEventListener('click', () => load());
  fields.channel_search.addEventListener('input', channelChoices);
  form.addEventListener('change', event => {
    if (!draft) return;
    if (event.target === fields.channel) draft.channel = fields.channel.value;
    if (event.target === fields.shortcut) {
      draft.shortcutID = Number(fields.shortcut.value);
      draft.shortcutRevision = null;
      void loadShortcuts();
    } else if (event.target.name === 'kind' && event.target.value === 'shortcut') void loadShortcuts();
    renderEditor();
  });
  document.addEventListener('dreame:view', () => {
    if (!host.hidden && !writing && (!data || Date.now() - loadedAt > 15000)) void load();
    render();
  });
  setInterval(() => { if (!document.hidden && !host.hidden && !writing && !document.getElementById('confirmation').open) void load(); }, 15000);
  return {render, updateShortcutNames, mapEditing: () => Boolean(mapVisit), mapChanged: () => endVisit(false, true)};
}
