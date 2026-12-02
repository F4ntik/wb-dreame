const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const web = path.resolve(__dirname, '../web');
const samples = [
  {device:'entrance_io', control:'Door', device_label:'Прихожая', control_label:'Датчик входной двери', type:'alarm'},
  {device:'entrance_panel', control:'Clean', device_label:'Прихожая', control_label:'Кнопка уборки', type:'pushbutton'},
  {device:'apartment', control:'Away', device_label:'Дом', control_label:'Никого нет дома', type:'switch'},
  {device:'balcony', control:'Door', device_label:'Балкон', control_label:'Датчик двери', type:'alarm', online:false},
].map(item => ({online:true, eligible:true, ...item, fresh:item.online !== false, error:item.online === false ? 'r' : '',
  label:`${item.device_label} · ${item.control_label}`}));

const rooms = {1:'Гостиная', 2:'Кухня', 3:'Кабинет', 4:'Прихожая', 5:'Спальня', 6:'Ванная', 7:'Гардероб'};
const shapes = ['M880 1220h570V700h2790v2490H880z', 'M4240 700h2040v2490H4240z', 'M6280 700h1760v2490H6280z',
  'M880 3190h7160v900H880z', 'M880 4090h3440v1810H880z', 'M4320 4090h1690v1810H4320z', 'M6010 4090h2030v1810H6010z'];
const colors = ['#9edcca', '#f4ce9d', '#b0cff1', '#e4daa3', '#d7c4f0', '#9edde9', '#edb9c5'];
const map = {id:1, revision:'a'.repeat(64), bounds:[0, -6500, 9000, 0], rooms, units_per_metre:1000,
  svg:`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 9000 6500">${shapes.map((d, index) =>
    `<path data-room="${index + 1}" fill="${colors[index]}" stroke="#627870" stroke-width="35" d="${d}"/>`).join('')}</svg>`,
  floor:{grid_size:50, runs:Array.from({length:104}, (_, index) => [-5900 + index * 50, 880, 8040])}};
const builtInFixture = {
  state:{online:true, allow_commands:true, model:'Dreame L40s Pro Ultra', state:'CHARGING_COMPLETED', state_title:'Заряжен',
    battery:100, dock_status:'docked', cleangenius:0, map, job_availability:{start:true}},
  zones:[[6320, -3980, 7130, -3350]], schedules:{allow_commands:true},
};

function demo({empty = false} = {}) {
  const fixture = process.env.DREAME_DEMO_FIXTURE ? require(path.resolve(process.env.DREAME_DEMO_FIXTURE)) : builtInFixture;
  const state = structuredClone(fixture.state);
  state.room_names = {'2':{key:'a'.repeat(64), alias:'Кухня-столовая'}};
  const basis = {map_id:state.map.id, revision:state.map.revision};
  const posts = [];
  const shortcut = {id:26, name:'После ужина', map_id:state.map.id, revision:'b'.repeat(64),
    whole:false, rooms:[2], zones:[], steps:2};
  const store = {offline:false, channels:samples, allow_commands:true, shortcut, rules:empty ? [] : [
    {id:'a'.repeat(32), version:1, name:'Прихожая после закрытия двери', enabled:true,
      trigger:{kind:'channel', device:'entrance_io', control:'Door', value:0, cooldown_minutes:30},
      job:{kind:'zone', ...basis, zone:fixture.zones[0], repeats:1},
      last_run:{at:'2026-12-02T08:45:00+03:00', status:'skipped', reason:'Робот уже убирает.', request_id:'demo'}},
    {id:'b'.repeat(32), version:1, name:'Кухня после завтрака', enabled:false,
      trigger:{kind:'time', time:'09:15', weekdays:[1, 2, 3, 4, 5]},
      job:{kind:'rooms', ...basis, rooms:[2, 1], expected_cleangenius:0, suction:2, water:1, repeats:2}, last_run:null},
  ]};
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost'), route = url.pathname;
    const json = (body, status = 200) => res.writeHead(status, {'Content-Type':'application/json; charset=utf-8'}).end(JSON.stringify(body));
    const send = (body, mime) => res.writeHead(200, {'Content-Type':mime}).end(body);
    if (req.method === 'POST') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      posts.push({route, body});
      if (route !== '/dreame/api/automations') return json({message:'Эта операция недоступна на стенде.'}, 405);
      if (req.headers['x-dreame-request'] !== '1') return json({message:'Не хватает заголовка.'}, 403);
      if (store.offline) return json({message:'Сервис недоступен.'}, 503);
      const current = store.rules.find(rule => rule.id === body.id);
      if (body.id && (!current || current.version !== body.version)) return json({message:'Правило уже изменилось.'}, 409);
      if (body.op === 'save' && !current?.enabled) {
        const {name, trigger, job} = body;
        const rule = {id:current?.id ?? String(posts.length).padStart(32, '0'), version:(current?.version || 0) + 1,
          name, trigger, job, enabled:false, last_run:current?.last_run || null};
        if (current) store.rules.splice(store.rules.indexOf(current), 1, rule);
        else store.rules.push(rule);
        return json({rule});
      }
      if (body.op === 'enable' && (store.allow_commands || !body.enabled)) {
        current.enabled = body.enabled; current.version += 1;
        return json({rule:current});
      }
      if (body.op === 'preview') return json({status:'preview', message:'Карта, цель и параметры проверены. Уборка не запущена.'});
      if (body.op === 'delete') {
        store.rules.splice(store.rules.indexOf(current), 1);
        return json({deleted:body.id});
      }
      return json({message:'Проверьте параметры правила.'}, 400);
    }
    if (route === '/devices') return send('<!doctype html><meta charset="utf-8"><title>Устройства WB</title><h1>Устройства WB</h1><a href="/host">Пылесос</a>', 'text/html; charset=utf-8');
    if (route === '/host' || route === '/') {
      const theme = ['light', 'dark', 'bootstrap'].find(name => name === url.searchParams.get('theme')) || 'light';
      return send(`<!doctype html><html lang="ru" data-theme="${theme}"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Демонстрация панели WB</title><style>body{margin:0}iframe{width:100%;height:100dvh;border:0;display:block}</style><iframe title="Пылесос" src="/dreame/#scenarios"></iframe>`, 'text/html; charset=utf-8');
    }
    if (route === '/dreame/') return send(await fs.readFile(path.join(web, 'index.html')), 'text/html; charset=utf-8');
    const file = route.match(/^\/dreame\/([\w-]+\.(js|css))$/);
    if (file) {
      try { return send(await fs.readFile(path.join(web, file[1])), file[2] === 'css' ? 'text/css' : 'text/javascript'); }
      catch { return res.writeHead(404).end(); }
    }
    if (route === '/dreame/api/state') return json(state);
    if (route === '/dreame/api/underlay' && fixture.plan) return send(fixture.plan, 'image/svg+xml');
    if (route === '/dreame/api/automations') return store.offline ? json({message:'Сервис недоступен.'}, 503)
      : json({rules:store.rules, channels:store.channels, allow_commands:store.allow_commands,
        timezone:'UTC', controller_time:'2026-12-02T07:03:00+00:00'});
    if (route === '/dreame/api/entrance') return json({status:'empty'});
    if (route === '/dreame/api/shortcuts') return json({items:store.shortcut ? [{id:store.shortcut.id, name:store.shortcut.name,
      map_id:store.shortcut.map_id}] : []});
    if (route === '/dreame/api/shortcuts/26' && store.shortcut) return json(store.shortcut);
    if (route === '/dreame/api/schedules') return json(fixture.schedules);
    return res.writeHead(404).end();
  });
  return {server, state, store, posts, basis};
}

if (require.main === module) {
  const port = Number(process.argv[2] || 49172);
  demo().server.listen(port, '127.0.0.1', () => console.log(`http://127.0.0.1:${port}/host`));
}
module.exports = {demo};
