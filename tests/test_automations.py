import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import TemporaryDirectory
from time import monotonic
from unittest.mock import Mock, patch
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from automations import MAX_RULES, AutomationConflict, Automations
from config import Refused
from jobs import Jobs


class AutomationsTest(unittest.TestCase):
    def setUp(self):
        state = TemporaryDirectory()
        self.addCleanup(state.cleanup)
        self.directory = Path(state.name)
        self.now = datetime(2026, 12, 2, 8, 29, tzinfo=timezone(timedelta(hours=3)))
        self.plan = {"id": 7, "revision": "a" * 64, "rooms": {"2": "Кухня"},
                     "bounds": [-500, -500, 500, 500], "floor": {"grid_size": 50, "runs": [[0, -250, 250]]}}
        self.job = {"kind": "rooms", "rooms": [2], "map_id": 7, "revision": "a" * 64}
        self.timer = {"kind": "time", "time": "08:30", "weekdays": [3]}
        self.channel = {"kind": "channel", "device": "wb-1", "control": "Input 1", "value": 1,
                        "cooldown_minutes": 5}
        self.web_job = Mock(return_value={"status": "acknowledged"})
        self.channel_allowed = Mock(return_value=True)
        self.engine = self.reopen()

    def reopen(self, device_id="robot-1"):
        return Automations(self.directory, device_id, lambda: self.plan, self.web_job,
                           channel_allowed=self.channel_allowed, clock=lambda: self.now)

    def save(self, trigger=None, job=None, **keys):
        return self.engine.change({"op": "save", "name": "Уборка кухни", "trigger": trigger or self.timer,
                                   "job": job or self.job, **keys})["rule"]

    def enable(self, rule, enabled=True):
        return self.engine.change({"op": "enable", "id": rule["id"], "version": rule["version"],
                                   "enabled": enabled})["rule"]

    def fire_timer(self, now):
        self.now = now
        return self.engine.tick()

    def require_zone(self, key):
        try:
            ZoneInfo(key)
        except ZoneInfoNotFoundError:
            self.skipTest(f"Часовой пояс {key} недоступен на этой машине.")

    def door(self, value=1, received=None):
        return self.engine.channel_changed("wb-1", "Input 1", value, now=received)

    def test_create_preview_save_and_enable_have_separate_roles(self):
        rule = self.save()
        self.assertFalse(rule["enabled"])
        self.assertEqual(rule["version"], 1)
        self.assertEqual(rule["job"]["repeats"], 1)
        self.assertEqual(self.engine.list_rules(), {"rules": [rule]})
        self.web_job.assert_not_called()
        result = self.engine.change({"op": "preview", "id": rule["id"], "version": rule["version"]})
        self.assertEqual(result["status"], "preview")
        request, preview = self.web_job.call_args.args
        self.assertIs(preview, True)
        self.assertEqual(request["action"], "start")
        self.assertEqual(request["rooms"], [2])
        self.assertIsNone(self.engine.list_rules()["rules"][0]["last_run"])
        self.web_job.reset_mock()
        self.web_job.side_effect = Refused("Робот занят")
        armed = self.enable(rule)
        self.assertTrue(armed["enabled"])
        with self.assertRaisesRegex(AutomationConflict, "Робот занят"):
            self.engine.change({"op": "preview", "id": armed["id"], "version": armed["version"]})
        with self.assertRaisesRegex(AutomationConflict, "Выключите"):
            self.save(id=armed["id"], version=armed["version"])
        with self.assertRaisesRegex(AutomationConflict, "изменили"):
            self.enable(rule, False)
        self.assertTrue(all(call.args[1] for call in self.web_job.call_args_list))

    def test_rejects_malformed_and_unsafe_input(self):
        for trigger in (dict(self.timer, time="8:30"), dict(self.timer, weekdays=[True]),
                        dict(self.timer, weekdays=[3, 3]), dict(self.channel, device="wb/#"),
                        dict(self.channel, value=True), dict(self.channel, cooldown_minutes=1441),
                        dict(self.timer, timezone=None), dict(self.timer, timezone=3),
                        dict(self.timer, timezone="Europe/No_Such_Zone"), dict(self.timer, timezone="../Moscow")):
            with self.subTest(trigger=trigger), self.assertRaises(Refused):
                self.save(trigger)
        for job in (dict(self.job, request_id="other"), dict(self.job, kind="shortcut"),
                    dict(self.job, rooms=[3]), dict(self.job, revision="b" * 64)):
            with self.subTest(job=job), self.assertRaises(Refused):
                self.save(job=job)
        self.channel_allowed.side_effect = lambda device, control, value: value == 1
        with self.assertRaisesRegex(AutomationConflict, "двоичный"):
            self.save(dict(self.channel, value=0))
        with self.assertRaises(Refused):
            self.engine.change({"op": "save", "name": "x", "trigger": self.timer, "job": self.job, "enabled": True})
        self.assertEqual(self.engine.list_rules()["rules"], [])

    def test_map_binding_rejects_wrong_map_device_and_room_geometry(self):
        zone = {"kind": "zone", "zone": [-150, -100, 150, 100], "map_id": 7, "revision": "a" * 64}
        rule = self.save(job=zone)
        with self.assertRaisesRegex(Refused, "Зона 1"):
            self.save(job=dict(zone, zone=[-150, 200, 150, 400]))
        self.plan["revision"] = "b" * 64
        with self.assertRaisesRegex(AutomationConflict, "Карта изменилась"):
            self.enable(rule)
        updated = self.save(job=dict(zone, revision="b" * 64), id=rule["id"], version=rule["version"])
        self.plan["id"] = 8
        with self.assertRaisesRegex(AutomationConflict, "другой карте"):
            self.save(job=dict(zone, revision="b" * 64, map_id=8), id=updated["id"], version=updated["version"])
        self.engine = self.reopen("another-robot")
        with self.assertRaisesRegex(AutomationConflict, "другому пылесосу"):
            self.enable(updated)
        self.assertEqual(self.engine.change({"op": "delete", "id": updated["id"], "version": updated["version"]}),
                         {"deleted": updated["id"]})
        self.web_job.assert_not_called()

    def test_timer_runs_late_in_the_current_minute_once(self):
        rule = self.enable(self.save())
        self.assertEqual(self.engine.tick(), [])
        start = self.now
        self.assertEqual(self.fire_timer(start + timedelta(seconds=55)), [])
        results = self.fire_timer(start + timedelta(seconds=84))
        self.assertEqual(results[0]["status"], "acknowledged")
        self.assertEqual(results[0]["at"], self.now.isoformat())
        self.assertEqual(self.fire_timer(self.now + timedelta(seconds=1)), [])
        self.assertEqual(self.reopen().list_rules()["rules"][0]["last_run"], results[0])
        self.assertEqual(self.engine.list_rules()["rules"][0]["version"], rule["version"])
        self.web_job.assert_called_once()

    def test_no_missed_timer_catchup_restart_or_current_minute_arming(self):
        rule = self.enable(self.save())
        start = self.now
        self.assertEqual(self.engine.tick(), [])
        self.assertEqual(self.fire_timer(start + timedelta(seconds=72)), [])
        self.engine = self.reopen()
        self.assertEqual(self.engine.tick(), [])
        self.now = start + timedelta(days=7, seconds=59)
        self.assertEqual(self.engine.tick(), [])
        self.now += timedelta(seconds=1)
        off = self.enable(rule, False)
        self.enable(off)
        self.assertEqual(self.engine.tick(), [])
        self.web_job.assert_not_called()

    def test_explicit_zones_match_different_dates_in_one_controller_minute(self):
        self.require_zone("Europe/Moscow")
        self.require_zone("Etc/UTC")
        self.now = datetime(2026, 12, 2, 21, 0, tzinfo=timezone.utc)
        self.enable(self.save(dict(self.timer, time="00:01", weekdays=[4], timezone="Europe/Moscow")))
        self.enable(self.save(dict(self.timer, time="21:01", weekdays=[3], timezone="Etc/UTC")))
        self.enable(self.save(dict(self.timer, time="00:01", weekdays=[4])))
        self.engine.tick()
        first, second = self.fire_timer(self.now + timedelta(minutes=1))
        self.assertEqual(first["status"], "acknowledged")
        self.assertEqual(second["status"], "skipped")
        self.assertIn("другой запуск", second["reason"])
        self.assertIsNone(self.engine.list_rules()["rules"][2]["last_run"])
        self.web_job.assert_called_once()

    def test_rescheduling_resets_wall_slot_without_catching_up_current_minute(self):
        self.require_zone("Europe/Moscow")
        self.require_zone("Etc/UTC")
        self.now = datetime(2026, 12, 2, 21, 0, tzinfo=timezone.utc)
        rule = self.enable(self.save(dict(self.timer, time="00:01", weekdays=[4], timezone="Europe/Moscow")))
        self.engine.tick()
        self.assertEqual(len(self.fire_timer(self.now + timedelta(minutes=1))), 1)
        self.now += timedelta(minutes=1)
        off = self.enable(rule, False)
        current_minute = self.save(dict(self.timer, time="21:02", timezone="Etc/UTC"),
                                   id=off["id"], version=off["version"])
        armed = self.enable(current_minute)
        self.assertEqual(self.engine.tick(), [])
        off = self.enable(armed, False)
        later = self.save(dict(self.timer, time="21:03", timezone="Etc/UTC"), id=off["id"], version=off["version"])
        self.enable(later)
        self.assertEqual(len(self.fire_timer(self.now + timedelta(minutes=1))), 1)
        self.assertEqual(self.web_job.call_count, 2)

    def test_repeated_fall_back_minute_does_not_repeat_after_restart(self):
        self.require_zone("Europe/Berlin")
        self.now = datetime(2026, 10, 25, 0, 14, tzinfo=timezone.utc)
        self.enable(self.save(dict(self.timer, time="02:15", weekdays=[7], timezone="Europe/Berlin")))
        self.engine.tick()
        first = self.fire_timer(self.now.replace(minute=15))
        self.engine = self.reopen()
        self.fire_timer(self.now.replace(hour=1, minute=14))
        self.assertEqual(self.fire_timer(self.now.replace(minute=15)), [])
        self.assertEqual(self.engine.list_rules()["rules"][0]["last_run"], first[0])
        self.web_job.assert_called_once()

    def test_spring_gap_is_skipped_but_next_real_minute_fires(self):
        self.require_zone("Europe/Berlin")
        self.now = datetime(2026, 3, 29, 0, 59, tzinfo=timezone.utc)
        self.enable(self.save(dict(self.timer, time="02:00", weekdays=[7], timezone="Europe/Berlin")))
        self.enable(self.save(dict(self.timer, time="03:00", weekdays=[7], timezone="Europe/Berlin")))
        self.engine.tick()
        results = self.fire_timer(self.now + timedelta(minutes=1))
        self.assertEqual(len(results), 1)
        self.assertEqual(results[0]["status"], "acknowledged")
        self.assertIsNone(self.engine.list_rules()["rules"][0]["last_run"])
        self.web_job.assert_called_once()

    def test_native_shortcut_keeps_its_identity_for_web_job(self):
        job = {"kind": "shortcut", "map_id": 7, "revision": "a" * 64, "shortcut_id": 26,
               "shortcut_revision": "c" * 64}
        rule = self.save(job=job)
        self.enable(rule)
        self.engine.tick()
        self.fire_timer(self.now + timedelta(minutes=1))
        (request, preview), _ = self.web_job.call_args
        self.assertFalse(preview)
        self.assertEqual({key: request[key] for key in job}, job)

    def test_channel_drops_old_queued_events_and_enforces_cooldown_across_edits(self):
        rule = self.save(self.channel)
        self.now += timedelta(seconds=1)
        armed = self.enable(rule)
        self.now += timedelta(seconds=1)
        self.assertEqual(self.door(received=self.now - timedelta(seconds=2)), [])
        self.assertEqual(self.door(received=self.now - timedelta(seconds=10)), [])
        self.assertEqual(self.door(0), [])
        self.assertEqual(self.door()[0]["status"], "acknowledged")
        self.assertEqual(self.door(), [])
        off = self.enable(armed, False)
        edited = self.save(dict(self.channel, cooldown_minutes=1), id=off["id"], version=off["version"])
        self.enable(edited)
        self.now += timedelta(minutes=2)
        self.engine = self.reopen()
        self.assertEqual(self.door(), [])
        self.now += timedelta(minutes=3)
        self.assertEqual(self.door()[0]["status"], "acknowledged")
        self.assertEqual(self.web_job.call_count, 2)

    def test_version_is_rechecked_after_durable_claim(self):
        rule = self.enable(self.save(self.channel))
        self.now += timedelta(seconds=1)
        finish = self.engine._finish

        def finish_after_edit(*args):
            self.enable(rule, False)
            return finish(*args)

        with patch.object(self.engine, "_finish", side_effect=finish_after_edit):
            result = self.door()[0]
        self.assertEqual(result["status"], "skipped")
        self.assertIn("Правило изменилось", result["reason"])
        self.web_job.assert_not_called()

    def test_offline_busy_and_crash_are_never_retried(self):
        self.enable(self.save(self.channel))
        self.now += timedelta(seconds=1)
        self.web_job.side_effect = Refused("Робот занят")
        result = self.door()[0]
        self.assertEqual((result["status"], result["reason"]), ("skipped", "Робот занят"))
        self.assertEqual(self.door(), [])
        self.now += timedelta(minutes=5)
        self.web_job.side_effect = SystemExit()
        with self.assertRaises(SystemExit):
            self.door()
        self.engine = self.reopen()
        self.assertEqual(self.engine.list_rules()["rules"][0]["last_run"]["status"], "unknown")
        self.assertEqual(self.door(), [])
        self.assertEqual(self.web_job.call_count, 2)

    def test_first_matching_rule_consumes_the_dispatch_for_one_event(self):
        self.enable(self.save(self.channel))
        self.enable(self.save(self.channel))
        self.now += timedelta(seconds=1)
        first, second = self.door()
        self.assertEqual(first["status"], "acknowledged")
        self.assertEqual(second["status"], "skipped")
        self.assertIn("другой запуск", second["reason"])
        self.web_job.assert_called_once()

    def test_timer_and_distinct_channel_triggers_share_persisted_dispatch_pause(self):
        self.enable(self.save())
        self.enable(self.save(self.channel))
        self.enable(self.save(dict(self.channel, control="Input 2")))
        self.engine.tick()
        self.now += timedelta(minutes=1)
        self.assertEqual(self.engine.tick()[0]["status"], "acknowledged")
        self.engine = self.reopen()
        self.now += timedelta(seconds=2)
        result = self.door()[0]
        self.assertEqual(result["status"], "skipped")
        self.assertIn("Недавно отправлено", result["reason"])
        self.web_job.assert_called_once()
        self.now += timedelta(seconds=28)
        result = self.engine.channel_changed("wb-1", "Input 2", 1)[0]
        self.assertEqual(result["status"], "acknowledged")
        self.assertEqual(self.web_job.call_count, 2)

    def test_actual_job_validator_refuses_changed_map_at_runtime(self):
        self.enable(self.save(self.channel))
        self.plan["revision"] = "b" * 64
        job_journal = Jobs(self.directory)
        robot = Mock()

        def through_jobs(request, preview):
            self.assertFalse(preview)
            observation = {"command_time": monotonic(), "state": "IDLE", "task": "COMPLETED", "error": 0,
                           "command_map": True, "map_id": self.plan["id"], "rooms": self.plan["rooms"]}
            return job_journal.submit(request, robot, observation, self.plan, allow_commands=True)

        self.web_job.side_effect = through_jobs
        self.now += timedelta(seconds=1)
        result = self.door()[0]
        self.assertEqual(result["status"], "skipped")
        self.assertIn("Карта изменилась", result["reason"])
        self.assertIsNone(job_journal.last)
        self.assertEqual(robot.mock_calls, [])

    def test_rules_are_bounded(self):
        for _ in range(MAX_RULES):
            self.save()
        with self.assertRaisesRegex(Refused, str(MAX_RULES)):
            self.save()
