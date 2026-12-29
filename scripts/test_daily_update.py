"""Offline tests for scripts/daily_update.py and scripts/register_daily_update.ps1.

Runs entirely against temporary folders and a localhost FakeApi on 127.0.0.1.
No network, no real runtime directories, no scheduled tasks touched.

Run from repo root: python -m unittest scripts/test_daily_update.py
"""
import contextlib
import datetime as dt
import io
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import daily_update as du  # noqa: E402
import push_cockpit as pc  # noqa: E402
from test_push_cockpit import (  # noqa: E402
    BraintrustDirect, FakeApi, FakeBraintrustOpener, TODAY, TOKEN as DUMMY_AUTH, bt_job, bt_page, sale,
)


class DailyUpdateTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.state_dir = self.dir / "feed"
        self.state_dir.mkdir()
        self.jobs_dir = self.dir / "jobs"
        self.jobs_dir.mkdir()
        self.api = FakeApi()
        self.addCleanup(self.api.close)
        self.now = dt.datetime(2026, 12, 29, 7, 40, tzinfo=dt.timezone.utc)
        bt_closed = [bt_job(5000 + i, "US Only Python Role", locations=[{"custom_location": "united_states_only"}]) for i in range(20)]
        self.bt_opener = FakeBraintrustOpener({pc.BRAINTRUST_API_URL: bt_page(bt_closed)})
        for patch in (
            mock.patch.object(pc, "DEV_VARS", self.dir / "absent.dev.vars"),
            mock.patch.object(pc, "RETRY_DELAY", 0),
            mock.patch.object(pc, "utc_now", return_value=self.now),
            mock.patch.object(pc, "_BRAINTRUST_OPENER", self.bt_opener),
            mock.patch.dict(os.environ, {"AIMONEY_ADMIN_TOKEN": DUMMY_AUTH}),
        ):
            patch.start()
            self.addCleanup(patch.stop)

        # One valid open job so --local-jobs sends a real job.
        (self.jobs_dir / "cinode_jobs.json").write_text(json.dumps([{
            "id": "https://cinode.com/market/requests/10",
            "title": "Python Data Engineer",
            "url": "https://cinode.com/market/requests/10",
            "salary": "",
            "job_type": "contract",
            "status": "open",
            "first_seen": "2026-12-28T10:00:00Z",
            "last_seen": "2026-12-29T05:00:00Z",
            "full_time": False,
        }]), encoding="utf-8")

        # One stale non-worker lead so --expire-days expires it.
        self.api.answers[("GET", "/api/leads?status=new&limit=200")] = lambda body, n: (200, {"leads": [
            {"id": 77, "source": "braintrust", "title": "Old gig", "seen_at": "2026-11-13T10:00:00Z"},
        ]})

    def write_config(self, **over) -> Path:
        cfg = {
            "api": self.api.url,
            "jobs_dir": str(self.jobs_dir),
            "expire_days": 14,
            **over,
        }
        path = self.state_dir / "config.json"
        path.write_text(json.dumps(cfg), encoding="utf-8")
        return path

    def write_payments(self, *, ok=True, observed_at=None) -> Path:
        path = self.state_dir / "payments.json"
        doc = {
            "ok": ok,
            "observed_at": observed_at if observed_at is not None else pc.iso_z(self.now - dt.timedelta(minutes=20)),
            "state": {"events": [sale()]},
        }
        path.write_text(json.dumps(doc), encoding="utf-8")
        return path

    def run_update(self, cfg_path, **kwargs):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            code, summary = du.run_daily_update(cfg_path, now=self.now, **kwargs)
        return code, summary, buf.getvalue()

    def test_happy_path_reads_fresh_payments_sends_jobs_expires_old_and_logs(self):
        payments = self.write_payments()
        cfg = self.write_config(
            payments_command=[sys.executable, "-c", "pass"],
            payments_file=str(payments),
        )
        code, summary, _ = self.run_update(cfg)
        self.assertEqual(code, 0)
        self.assertTrue(summary["ok"])
        self.assertTrue(summary["payments_read"])
        self.assertEqual(summary["money_added"], 1)
        self.assertEqual(summary["jobs_sent"], 1)
        self.assertEqual(summary["jobs_expired"], 1)
        self.assertEqual(summary["braintrust"], {"read": 20, "open_to_norway": 0, "sent": 0, "expired": 1})
        self.assertEqual(summary["warnings"], [])
        self.assertEqual(summary["errors"], [])

        last_run = json.loads((self.state_dir / "last-run.json").read_text(encoding="utf-8"))
        self.assertEqual(last_run, summary)
        log_lines = (self.state_dir / "runs.log").read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(log_lines), 1)
        self.assertIn(
            "ok payments=yes money_added=1 jobs_sent=1 jobs_expired=1 braintrust_read=20 braintrust_open=0 braintrust_sent=0 braintrust_expired=1",
            log_lines[0],
        )
        self.assertFalse((self.state_dir / "daily-update.lock").exists())

    def test_braintrust_counts_and_incomplete_warning_in_daily_summary(self):
        jobs = [BraintrustDirect.REAL_19303, BraintrustDirect.REAL_18128] + [
            bt_job(6000 + i, "US Only Role", locations=[{"custom_location": "united_states_only"}]) for i in range(18)
        ]
        cfg = self.write_config()
        with mock.patch.object(pc, "_BRAINTRUST_OPENER", FakeBraintrustOpener({pc.BRAINTRUST_API_URL: bt_page(jobs)})):
            code, summary, _ = self.run_update(cfg)
        self.assertEqual(code, 0)
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["jobs_sent"], 3)
        self.assertEqual(summary["braintrust"], {"read": 20, "open_to_norway": 2, "sent": 2, "expired": 1})
        log_lines = (self.state_dir / "runs.log").read_text(encoding="utf-8").splitlines()
        self.assertIn("braintrust_read=20 braintrust_open=2 braintrust_sent=2 braintrust_expired=1", log_lines[-1])

        # Incomplete Braintrust read warns, does not expire row 77, and keeps exit code 0.
        with mock.patch.object(pc, "_BRAINTRUST_OPENER", FakeBraintrustOpener({pc.BRAINTRUST_API_URL: TimeoutError("timed out")})):
            code2, summary2, _ = self.run_update(cfg)
        self.assertEqual(code2, 0)
        self.assertTrue(summary2["ok"])
        self.assertEqual(summary2["jobs_sent"], 1)
        self.assertEqual(summary2["jobs_expired"], 0)
        self.assertEqual(summary2["braintrust"], {"read": 0, "open_to_norway": 0, "sent": 0, "expired": 0})
        self.assertTrue(any("Braintrust timed out" in w for w in summary2["warnings"]))

    def test_failing_payments_command_warns_and_still_pushes(self):
        cfg = self.write_config(payments_command=[sys.executable, "-c", "import sys; sys.exit(2)"])
        code, summary, _ = self.run_update(cfg)
        self.assertEqual(code, 0)
        self.assertTrue(summary["ok"])
        self.assertFalse(summary["payments_read"])
        self.assertEqual(summary["jobs_sent"], 1)
        self.assertTrue(any("exit code 2" in w for w in summary["warnings"]))

    def test_hanging_payments_command_times_out_and_still_pushes(self):
        cfg = self.write_config(payments_command=[sys.executable, "-c", "import time; time.sleep(5)"])
        code, summary, _ = self.run_update(cfg, payments_timeout=0.2)
        self.assertEqual(code, 0)
        self.assertTrue(summary["ok"])
        self.assertEqual(summary["jobs_sent"], 1)
        self.assertTrue(any("took too long" in w for w in summary["warnings"]))

    def test_old_or_not_ok_payments_file_is_skipped_and_push_continues(self):
        old_payments = self.write_payments(ok=True, observed_at=pc.iso_z(self.now - dt.timedelta(hours=3)))
        cfg = self.write_config(payments_file=str(old_payments))
        code, summary, _ = self.run_update(cfg)
        self.assertEqual(code, 0)
        self.assertTrue(summary["ok"])
        self.assertFalse(summary["payments_read"])
        self.assertEqual(summary["money_added"], 0)
        self.assertTrue(any("older than two hours" in w for w in summary["warnings"]))
        self.assertEqual([c for c in self.api.calls() if c[1] == "/api/money"], [])

        bad_payments = self.write_payments(ok=False)
        cfg = self.write_config(payments_file=str(bad_payments))
        code2, summary2, _ = self.run_update(cfg)
        self.assertEqual(code2, 0)
        self.assertFalse(summary2["payments_read"])
        self.assertTrue(any("not marked ok" in w for w in summary2["warnings"]))

    def test_refused_push_returns_nonzero_and_records_error(self):
        self.api.answers[("POST", "/api/leads")] = lambda body, n: (401, {"error": "admin token required"})
        cfg = self.write_config()
        code, summary, _ = self.run_update(cfg)
        self.assertEqual(code, 1)
        self.assertFalse(summary["ok"])
        self.assertTrue(any("401" in e for e in summary["errors"]))
        log_text = (self.state_dir / "runs.log").read_text(encoding="utf-8")
        self.assertIn("failed", log_text)

    def test_second_start_while_locked_exits_at_once_and_stale_lock_is_ignored(self):
        cfg = self.write_config()
        lock = self.state_dir / "daily-update.lock"
        lock.write_text(json.dumps({"pid": 1234, "started_at": pc.iso_z(self.now - dt.timedelta(minutes=5))}), encoding="utf-8")
        code, summary, printed = self.run_update(cfg)
        self.assertEqual(code, 1)
        self.assertIsNone(summary)
        self.assertIn("already running", printed.lower())
        self.assertEqual(self.api.requests, [])
        self.assertFalse((self.state_dir / "last-run.json").exists())

        # Lock older than 30 minutes is ignored.
        lock.write_text(json.dumps({"pid": 1234, "started_at": pc.iso_z(self.now - dt.timedelta(minutes=35))}), encoding="utf-8")
        code2, summary2, _ = self.run_update(cfg)
        self.assertEqual(code2, 0)
        self.assertTrue(summary2["ok"])
        self.assertTrue(any("30 minutes" in w for w in summary2["warnings"]))
        self.assertFalse(lock.exists())

    def test_runs_log_keeps_last_200_lines(self):
        cfg = self.write_config()
        log_path = self.state_dir / "runs.log"
        log_path.write_text("\n".join(f"2026-12-01T00:00:00Z ok line={i}" for i in range(205)) + "\n", encoding="utf-8")
        code, _, _ = self.run_update(cfg)
        self.assertEqual(code, 0)
        lines = log_path.read_text(encoding="utf-8").splitlines()
        self.assertEqual(len(lines), 200)
        self.assertTrue(lines[0].endswith("line=6"))
        self.assertIn("2026-12-29T07:40:00Z ok", lines[-1])

    def test_token_never_appears_in_last_run_runs_log_or_output(self):
        self.api.answers[("POST", "/api/leads")] = lambda body, n: (500, {"error": f"bad Bearer {DUMMY_AUTH}"})
        self.api.answers[("GET", "/api/today")] = lambda body, n: (200, dict(TODAY, note=f"leak {DUMMY_AUTH}"))
        cfg = self.write_config()
        code, _, printed = self.run_update(cfg)
        self.assertEqual(code, 1)
        last_run_text = (self.state_dir / "last-run.json").read_text(encoding="utf-8")
        runs_log_text = (self.state_dir / "runs.log").read_text(encoding="utf-8")
        for label, text in (("last-run.json", last_run_text), ("runs.log", runs_log_text), ("stdout", printed)):
            self.assertNotIn(DUMMY_AUTH, text, f"admin token leaked into {label}")

    def test_unexpected_exception_records_error_scrubs_secret_and_removes_lock(self):
        cfg = self.write_config()
        # Write a previous good result so we prove it gets overwritten on crash.
        (self.state_dir / "last-run.json").write_text(json.dumps({"ok": True, "time": "2026-12-28T07:40:00Z"}), encoding="utf-8")
        boom = RuntimeError(f"failed\nwith Bearer {DUMMY_AUTH} " + ("x" * 240))
        with mock.patch.object(pc, "main", side_effect=boom):
            code, summary, printed = self.run_update(cfg)
        self.assertEqual(code, 1)
        self.assertFalse(summary["ok"])
        self.assertEqual(len(summary["errors"]), 1)
        err = summary["errors"][0]
        self.assertTrue(err.startswith("Unexpected error: RuntimeError: "), err)
        self.assertNotIn("\n", err)
        self.assertLessEqual(len(err), 200)
        self.assertNotIn(DUMMY_AUTH, err)
        last_run_text = (self.state_dir / "last-run.json").read_text(encoding="utf-8")
        runs_log_text = (self.state_dir / "runs.log").read_text(encoding="utf-8")
        self.assertFalse(json.loads(last_run_text)["ok"])
        for label, text in (("last-run.json", last_run_text), ("runs.log", runs_log_text), ("stdout", printed)):
            self.assertNotIn(DUMMY_AUTH, text, f"secret leaked into {label}")
        self.assertIn("failed", runs_log_text)
        self.assertFalse((self.state_dir / "daily-update.lock").exists())

    def test_example_config_and_register_ps1_contract(self):
        scripts_dir = Path(__file__).resolve().parent
        example = json.loads((scripts_dir / "daily_update.example.json").read_text(encoding="utf-8"))
        for key in ("payments_command", "payments_file", "expire_days", "api", "jobs_dir"):
            self.assertIn(key, example)

        ps1 = (scripts_dir / "register_daily_update.ps1").read_text(encoding="utf-8")
        self.assertIn(r"\AIMoney\DailyUpdate", ps1)
        self.assertIn("07:40", ps1)
        self.assertIn("15:40", ps1)
        self.assertIn("pythonw.exe", ps1)
        self.assertIn("-RunLevel Limited", ps1)
        self.assertNotIn("Highest", ps1)
        self.assertNotIn("RunAsAdministrator", ps1)
        self.assertIn("-StartWhenAvailable", ps1)
        self.assertIn("-AllowStartIfOnBatteries", ps1)
        self.assertIn("-DontStopIfGoingOnBatteries", ps1)
        self.assertIn("-Minutes 10", ps1)
        self.assertIn("-MultipleInstances IgnoreNew", ps1)
        self.assertIn("[switch]$Remove", ps1)
        self.assertIn("[switch]$Print", ps1)


if __name__ == "__main__":
    unittest.main()
