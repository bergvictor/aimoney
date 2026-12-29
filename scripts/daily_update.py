#!/usr/bin/env python3
"""Run the owner's daily AIMoney update without a model or console window.

    pythonw.exe scripts/daily_update.py [--config FILE]

Reads a private settings file outside the repository, runs the optional
payments check hidden, checks that the payments file is fresh and marked ok,
then calls push_cockpit.main in this process with an empty payload,
--local-jobs and --expire-days. Writes last-run.json and appends one line to
runs.log (keeping the last 200 lines) next to the settings file.
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPTS_DIR = Path(__file__).resolve().parent
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import push_cockpit as pc  # noqa: E402

DEFAULT_CONFIG = Path("C:/coding-projects/_runtime/aimoney-feed/config.json")
DEFAULT_EXPIRE_DAYS = 14
PAYMENTS_TIMEOUT = 60
PAYMENTS_MAX_AGE = dt.timedelta(hours=2)
LOCK_MAX_AGE = dt.timedelta(minutes=30)
MAX_LOG_LINES = 200


def _say(message: str, err: bool = False) -> None:
    stream = sys.stderr if err else sys.stdout
    if stream is None:
        return
    try:
        print(message, file=stream)
    except (OSError, ValueError):
        pass


def _secrets() -> list[str]:
    found = []
    token, _ = pc.read_token()
    if token:
        found.append(token)
    env_token = (os.environ.get("AIMONEY_ADMIN_TOKEN") or "").strip()
    if env_token and env_token not in found:
        found.append(env_token)
    return found


def _scrub_all(obj, secrets: list[str]):
    out = obj
    for secret in secrets:
        out = pc.scrub(out, secret)
    return out


def _read_lock_time(lock_path: Path) -> dt.datetime | None:
    try:
        raw = lock_path.read_text(encoding="utf-8")
        data = json.loads(raw)
        if isinstance(data, dict):
            parsed = pc.parse_time(data.get("started_at"))
            if parsed is not None:
                return parsed
    except (OSError, ValueError):
        pass
    try:
        return dt.datetime.fromtimestamp(lock_path.stat().st_mtime, tz=dt.timezone.utc)
    except OSError:
        return None


def _acquire_lock(lock_path: Path, now: dt.datetime) -> tuple[bool, bool]:
    """(acquired, replaced_stale). Atomic creation via O_CREAT|O_EXCL."""
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    replaced_stale = False
    for _ in range(2):
        try:
            fd = os.open(str(lock_path), os.O_CREAT | os.O_EXCL | os.O_WRONLY)
        except FileExistsError:
            lock_time = _read_lock_time(lock_path)
            if lock_time is not None and (now - lock_time) < LOCK_MAX_AGE:
                return False, False
            try:
                lock_path.unlink()
            except FileNotFoundError:
                pass
            except OSError:
                return False, False
            replaced_stale = True
            continue
        except OSError:
            return False, False
        try:
            body = json.dumps({"pid": os.getpid(), "started_at": pc.iso_z(now)}) + "\n"
            os.write(fd, body.encode("utf-8"))
        finally:
            os.close(fd)
        return True, replaced_stale
    return False, False


def _load_config(path: Path) -> tuple[dict, list[str], list[str]]:
    if not path.exists():
        return {}, ["Settings file not found, using defaults."], []
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except (OSError, ValueError):
        return {}, [], ["Could not read the settings file."]
    if not isinstance(data, dict):
        return {}, [], ["Settings file must hold a JSON object."]
    return data, [], []


def _run_payments_command(command, timeout: float) -> str | None:
    if not command:
        return None
    if not isinstance(command, list) or not all(isinstance(part, str) and part for part in command):
        return "Payments command setting is not a valid list, skipped."
    kwargs = {
        "shell": False,
        "stdin": subprocess.DEVNULL,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "timeout": timeout,
    }
    create_no_window = getattr(subprocess, "CREATE_NO_WINDOW", 0)
    if create_no_window:
        kwargs["creationflags"] = create_no_window
    try:
        proc = subprocess.run(command, **kwargs)
    except subprocess.TimeoutExpired:
        return "The payments check took too long and was stopped."
    except OSError:
        return "Could not start the payments check."
    if proc.returncode != 0:
        return f"The payments check ended with exit code {proc.returncode}."
    return None


def _check_payments_file(path_value, now: dt.datetime) -> tuple[Path | None, str | None]:
    if not path_value:
        return None, None
    path = Path(str(path_value))
    try:
        data = json.loads(path.read_text(encoding="utf-8-sig"))
    except FileNotFoundError:
        return None, "Payments file was not found, continuing without payments."
    except (OSError, ValueError):
        return None, "Payments file could not be read, continuing without payments."
    if not isinstance(data, dict) or data.get("ok") is not True:
        return None, "Payments file was not marked ok, continuing without payments."
    observed = pc.parse_time(data.get("observed_at"))
    if observed is None:
        return None, "Payments file has no valid observed time, continuing without payments."
    if (now - observed) >= PAYMENTS_MAX_AGE:
        return None, "Payments file is older than two hours, continuing without payments."
    return path, None


def _append_log(log_path: Path, line: str) -> None:
    log_path.parent.mkdir(parents=True, exist_ok=True)
    existing: list[str] = []
    if log_path.exists():
        try:
            existing = [ln for ln in log_path.read_text(encoding="utf-8").splitlines() if ln.strip()]
        except OSError:
            existing = []
    lines = (existing + [pc.one_line(line)])[-MAX_LOG_LINES:]
    tmp = log_path.with_name(log_path.name + ".tmp")
    tmp.write_text("\n".join(lines) + "\n", encoding="utf-8")
    os.replace(tmp, log_path)


def _log_line(summary: dict) -> str:
    status = "ok" if summary["ok"] else "failed"
    payments = "yes" if summary["payments_read"] else "no"
    bt = summary.get("braintrust") if isinstance(summary.get("braintrust"), dict) else {}
    line = (
        f"{summary['time']} {status} payments={payments} "
        f"money_added={summary['money_added']} jobs_sent={summary['jobs_sent']} "
        f"jobs_expired={summary['jobs_expired']} "
        f"braintrust_read={int(bt.get('read') or 0)} "
        f"braintrust_open={int(bt.get('open_to_norway') or 0)} "
        f"braintrust_sent={int(bt.get('sent') or 0)} "
        f"braintrust_expired={int(bt.get('expired') or 0)}"
    )
    if summary["warnings"]:
        line += f" warnings={len(summary['warnings'])}"
    if summary["errors"]:
        line += f" errors={len(summary['errors'])}: {pc.one_line(summary['errors'][0])[:160]}"
    return line


def run_daily_update(
    config_path: str | Path = DEFAULT_CONFIG,
    *,
    now: dt.datetime | None = None,
    payments_timeout: float = PAYMENTS_TIMEOUT,
) -> tuple[int, dict | None]:
    now = now or pc.utc_now()
    cfg_path = Path(config_path)
    state_dir = cfg_path.parent
    lock_path = state_dir / "daily-update.lock"
    acquired, replaced_stale = _acquire_lock(lock_path, now)
    if not acquired:
        _say("Daily update is already running, skipping this start.")
        return 1, None

    summary = {
        "time": pc.iso_z(now),
        "ok": False,
        "payments_read": False,
        "money_added": 0,
        "jobs_sent": 0,
        "jobs_expired": 0,
        "braintrust": {
            "read": 0,
            "open_to_norway": 0,
            "sent": 0,
            "expired": 0,
        },
        "warnings": [],
        "errors": [],
    }
    if replaced_stale:
        summary["warnings"].append("Ignored a lock file older than 30 minutes.")

    try:
        try:
            cfg, cfg_warnings, cfg_errors = _load_config(cfg_path)
            summary["warnings"].extend(cfg_warnings)
            summary["errors"].extend(cfg_errors)

            if not cfg_errors:
                cmd_warning = _run_payments_command(cfg.get("payments_command"), payments_timeout)
                if cmd_warning:
                    summary["warnings"].append(cmd_warning)

                payments_path, pay_warning = _check_payments_file(cfg.get("payments_file"), now)
                if pay_warning:
                    summary["warnings"].append(pay_warning)

                raw_expire = cfg.get("expire_days", DEFAULT_EXPIRE_DAYS)
                try:
                    expire_days = max(0, int(raw_expire))
                except (TypeError, ValueError):
                    expire_days = DEFAULT_EXPIRE_DAYS
                    summary["warnings"].append("Invalid expire_days setting, using 14 days.")

                with tempfile.TemporaryDirectory(prefix="aimoney-daily-") as tmp_dir:
                    tmp_path = Path(tmp_dir)
                    empty_file = tmp_path / "empty.json"
                    push_out = tmp_path / "result.json"
                    empty_file.write_text('{"money": [], "leads": []}\n', encoding="utf-8")

                    argv = [
                        "--in", str(empty_file),
                        "--out", str(push_out),
                        "--local-jobs",
                        "--expire-days", str(expire_days),
                    ]
                    if payments_path is not None:
                        argv.extend(["--payments", str(payments_path)])
                    if cfg.get("api"):
                        argv.extend(["--api", str(cfg["api"])])
                    if cfg.get("jobs_dir"):
                        argv.extend(["--jobs-dir", str(cfg["jobs_dir"])])

                    push_code = pc.main(argv)
                    push_data = {}
                    if push_out.exists():
                        try:
                            push_data = json.loads(push_out.read_text(encoding="utf-8"))
                        except (OSError, ValueError):
                            summary["errors"].append("Could not read the push result.")

                    money_info = push_data.get("money") if isinstance(push_data.get("money"), dict) else {}
                    leads_info = push_data.get("leads") if isinstance(push_data.get("leads"), dict) else {}
                    bt_info = push_data.get("braintrust") if isinstance(push_data.get("braintrust"), dict) else {}
                    expired_info = push_data.get("expired")

                    push_errors = [pc.one_line(err) for err in (push_data.get("errors") or [])]
                    summary["money_added"] = int(money_info.get("inserted") or 0)
                    summary["jobs_sent"] = int(leads_info.get("upserted") or 0)
                    summary["jobs_expired"] = len(expired_info) if isinstance(expired_info, list) else 0
                    summary["braintrust"] = {
                        "read": int(bt_info.get("read") or 0),
                        "open_to_norway": int(bt_info.get("open_to_norway") or 0),
                        "sent": int(bt_info.get("sent") or 0),
                        "expired": int(bt_info.get("expired") or 0),
                    }
                    summary["payments_read"] = bool(
                        payments_path is not None
                        and isinstance(push_data.get("payments"), dict)
                        and not any("payments file" in e.lower() for e in push_errors)
                    )

                    for w in push_data.get("warnings") or []:
                        summary["warnings"].append(pc.one_line(w))
                    summary["errors"].extend(push_errors)
                    for rej in money_info.get("rejected") or []:
                        msg = rej.get("error") if isinstance(rej, dict) else rej
                        summary["errors"].append(f"Money entry refused: {pc.one_line(msg)}")

                    summary["ok"] = (push_code == 0) and bool(push_data.get("ok")) and not summary["errors"]
        except Exception as exc:
            secrets = _secrets()
            msg = f"Unexpected error: {type(exc).__name__}: {exc}"
            summary["errors"].append(pc.one_line(_scrub_all(msg, secrets))[:200])
            summary["ok"] = False

        secrets = _secrets()
        clean = _scrub_all(summary, secrets)
        pc.write_json(state_dir / "last-run.json", clean)
        _append_log(state_dir / "runs.log", _scrub_all(_log_line(clean), secrets))
        _say(_scrub_all(_log_line(clean), secrets))
        return (0 if clean["ok"] else 1), clean
    finally:
        try:
            lock_path.unlink()
        except OSError:
            pass


def _parser() -> argparse.ArgumentParser:
    p = argparse.ArgumentParser(description="Run the daily AIMoney update.")
    p.add_argument("--config", default=str(DEFAULT_CONFIG), help=f"settings JSON file (default {DEFAULT_CONFIG})")
    return p


def main(argv=None) -> int:
    args = _parser().parse_args(argv)
    code, _ = run_daily_update(args.config)
    return code


if __name__ == "__main__":
    sys.exit(main())
