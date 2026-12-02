"""Read eligible Wiren Board controls and hand fresh events to the rule worker."""
import json
import re
from collections import deque
from dataclasses import dataclass, field
from itertools import count
from threading import Lock
from time import monotonic, time

import paho.mqtt.client as mqtt

from mqtt_namespace import BASE

INPUT_TYPES = frozenset({"switch", "alarm", "pushbutton"})
ACTIVITY_DEVICE = re.compile(r"dreame_activity_[a-z][a-z0-9_]{0,31}")
READ_ERRORS = frozenset("rp")
CATALOG_TOPICS = (
    "/devices/+/meta",
    "/devices/+/meta/name",
    "/devices/+/meta/error",
    "/devices/+/controls/+/meta",
    "/devices/+/controls/+/meta/type",
)


def is_activity_ready(device, control):
    return control == "ready" and ACTIVITY_DEVICE.fullmatch(device) is not None


@dataclass(frozen=True)
class InputEvent:
    device: str
    control: str
    value: int
    kind: str
    timestamp: float
    monotonic: float
    generation: int
    sequence: int


@dataclass
class _Control:
    meta_type: str | None = None
    legacy_type: str | None = None
    hidden: bool = False
    title: str = ""
    legacy_title: str = ""
    error: str = ""
    sub_mid: int | None = None
    subscribed: bool = False
    baseline: int | None = None
    generation: int = 0

    @property
    def input_type(self):
        kind = self.legacy_type if self.meta_type is None else self.meta_type
        return kind if not self.hidden and kind in INPUT_TYPES else None


@dataclass
class _Device:
    title: str = ""
    name: str = ""
    error: str = ""
    controls: dict[str, _Control] = field(default_factory=dict)


def _read_json(payload):
    if len(payload) <= 16384:
        try:
            return json.loads(payload)
        except (ValueError, RecursionError):
            pass
    return None


def _title_text(value):
    if isinstance(value, str) and value.isprintable():
        return value.strip()[:160]
    return ""


def _title(value):
    if isinstance(value, dict):
        return _title_text(value.get("ru")) or _title_text(value.get("en"))
    return _title_text(value)


def _text(payload):
    return payload.decode("utf-8", errors="replace") if len(payload) <= 1024 else ""


def _error(payload):
    text = _text(payload)
    if payload and (not text or any(flag not in "rwp" for flag in text)):
        return "r"
    return "".join(flag for flag in "rwp" if flag in text)


class AutomationInputs:
    def __init__(self, wake=None):
        self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, protocol=mqtt.MQTTv5)
        self.client.connect_timeout = 2
        self.client.on_connect = self._on_connect
        self.client.on_disconnect = self._on_disconnect
        self.client.on_subscribe = self._on_subscribe
        self.client.on_message = self._on_message
        self._wake = wake
        self._lock = Lock()
        self._devices = {}
        self._pending = {}
        self._events = deque(maxlen=256)
        self._generations = count(1)
        self._sequence = count(1)
        self._catalog_mid = None
        self._catalog_ready = False

    def start(self, port=1883):
        self.client.connect_async("127.0.0.1", port, keepalive=10, clean_start=True)
        self.client.loop_start()

    def close(self):
        self._on_disconnect()
        self.client.disconnect()
        self.client.loop_stop()

    def _on_connect(self, client, userdata, flags, reason, properties):
        with self._lock:
            self._catalog_ready = False
            self._catalog_mid = None
            self._pending.clear()
            self._events.clear()
            if not reason.is_failure:
                self._devices.clear()
                rc, mid = client.subscribe([(topic, 1) for topic in CATALOG_TOPICS])
                if rc == mqtt.MQTT_ERR_SUCCESS:
                    self._catalog_mid = mid

    def _on_disconnect(self, *_):
        with self._lock:
            self._catalog_ready = False
            self._catalog_mid = None
            self._pending.clear()
            self._events.clear()
            for device in self._devices.values():
                for control in device.controls.values():
                    control.sub_mid = None
                    control.subscribed = False
                    self._reset(control)

    def _on_subscribe(self, client, userdata, mid, reasons, properties):
        with self._lock:
            if mid == self._catalog_mid:
                self._catalog_mid = None
                self._catalog_ready = len(reasons) == len(CATALOG_TOPICS) and not any(
                    reason.is_failure for reason in reasons
                )
            elif (control := self._pending.pop(mid, None)) is not None:
                control.sub_mid = None
                control.subscribed = len(reasons) == 3 and not any(reason.is_failure for reason in reasons)

    def _reset(self, control):
        control.baseline = None
        control.generation = next(self._generations)

    def _stop_control(self, topic, control):
        if control.sub_mid is not None:
            self._pending.pop(control.sub_mid, None)
        control.sub_mid = None
        control.subscribed = False
        self._reset(control)
        self.client.unsubscribe([topic, topic + "/meta/title", topic + "/meta/error"])

    def _start_control(self, topic, control):
        self._reset(control)
        options = mqtt.SubscribeOptions(qos=1)
        values = options
        if control.input_type == "pushbutton":
            # A press is volatile. Ignore retained values, including an initial
            # value published by a driver while it is creating the device.
            values = mqtt.SubscribeOptions(qos=1, retainAsPublished=True, retainHandling=2)
        rc, mid = self.client.subscribe([(topic + "/meta/error", options),
                                         (topic + "/meta/title", options), (topic, values)])
        if rc == mqtt.MQTT_ERR_SUCCESS:
            control.sub_mid = mid
            self._pending[mid] = control

    def _device_meta(self, device_id, property_name, payload):
        if property_name == "meta" and not payload:
            device = self._devices.pop(device_id, None)
            if device:
                for control_id, control in device.controls.items():
                    if control.input_type:
                        self._stop_control(f"/devices/{device_id}/controls/{control_id}", control)
            return
        device = self._devices.setdefault(device_id, _Device())
        if property_name == "meta":
            meta = _read_json(payload)
            device.title = _title(meta.get("title")) if isinstance(meta, dict) else ""
        elif property_name == "name":
            device.name = _title(_text(payload))
        elif property_name == "error":
            error = _error(payload)
            if READ_ERRORS.intersection(error) != READ_ERRORS.intersection(device.error):
                for control in device.controls.values():
                    self._reset(control)
            device.error = error

    def _control_meta(self, device, control_id, topic, property_name, payload):
        control = device.controls.get(control_id)
        if property_name == "meta" and not payload:
            if control is not None and control.input_type:
                self._stop_control(topic, control)
            device.controls.pop(control_id, None)
            return
        if property_name in {"title", "error"}:
            if control is None or not control.input_type:
                return
            if property_name == "title":
                title = _read_json(payload)
                control.legacy_title = _title(_text(payload) if title is None else title)
            else:
                error = _error(payload)
                if READ_ERRORS.intersection(error) != READ_ERRORS.intersection(control.error):
                    self._reset(control)
                control.error = error
            return
        if control is None:
            control = device.controls[control_id] = _Control()
        old_type = control.input_type
        if property_name == "meta":
            meta = _read_json(payload)
            kind = meta.get("type") if isinstance(meta, dict) else None
            control.meta_type = kind if isinstance(kind, str) and kind in INPUT_TYPES else ""
            control.hidden = isinstance(meta, dict) and meta.get("hidden") is True
            control.title = _title(meta.get("title")) if isinstance(meta, dict) and control.input_type else ""
        elif property_name == "type":
            kind = _text(payload)
            control.legacy_type = kind if kind in INPUT_TYPES else None
        if old_type != control.input_type:
            if old_type:
                self._stop_control(topic, control)
                control.error = ""
                control.legacy_title = ""
            if control.input_type:
                self._start_control(topic, control)
        if control.meta_type is None and control.legacy_type is None:
            device.controls.pop(control_id, None)

    def _on_message(self, client, userdata, message):
        parts = message.topic.split("/")
        if (len(parts) < 4 or parts[:2] != ["", "devices"] or not parts[2]
                or parts[2] == BASE.rsplit("/", 1)[-1]):
            return
        device_id = parts[2]
        tail = parts[3:]
        if tail in (["meta"], ["meta", "name"], ["meta", "error"]):
            with self._lock:
                self._device_meta(device_id, tail[-1], message.payload)
            return
        if len(tail) < 2 or tail[0] != "controls" or not tail[1]:
            return
        control_id = tail[1]
        suffix = tail[2:]
        if suffix in (["meta"], ["meta", "type"], ["meta", "title"], ["meta", "error"]):
            with self._lock:
                device = self._devices.setdefault(device_id, _Device())
                topic = f"/devices/{device_id}/controls/{control_id}"
                self._control_meta(device, control_id, topic, suffix[-1], message.payload)
        elif not suffix and not message.dup:
            received = monotonic()
            with self._lock:
                event = self._accept(device_id, control_id, message, received)
                if event is not None:
                    self._events.append(event)
            if event is not None and self._wake:
                self._wake()

    def _accept(self, device_id, control_id, message, received):
        device = self._devices.get(device_id)
        control = device.controls.get(control_id) if device else None
        if (control is None or not control.input_type or READ_ERRORS.intersection(device.error + control.error)
                or (not control.subscribed and control.sub_mid is None)):
            return None
        if control.input_type == "pushbutton":
            if message.payload != b"1" or message.retain:
                return None
            kind, value = "press", 1
        else:
            if message.payload not in (b"0", b"1"):
                self._reset(control)
                return None
            value = int(message.payload)
            if message.retain:
                self._reset(control)
            previous, control.baseline = control.baseline, value
            if previous is None or previous == value:
                return None
            if is_activity_ready(device_id, control_id):
                control.generation = next(self._generations)
            kind = "change"
        if self._catalog_ready and control.subscribed:
            return InputEvent(device_id, control_id, value, kind, time(), received,
                              control.generation, next(self._sequence))
        return None

    def _online(self, device, control):
        return (self._catalog_ready and control.subscribed
                and not READ_ERRORS.intersection(device.error + control.error)
                and (control.input_type == "pushbutton" or control.baseline is not None))

    def _describe(self, device_id, control_id, device, control):
        online = self._online(device, control)
        device_label = device.title or device.name or device_id
        control_label = control.title or control.legacy_title or control_id
        return {"device": device_id, "control": control_id, "device_label": device_label,
                "control_label": control_label, "label": f"{device_label} · {control_label}",
                "type": control.input_type, "eligible": True, "online": online, "fresh": online,
                "activity_ready": is_activity_ready(device_id, control_id),
                "error": "".join(flag for flag in "rwp" if flag in device.error + control.error)}

    def channels(self):
        with self._lock:
            channels = [self._describe(device_id, control_id, device, control)
                        for device_id, device in self._devices.items()
                        for control_id, control in device.controls.items() if control.input_type]
        return sorted(channels, key=lambda source: (source["device_label"].casefold(), source["device"],
                                                   source["control_label"].casefold(), source["control"]))

    def channel(self, device_id, control_id):
        with self._lock:
            device = self._devices.get(device_id)
            control = device.controls.get(control_id) if device else None
            return self._describe(device_id, control_id, device, control) if control and control.input_type else None

    def _is_current(self, event):
        device = self._devices.get(event.device)
        control = device.controls.get(event.control) if device else None
        return bool(control and control.input_type and control.generation == event.generation
                    and self._online(device, control))

    def is_current(self, event):
        with self._lock:
            return self._is_current(event)

    def drain(self):
        with self._lock:
            fresh = [event for event in self._events if self._is_current(event)]
            self._events.clear()
            return fresh
