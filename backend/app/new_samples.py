# "New Samples" tab of the PGS & NIPGS updates Google Sheet, written through the same Apps Script web app
# as the edits sheet (apps_script/Code.gs, action newSample). The source sheets are never written to.
# Every submitted sample is kept in new_samples.json; a push that fails stays marked unsent and is retried.
import json
import re
import threading
from datetime import datetime
from pathlib import Path
from threading import Lock

from . import edits_sheet

LOG_PATH = Path(__file__).parent / "data" / "new_samples.json"
# _file_lock: only ever held for a plain read-modify-write of new_samples.json - never for a
# network call, so add() (and a bulk-add loop calling it many times in a row) is always fast.
# _push_lock: serializes retry_pending()'s own push loop against itself (so two overlapping
# calls - e.g. one per sample in a bulk add - don't both push the same unsent row at once);
# it is never held while add() runs, so a slow/stuck sheet push can no longer block new saves.
_file_lock = Lock()
_push_lock = Lock()

# (form key, sheet header) - the order of the columns the sheet gets when a header is missing
FIELDS = [
    ("sampleId", "Sample ID"), ("patient", "Patient Name"), ("embryos", "Number of Embryos"),
    ("embryo", "Embryo Name"), ("test", "Test Name"), ("receivedDate", "Date Sample Received"),
    ("receivedBy", "Received by"),
    ("biopsyDate", "Date of Biopsy"), ("client", "Client"), ("center", "Center Name"), ("embryologist", "Embryologist Name"),
    ("controlTag", "Controls (WGA/Seq Controls)"), ("emptyTubes", "Empty Tubes"), ("trfReceived", "Date TRF Received"), ("remarks", "Remarks"),
]


def _load() -> list:
    try:
        return json.loads(LOG_PATH.read_text(encoding="utf-8"))
    except Exception:
        return []


def _save(items: list) -> None:
    LOG_PATH.parent.mkdir(parents=True, exist_ok=True)
    LOG_PATH.write_text(json.dumps(items, ensure_ascii=False, indent=1), encoding="utf-8")


DATE_KEYS = {"receivedDate", "biopsyDate", "trfReceived"}


def _cell(key: str, value) -> str:
    """The form's date pickers send 2026-10-14; the tracker sheets write 14-10-2026."""
    v = str(value or "")
    m = re.fullmatch(r"(\d{4})-(\d{2})-(\d{2})", v) if key in DATE_KEYS else None
    return f"{m[3]}-{m[2]}-{m[1]}" if m else v


def _body(entry: dict) -> dict:
    return {"action": "newSample", "id": entry["id"], "addedBy": entry["addedBy"], "addedAt": entry["addedAt"],
            "row": [[h, _cell(k, entry["values"].get(k, ""))] for k, h in FIELDS]}


def retry_pending() -> int:
    """Send every unsent sample, oldest first; returns how many are still waiting. The network
    push itself runs with no file lock held, so a concurrent add() is never blocked behind it;
    the final save reloads fresh first and only patches the rows this call actually pushed, so
    an add() that happened while the push was in flight is never clobbered."""
    if not edits_sheet.configured():
        with _file_lock:
            return len([e for e in _load() if not e.get("sent")])
    with _push_lock:
        with _file_lock:
            items = _load()
        sent_ids, err_id, err_msg = [], None, ""
        for e in items:
            if e.get("sent"):
                continue
            try:
                edits_sheet._post(_body(e))
                sent_ids.append(e["id"])
            except Exception as ex:
                err_id, err_msg = e["id"], str(ex)
                break
        with _file_lock:
            items = _load()
            by_id = {e["id"]: e for e in items}
            for sid in sent_ids:
                if sid in by_id:
                    by_id[sid]["sent"], by_id[sid]["error"] = True, ""
            if err_id in by_id:
                by_id[err_id]["error"] = err_msg
            _save(items)
            return len([e for e in items if not e.get("sent")])


def _key(sample_id, embryo) -> str:
    return edits_sheet.record_key(sample_id, embryo)


def add(values: dict, names: list, user: str) -> dict:
    """Add one entry per embryo name (a single blank-named one when there are none). Nothing is added
    when an embryo of this Sample ID was already added, or a name repeats in the form."""
    names = [str(n or "").strip() for n in names] or [""]
    now = datetime.now()
    with _file_lock:
        items = _load()
        have = {_key(e["values"].get("sampleId"), e["values"].get("embryo")) for e in items}
        seen, dup = set(), []
        for n in names:
            k = _key(values["sampleId"], n)
            if k in have or k in seen:
                dup.append(n or "(no embryo name)")
            seen.add(k)
        if dup:
            return {"ok": False, "duplicates": dup}
        for i, n in enumerate(names):
            items.append({"id": now.strftime("%Y%m%d%H%M%S%f") + str(i), "addedBy": user, "addedAt": now.strftime("%Y-%m-%d %H:%M"),
                          "values": {**values, "embryo": n}, "sent": False, "error": ""})
        _save(items)
    threading.Thread(target=retry_pending, daemon=True).start()
    return {"ok": True, "added": len(names), "sheet": "sending" if edits_sheet.configured() else "not-configured"}
