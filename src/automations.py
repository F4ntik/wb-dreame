"""Local cleaning rules with durable claim-before-send and no pending jobs."""

import json
import logging
import re
import sqlite3
import threading
from contextlib import closing, contextmanager
from datetime import datetime
from hashlib import sha256
from pathlib import Path
from time import monotonic
from uuid import uuid4
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from config import Refused, integer
from jobs import _normalize, check_zone_geometry, job_zones

MAX_RULES = 32
MAX_EVENT_AGE = 10
DISPATCH_PAUSE = 30
RULE_ID = re.compile(r"[a-f0-9]{32}\Z")
WALL_TIME = re.compile(r"(?:[01][0-9]|2[0-3]):[0-5][0-9]\Z")
TOPIC_LEVEL = re.compile(r"[^/+#\x00-\x1f\x7f]{1,128}\Z")
RUN_UNKNOWN = "Ответ робота неизвестен. Повторной отправки не будет."
RUN_BUSY = "В этот момент уже обрабатывается другой запуск по правилу."
RUN_SETTLING = "Недавно отправлено задание по другому правилу. Пылесосу нужно время обновить состояние."
SCHEMA = """
CREATE TABLE IF NOT EXISTS rules (
    id TEXT PRIMARY KEY, version INTEGER NOT NULL, binding TEXT NOT NULL,
    name TEXT NOT NULL, enabled INTEGER NOT NULL, trigger TEXT NOT NULL, job TEXT NOT NULL,
    changed REAL NOT NULL, time_slot TEXT NOT NULL DEFAULT '', channel_until REAL,
    last_request_id TEXT, last_at TEXT, last_status TEXT, last_reason TEXT
)
"""


class AutomationConflict(Refused):
    """The rule or its binding changed after the panel read it."""


def _trigger(data):
    if type(data) is dict:
        time_fields = {"kind", "time", "weekdays"}
        if data.get("kind") == "time" and data.keys() in (time_fields, time_fields | {"timezone"}):
            at, days = data["time"], data["weekdays"]
            if (isinstance(at, str) and WALL_TIME.fullmatch(at)
                    and type(days) is list and 1 <= len(days) <= 7
                    and all(integer(day, 1, 7) for day in days) and len(set(days)) == len(days)):
                if "timezone" in data:
                    _zone(data["timezone"])
                return {**data, "weekdays": sorted(days)}
        if data.get("kind") == "channel" and data.keys() == {
                "kind", "device", "control", "value", "cooldown_minutes"}:
            if (all(_topic_level(data[key]) for key in ("device", "control"))
                    and integer(data["value"], 0, 1)
                    and integer(data["cooldown_minutes"], 1, 1440)):
                return data.copy()
    raise Refused("Проверьте время, дни недели или двоичный канал и паузу между срабатываниями.")


def _topic_level(value):
    return isinstance(value, str) and value.isprintable() and TOPIC_LEVEL.fullmatch(value) is not None


def _zone(value):
    if isinstance(value, str) and 1 <= len(value) <= 128:
        try:
            return ZoneInfo(value)
        except (ValueError, ZoneInfoNotFoundError):
            pass
    raise Refused("Выберите поддерживаемый часовой пояс, например Europe/Moscow.")


def _job(data):
    if (type(data) is not dict or data.get("kind") not in ("all", "rooms", "zone", "shortcut")
            or data.keys() & {"request_id", "action"}):
        raise Refused("Выберите всю карту, комнаты, зоны или сценарий Dreamehome.")
    normalized = _normalize({**data, "request_id": "automation-validation", "action": "start"})
    return {key: value for key, value in normalized.items() if key not in ("request_id", "action")}


def _json(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def _run_result(row):
    if row["last_request_id"] is None:
        return None
    return {"at": row["last_at"], "status": row["last_status"], "reason": row["last_reason"],
            "request_id": row["last_request_id"]}


def _rule(row):
    return {"id": row["id"], "version": row["version"], "name": row["name"], "enabled": bool(row["enabled"]),
            "trigger": json.loads(row["trigger"]), "job": json.loads(row["job"]), "last_run": _run_result(row)}


class Automations:
    """Rules for one robot. The driver owns one instance under its process lock."""

    def __init__(self, state_dir, device_id, map_snapshot, web_job, *,
                 channel_allowed=None, clock=None):
        self._path = Path(state_dir) / "automations.sqlite3"
        self._binding = sha256(device_id.encode()).hexdigest() if device_id else ""
        self._map_snapshot = map_snapshot
        self._web_job = web_job
        self._channel_allowed = channel_allowed
        self._system_clock = clock is None
        self._clock = clock or (lambda: datetime.now().astimezone())
        self._timer_lock = threading.Lock()
        self._dispatch_lock = threading.Lock()
        self._last_tick = None
        with self._database(write=True) as db:
            db.execute(SCHEMA)
            db.execute("""CREATE TABLE IF NOT EXISTS dispatch_guard (
                id INTEGER PRIMARY KEY CHECK(id = 1), binding TEXT NOT NULL,
                request_id TEXT NOT NULL, until REAL NOT NULL
            )""")
            db.execute("""UPDATE dispatch_guard SET until = max(until, ?)
                          WHERE request_id IN (SELECT last_request_id FROM rules WHERE last_status = 'starting')""",
                       (self._now().timestamp() + DISPATCH_PAUSE,))
            db.execute("UPDATE rules SET last_status = 'unknown', last_reason = ? WHERE last_status = 'starting'",
                       (RUN_UNKNOWN,))

    @contextmanager
    def _database(self, *, write=False):
        with closing(sqlite3.connect(self._path)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA synchronous = FULL")
            if write:
                db.execute("BEGIN IMMEDIATE")
            yield db

    def _now(self, now=None):
        moment = self._clock() if now is None else now
        if moment.utcoffset() is None:
            raise ValueError("Для правила нужно локальное время с часовым поясом.")
        return moment

    @staticmethod
    def _get(db, rule_id):
        return db.execute("SELECT * FROM rules WHERE id = ?", (rule_id,)).fetchone()

    @classmethod
    def _editable(cls, db, payload):
        rule_id, version = payload["id"], payload["version"]
        if (not isinstance(rule_id, str) or not RULE_ID.fullmatch(rule_id)
                or not integer(version, 1, 2**63 - 1)):
            raise Refused("Укажите правило и его версию.")
        row = cls._get(db, rule_id)
        if not row or row["version"] != version:
            raise AutomationConflict("Правило уже изменили или удалили. Обновите список.")
        return row

    def _check_binding(self, row=None):
        if not self._binding:
            raise AutomationConflict("Сначала привяжите пылесос к драйверу.")
        if row is not None and row["binding"] != self._binding:
            raise AutomationConflict("Правило привязано к другому пылесосу. Создайте новое правило.")

    def _check_map(self, job):
        plan = self._map_snapshot()
        if not plan:
            raise AutomationConflict("Дождитесь связи с пылесосом и загрузки карты.")
        if plan["id"] != job["map_id"] or plan["revision"] != job["revision"]:
            raise AutomationConflict("Карта изменилась. Выберите цель заново на актуальной карте.")
        if job["kind"] == "rooms" and any(str(room) not in plan["rooms"] for room in job["rooms"]):
            raise Refused("На карте нет одной из выбранных комнат.")
        if job["kind"] == "zone":
            grid = (plan.get("floor") or {}).get("grid_size")
            for number, zone in enumerate(job_zones(job), 1):
                try:
                    check_zone_geometry(zone, plan, grid)
                except Refused as exc:
                    raise Refused(f"Зона {number}: {exc}") from exc

    def _check_channel(self, trigger):
        if (trigger["kind"] == "channel" and self._channel_allowed is not None
                and not self._channel_allowed(trigger["device"], trigger["control"], trigger["value"])):
            raise AutomationConflict("Выбранный двоичный канал WB сейчас недоступен.")

    def list_rules(self):
        with self._database() as db:
            return {"rules": [_rule(row) for row in db.execute("SELECT * FROM rules ORDER BY rowid")]}

    def enabled_inputs(self):
        with self._database() as db:
            triggers = (json.loads(row[0]) for row in db.execute(
                "SELECT trigger FROM rules WHERE enabled = 1 AND binding = ?", (self._binding,)))
            return {(t["device"], t["control"], t["value"]) for t in triggers if t["kind"] == "channel"}

    def change(self, payload):
        if type(payload) is not dict:
            raise Refused("Проверьте параметры правила.")
        op = payload.get("op")
        key = {"op", "id", "version"}
        if op == "save":
            fields = {"op", "name", "trigger", "job"}
            if payload.keys() in (fields, fields | key):
                return {"rule": self._save(payload)}
        elif op == "enable" and payload.keys() == key | {"enabled"} and type(payload["enabled"]) is bool:
            return {"rule": self._enable(payload)}
        elif op == "delete" and payload.keys() == key:
            with self._database(write=True) as db:
                row = self._editable(db, payload)
                db.execute("DELETE FROM rules WHERE id = ?", (row["id"],))
            return {"deleted": row["id"]}
        elif op == "preview" and payload.keys() in (key, {"op", "job"}, {"op", "job", "trigger"}):
            return self._preview(payload)
        raise Refused("Проверьте действие и поля правила.")

    def _save(self, payload):
        name = payload["name"]
        if not isinstance(name, str) or not 1 <= len(name.strip()) <= 64 or not name.strip().isprintable():
            raise Refused("Укажите название правила до 64 символов.")
        trigger, job = _trigger(payload["trigger"]), _job(payload["job"])
        self._check_binding()
        self._check_map(job)
        self._check_channel(trigger)
        with self._database(write=True) as db:
            changed = self._now().timestamp()
            fields = (name.strip(), _json(trigger), _json(job), changed)
            if "id" in payload:
                row = self._editable(db, payload)
                self._check_binding(row)
                previous = json.loads(row["job"])
                if previous["map_id"] != job["map_id"]:
                    raise AutomationConflict("Правило привязано к другой карте. Создайте новое правило.")
                if row["enabled"]:
                    raise AutomationConflict("Выключите правило перед редактированием.")
                rule_id = row["id"]
                time_slot = "" if trigger["kind"] == "time" and trigger != json.loads(row["trigger"]) else row["time_slot"]
                db.execute("""UPDATE rules SET name = ?, trigger = ?, job = ?, changed = ?, time_slot = ?,
                              version = version + 1 WHERE id = ?""", (*fields, time_slot, rule_id))
            else:
                if db.execute("SELECT COUNT(*) FROM rules").fetchone()[0] >= MAX_RULES:
                    raise Refused(f"Можно сохранить до {MAX_RULES} правил.")
                rule_id = uuid4().hex
                db.execute("""INSERT INTO rules (id, binding, version, enabled, name, trigger, job, changed)
                              VALUES (?, ?, 1, 0, ?, ?, ?, ?)""", (rule_id, self._binding, *fields))
            return _rule(self._get(db, rule_id))

    def _enable(self, payload):
        enabled = payload["enabled"]
        if enabled:
            with self._database() as db:
                row = self._editable(db, payload)
            self._check_binding(row)
            self._check_map(json.loads(row["job"]))
            self._check_channel(_trigger(json.loads(row["trigger"])))
        with self._database(write=True) as db:
            row = self._editable(db, payload)
            if bool(row["enabled"]) != enabled:
                db.execute("""UPDATE rules SET enabled = ?, changed = ?, version = version + 1 WHERE id = ?""",
                           (int(enabled), self._now().timestamp(), row["id"]))
                row = self._get(db, row["id"])
            return _rule(row)

    def _preview(self, payload):
        if "id" in payload:
            with self._database() as db:
                row = self._editable(db, payload)
            self._check_binding(row)
            self._check_channel(_trigger(json.loads(row["trigger"])))
            job = json.loads(row["job"])
        else:
            self._check_binding()
            job = _job(payload["job"])
            if "trigger" in payload:
                self._check_channel(_trigger(payload["trigger"]))
        self._check_map(job)
        try:
            self._web_job({**job, "action": "start", "request_id": f"preview-{uuid4().hex}"}, True)
        except Refused as exc:
            raise AutomationConflict(str(exc)) from exc
        return {"status": "preview", "message": "Карта, цель и параметры проверены. Уборка не запущена."}

    def tick(self, now=None):
        """Only evaluate a newly observed minute, using each rule's local time."""
        steady = monotonic() if self._system_clock and now is None else None
        now = self._now(now)
        at = now.timestamp()
        with self._timer_lock:
            previous = self._last_tick
            self._last_tick = (at, steady)
        if previous is None:
            return []
        prior_at, prior_steady = previous
        elapsed = at - prior_at
        if (not 0 < elapsed <= 60 or int(at) // 60 != int(prior_at) // 60 + 1
                or steady is not None and prior_steady is not None and abs(elapsed - (steady - prior_steady)) > 5):
            return []
        return self._fire(now)

    def channel_changed(self, device, control, value, now=None):
        """Accept only a verified live MQTT transition, timestamped on receipt."""
        if not (_topic_level(device) and _topic_level(control) and integer(value, 0, 1)):
            return []
        now = self._now(now)
        if not self._fresh(now):
            return []
        return self._fire(now, channel=(device, control, value))

    def _fresh(self, moment, timer=False):
        current, event = self._now().timestamp(), moment.timestamp()
        if timer:
            return current >= event and int(current) // 60 == int(event) // 60
        return 0 <= current - event < MAX_EVENT_AGE

    def _claim(self, db, now, channel, can_dispatch):
        at = now.timestamp()
        attempts = []
        current = self._now().timestamp()
        settling = db.execute("SELECT 1 FROM dispatch_guard WHERE binding = ? AND until > ?",
                              (self._binding, current)).fetchone() is not None
        rows = db.execute("SELECT * FROM rules WHERE enabled = 1 ORDER BY rowid").fetchall()
        for row in rows:
            trigger = json.loads(row["trigger"])
            if channel is None:
                if trigger["kind"] != "time" or int(row["changed"]) // 60 >= int(at) // 60:
                    continue
                try:
                    local = now.astimezone(_zone(trigger["timezone"])) if "timezone" in trigger else now
                except Refused:
                    continue
                slot = local.strftime("%Y-%m-%dT%H:%M")
                if (trigger["time"] != slot[-5:] or local.isoweekday() not in trigger["weekdays"]
                        or row["time_slot"] >= slot):
                    continue
                time_slot, channel_until = slot, row["channel_until"]
            else:
                if (trigger["kind"] != "channel" or channel != (trigger["device"], trigger["control"], trigger["value"])
                        or at <= row["changed"] or row["channel_until"] is not None and at < row["channel_until"]):
                    continue
                time_slot, channel_until = row["time_slot"], at + 60 * trigger["cooldown_minutes"]
            reason = None
            if not self._binding or row["binding"] != self._binding:
                reason = "Правило привязано к другому пылесосу. Создайте новое правило."
            elif not can_dispatch:
                reason = RUN_BUSY
            elif settling:
                reason = RUN_SETTLING
            request_id = f"automation-{row['id']}-{uuid4().hex}"
            status = "skipped" if reason else "starting"
            db.execute("""UPDATE rules SET time_slot = ?, channel_until = ?, last_request_id = ?,
                          last_at = ?, last_status = ?, last_reason = ? WHERE id = ?""",
                       (time_slot, channel_until, request_id, now.isoformat(), status,
                        reason or "Проверяем готовность пылесоса.", row["id"]))
            attempts.append((row["id"], row["version"], request_id, status))
            if not reason:
                db.execute("INSERT OR REPLACE INTO dispatch_guard VALUES (1, ?, ?, ?)",
                           (self._binding, request_id, current + DISPATCH_PAUSE))
                can_dispatch = False
        return attempts

    def _fire(self, now, *, channel=None):
        admitted = self._dispatch_lock.acquire(blocking=False)
        try:
            # Commit the time/cooldown claim before calling the robot or its job journal.
            with self._database(write=True) as db:
                attempts = self._claim(db, now, channel, admitted)
            return [result for attempt in attempts if (result := self._finish(attempt, now, channel is None)) is not None]
        finally:
            if admitted:
                self._dispatch_lock.release()

    def _finish(self, attempt, now, timer):
        rule_id, version, request_id, status = attempt
        if status != "starting":
            with self._database() as db:
                row = self._get(db, rule_id)
                return _run_result(row) if row and row["last_request_id"] == request_id else None
        # A concurrent edit can cancel a claim before dispatch. Once dispatch begins,
        # the edit waits for the result of that already-started operation.
        with self._database(write=True) as db:
            row = self._get(db, rule_id)
            if not row or row["last_request_id"] != request_id:
                db.execute("DELETE FROM dispatch_guard WHERE request_id = ?", (request_id,))
                return None
            if row["version"] != version or not row["enabled"]:
                status, reason = "skipped", "Правило изменилось до отправки задания."
            elif not self._fresh(now, timer=timer):
                status, reason = "skipped", "Событие устарело. Задание пропущено."
            else:
                status, reason = self._run(row, request_id)
            if status == "skipped":
                db.execute("DELETE FROM dispatch_guard WHERE request_id = ?", (request_id,))
            else:
                db.execute("UPDATE dispatch_guard SET until = ? WHERE request_id = ?",
                           (self._now().timestamp() + DISPATCH_PAUSE, request_id))
            db.execute("UPDATE rules SET last_status = ?, last_reason = ? WHERE id = ?", (status, reason, rule_id))
            return _run_result(self._get(db, rule_id))

    def _run(self, row, request_id):
        request = {**json.loads(row["job"]), "request_id": request_id, "action": "start"}
        try:
            self._check_channel(json.loads(row["trigger"]))
            response = self._web_job(request, False)
        except Refused as exc:
            return "skipped", str(exc)
        except Exception as exc:
            logging.warning("Не удалось подтвердить запуск по локальному правилу (%s)", type(exc).__name__)
            return "unknown", RUN_UNKNOWN
        if isinstance(response, dict) and response.get("status") == "acknowledged":
            return "acknowledged", "Пылесос принял задание."
        return "unknown", RUN_UNKNOWN
