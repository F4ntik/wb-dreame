import unittest
from datetime import datetime, timedelta, timezone
from tempfile import TemporaryDirectory
from time import monotonic
from unittest.mock import Mock, patch

from automation_inputs import InputEvent
from automations import AutomationConflict, Automations
from bridge import Bridge
from jobs import Jobs


class BridgeRuleTest(unittest.TestCase):
    def setUp(self):
        state = TemporaryDirectory()
        self.addCleanup(state.cleanup)
        self.bridge = b = Bridge()
        self.now = datetime(2026, 12, 2, 9, tzinfo=timezone.utc)
        self.plan = {"id": 8, "revision": "c" * 64, "rooms": {"1": "Кухня"}}
        b.latest = {"online": True, "map": self.plan}
        b.underlay = Mock()
        b.underlay.for_map.return_value = None
        b.inputs = Mock()
        b.inputs.channel.return_value = {"type": "pushbutton", "online": True, "eligible": True}
        b.mqtt = Mock(ready=True)
        b.commands_enabled = Mock(return_value=True)
        b.jobs = Jobs(state.name)
        b.automations = Automations(state.name, "fixture", b.automation_map, b.automation_job,
                                    channel_allowed=b.automation_channel_allowed, clock=lambda: self.now)
        b.cloud = Mock()
        b.cloud.send_job.return_value = {"code": 0}
        b.cloud.observe.side_effect = lambda **kwargs: {
            "command_time": monotonic(), "state": "CHARGING_COMPLETED", "task": "COMPLETED", "error": 0,
            "battery": 95, "command_map": True, "map_id": 8, "rooms": self.plan["rooms"],
            "command_settings": {"mode": "both", "min_battery": 15, "suction": 1, "water": 2,
                                 "preserve_water": True, "cleangenius": False, "customized": False,
                                 "max_suction": False}}
        self.trigger = {"kind": "channel", "device": "kitchen", "control": "button",
                        "value": 1, "cooldown_minutes": 5}
        self.job = {"kind": "rooms", "rooms": [1], "repeats": 2, "map_id": 8, "revision": "c" * 64}

    def save(self):
        return self.bridge.web_automations({"op": "save", "name": "После еды", "trigger": self.trigger,
                                            "job": self.job})["rule"]

    def test_from_saved_rule_to_normal_job_and_duplicate_input(self):
        b = self.bridge
        saved = self.save()
        self.assertFalse(saved["enabled"])
        ref = {"id": saved["id"], "version": saved["version"]}
        with patch("bridge.interactive_map", return_value=self.plan):
            self.assertEqual(b.web_automations({"op": "preview", **ref})["status"], "preview")
            b.cloud.send_job.assert_not_called()
            b.web_automations({"op": "enable", "enabled": True, **ref})
            self.now += timedelta(seconds=1)
            event = InputEvent("kitchen", "button", 1, "pushbutton", self.now.timestamp(), monotonic(), 1, 1)
            b.inputs.drain.return_value = [event, event]
            b.inputs.is_current.return_value = True
            b.wait_for_poll(0)
            self.assertEqual(b.automations.list_rules()["rules"][0]["last_run"]["status"], "acknowledged")
            b.cloud.send_job.assert_called_once()
            sent = b.cloud.send_job.call_args.args[0]
            self.assertEqual((sent["action"], sent["rooms"], sent["repeats"]), ("start", [1], 2))
            self.assertEqual(b.jobs.lookup(sent)["status"], "acknowledged")

    def test_global_gate_and_lost_mqtt(self):
        b = self.bridge
        saved = self.save()
        enable = {"op": "enable", "enabled": True, "id": saved["id"], "version": 1}
        b.commands_enabled.return_value = False
        with self.assertRaises(AutomationConflict):
            b.web_automations(enable)
        b.commands_enabled.return_value = True
        b.web_automations(enable)
        self.now += timedelta(seconds=1)
        b.mqtt.ready = False
        self.assertEqual(b.automations.channel_changed("kitchen", "button", 1)[0]["status"], "skipped")
        b.cloud.observe.assert_not_called()
        b.cloud.send_job.assert_not_called()

    def test_activity_revoked_during_robot_read_skips_the_job(self):
        b = self.bridge
        self.trigger.update(device="dreame_activity_kitchen", control="ready")
        b.inputs.channel.return_value.update(type="switch", activity_ready=True)
        self.assertFalse(b.automation_channel_allowed("dreame_activity_kitchen", "ready", 0))
        saved = self.save()
        b.web_automations({"op": "enable", "enabled": True, "id": saved["id"], "version": 1})
        self.now += timedelta(seconds=1)
        event = InputEvent(self.trigger["device"], "ready", 1, "change", self.now.timestamp(), monotonic(), 1, 1)
        b.inputs.drain.return_value = [event]
        b.inputs.is_current.side_effect = [True, False]
        with patch("bridge.interactive_map", return_value=self.plan):
            b.wait_for_poll(0)
        self.assertEqual(b.automations.list_rules()["rules"][0]["last_run"]["status"], "skipped")
        b.cloud.observe.assert_called_once()
        b.cloud.send_job.assert_not_called()
