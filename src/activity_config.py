"""Translate between the Wiren Board editor and the activity rules' JSON."""

import hashlib
import json
from pathlib import Path
import sys
from uuid import uuid4


CONFIG_PATH = Path("/mnt/data/etc/wb-mqtt-dreame/activity.json")
RESERVED_SOURCE_PREFIX = "dreame_activity_"


def revision(raw):
    return hashlib.sha256(raw).hexdigest()


def saved_revision(config, session, assigned_ids):
    state = json.dumps([config, session, assigned_ids], sort_keys=True).encode("ascii")
    return revision(state)


def to_form(raw):
    config = json.loads(raw)
    config.pop("_editor", None)
    for profile in config["profiles"]:
        profile.setdefault("appliances", [])
        profile.setdefault("appliance_min", 0)
        profile.setdefault("doors", [])
        for signal in [profile["motion"], *profile["appliances"]]:
            signal["kind"] = "threshold" if "on_at" in signal else "binary"
    return {**config, "edit_revision": revision(raw), "edit_session": uuid4().hex}


def from_form(form, current_raw):
    current = json.loads(current_raw)
    editor = current.pop("_editor", {})
    session = form["edit_session"]
    previously_assigned = {}
    if form["edit_revision"] != revision(current_raw):
        previously_assigned = editor.get("assigned_ids", {})
        if (editor.get("session") != session or
                editor.get("revision") != saved_revision(current, session, previously_assigned)):
            raise ValueError("Настройки уже изменились. Откройте форму заново и повторите правку.")

        names_without_ids = {profile["name"].strip().casefold() for profile in form["profiles"] if not profile["id"]}
        if previously_assigned.keys() - names_without_ids and names_without_ids - previously_assigned.keys():
            raise ValueError("Откройте форму заново перед переименованием уже сохранённого профиля.")

    # Confed has already validated the form against the schema. Check the
    # relationships between fields that the schema does not express.
    existing_ids = {profile["id"] for profile in current["profiles"]}
    seen_ids = set()
    seen_names = set()
    assigned_ids = {}
    profiles = []
    for index, profile in enumerate(form["profiles"], 1):
        profile = dict(profile)
        profile["name"] = profile["name"].strip()
        if not profile["name"]:
            raise ValueError(f"Введите название для профиля {index}.")
        # wb-rules measures JavaScript string lengths in UTF-16 code units.
        if len(profile["name"].encode("utf-16-le")) > 160:
            raise ValueError(f"Название профиля {index} слишком длинное. Сократите его.")
        label = f"Профиль «{profile['name']}»"
        normalized_name = profile["name"].casefold()
        if normalized_name in seen_names:
            raise ValueError(f"{label}. Такое название уже есть. Введите другое название.")
        seen_names.add(normalized_name)
        profile_id = profile["id"]
        if not profile_id:
            profile_id = previously_assigned.get(normalized_name)
            if profile_id is None:
                profile_id = "p" + uuid4().hex[:31]
            assigned_ids[normalized_name] = profile_id
        if profile_id in seen_ids or (profile["id"] and profile_id not in existing_ids):
            raise ValueError(f"{label}. Откройте форму заново и повторите правку.")
        if profile["appliance_min"] > len(profile["appliances"]):
            raise ValueError(f"{label}. Число нужных приборов превышает число выбранных каналов приборов.")

        seen_sources = set()
        for signal in [profile["motion"], *profile["appliances"], *profile["doors"]]:
            source = signal["source"]
            if len(source.encode("utf-16-le")) > 480:
                raise ValueError(f"{label}. Слишком длинное имя канала {source}.")
            if source.startswith(RESERVED_SOURCE_PREFIX):
                raise ValueError(f"{label}. Выберите показание датчика или прибора вместо канала {source}.")
            if source in seen_sources:
                raise ValueError(f"{label}. Канал {source} выбран несколько раз.")
            if "on_at" in signal and signal["on_at"] <= signal["off_at"]:
                raise ValueError(f"{label}. У канала {source} порог начала активности должен быть выше порога окончания.")
            seen_sources.add(source)

        seen_ids.add(profile_id)
        profile["id"] = profile_id
        profile["motion"] = {key: value for key, value in profile["motion"].items() if key != "kind"}
        profile["appliances"] = [
            {key: value for key, value in appliance.items() if key != "kind"}
            for appliance in profile["appliances"]
        ]
        profiles.append(profile)
    config = {"profiles": profiles}
    editor = {
        "session": session,
        "assigned_ids": assigned_ids,
        "revision": saved_revision(config, session, assigned_ids),
    }
    return {**config, "_editor": editor}


def main(command):
    try:
        raw = sys.stdin.buffer.read()
        if command == "to-json":
            result = to_form(raw)
        elif command == "from-json":
            result = from_form(json.loads(raw), CONFIG_PATH.read_bytes())
        else:
            raise ValueError("Ожидается команда to-json или from-json.")
        output = json.dumps(result, ensure_ascii=False, allow_nan=False, indent=2) + "\n"
        sys.stdout.buffer.write(output.encode("utf-8"))
    except (ValueError, KeyError, TypeError, OSError) as exc:
        sys.stderr.buffer.write(f"{exc}\n".encode("utf-8"))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1] if len(sys.argv) == 2 else ""))
