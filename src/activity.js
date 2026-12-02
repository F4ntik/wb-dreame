(function () {
  "use strict";

  var DEVICE_PREFIX = "dreame_activity_";
  var WAITING = "Ждём данные датчиков";
  var SETTLE_MS = 300;
  var READY_MS = 60000;
  var PROBE_MS = 500;
  var config;

  try {
    config = readConfig("/mnt/data/etc/wb-mqtt-dreame/activity.json");
  } catch (err) {
    log.warning("Dreame: не удалось прочитать настройки сценариев активности.");
    return;
  }
  if (!config || !Array.isArray(config.profiles) || config.profiles.length > 16) {
    log.warning("Dreame: проверьте список сценариев активности.");
    return;
  }

  function numberWithin(value, min, max) {
    return typeof value === "number" && value >= min && value <= max;
  }

  function integer(value, min, max) {
    return numberWithin(value, min, max) && Math.floor(value) === value;
  }

  function validId(id) {
    return typeof id === "string" && id === id.trim() && /^[a-z][a-z0-9_]{0,31}$/.test(id);
  }

  function validProfile(profile) {
    if (!profile || !validId(profile.id) || typeof profile.name !== "string" ||
        !profile.name.trim() || profile.name.length > 80 || /[\u0000-\u001f\u007f]/.test(profile.name) ||
        !integer(profile.motion_count, 1, 100) || !integer(profile.window_minutes, 1, 1440) ||
        !integer(profile.quiet_seconds, 1, 86400)) return false;

    var appliances = profile.appliances === undefined ? [] : profile.appliances;
    var doors = profile.doors === undefined ? [] : profile.doors;
    var minimum = profile.appliance_min === undefined ? 0 : profile.appliance_min;
    if (!Array.isArray(appliances) || appliances.length > 16 || !integer(minimum, 0, appliances.length) ||
        !Array.isArray(doors) || doors.length > 16) return false;

    var sources = Object.create(null);
    function validBinding(binding, door) {
      if (!binding || typeof binding.source !== "string" || binding.source.length > 240 ||
          /[\u0000-\u001f\u007f]/.test(binding.source) || !/^[^/#+]+\/[^/#+]+$/.test(binding.source) ||
          binding.source.indexOf(DEVICE_PREFIX) === 0 || sources[binding.source]) return false;
      sources[binding.source] = true;
      var polarity = door ? binding.closed : binding.active;
      if ((door && binding.active !== undefined) || (!door && binding.closed !== undefined)) return false;
      if (door || polarity !== undefined) {
        return (polarity === 0 || polarity === 1) && binding.on_at === undefined && binding.off_at === undefined;
      }
      return numberWithin(binding.on_at, -1e9, 1e9) && numberWithin(binding.off_at, -1e9, 1e9) &&
        binding.on_at > binding.off_at;
    }
    return validBinding(profile.motion, false) &&
      appliances.every(function (binding) { return validBinding(binding, false); }) &&
      doors.every(function (binding) { return validBinding(binding, true); });
  }

  function classify(sensor, value, previous) {
    if (sensor.polarity !== undefined) {
      if (value === "0" || value === 0 || value === false) return sensor.polarity === 0;
      if (value === "1" || value === 1 || value === true) return sensor.polarity === 1;
      return null;
    }
    if (typeof value === "string" && value.length <= 64 && value === value.trim() &&
        /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value)) value = Number(value);
    if (typeof value !== "number" || !isFinite(value)) return null;
    if (value >= sensor.binding.on_at) return true;
    if (value <= sensor.binding.off_at) return false;
    return previous;
  }

  function startProfile(profile) {
    var deviceId = DEVICE_PREFIX + profile.id;
    var probeTopic = "/wbrules/dreame_activity/" + profile.id + "/probe";
    var readyTopic = "/devices/" + deviceId + "/controls/ready";
    var minimum = profile.appliance_min || 0;
    var windowMs = profile.window_minutes * 60000;
    var quietMs = profile.quiet_seconds * 1000;
    var deviceStates = Object.create(null);
    var motion = makeSensor(profile.motion, "motion");
    var appliances = (profile.appliances || []).map(function (binding) { return makeSensor(binding, "appliance"); });
    var doors = (profile.doors || []).map(function (binding) { return makeSensor(binding, "door"); });
    var activity = [motion].concat(appliances);
    var sensors = activity.concat(doors);
    var motions = [];
    var qualified = false;
    var quietTimer = null;
    var windowTimer = null;
    var readyTimer = null;
    var probe = null;
    var latestTime = null;
    var outcome = "";
    var status = WAITING;

    defineVirtualDevice(deviceId, {
      title: "Dreame · " + profile.name.trim(),
      cells: {
        ready: {type: "switch", title: "Эпизод завершён", value: false, readonly: true, forceDefault: true},
        status: {type: "text", title: "Состояние", value: status, readonly: true, forceDefault: true}
      }
    });

    function makeSensor(binding, role) {
      var parts = binding.source.split("/");
      var device = deviceStates[parts[0]];
      if (!device) {
        device = deviceStates[parts[0]] = {id: parts[0], topic: "/devices/" + parts[0], sensors: []};
      }
      var sensor = {
        binding: binding, role: role, device: device, topic: device.topic + "/controls/" + parts[1],
        polarity: role === "door" ? binding.closed : binding.active,
        observed: null, stable: null, settleTimer: null, hitAt: null
      };
      device.sensors.push(sensor);
      return sensor;
    }

    function setStatus(text) {
      if (text === status) return;
      status = text;
      dev[deviceId + "/status"] = text;
    }

    function lowerReady() {
      if (readyTimer === null) return;
      clearTimeout(readyTimer);
      expireReady();
    }

    function expireReady() {
      readyTimer = null;
      publish(readyTopic, "0", 0, false);
    }

    function stopQuiet() {
      if (quietTimer !== null) clearTimeout(quietTimer);
      quietTimer = null;
    }

    function stopWindow() {
      if (windowTimer !== null) clearTimeout(windowTimer);
      windowTimer = null;
    }

    function stopProbe() {
      if (probe !== null) clearTimeout(probe.timer);
      probe = null;
    }

    function clearEpisode() {
      motions.length = 0;
      appliances.forEach(function (sensor) { sensor.hitAt = null; });
      qualified = false;
      stopQuiet();
      stopWindow();
      stopProbe();
    }

    function now() {
      var current = Date.now();
      if (latestTime !== null && current < latestTime) {
        clearEpisode();
        outcome = "";
        lowerReady();
      }
      latestTime = current;
      return current;
    }

    function resetSensor(sensor) {
      if (sensor.settleTimer !== null) clearTimeout(sensor.settleTimer);
      sensor.settleTimer = null;
      sensor.observed = sensor.stable = null;
      clearEpisode();
      outcome = "";
      lowerReady();
    }

    function readSensor(sensor, previous) {
      try {
        var device = getDevice(sensor.device.id);
        var control = getControl(sensor.binding.source);
        if (device && control && device.getError() === "" && control.getError() === "") {
          return classify(sensor, control.getValue(), previous);
        }
      } catch (err) { /* A missing or unreadable channel cannot end an episode. */ }
      return null;
    }

    function doorsClosed(field) {
      return doors.length > 0 && doors.every(function (sensor) { return sensor[field] === true; });
    }

    function signalReady() {
      // Start the timer before publishing, so every path can lower the pulse.
      readyTimer = setTimeout(expireReady, READY_MS);
      // The virtual control retains the baseline 0. Only current subscribers
      // receive this pulse, so the driver's reconnect replay cannot resend it.
      publish(readyTopic, "1", 0, false);
    }

    function finishQuiet() {
      quietTimer = null;
      var at = now();
      if (!qualified) { evaluate(); return; }
      var token = at + "-" + Math.random();
      probe = {token: token, from: at, deadline: at + PROBE_MS};
      probe.timer = setTimeout(function () {
        probe = null;
        clearEpisode();
        outcome = "Связь с MQTT не подтверждена. Ждём новый эпизод";
        evaluate();
      }, PROBE_MS);
      // wb-rules keeps input values cached across a broker outage. A short
      // non-retained round trip avoids offering a completed episode offline.
      publish(probeTopic, token, 0, false);
    }

    function confirmQuiet(message) {
      var at = now();
      if (!probe || message.retained !== false || message.value !== probe.token ||
          at < probe.from || at > probe.deadline) return;
      if (!qualified) { evaluate(); return; }
      // trackMqtt and the driver cache are updated independently. Re-read all
      // device/control errors and current values before giving the go-ahead.
      var pending = sensors.some(function (sensor) { return sensor.settleTimer !== null; });
      var uncertain = sensors.filter(function (sensor) {
        return sensor.settleTimer === null &&
          (sensor.stable === null || readSensor(sensor, sensor.observed) !== sensor.stable);
      });
      var awake = activity.some(function (sensor) { return sensor.stable !== false; });
      var blocked = doorsClosed("stable");
      clearEpisode();

      if (uncertain.length) {
        uncertain.forEach(resetSensor);
      } else if (pending) {
        outcome = "Положение датчика меняется. Ждём новый эпизод";
      } else if (awake) {
        outcome = "";
      } else if (blocked) {
        outcome = "Все выбранные двери закрыты. Ждём новый эпизод";
      } else {
        outcome = "Событие готовности передано. Ждём новый эпизод";
        signalReady();
      }
      evaluate();
    }

    function evidence(at) {
      var oldest = at - windowMs;
      while (motions.length && motions[0] < oldest) motions.shift();
      var next = motions.length ? motions[0] + windowMs + 1 : Infinity;
      var count = 0;
      appliances.forEach(function (sensor) {
        if (sensor.hitAt === null) return;
        if (sensor.hitAt < oldest) {
          sensor.hitAt = null;
          return;
        }
        count += 1;
        next = Math.min(next, sensor.hitAt + windowMs + 1);
      });
      return {devices: count, expiration: next};
    }

    function evaluate() {
      var at = now();
      var missing = sensors.filter(function (sensor) { return sensor.stable === null; })[0];
      if (missing) {
        stopQuiet();
        stopWindow();
        setStatus("Нет достоверных данных: " + missing.binding.source);
        return;
      }

      if (!qualified) {
        var current = evidence(at);
        stopWindow();
        if (isFinite(current.expiration)) windowTimer = setTimeout(evaluate, current.expiration - at);
        setStatus(outcome || ("Движение: " + motions.length + " из " + profile.motion_count +
          (minimum ? ". Приборы: " + current.devices + " из " + minimum : "")));
        return;
      }

      var active = activity.filter(function (sensor) { return sensor.stable || sensor.observed; })[0];
      if (active) {
        stopQuiet();
        stopProbe();
        setStatus(active === motion ? "Ждём окончания движения" : "Работает прибор: " + active.binding.source);
        return;
      }
      if (quietTimer === null && probe === null) quietTimer = setTimeout(finishQuiet, quietMs);
      setStatus("Ждём тишину: " + profile.quiet_seconds + " с");
    }

    function activate(sensor, at) {
      outcome = "";
      if (qualified || sensors.some(function (input) { return input.stable === null; })) return;
      if (sensor === motion) {
        motions.push(at);
        if (motions.length > profile.motion_count) motions.shift();
      } else {
        sensor.hitAt = at;
      }
      var current = evidence(at);
      if (motions.length >= profile.motion_count && current.devices >= minimum) {
        qualified = true;
        stopWindow();
      }
    }

    function observe(sensor, message) {
      var replay = message.retained === true;
      if (replay) resetSensor(sensor);
      var value = classify(sensor, message.value, sensor.observed);
      if ((message.retained !== false && !replay) || value === null) {
        resetSensor(sensor);
        evaluate();
        return;
      }
      if (value === sensor.observed) return;

      sensor.observed = value;
      if (sensor.settleTimer !== null) clearTimeout(sensor.settleTimer);
      sensor.settleTimer = null;
      if (sensor.stable !== value) {
        sensor.settleTimer = setTimeout(function () {
          sensor.settleTimer = null;
          if (readSensor(sensor, value) !== value) {
            resetSensor(sensor);
          } else {
            var previous = sensor.stable;
            sensor.stable = value;
            if (!replay && previous === false && value && sensor.role !== "door") activate(sensor, now());
          }
          evaluate();
        }, SETTLE_MS);
      }
      if (sensor.role === "door" ? doorsClosed("observed") : value) lowerReady();
      evaluate();
    }

    function trackOwner(owner, members) {
      trackMqtt(owner.topic + "/meta/error", function (message) {
        if (message.value) {
          members.forEach(resetSensor);
          evaluate();
        }
      });
      trackMqtt(owner.topic + "/meta", function (message) {
        // A live metadata announcement can accompany a driver reinitializing
        // its values. Take the next value only as a baseline for this source.
        if (message.retained !== true || message.value === "") {
          members.forEach(resetSensor);
          evaluate();
        }
      });
    }

    Object.keys(deviceStates).forEach(function (key) {
      var device = deviceStates[key];
      trackOwner(device, device.sensors);
    });
    sensors.forEach(function (sensor) {
      trackOwner(sensor, [sensor]);
      trackMqtt(sensor.topic, function (message) { observe(sensor, message); });
    });
    trackMqtt(probeTopic, confirmQuiet);
  }

  var idCounts = Object.create(null);
  config.profiles.forEach(function (profile) {
    if (profile && validId(profile.id)) idCounts[profile.id] = (idCounts[profile.id] || 0) + 1;
  });
  config.profiles.forEach(function (profile, index) {
    if (validProfile(profile) && idCounts[profile.id] === 1) {
      startProfile(profile);
    } else {
      log.warning("Dreame: проверьте настройки сценария активности № " + (index + 1) + ".");
    }
  });
})();
