import json
import os
import shutil
import socket
import subprocess
import unittest
from itertools import count
from time import monotonic, sleep
from types import SimpleNamespace
from unittest.mock import Mock

from paho.mqtt.publish import multiple

from automation_inputs import AutomationInputs, CATALOG_TOPICS

DEVICE = "/devices/entrance-signals"
DOOR = DEVICE + "/controls/Front door"
BUTTON = DEVICE + "/controls/Start cleaning"
SUCCESS = SimpleNamespace(is_failure=False)
BROKER = os.environ.get("WB_MQTT_TEST_BROKER") or shutil.which("mosquitto")


class AutomationInputsTest(unittest.TestCase):
    def setUp(self):
        self.wake = Mock()
        self.inputs = AutomationInputs(self.wake)
        self.client = Mock()
        mids = count(1)
        self.client.subscribe.side_effect = lambda _: (0, next(mids))
        self.inputs.client = self.client
        self.connect()

    def connect(self, confirm=True):
        self.inputs._on_connect(self.client, None, None, SUCCESS, None)
        if confirm:
            self.ack(len(CATALOG_TOPICS))

    def ack(self, count=3):
        last_subscription = self.client.subscribe.call_count
        self.inputs._on_subscribe(self.client, None, last_subscription, [SUCCESS] * count, None)

    def receive(self, topic, payload, retained=False, duplicate=False):
        if isinstance(payload, dict):
            payload = json.dumps(payload).encode()
        self.inputs._on_message(
            self.client, None, SimpleNamespace(topic=topic, payload=payload, retain=retained, dup=duplicate)
        )

    def door(self, confirm=True):
        self.receive(DOOR + "/meta", {"type": "switch", "readonly": True, "title": {"ru": "Входная дверь"}})
        if confirm:
            self.ack()

    def describe(self, topic=DOOR):
        return self.inputs.channel(topic.split("/")[2], topic.split("/")[4])

    def test_discovers_modern_and_legacy_names_without_subscribing_to_unrelated_values(self):
        self.receive(DEVICE + "/meta", {"driver": "wb-rules", "title": {"en": "Entrance", "ru": "Прихожая"}})
        self.receive(DEVICE + "/controls/map/meta", {"type": "text", "title": {"ru": "Карта"}})
        self.receive(DEVICE + "/controls/map/meta/type", b"switch", retained=True)
        self.receive(DEVICE + "/controls/internal/meta", {"type": "switch", "hidden": True})
        self.receive(DEVICE + "/controls/counter/meta", {"type": "value"})
        self.receive("/devices/dreame_l40_1/controls/online/meta", {"type": "switch"})
        self.assertEqual(self.client.subscribe.call_count, 1)

        self.door()
        legacy = "/devices/legacy/controls/Input 1"
        self.receive("/devices/legacy/meta/name", b"Digital inputs")
        self.receive(legacy + "/meta/type", b"alarm")
        self.receive(legacy + "/meta/title", {"ru": "Оконный контакт"}, retained=True)
        self.receive(legacy, b"0", retained=True)
        self.ack()

        channels = {row["control"]: row for row in self.inputs.channels()}
        self.assertEqual(set(channels), {"Input 1", "Front door"})
        self.assertEqual(channels["Input 1"]["label"], "Digital inputs · Оконный контакт")
        self.assertTrue(channels["Input 1"]["online"])
        self.assertEqual(channels["Front door"]["label"], "Прихожая · Входная дверь")
        self.assertTrue(channels["Front door"]["eligible"])
        self.assertFalse(channels["Front door"]["fresh"])
        self.assertEqual(self.inputs.drain(), [])
        self.wake.assert_not_called()

    def test_real_state_changes_have_distinct_sequences_and_first_read_is_baseline(self):
        self.door(confirm=False)
        self.receive(DOOR, b"0", retained=True)
        self.ack()
        self.receive(DOOR + "/on", b"1")
        self.receive(DOOR, b"0")
        self.receive(DOOR, b"1", duplicate=True)
        self.assertTrue(self.describe()["fresh"])
        self.assertEqual(self.inputs.drain(), [])
        self.wake.assert_not_called()

        armed_at = monotonic()
        self.receive(DOOR, b"1")
        self.receive(DOOR, b"1")
        self.receive(DOOR, b"0")
        opened, closed = self.inputs.drain()
        self.assertEqual([(event.kind, event.value) for event in (opened, closed)],
                         [("change", 1), ("change", 0)])
        self.assertEqual(opened.generation, closed.generation)
        self.assertLess(opened.sequence, closed.sequence)
        self.assertGreaterEqual(opened.monotonic, armed_at)
        self.assertTrue(self.inputs.is_current(opened))
        self.assertEqual(self.wake.call_count, 2)

    def test_control_error_and_device_error_invalidate_queued_events_and_rebase(self):
        for error_topic in (DOOR + "/meta/error", DEVICE + "/meta/error"):
            with self.subTest(topic=error_topic):
                self.connect()
                self.door()
                self.receive(DOOR, b"0")
                self.receive(DOOR, b"1")
                pending, = self.inputs.drain()
                self.receive(DOOR, b"0")
                self.receive(error_topic, b"rp")
                self.receive(DOOR, b"1")
                self.assertEqual(self.describe()["error"], "rp")
                self.assertFalse(self.describe()["online"])
                self.assertFalse(self.inputs.is_current(pending))
                self.assertEqual(self.inputs.drain(), [])

                self.receive(error_topic, b"w")
                self.assertFalse(self.describe()["fresh"])
                self.receive(DOOR, b"0")
                self.assertTrue(self.describe()["online"])
                self.assertEqual(self.describe()["error"], "w")
                self.assertEqual(self.inputs.drain(), [])
                self.receive(DOOR, b"1")
                event, = self.inputs.drain()
                self.assertEqual(event.value, 1)
                self.assertNotEqual(event.generation, pending.generation)
                self.receive(error_topic, b"")

    def test_activity_readiness_is_revoked_even_if_another_episode_has_since_finished(self):
        ready = "/devices/dreame_activity_kitchen/controls/ready"
        self.receive(ready + "/meta", {"type": "switch", "readonly": True})
        self.ack()
        self.receive(ready, b"0", retained=True)
        self.receive(ready, b"1")
        previous, = self.inputs.drain()
        self.receive(ready, b"0")
        self.receive(ready, b"1")
        current, = self.inputs.drain()
        self.assertTrue(self.describe(ready)["activity_ready"])
        self.assertFalse(self.inputs.is_current(previous))
        self.assertTrue(self.inputs.is_current(current))

    def test_missing_or_invalid_state_rebases_the_next_read(self):
        self.door()
        self.receive(DOOR, b"0")
        self.receive(DOOR, b"1")
        self.receive(DOOR, b"")
        self.assertFalse(self.describe()["fresh"])
        self.receive(DOOR, b"1")
        self.assertEqual(self.inputs.drain(), [])
        self.receive(DOOR, b"0")
        self.receive(DOOR, b"1", retained=True)
        self.assertEqual(self.inputs.drain(), [])
        self.receive(DOOR, b"0")
        event, = self.inputs.drain()
        self.assertEqual(event.value, 0)

    def test_only_live_pushbutton_press_payloads_are_events(self):
        self.receive(BUTTON + "/meta", {"type": "pushbutton"})
        values = self.client.subscribe.call_args.args[0][-1][1]
        self.assertTrue(values.retainAsPublished)
        self.assertEqual(values.retainHandling, 2)
        self.receive(BUTTON, b"1")
        self.ack()
        self.assertTrue(self.describe(BUTTON)["fresh"])
        self.receive(BUTTON, b"1", retained=True)
        self.receive(BUTTON, b"1", duplicate=True)
        self.receive(BUTTON, b"0")
        self.receive(BUTTON, b"hello")
        self.receive(BUTTON + "/on", b"1")
        self.assertEqual(self.inputs.drain(), [])
        self.receive(BUTTON, b"1")
        self.receive(BUTTON, b"1")
        first, second = self.inputs.drain()
        self.assertEqual([(event.kind, event.value) for event in (first, second)], [("press", 1), ("press", 1)])
        self.assertLess(first.sequence, second.sequence)

    def test_disconnect_and_reconnect_drop_old_events_and_take_a_new_baseline(self):
        self.door()
        self.receive(DOOR, b"0", retained=True)
        self.receive(DOOR, b"1")
        old_event, = self.inputs.drain()
        self.receive(DOOR, b"0")
        self.inputs._on_disconnect()
        self.assertEqual(self.inputs.drain(), [])
        self.assertFalse(self.describe()["online"])
        self.connect()
        self.door()
        self.receive(DOOR, b"1", retained=True)
        self.assertEqual(self.inputs.drain(), [])
        self.assertFalse(self.inputs.is_current(old_event))
        self.receive(DOOR, b"0")
        current, = self.inputs.drain()
        self.assertNotEqual(current.generation, old_event.generation)

    def test_deleted_legacy_control_or_device_cannot_release_queued_event(self):
        for removal in (DOOR + "/meta/type", DEVICE + "/meta"):
            with self.subTest(removal=removal):
                self.receive(DOOR + "/meta/type", b"switch")
                self.ack()
                self.receive(DOOR, b"0")
                self.receive(DOOR, b"1")
                previous, = self.inputs.drain()
                self.receive(DOOR, b"0")
                self.receive(removal, b"")
                self.assertIsNone(self.describe())
                self.assertEqual(self.inputs.drain(), [])
                self.assertFalse(self.inputs.is_current(previous))
                self.client.unsubscribe.assert_called_with([DOOR, DOOR + "/meta/title", DOOR + "/meta/error"])

    def test_retyped_control_ignores_the_previous_subscription_ack(self):
        self.door(confirm=False)
        pending = self.client.subscribe.call_count
        self.receive(DOOR + "/meta", {"type": "pushbutton"})
        self.inputs._on_subscribe(self.client, None, pending, [SUCCESS] * 3, None)
        self.receive(DOOR, b"1")
        self.assertFalse(self.describe()["online"])
        self.assertEqual(self.inputs.drain(), [])
        self.ack()
        self.receive(DOOR, b"1")
        event, = self.inputs.drain()
        self.assertEqual(event.kind, "press")


@unittest.skipUnless(BROKER, "Локальный mosquitto не найден")
class AutomationInputsBrokerTest(unittest.TestCase):
    def setUp(self):
        with socket.socket() as available:
            available.bind(("127.0.0.1", 0))
            self.port = available.getsockname()[1]
        self.broker = subprocess.Popen([BROKER, "-p", str(self.port)],
                                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        self.addCleanup(self.stop_broker)
        self.wait_for(self.broker_is_listening)
        self.inputs = AutomationInputs()
        self.addCleanup(self.inputs.close)

    def broker_is_listening(self):
        if self.broker.poll() is not None:
            self.fail("Тестовый Mosquitto завершился")
        try:
            with socket.create_connection(("127.0.0.1", self.port), timeout=0.1):
                return True
        except OSError:
            return False

    def stop_broker(self):
        self.broker.terminate()
        try:
            self.broker.wait(timeout=3)
        except subprocess.TimeoutExpired:
            self.broker.kill()
            self.broker.wait(timeout=3)

    def wait_for(self, condition):
        deadline = monotonic() + 3
        while monotonic() < deadline:
            if result := condition():
                return result
            sleep(0.01)
        self.fail(f"Тестовое событие MQTT не получено: {condition.__name__}")

    def publish(self, *messages):
        multiple([(topic, payload, 1, retain) for topic, payload, retain in messages],
                 hostname="127.0.0.1", port=self.port)

    def door(self):
        return self.inputs.channel("entrance-signals", "Front door") or {}

    def button(self):
        return self.inputs.channel("entrance-signals", "Start cleaning") or {}

    def test_retained_snapshot_and_live_events_through_mosquitto(self):
        self.publish((DEVICE + "/meta", '{"title":{"ru":"Прихожая"}}', True),
                     (DOOR + "/meta", '{"type":"switch"}', True),
                     (DOOR, "0", True), (DOOR + "/meta/error", "r", True),
                     (BUTTON + "/meta", '{"type":"pushbutton"}', True), (BUTTON, "1", True))
        self.inputs.start(self.port)
        self.wait_for(lambda: self.button().get("online") and self.door().get("error") == "r")
        self.assertFalse(self.door()["fresh"])
        self.assertEqual(self.inputs.drain(), [])

        self.publish((DOOR + "/meta/error", "", True), (DOOR, "1", True))
        self.wait_for(lambda: self.door().get("fresh"))
        self.assertEqual(self.inputs.drain(), [])

        self.publish((BUTTON, "1", True), (DOOR + "/on", "0", False), (DOOR, "1", True),
                     (BUTTON, "1", False), (DOOR, "0", True))
        events = []

        def all_events():
            events.extend(self.inputs.drain())
            return len(events) >= 2

        self.wait_for(all_events)
        self.assertEqual([(event.kind, event.value) for event in events], [("press", 1), ("change", 0)])
        self.publish((DEVICE + "/meta", "", True))
        self.wait_for(lambda: not self.inputs.channels())
        self.assertFalse(self.inputs.is_current(events[-1]))
