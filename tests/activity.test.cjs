const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');

const script = fs.readFileSync(path.join(__dirname, '../src/activity.js'), 'utf8');
const motion = 'msw/Current Motion';
const kettle = 'power/Kettle';
const stove = 'power/Stove';
const doors = ['contacts/Door 1', 'contacts/Door 2', 'contacts/Door 3'];
const profile = {
  id: 'kitchen', name: 'Кухня', motion: { source: motion, active: 1 },
  motion_count: 2, window_minutes: 1, quiet_seconds: 2,
};
const topic = (source) => '/devices/' + source.replace('/', '/controls/');

function stand(config = { profiles: [profile] }) {
  const subscriptions = new Map();
  const devices = new Map();
  const timers = new Map();
  const warnings = [];
  const writes = [];
  const controlErrors = new Map();
  const deviceErrors = new Map();
  const values = new Map();
  const probes = [];
  let time = 0;
  let clockOffset = 0;
  let nextTimer = 0;
  let echoProbe = true;
  vm.runInNewContext(script, {
    Date: { now: () => time + clockOffset },
    readConfig: (file) => {
      assert.equal(file, '/mnt/data/etc/wb-mqtt-dreame/activity.json');
      if (config === null) throw new Error('missing');
      return config;
    },
    defineVirtualDevice: (id, definition) => {
      assert.equal(devices.has(id), false);
      devices.set(id, definition);
    },
    dev: new Proxy({}, { set: (_, key, value) => {
      assert.match(key, /^dreame_activity_[a-z][a-z0-9_]*\/status$/);
      writes.push({ key, value, time });
      return true;
    } }),
    trackMqtt: (name, callback) => {
      assert.ok(/^\/devices\/[^/]+\/(?:controls\/[^/]+(?:\/meta(?:\/error)?)?|meta(?:\/error)?)$/.test(name) ||
        /^\/wbrules\/dreame_activity\/[a-z][a-z0-9_]*\/probe$/.test(name));
      if (!subscriptions.has(name)) subscriptions.set(name, []);
      subscriptions.get(name).push(callback);
    },
    publish: (name, value, qos, retained) => {
      assert.equal(qos, 0);
      assert.equal(retained, false);
      if (name.startsWith('/wbrules/dreame_activity/')) {
        probes.push({ name, value });
        if (echoProbe) send(name, value, false);
        return;
      }
      const channel = /^\/devices\/(dreame_activity_[a-z][a-z0-9_]*)\/controls\/ready$/.exec(name);
      assert.ok(channel);
      assert.match(value, /^[01]$/);
      writes.push({ key: channel[1] + '/ready', value: value === '1', time });
    },
    getDevice: (id) => ({ getError: () => deviceErrors.get(id) || '' }),
    getControl: (id) => values.has(id) && ({
      getError: () => controlErrors.get(id) || '', getValue: () => values.get(id),
    }),
    setTimeout: (callback, delay) => {
      assert.ok(delay > 0);
      timers.set(++nextTimer, { callback, at: time + delay });
      return nextTimer;
    },
    clearTimeout: (id) => timers.delete(id),
    log: { warning: (message) => warnings.push(message) },
  });

  function wait(ms) {
    const until = time + ms;
    while (true) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (!next || next[1].at > until) break;
      const [id, task] = next;
      time = task.at;
      timers.delete(id);
      task.callback();
    }
    time = until;
  }

  function send(name, value, retained) {
    for (const callback of subscriptions.get(name) || []) {
      callback({ topic: name, value, retained, qos: 1 });
    }
  }

  function emit(source, value, retained = false, typed = value) {
    values.set(source, typed);
    send(topic(source), String(value), retained);
  }

  function sample(source, value, retained, typed) {
    emit(source, value, retained, typed);
    wait(350);
  }

  function cycle(source = motion, high = '1', low = '0') {
    sample(source, high);
    sample(source, low);
  }

  function error(source, flag, notify = true) {
    const channel = source.includes('/');
    (channel ? controlErrors : deviceErrors).set(source, flag);
    if (notify) send((channel ? topic(source) : '/devices/' + source) + '/meta/error', flag, false);
  }

  function metadata(source, payload, retained = false) {
    send((source.includes('/') ? topic(source) : '/devices/' + source) + '/meta', payload, retained);
  }

  function pulses(id = 'kitchen') {
    return writes.filter(({ key }) => key === 'dreame_activity_' + id + '/ready').map(({ value }) => value);
  }

  function status(id = 'kitchen') {
    return writes.findLast(({ key }) => key === 'dreame_activity_' + id + '/status')?.value;
  }

  return {
    subscriptions, devices, timers, warnings, wait, emit, sample, cycle, error, metadata, pulses, status,
    setValue: (key, value) => values.set(key, value),
    setClockOffset: (offset) => { clockOffset = offset; },
    setProbeEcho: (enabled) => { echoProbe = enabled; },
    replyToLastProbe: (retained) => {
      const { name, value } = probes.at(-1);
      send(name, value, retained);
    },
  };
}

test('empty configuration is inert and invalid profiles cannot create subscriptions', () => {
  const invalid = [
    { ...profile, id: 'MixedCase' },
    { ...profile, motion: { source: 'm/#', active: 1 } },
    { ...profile, motion: { source: 'dreame_activity_other/ready', active: 1 } },
    { ...profile, motion: { source: motion, active: 1, on_at: 20, off_at: 10 } },
    { ...profile, motion: { source: motion, on_at: 10, off_at: 20 } },
    { ...profile, doors: [{ source: motion, closed: 1 }] },
    { ...profile, motion_count: 101 },
    { ...profile, appliances: [{ source: stove, active: 1 }], appliance_min: 2 },
  ];
  assert.equal(stand({ profiles: [] }).warnings.length, 0);
  for (const config of [null, {}, ...invalid.map((item) => ({ profiles: [item] })),
    { profiles: [profile, profile] }, { profiles: new Array(17).fill(profile) }]) {
    const kit = stand(config);
    assert.equal(kit.devices.size, 0);
    assert.equal(kit.subscriptions.size, 0);
    assert.equal(kit.timers.size, 0);
  }
});

test('tracks a stable binary front and emits one read-only ready pulse per episode', () => {
  const kit = stand();
  const ready = kit.devices.get('dreame_activity_kitchen').cells.ready;
  assert.equal(ready.type, 'switch');
  assert.equal(ready.readonly, true);
  assert.equal(ready.forceDefault, true);
  assert.equal(ready.value, false);
  kit.sample(motion, '0', true, false);
  kit.cycle();
  assert.match(kit.status(), /1 из 2/);
  kit.cycle();
  assert.match(kit.status(), /Ждём тишину/);
  kit.wait(1900);
  assert.deepEqual(kit.pulses(), []);
  kit.wait(100);
  assert.deepEqual(kit.pulses(), [true]);
  assert.match(kit.status(), /готовности передано/);
  kit.wait(60000);
  assert.deepEqual(kit.pulses(), [true, false]);
  kit.cycle();
  kit.wait(5000);
  assert.deepEqual(kit.pulses(), [true, false]);
  kit.cycle();
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), [true, false, true]);
});

test('retained and first unretained samples are baselines, duplicates or bounce are not fronts', () => {
  const kit = stand();
  kit.sample(motion, '1');
  kit.sample(motion, '1');
  kit.sample(motion, '0');
  kit.emit(motion, '1');
  kit.wait(100);
  kit.sample(motion, '0');
  kit.sample(motion, '1', true);
  kit.sample(motion, '1');
  kit.sample(motion, '0');
  kit.cycle();
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), []);
  kit.cycle();
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), [true]);
});

test('fresh activity during quiet restarts the full wait', () => {
  const kit = stand({ profiles: [{ ...profile, motion_count: 1 }] });
  kit.sample(motion, '0');
  kit.cycle();
  kit.wait(1400);
  kit.sample(motion, '1');
  kit.wait(2000);
  assert.match(kit.status(), /окончания движения/);
  assert.deepEqual(kit.pulses(), []);
  kit.sample(motion, '0');
  kit.wait(1900);
  assert.deepEqual(kit.pulses(), []);
  kit.wait(100);
  assert.deepEqual(kit.pulses(), [true]);
});

test('window evidence expires and an elapsed quiet time can exceed the evidence window', () => {
  const kit = stand({ profiles: [{ ...profile, quiet_seconds: 65 }] });
  kit.sample(motion, '0');
  kit.cycle();
  kit.wait(60000);
  assert.match(kit.status(), /0 из 2/);
  kit.cycle();
  kit.wait(66000);
  assert.deepEqual(kit.pulses(), []);
  kit.cycle();
  kit.cycle();
  kit.wait(65000);
  assert.deepEqual(kit.pulses(), [true]);
});

test('each appliance counts once in the same window and all working appliances postpone quiet', () => {
  const kit = stand({ profiles: [{
    ...profile,
    appliances: [{ source: kettle, on_at: 70, off_at: 10 }, { source: stove, active: 0 }],
    appliance_min: 2,
  }] });
  kit.sample(motion, '0', true);
  kit.sample(kettle, '1', true);
  kit.sample(stove, '1', true);
  kit.cycle();
  kit.cycle();
  kit.cycle(kettle, '80', '3');
  kit.cycle(kettle, '75', '3');
  kit.wait(3000);
  assert.match(kit.status(), /Приборы: 1 из 2/);
  assert.deepEqual(kit.pulses(), []);
  kit.sample(stove, '0');
  kit.wait(62000);
  assert.match(kit.status(), /Работает прибор/);
  assert.deepEqual(kit.pulses(), []);
  kit.sample(stove, '1');
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), [true]);
});

test('a stale appliance activation and an appliance already active on startup cannot qualify', () => {
  const kit = stand({ profiles: [{ ...profile, motion_count: 1,
    appliances: [{ source: kettle, active: 1 }], appliance_min: 1 }] });
  kit.sample(motion, '0', true);
  kit.sample(kettle, '1', true);
  kit.cycle();
  kit.sample(kettle, '0');
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), []);
  kit.wait(60000);
  kit.cycle(kettle);
  kit.wait(60000);
  kit.cycle();
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), []);
  kit.cycle(kettle);
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), [true]);
});

test('numeric hysteresis keeps the last known state in the deadband', () => {
  const kit = stand({ profiles: [{ ...profile, motion: { source: motion, on_at: 60, off_at: 20 } }] });
  kit.sample(motion, '25', true, 25);
  assert.match(kit.status(), /Нет достоверных данных/);
  kit.sample(motion, '61', false, 61);
  kit.sample(motion, '19', false, 19);
  kit.emit(motion, '61');
  kit.wait(100);
  kit.sample(motion, '22', false, 22);
  kit.sample(motion, '99', false, 99);
  kit.sample(motion, '20', false, 20);
  assert.match(kit.status(), /1 из 2/);
  kit.sample(motion, '60', false, 60);
  kit.sample(motion, '21', false, 21);
  kit.wait(3000);
  assert.deepEqual(kit.pulses(), []);
  kit.sample(motion, '20', false, 20);
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), [true]);
});

test('all closed doors consume the episode, one open door allows a fresh one', () => {
  const kit = stand({ profiles: [{ ...profile, motion_count: 1, doors: doors.map((source, i) => ({
    source, closed: i === 1 ? 1 : 0,
  })) }] });
  kit.sample(motion, '0');
  doors.forEach((source, i) => kit.sample(source, i === 1 ? '1' : '0', true));
  kit.cycle();
  kit.wait(2000);
  assert.match(kit.status(), /Все выбранные двери закрыты/);
  assert.deepEqual(kit.pulses(), []);
  kit.sample(doors[0], '1');
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), []);
  kit.cycle();
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), [true]);
  kit.emit(doors[0], '0');
  assert.deepEqual(kit.pulses(), [true, false]);
});

test('an unknown door, later error or changed driver snapshot prevents ready', () => {
  for (const beforeTimeout of [
    (kit) => kit.emit(doors[0], 'unknown'),
    (kit) => kit.error(doors[0], 'r'),
    (kit) => kit.error('contacts', 'p'),
    (kit) => kit.error(doors[0], 'r', false),
    (kit) => kit.setValue(doors[0], '0'),
    (kit) => kit.setValue(motion, '1'),
  ]) {
    const kit = stand({ profiles: [{ ...profile, motion_count: 1, doors: [{ source: doors[0], closed: 0 }] }] });
    kit.sample(motion, '0');
    kit.sample(doors[0], '1', true);
    kit.cycle();
    beforeTimeout(kit);
    kit.wait(2000);
    assert.deepEqual(kit.pulses(), []);
    assert.match(kit.status(), /Нет достоверных данных/);
  }
});

test('replays, reboot and driver initialization never release an old episode', () => {
  const config = { profiles: [{ ...profile, motion_count: 1 }] };
  for (const reset of [
    (kit) => kit.sample(motion, '0', true),
    (kit) => { kit.metadata('msw', '{"driver":"wb-mqtt-serial"}'); kit.sample(motion, '0'); },
    (kit) => { kit.metadata(motion, '{"type":"switch"}'); kit.sample(motion, '0'); },
    (kit) => { kit.error(motion, 'r'); kit.error(motion, ''); kit.sample(motion, '0'); },
    (kit) => kit.setClockOffset(-60000),
  ]) {
    const kit = stand(config);
    kit.sample(motion, '0', true);
    kit.cycle();
    reset(kit);
    kit.wait(5000);
    assert.deepEqual(kit.pulses(), []);
  }
  const restarted = stand(config);
  restarted.sample(motion, '0', true);
  restarted.wait(5000);
  assert.deepEqual(restarted.pulses(), []);
  restarted.cycle();
  restarted.wait(2000);
  assert.deepEqual(restarted.pulses(), [true]);
});

test('new movement, errors, or a reconnect retract a still-live ready pulse', () => {
  for (const revoke of [
    (kit) => kit.emit(motion, '1'),
    (kit) => kit.error(motion, 'r'),
    (kit) => kit.emit(motion, '0', true),
  ]) {
    const kit = stand({ profiles: [{ ...profile, motion_count: 1 }] });
    kit.sample(motion, '0');
    kit.cycle();
    kit.wait(2000);
    revoke(kit);
    assert.deepEqual(kit.pulses(), [true, false]);
    kit.wait(60000);
    assert.deepEqual(kit.pulses(), [true, false]);
  }
});

test('a missing or retained connectivity reply cannot turn into a delayed ready', () => {
  const kit = stand({ profiles: [{ ...profile, motion_count: 1 }] });
  kit.sample(motion, '0', true);
  kit.setProbeEcho(false);
  kit.cycle();
  kit.wait(2000);
  kit.replyToLastProbe(true);
  assert.deepEqual(kit.pulses(), []);
  kit.wait(500);
  assert.match(kit.status(), /Связь с MQTT не подтверждена/);
  kit.replyToLastProbe(false);
  assert.deepEqual(kit.pulses(), []);
  kit.setProbeEcho(true);
  kit.cycle();
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), [true]);
});

test('motion observed while a connectivity probe is pending cancels the offer', () => {
  const kit = stand({ profiles: [{ ...profile, motion_count: 1 }] });
  kit.sample(motion, '0', true);
  kit.setProbeEcho(false);
  kit.cycle();
  kit.wait(2000);
  kit.sample(motion, '1');
  kit.replyToLastProbe(false);
  assert.deepEqual(kit.pulses(), []);
  kit.setProbeEcho(true);
  kit.sample(motion, '0');
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), [true]);
});

test('several profiles sharing a sensor maintain independent polarity, thresholds and output', () => {
  const other = { ...profile, id: 'hall', name: 'Коридор', motion: { source: motion, active: 0 }, motion_count: 1 };
  const kit = stand({ profiles: [profile, other] });
  kit.sample(motion, '0', true);
  kit.cycle();
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), []);
  assert.deepEqual(kit.pulses('hall'), []);
  kit.sample(motion, '1');
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), []);
  assert.deepEqual(kit.pulses('hall'), [true]);
  kit.sample(motion, '0');
  kit.wait(2000);
  assert.deepEqual(kit.pulses(), [true]);
  assert.deepEqual(kit.pulses('hall'), [true, false]);
});
