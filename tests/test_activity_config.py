import json
import unittest

from activity_config import from_form, to_form


def encoded(config):
    return json.dumps(config, ensure_ascii=False).encode("utf-8")


class ActivityConfigTest(unittest.TestCase):
    empty = b'{"profiles": []}\n'

    def example(self, current=None):
        form = to_form(self.empty if current is None else current)
        form["profiles"].append({
            "id": "",
            "name": "Кухня",
            "motion": {"kind": "binary", "source": "sensor/Motion", "active": 1},
            "motion_count": 3,
            "window_minutes": 20,
            "quiet_seconds": 60,
            "appliances": [{"kind": "threshold", "source": "plug/Power", "on_at": 30, "off_at": 5}],
            "appliance_min": 1,
            "doors": [{"source": "contacts/Kitchen door", "closed": 0}],
        })
        return form

    def test_round_trip_preserves_profile_id_after_rename_and_mode_change(self):
        first = from_form(self.example(), self.empty)
        self.assertRegex(first["profiles"][0]["id"], r"^[a-z][a-z0-9_]{0,31}$")
        self.assertNotIn("kind", first["profiles"][0]["motion"])
        self.assertNotIn("kind", first["profiles"][0]["appliances"][0])
        raw = encoded(first)
        form = to_form(raw)
        profile = form["profiles"][0]
        self.assertEqual(profile["appliances"][0]["kind"], "threshold")
        profile["name"] = "Кухня после готовки"
        profile["motion"] = {"kind": "threshold", "source": "sensor/PIR", "on_at": 45, "off_at": 30}
        saved = from_form(form, raw)
        self.assertEqual(saved["profiles"][0]["id"], first["profiles"][0]["id"])
        self.assertEqual(saved["profiles"][0]["name"], "Кухня после готовки")
        self.assertEqual(saved["profiles"][0]["motion"], {"source": "sensor/PIR", "on_at": 45, "off_at": 30})

    def test_second_stale_form_cannot_replace_the_first_save(self):
        other_form = self.example()
        current = encoded(from_form(self.example(), self.empty))
        with self.assertRaisesRegex(ValueError, "Настройки уже изменились"):
            from_form(other_form, current)

    def test_same_form_can_save_twice_without_reassigning_new_profile_id(self):
        form = self.example()
        first = from_form(form, self.empty)
        form["profiles"][0]["motion_count"] = 8
        second = from_form(form, encoded(first))
        self.assertEqual(second["profiles"][0]["id"], first["profiles"][0]["id"])
        self.assertEqual(second["profiles"][0]["motion_count"], 8)

    def test_new_form_gets_new_session_and_previous_form_cannot_reclaim_it(self):
        form_a = self.example()
        after_a = encoded(from_form(form_a, self.empty))
        form_b = to_form(after_a)
        self.assertNotEqual(form_b["edit_session"], form_a["edit_session"])
        self.assertNotIn("_editor", form_b)
        form_b["profiles"][0]["quiet_seconds"] = 30
        after_b = encoded(from_form(form_b, after_a))
        with self.assertRaisesRegex(ValueError, "Настройки уже изменились"):
            from_form(form_a, after_b)

    def test_manual_changes_invalidate_an_open_form_even_when_the_session_matches(self):
        form = self.example()
        current = from_form(form, self.empty)
        current["profiles"][0]["quiet_seconds"] = 45
        with self.assertRaisesRegex(ValueError, "Настройки уже изменились"):
            from_form(form, encoded(current))

    def test_same_form_cannot_silently_rebind_profile_on_ambiguous_rename(self):
        form = self.example()
        current = from_form(form, self.empty)
        previous_id = current["profiles"][0]["id"]
        form["profiles"][0]["name"] = "Прихожая"
        with self.assertRaisesRegex(ValueError, "переименованием"):
            from_form(form, encoded(current))
        # If the user saved the deletion first, adding another profile is unambiguous.
        empty_form = {**form, "profiles": []}
        empty_current = from_form(empty_form, encoded(current))
        replacement = from_form(form, encoded(empty_current))
        self.assertNotEqual(replacement["profiles"][0]["id"], previous_id)

    def test_profile_names_must_differ_even_with_case_and_outer_space_changes(self):
        form = self.example()
        form["profiles"].append({**form["profiles"][0], "name": "  КУХНЯ  "})
        with self.assertRaisesRegex(ValueError, "Такое название уже есть"):
            from_form(form, self.empty)

    def test_does_not_save_unusable_profiles(self):
        for field, value, error in [
            ("appliance_min", 2, "превышает"),
            ("appliances", [{"kind": "binary", "source": "sensor/Motion", "active": 1}], "несколько раз"),
            ("doors", [{"source": "dreame_activity_kitchen/ready", "closed": 0}], "Выберите показание"),
            ("motion", {"kind": "threshold", "source": "sensor/PIR", "on_at": 30, "off_at": 30}, "должен быть выше"),
            ("id", "kitchen", "Откройте форму заново"),
        ]:
            with self.subTest(field=field):
                form = self.example()
                form["profiles"][0][field] = value
                with self.assertRaisesRegex(ValueError, error):
                    from_form(form, self.empty)

    def test_empty_form_and_existing_optional_values(self):
        self.assertEqual(from_form(to_form(self.empty), self.empty)["profiles"], [])
        [existing] = from_form(self.example(), self.empty)["profiles"]
        existing["id"] = "existing"
        for key in ("appliances", "appliance_min", "doors"):
            del existing[key]
        raw = encoded({"profiles": [existing]})
        [profile] = to_form(raw)["profiles"]
        self.assertEqual((profile["appliances"], profile["appliance_min"], profile["doors"]), ([], 0, []))
        self.assertEqual(profile["id"], "existing")
