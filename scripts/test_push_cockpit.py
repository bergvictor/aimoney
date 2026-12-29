"""Tests for push_cockpit.py: batching, the Authorization header, error
handling, dry runs, the payment watcher and job-file sources, and that the
admin token never reaches the result file. A fake cockpit API runs on
127.0.0.1 inside the test process; nothing touches the network, the real
.dev.vars or the real job files.

Run from the repo root: python -m unittest scripts/test_push_cockpit.py
"""
import contextlib
import datetime as dt
import io
import json
import os
import socket
import sys
import tempfile
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))
import push_cockpit as pc  # noqa: E402

TOKEN = "test-token-7f3a9c1e5b"
TODAY = {
    "money": {"month": "2026-10", "previous_month": "2026-09",
              "this_month": {"USD": 123456, "NOK": 79900}, "last_month": {},
              "all_time": {"USD": 123456, "NOK": 79900},
              "by_source_this_month": {"example": {"USD": 123456}, "lemonsqueezy": {"NOK": 79900}}},
    "recent_money": [],
    "leads": [{"id": i, "title": f"Study {i}", "pay_text": "$150 for 60 minutes", "url": f"https://app.respondent.io/p/{i}",
               "source": "respondent", "kind": "study", "fit": 8, "score": 120 - i} for i in range(1, 8)],
    "in_progress": [], "lead_counts": {"new": 7}, "lines": [], "collector": None, "time": "2026-10-16T10:00:00Z",
}


def money(i, **over):
    return {"source": "example", "kind": "income", "amount_cents": 1000 + i, "currency": "USD",
            "occurred_at": "2026-10-15", "evidence": f"Invented receipt {i}",
            "external_id": f"po_{i}", **over}


def lead(i, **over):
    return {"source": "respondent", "kind": "study", "external_id": f"p{i}", "title": f"Study {i}",
            "url": f"https://app.respondent.io/p/{i}", "pay_text": "$150 for 60 minutes", "fit": 8, **over}


class FakeApi:
    """The cockpit API on 127.0.0.1. It records every request and answers
    like the real routes, unless a test sets answers[(method, path)] to a
    function (body, nth call) -> (status, payload)."""

    def __init__(self):
        self.requests = []
        self.answers = {}
        self.delay = 0.0
        api = self

        class Handler(BaseHTTPRequestHandler):
            def do_GET(self):
                self.serve("GET")

            def do_POST(self):
                self.serve("POST")

            def do_PATCH(self):
                self.serve("PATCH")

            def log_message(self, *args):
                pass

            def serve(self, method):
                length = int(self.headers.get("Content-Length") or 0)
                raw = self.rfile.read(length) if length else b""
                body = json.loads(raw) if raw else None
                api.requests.append({"method": method, "path": self.path,
                                     "auth": self.headers.get("Authorization"), "body": body})
                n = sum(1 for r in api.requests if (r["method"], r["path"]) == (method, self.path))
                if api.delay:
                    time.sleep(api.delay)
                answer = api.answers.get((method, self.path))
                status, payload = answer(body, n) if answer else api.default(method, self.path, body)
                data = json.dumps(payload).encode()
                try:
                    self.send_response(status)
                    if isinstance(payload, dict) and "_location" in payload:
                        self.send_header("Location", payload["_location"])
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(data)))
                    self.end_headers()
                    self.wfile.write(data)
                except OSError:
                    pass  # the client already gave up (the timeout test)

        class Server(ThreadingHTTPServer):
            block_on_close = False  # do not wait for a handler still sleeping

            def handle_error(self, request, client_address):
                pass

        self.server = Server(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.05}, daemon=True).start()

    @staticmethod
    def default(method, path, body):
        if (method, path) == ("POST", "/api/money"):
            return 200, {"inserted": len(body["events"]), "duplicates": 0, "rejected": []}
        if (method, path) == ("POST", "/api/leads"):
            return 200, {"upserted": len(body["leads"]), "rejected": []}
        if (method, path) == ("GET", "/api/today"):
            return 200, TODAY
        if method == "PATCH" and path.startswith("/api/leads/"):
            return 200, {"id": int(path.rsplit("/", 1)[1]), "status": body["status"]}
        return 404, {"error": "not found"}

    def close(self):
        self.server.shutdown()
        self.server.server_close()

    def calls(self):
        """(method, path, items) per request."""
        out = []
        for r in self.requests:
            body = r["body"] or {}
            out.append((r["method"], r["path"], len(body.get("events") or body.get("leads") or [])))
        return out


class PushCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.api = FakeApi()
        self.addCleanup(self.api.close)
        # Never the real .dev.vars, never a real token, no wait before a retry.
        for patch in (mock.patch.object(pc, "DEV_VARS", self.dir / "absent.dev.vars"),
                      mock.patch.object(pc, "RETRY_DELAY", 0),
                      mock.patch.dict(os.environ, {"AIMONEY_ADMIN_TOKEN": TOKEN})):
            patch.start()
            self.addCleanup(patch.stop)

    def push(self, payload, *extra, api=None):
        """Run main() like the loop does; returns (exit code, result)."""
        inp, out = self.dir / "payload.json", self.dir / "result.json"
        if payload is not None:
            inp.write_text(json.dumps(payload), encoding="utf-8")
        printed = io.StringIO()
        with contextlib.redirect_stdout(printed), contextlib.redirect_stderr(printed):
            code = pc.main(["--in", str(inp), "--out", str(out), "--api", api or self.api.url, *extra])
        self.printed = printed.getvalue()
        self.out_text = out.read_text(encoding="utf-8")
        return code, json.loads(self.out_text)


class Batching(PushCase):
    def test_money_goes_first_then_leads_in_batches_then_today(self):
        code, r = self.push({"money": [money(i) for i in range(250)], "leads": [lead(i) for i in range(450)]},
                            "--batch-size", "200")
        self.assertEqual(code, 0)
        self.assertEqual(self.api.calls(), [
            ("POST", "/api/money", 200), ("POST", "/api/money", 50),
            ("POST", "/api/leads", 200), ("POST", "/api/leads", 200), ("POST", "/api/leads", 50),
            ("GET", "/api/today", 0)])
        self.assertTrue(r["ok"])
        self.assertEqual((r["money"]["inserted"], r["money"]["sent"]), (250, 250))
        self.assertEqual((r["leads"]["upserted"], r["leads"]["sent"]), (450, 450))
        self.assertEqual(r["today"]["lead_counts"], {"new": 7})
        self.assertEqual(r["errors"], [])

    def test_every_request_carries_the_bearer_token(self):
        self.push({"money": [money(1)], "leads": [lead(1)]})
        self.assertEqual([q["auth"] for q in self.api.requests], [f"Bearer {TOKEN}"] * 3)

    def test_the_report_leads_with_money_this_month_and_the_top_5_leads(self):
        code, r = self.push({"money": [], "leads": []})
        self.assertEqual(code, 0)
        self.assertEqual(self.api.calls(), [("GET", "/api/today", 0)])
        report = r["report"]
        self.assertEqual(report["money_this_month"], "NOK 799.00, USD 1,234.56")
        self.assertEqual(report["by_source_this_month"], {"example": "USD 1,234.56", "lemonsqueezy": "NOK 799.00"})
        self.assertEqual([l["title"] for l in report["top_leads"]], [f"Study {i}" for i in range(1, 6)])
        self.assertEqual(report["top_leads"][0]["url"], "https://app.respondent.io/p/1")
        self.assertEqual(report["top_leads"][0]["pay_text"], "$150 for 60 minutes")

    def test_batches_hold_50_by_default(self):
        self.push({"money": [money(i) for i in range(60)], "leads": [lead(i) for i in range(120)]})
        self.assertEqual([n for _, path, n in self.api.calls() if path != "/api/today"], [50, 10, 50, 50, 20])

    def test_the_batch_size_can_be_lowered_but_never_above_200(self):
        self.push({"leads": [lead(i) for i in range(90)]}, "--batch-size", "40")
        self.assertEqual([n for _, path, n in self.api.calls() if path == "/api/leads"], [40, 40, 10])
        self.api.requests.clear()
        self.push({"leads": [lead(i) for i in range(250)]}, "--batch-size", "500")
        self.assertEqual([n for _, path, n in self.api.calls() if path == "/api/leads"], [200, 50])

    def test_only_api_fields_leave_and_dates_are_normalized(self):
        self.push({"money": [money(1, occurred_at="Thu, 15 Jan 2026 10:00:00 +0100", mail_body="private")],
                   "leads": [lead(1, description="long private text", source="Respondent")]})
        sent_money = self.api.requests[0]["body"]["events"][0]
        sent_lead = self.api.requests[1]["body"]["leads"][0]
        self.assertEqual(sent_money["occurred_at"], "2026-01-15T09:00:00Z")
        self.assertNotIn("mail_body", sent_money)
        self.assertNotIn("description", sent_lead)
        self.assertEqual(sent_lead["source"], "respondent")


class Refusals(PushCase):
    def test_refused_leads_map_back_to_payload_positions_without_failing(self):
        # Payload lead 1 is refused here; the API refuses the 2nd item of its 2nd batch.
        self.api.answers[("POST", "/api/leads")] = lambda body, n: (
            200, {"upserted": len(body["leads"]) - (n == 2), "rejected": [1] if n == 2 else []})
        leads = [lead(0), {"source": "x", "title": "bad link", "url": "javascript:alert(1)"}] + [lead(i) for i in range(2, 252)]
        code, r = self.push({"leads": leads}, "--batch-size", "200")
        self.assertEqual(code, 0)
        self.assertTrue(r["ok"])
        self.assertEqual(r["leads"]["rejected"], [
            {"from": "payload", "index": 1, "error": "url must be an https:// link"},
            {"from": "payload", "index": 202, "error": "refused by the API"}])
        self.assertEqual((r["leads"]["sent"], r["leads"]["upserted"]), (251, 250))

    def test_a_refused_money_event_never_leaves_and_fails_the_run(self):
        no_receipt = {k: v for k, v in money(2).items() if k != "evidence"}
        code, r = self.push({"money": [money(1), no_receipt]})
        self.assertEqual(code, 1)
        self.assertFalse(r["ok"])
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["money"]["rejected"], [
            {"from": "payload", "index": 1, "error": "evidence is required: money only counts with a receipt"}])
        self.assertEqual(self.api.calls()[0], ("POST", "/api/money", 1))

    def test_the_api_refusing_a_whole_batch_is_counted_not_an_http_error(self):
        self.api.answers[("POST", "/api/money")] = lambda body, n: (
            400, {"inserted": 0, "duplicates": 0, "rejected": [{"index": 0, "error": "evidence is required"}]})
        code, r = self.push({"money": [money(1)]})
        self.assertEqual(code, 1)
        self.assertEqual(r["errors"], [])
        self.assertEqual(r["money"]["rejected"], [{"from": "payload", "index": 0, "error": "evidence is required"}])
        self.assertIsNotNone(r["today"])

    def test_repeats_count_as_duplicates_and_pass(self):
        self.api.answers[("POST", "/api/money")] = lambda body, n: (
            200, {"inserted": 0, "duplicates": len(body["events"]), "rejected": []})
        code, r = self.push({"money": [money(1), money(2)]})
        self.assertEqual(code, 0)
        self.assertEqual((r["money"]["inserted"], r["money"]["duplicates"]), (0, 2))


class Errors(PushCase):
    def test_a_server_error_is_retried_once_then_recorded(self):
        self.api.answers[("POST", "/api/leads")] = lambda body, n: (500, {"error": "D1 is down"})
        code, r = self.push({"money": [money(1)], "leads": [lead(1)]})
        self.assertEqual(code, 1)
        self.assertFalse(r["ok"])
        self.assertEqual([p for _, p, _ in self.api.calls()], ["/api/money", "/api/leads", "/api/leads", "/api/today"])
        self.assertEqual(r["errors"], ["POST /api/leads: HTTP 500 D1 is down"])
        self.assertEqual(r["money"]["inserted"], 1)
        self.assertIsNotNone(r["today"])

    def test_a_refused_token_stops_after_the_first_request(self):
        self.api.answers[("POST", "/api/money")] = lambda body, n: (401, {"error": "admin token required"})
        code, r = self.push({"money": [money(1)], "leads": [lead(1)]})
        self.assertEqual(code, 1)
        self.assertEqual(len(self.api.requests), 1)
        self.assertIn("HTTP 401 admin token required", r["errors"][0])
        self.assertIn(".dev.vars", r["errors"][0])
        self.assertIsNone(r["today"])

    def test_a_missing_cockpit_is_named(self):
        self.api.answers[("POST", "/api/money")] = lambda body, n: (404, {"error": "not found"})
        code, r = self.push({"money": [money(1)]})
        self.assertEqual(code, 1)
        self.assertIn("is the money cockpit deployed?", r["errors"][0])

    def test_an_unreachable_api_is_an_error_not_a_crash(self):
        with socket.socket() as s:
            s.bind(("127.0.0.1", 0))
            port = s.getsockname()[1]
        code, r = self.push({"money": [money(1)], "leads": [lead(1)]}, "--timeout", "5", api=f"http://127.0.0.1:{port}")
        self.assertEqual(code, 1)
        self.assertEqual(len(r["errors"]), 1)
        self.assertTrue(r["errors"][0].startswith("POST /api/money: no answer"), r["errors"][0])
        self.assertEqual(r["requests"], [{"method": "POST", "path": "/api/money", "items": 1, "status": None}])

    def test_a_slow_api_times_out(self):
        self.api.delay = 1.0
        code, r = self.push({"money": [money(1)]}, "--timeout", "0.2")
        self.assertEqual(code, 1)
        self.assertIn("timed out", r["errors"][0])
        self.assertIsNone(r["today"])

    def test_a_today_answer_without_a_money_summary_is_an_error_not_zero_money(self):
        self.api.answers[("GET", "/api/today")] = lambda body, n: (200, {"text": "<!doctype html> AIMoney Lab"})
        code, r = self.push({"money": []})
        self.assertEqual(code, 1)
        self.assertIsNone(r["report"])
        self.assertIn("without a money summary", r["errors"][0])

    def test_a_rate_limit_is_retried_once(self):
        self.api.answers[("POST", "/api/money")] = lambda body, n: (
            (429, {"error": "slow down"}) if n == 1 else (200, {"inserted": 1, "duplicates": 0, "rejected": []}))
        code, r = self.push({"money": [money(1)]})
        self.assertEqual(code, 0)
        self.assertEqual([p for _, p, _ in self.api.calls()], ["/api/money", "/api/money", "/api/today"])

    def test_a_redirect_is_not_followed(self):
        self.api.answers[("GET", "/api/today")] = lambda body, n: (302, {"_location": "/api/elsewhere"})
        code, r = self.push({"money": []})
        self.assertEqual(code, 1)
        self.assertEqual([p for _, p, _ in self.api.calls()], ["/api/today"])
        self.assertIn("redirect refused", r["errors"][0])

    def test_plain_http_to_another_host_is_refused_before_any_request(self):
        code, r = self.push({"money": [money(1)]}, api="http://example.com")
        self.assertEqual(code, 1)
        self.assertIn("https://", r["errors"][0])
        self.assertEqual(r["requests"], [])

    def test_a_missing_payload_is_an_error_but_the_other_sources_still_go(self):
        watcher = self.dir / "watcher.json"
        watcher.write_text(json.dumps({"ok": True, "state": {"events": [sale()]}}), encoding="utf-8")
        code, r = self.push(None, "--payments", str(watcher))
        self.assertEqual(code, 1)
        self.assertIn("payload file not found", r["errors"][0])
        self.assertEqual(r["money"]["inserted"], 1)

    def test_a_real_run_without_a_token_sends_nothing(self):
        with mock.patch.dict(os.environ, {"AIMONEY_ADMIN_TOKEN": ""}):
            code, r = self.push({"money": [money(1)]})
        self.assertEqual(code, 1)
        self.assertEqual(self.api.requests, [])
        self.assertEqual(r["token"], "missing")
        self.assertIn("no admin token", r["errors"][0])


class Expiry(PushCase):
    NEW_LEADS = "/api/leads?status=new&limit=200"

    def ago(self, days):
        return pc.iso_z(pc.utc_now() - dt.timedelta(days=days))

    def test_stale_loop_leads_expire_and_worker_or_hand_made_leads_stay(self):
        self.api.answers[("GET", self.NEW_LEADS)] = lambda body, n: (200, {"leads": [
            {"id": 1, "source": "braintrust", "title": "Closed role", "seen_at": self.ago(20)},
            {"id": 2, "source": "mercor", "title": "Worker lead", "seen_at": self.ago(20)},
            {"id": 3, "source": "respondent", "title": "Fresh invite", "seen_at": self.ago(2)},
            {"id": 4, "source": "manual", "title": "Typed in", "seen_at": self.ago(30)},
            {"id": 5, "source": "demand-watch", "title": "Old tender", "seen_at": self.ago(15)},
        ]})
        code, r = self.push({"leads": [lead(1)]}, "--expire-days", "14")
        self.assertEqual(code, 0)
        patches = [(q["path"], q["body"]) for q in self.api.requests if q["method"] == "PATCH"]
        self.assertEqual(patches, [("/api/leads/1", {"status": "expired"}), ("/api/leads/5", {"status": "expired"})])
        self.assertEqual([e["id"] for e in r["expired"]], [1, 5])
        self.assertEqual([p for _, p, _ in self.api.calls()][-1], "/api/today")  # Today shows the result

    def test_expiry_is_off_unless_asked(self):
        code, r = self.push({"leads": [lead(1)]})
        self.assertEqual(code, 0)
        self.assertNotIn(self.NEW_LEADS, [q["path"] for q in self.api.requests])
        self.assertIsNone(r["expired"])

    def test_a_dry_run_only_describes_the_expiry(self):
        code, r = self.push({"leads": [lead(1)]}, "--expire-days", "14", "--dry-run")
        self.assertEqual(self.api.requests, [])
        self.assertEqual([w["path"] for w in r["would_send"]], ["/api/leads", self.NEW_LEADS, "/api/today"])


class DryRun(PushCase):
    def test_a_dry_run_sends_nothing_and_needs_no_token(self):
        payload = {"money": [money(i) for i in range(201)],
                   "leads": [lead(1), {"source": "x", "title": "plain http", "url": "http://x.example"}]}
        with mock.patch.dict(os.environ, {"AIMONEY_ADMIN_TOKEN": ""}):
            code, r = self.push(payload, "--dry-run", "--batch-size", "200")
        self.assertEqual(code, 0)
        self.assertEqual(self.api.requests, [])
        self.assertTrue(r["ok"] and r["dry_run"])
        self.assertEqual(r["token"], "missing")
        self.assertEqual([(w["method"], w["path"]) for w in r["would_send"]],
                         [("POST", "/api/money"), ("POST", "/api/money"), ("POST", "/api/leads"), ("GET", "/api/today")])
        self.assertEqual([len(w["body"]["events"]) for w in r["would_send"][:2]], [200, 1])
        self.assertEqual(r["would_send"][2]["body"]["leads"], [lead(1)])
        self.assertEqual(r["leads"]["rejected"], [{"from": "payload", "index": 1, "error": "url must be an https:// link"}])
        self.assertEqual((r["money"]["checked"], r["leads"]["checked"]), (201, 1))
        self.assertIsNone(r["today"])

    def test_a_dry_run_still_reports_a_bad_money_event(self):
        code, r = self.push({"money": [money(1, amount_cents=12.5)]}, "--dry-run")
        self.assertEqual(code, 1)
        self.assertEqual(self.api.requests, [])
        self.assertIn("whole number of cents", r["money"]["rejected"][0]["error"])


class TokenSecrecy(PushCase):
    def test_the_token_never_reaches_the_result_file_or_the_console(self):
        # A server that echoes the token back must not get it into the result.
        self.api.answers[("POST", "/api/leads")] = lambda body, n: (500, {"error": f"saw Bearer {TOKEN}"})
        self.api.answers[("GET", "/api/today")] = lambda body, n: (200, dict(TODAY, note=f"token {TOKEN}"))
        code, r = self.push({"money": [money(1)], "leads": [lead(1)]})
        self.assertEqual(self.api.requests[0]["auth"], f"Bearer {TOKEN}")
        self.assertNotIn(TOKEN, self.out_text)
        self.assertNotIn(TOKEN, self.printed)
        self.assertIn("[admin token]", self.out_text)
        self.assertEqual(r["token"], "AIMONEY_ADMIN_TOKEN")

    def test_a_dry_run_with_a_token_does_not_write_it(self):
        self.push({"money": [money(1)], "leads": [lead(1)]}, "--dry-run")
        self.assertNotIn(TOKEN, self.out_text)
        self.assertNotIn(TOKEN, self.printed)

    def test_reads_the_env_var_first_then_the_dev_vars_line(self):
        f = self.dir / ".dev.vars"
        f.write_text('# local only\nOTHER=1\nexport ADMIN_TOKEN = "from-file-123"\n', encoding="utf-8")
        self.assertEqual(pc.read_token({"AIMONEY_ADMIN_TOKEN": " env-456 "}, f), ("env-456", "AIMONEY_ADMIN_TOKEN"))
        self.assertEqual(pc.read_token({}, f), ("from-file-123", ".dev.vars"))
        f.write_text("ADMIN_TOKEN=plain-789 # rotated\n", encoding="utf-8")
        self.assertEqual(pc.read_token({"AIMONEY_ADMIN_TOKEN": ""}, f), ("plain-789", ".dev.vars"))
        self.assertEqual(pc.read_token({}, self.dir / "absent"), ("", "missing"))


class MoneyChecks(unittest.TestCase):
    NOW = dt.datetime(2026, 10, 16, 12, tzinfo=dt.timezone.utc)

    def check(self, **over):
        x = {"source": "Example", "amount_cents": 123456, "currency": "usd", "occurred_at": "2026-01-15",
             "evidence": "Invented receipt 1", "external_id": "po_1"}
        x.update(over)
        return pc.check_money({k: v for k, v in x.items() if v is not None}, self.NOW)

    def test_a_good_event_is_cleaned(self):
        ev, error, warnings = self.check(kind=None)
        self.assertIsNone(error)
        self.assertEqual(ev, {"source": "example", "kind": "income", "amount_cents": 123456, "currency": "USD",
                              "occurred_at": "2026-01-15T00:00:00Z", "evidence": "Invented receipt 1",
                              "external_id": "po_1"})
        self.assertEqual(warnings, [])

    def test_refusals(self):
        cases = {
            "evidence is required": dict(evidence=None),
            "whole number of cents": dict(amount_cents=1234.56),
            "whole number of cents ": dict(amount_cents="123456"),
            "whole number of cents  ": dict(amount_cents=True),
            "must not be 0": dict(amount_cents=0),
            "too large": dict(amount_cents=60_000_000),
            "kind must be one of": dict(kind="payout"),
            "a negative amount needs kind refund or fee": dict(amount_cents=-500),
            "currency is required": dict(currency=None),
            "currency is required ": dict(currency="kr"),
            "occurred_at must be a date": dict(occurred_at="last week"),
            "in the future": dict(occurred_at="2026-10-20"),
            "source is required": dict(source=" "),
        }
        for expected, over in cases.items():
            with self.subTest(expected):
                ev, error, _ = self.check(**over)
                self.assertIsNone(ev)
                self.assertIn(expected.strip(), error)

    def test_refunds_whole_floats_and_mail_dates_pass(self):
        self.assertEqual(self.check(kind="refund", amount_cents=-500)[0]["amount_cents"], -500)
        self.assertEqual(self.check(amount_cents=1250.0)[0]["amount_cents"], 1250)
        self.assertEqual(self.check(occurred_at="Thu, 15 Jan 2026 10:00:00 +0100")[0]["occurred_at"], "2026-01-15T09:00:00Z")
        self.assertEqual(self.check(external_id=None)[2], ["no external_id, so source, timestamp, kind, amount and currency identify a receipt; evidence wording changes do not create another event"])

    def test_future_allowance_matches_the_api_five_minutes(self):
        self.assertIsNone(self.check(occurred_at="2026-10-16T12:05:00Z")[1])
        self.assertIn("in the future", self.check(occurred_at="2026-10-16T12:05:01Z")[1])
        self.assertIn("in the future", self.check(occurred_at="2026-10-17T00:00:00Z")[1])


class LeadChecks(unittest.TestCase):
    def test_refusals_and_warnings(self):
        self.assertEqual(pc.check_lead({"source": "x", "title": "t", "url": "javascript:alert(1)"})[1], "url must be an https:// link")
        self.assertEqual(pc.check_lead({"source": "x", "title": "t", "url": "http://x.example"})[1], "url must be an https:// link")
        self.assertEqual(pc.check_lead({"title": "t"})[1], "source is required")
        self.assertEqual(pc.check_lead({"source": "x"})[1], "title is required")
        self.assertEqual(pc.check_lead("not an object")[1], "a lead must be a JSON object")
        lead_, error, warnings = pc.check_lead({"source": "X", "title": "t", "kind": "studies", "fit": 12, "deadline": "soon"})
        self.assertIsNone(error)
        self.assertEqual(lead_, {"source": "x", "title": "t", "kind": "studies", "fit": 12, "deadline": "soon"})
        self.assertEqual(len(warnings), 4)  # no link, kind, fit, deadline


def sale(**over):
    return {"event_id": "lemonsqueezy:468141:9001:paid", "sequence": 1, "kind": "new_live_paid_order",
            "order_id": "9001", "stream_id": "csv-compare", "amount_minor": 79900, "currency": "NOK",
            "refunded_total_minor": 0, "verified_at": "2026-10-16T01:29:43+00:00",
            "provider_updated_at": "2026-10-16T01:20:00Z",
            "dashboard_reference": "https://app.lemonsqueezy.com/orders/9001", "payout_status": "unverified", **over}


class Payments(PushCase):
    def test_watcher_sales_and_refunds_become_exact_money_events(self):
        watcher = self.dir / "payment-alert-reader-verification.json"
        refund = sale(event_id="lemonsqueezy:468141:9001:refund:79900", kind="refund_observed", sequence=2,
                      provider_updated_at=None, verified_at="2026-10-16T02:00:00+00:00")
        watcher.write_text(json.dumps({"ok": True, "state": {"events": [sale(), refund, {"kind": "something_else"}]}}), encoding="utf-8")
        code, r = self.push({"money": [], "leads": []}, "--payments", str(watcher), "--dry-run")
        self.assertEqual(code, 0)
        events = r["would_send"][0]["body"]["events"]
        self.assertEqual([(e["kind"], e["amount_cents"], e["currency"], e["occurred_at"], e["external_id"]) for e in events], [
            ("income", 79900, "NOK", "2026-10-16T01:20:00Z", "lemonsqueezy:468141:9001:paid"),
            ("refund", 79900, "NOK", "2026-10-16T02:00:00Z", "lemonsqueezy:468141:9001:refund:79900")])
        self.assertEqual(events[0]["source"], "lemonsqueezy")
        self.assertEqual(events[0]["line"], "csv-compare")
        self.assertIn("Lemon Squeezy order 9001 sale", events[0]["evidence"])
        self.assertEqual(r["payments"], {"events": 2})
        self.assertTrue(any("skipped" in w for w in r["warnings"]))

    def test_lemon_squeezy_money_typed_into_the_payload_too_is_flagged(self):
        watcher = self.dir / "watcher.json"
        watcher.write_text(json.dumps({"ok": True, "state": {"events": [sale()]}}), encoding="utf-8")
        code, r = self.push({"money": [money(1, source="lemonsqueezy", currency="NOK")]}, "--payments", str(watcher), "--dry-run")
        self.assertTrue(any("counted twice" in w for w in r["warnings"]))

    def test_an_unreadable_watcher_file_is_an_error_but_the_payload_still_goes(self):
        code, r = self.push({"money": [money(1)]}, "--payments", str(self.dir / "absent.json"))
        self.assertEqual(code, 1)
        self.assertIn("payments file unreadable", r["errors"][0])
        self.assertEqual(r["money"]["inserted"], 1)


class LocalJobs(unittest.TestCase):
    NOW = dt.datetime(2026, 10, 16, 12, tzinfo=dt.timezone.utc)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)

    def job(self, title, **over):
        url = "https://example.com/jobs/" + "-".join(title.lower().split())
        j = {"id": url, "title": title, "url": url, "salary": "", "job_type": "contract", "posted": "2026-10-14",
             "status": "open", "first_seen": "2026-10-14T10:00:00+00:00", "last_seen": "2026-10-16T08:00:00+00:00",
             "full_time": False}
        j.update(over)
        return j

    def write(self, source, jobs):
        (self.dir / f"{source}_jobs.json").write_text(json.dumps(jobs), encoding="utf-8")

    def test_keeps_paid_side_work_and_leaves_the_rest_out(self):
        hourly = dict(job_type="hourly")
        self.write("mercor", [self.job("Norwegian AI expert", salary="$60 USD (hourly)", **hourly)])
        self.write("freelancer", [self.job("Python scraper", salary="$500 USD (fixed)", job_type="fixed")])
        self.write("braintrust", [
            self.job("Principal Coding Annotator / LLM Evaluation Engineer", salary="$75-90 USD (hourly)", **hourly),
            self.job("AI Engineering Consultant - Part time", salary="$50-60 USD (hourly)", **hourly),
            self.job("Sr. LLM Application Engineer (LATAM - Remote)", salary="$75-85 USD (hourly)", **hourly),
            self.job("AI Engineer, Applied AI / ML", salary="$15-20 USD (hourly)", **hourly),
            self.job("AI Engineer seen last week", salary="$90 USD (hourly)", last_seen="2026-10-09T08:00:00+00:00", **hourly),
            self.job("AI Engineer closed", salary="$90 USD (hourly)", status="closed", **hourly),
            self.job("AI Engineer staff", salary="$90 USD (hourly)", job_type="full-time"),
        ])
        self.write("cinode", [self.job("Data Analyst"), self.job("Interim Redovisningsansvarig")])
        self.write("freelancermap", [self.job("SC Cleared Data Engineer", job_type="Freelance")])
        self.write("himalayas", [self.job("Norwegian AI Trainer", salary="31-31 USD/hour", job_type="Contractor"),
                                 self.job("Dutch AI Trainer", salary="31-31 USD/hour", job_type="Part Time")])
        self.write("remoteok", [self.job("AI Trainer", salary="$50,000-$70,000/yr", job_type="")])
        self.write("fourdayweek", [self.job("Audio Annotation Analyst", job_type="")])
        self.write("peopleperhour", [self.job("Power BI Dashboard Payroll", salary="$34/hr", **hourly),
                                     self.job("Build an AI error-fixer web tool", salary="$2K", job_type="fixed")])
        leads, stats = pc.local_job_leads(self.dir, self.NOW)
        got = {(l["source"], l["title"]): l for l in leads}
        self.assertEqual(sorted(got), [
            ("braintrust", "AI Engineering Consultant - Part time"),
            ("braintrust", "Principal Coding Annotator / LLM Evaluation Engineer"),
            ("cinode", "Data Analyst"),
            ("himalayas", "Norwegian AI Trainer"),
            ("peopleperhour", "Power BI Dashboard Payroll")])
        annotator = got[("braintrust", "Principal Coding Annotator / LLM Evaluation Engineer")]
        self.assertEqual((annotator["kind"], annotator["hourly_usd"], annotator["fit"], annotator["pay_text"]),
                         ("labeling", 83, 7, "$75-90 USD (hourly)"))
        self.assertEqual(got[("himalayas", "Norwegian AI Trainer")]["fit"], 8)
        self.assertEqual(got[("braintrust", "AI Engineering Consultant - Part time")]["kind"], "gig")
        analyst = got[("cinode", "Data Analyst")]
        self.assertEqual((analyst["kind"], analyst["fit"]), ("consulting", 6))
        self.assertNotIn("hourly_usd", analyst)
        self.assertTrue(all(pc.check_lead(l)[1] is None for l in leads))
        self.assertEqual(stats["skipped_lists"], {"freelancer": "bidding marketplace", "mercor": "the worker collects it"})
        self.assertEqual(stats["added"], 5)
        for reason in ("region he cannot work from", "gig under USD 25 an hour", "full-time employment",
                       "security clearance", "a salary, so employment", "job board role without a contract type",
                       "gig without an hourly rate", "needs a language he does not list",
                       "not labeling, consulting or a skills match"):
            self.assertIn(reason, stats["skipped"])

    def test_caps_each_list_and_keeps_the_best_fit(self):
        self.write("cinode", [self.job(f"Python Data Engineer {i}") for i in range(5)] +
                   [self.job(f"Data Analyst {i}") for i in range(25)])
        leads, stats = pc.local_job_leads(self.dir, self.NOW)
        self.assertEqual(len(leads), 25)
        self.assertEqual(sum(l["title"].startswith("Python Data Engineer") for l in leads), 5)
        self.assertEqual(stats["skipped"]["over the per-list cap"], 5)

    def test_a_missing_folder_is_reported(self):
        leads, stats = pc.local_job_leads(self.dir / "absent", self.NOW)
        self.assertEqual(leads, [])
        self.assertIn("jobs folder not found", stats["error"])

    def test_reads_the_pay_formats_of_the_job_files(self):
        cases = [
            (("$75-90 USD (hourly)", "hourly"), {"hourly_usd": 83}),
            (("$34/hr", ""), {"hourly_usd": 34}),
            (("$1.3K", "fixed"), {"pay_usd": 1300}),
            (("€1,500-3,000 EUR (fixed)", "fixed"), {"pay_usd": 2588}),
            (("25-25 EUR/hour", ""), {"hourly_usd": 29}),
            (("$120 - $170 /hour", ""), {"hourly_usd": 145}),
            (("$30,000-$40,000/yr", ""), {"salary": True}),
            (("30,000–70,000 GBP/year", ""), {"salary": True}),
            (("$250-750 CAD (fixed)", "fixed"), {"unrankable": True}),
            (("100-160 PLN/hr (B2B)", ""), {}),
            (("", "hourly"), {}),
        ]
        for (salary, job_type), expected in cases:
            with self.subTest(salary):
                self.assertEqual(pc.job_pay(salary, job_type), expected)


class LocalJobsInARun(PushCase):
    def test_job_file_leads_join_the_payload_leads(self):
        jobs = self.dir / "jobs"
        jobs.mkdir()
        (jobs / "cinode_jobs.json").write_text(json.dumps([{
            "id": "https://cinode.com/market/requests/1", "title": "Data Analyst", "url": "https://cinode.com/market/requests/1",
            "salary": "", "job_type": "contract", "status": "open",
            "last_seen": pc.iso_z(pc.utc_now() - dt.timedelta(hours=5)), "first_seen": "2026-10-14T10:00:00+00:00"}]), encoding="utf-8")
        code, r = self.push({"leads": [lead(1)]}, "--local-jobs", "--jobs-dir", str(jobs), "--dry-run")
        self.assertEqual(code, 0)
        sent = r["would_send"][0]["body"]["leads"]
        self.assertEqual([(l["source"], l["title"]) for l in sent], [("respondent", "Study 1"), ("cinode", "Data Analyst")])
        self.assertEqual(r["local_jobs"]["added"], 1)
        self.assertEqual(r["local_jobs"]["by_source"], {"cinode": 1})


class OtherProfessionFilter(unittest.TestCase):
    NOW = dt.datetime(2026, 10, 16, 12, tzinfo=dt.timezone.utc)

    MUST_GO = [
        "Dermatologist - AI Training",
        "Mental Health Clinicians - AI Evaluation",
        "Digital IC Design Engineer, RTL & Verification for AI Training",
        "Crash Testing Engineer – OpenCourant— AI Training (Remote, Freelance)",
        "3D Product Visualization Artist – Blender + CAD - AI Training",
        "Architectural & Interior Visualization Specialist - AI Training",
        "CFD Simulation & Meshing Expert – AI Training & Evaluation",
        "Editorial, Deck & Document Designer - AI Training",
        "QuickBooks Accounting Expert - AI Evaluation",
        "COBOL & Java Migration Expert – AI Training",
        "Small-Business Bookkeeper: AI Agent Evaluation",
        "Small-Business Marketer: AI Agent Evaluation",
        "Salon Front-Desk or Salon Manager: AI Agent Evaluation",
        "Music Production Expert - Norwegian",
        "Music Production Expert - Russian",
        "Australian English Linguistic Expert",
        "AI Software Development Intern, Internship-to-Hire (Remote, Iowa-Based)",
        "Curriculum Developer",
        "Software Engineer Intern",
        "Python Developer Apprentice",
    ]

    MUST_STAY = [
        "Applied Engineer, Evaluations Role",
        "Environment Engineer: AI Agent Evaluation",
        "Task and Run Engineer: AI Agent Evaluation",
        "Quality Lead: AI Agent Evaluation",
        "Reviewer: AI Agent Evaluation",
        "Legacy Codebase Migration Expert",
        "Open Source Maintainer / Core Contributor – Software Engineer",
        "Senior Product Evaluation Panelist – Enterprise/B2B Software (Pilot)",
        "Application Users - Linux Ubuntu 24.04 Expert - Professionals",
        "Russian Linguistic Expert",
        "Software Engineer – AI Code Evaluation (Part time)",
        "Principal Coding Annotator / LLM Evaluation Engineer",
        "Senior Software Engineer - Python / TypeScript",
        "Data & Analytics Engineer",
        "Norwegian Specialist",
        "Data Scientist",
        "Cocient | Software Engineers, Data Scientists, and experts in finance, medicine, law, science and engineering",
        "Software Engineer, Legal Tech",
        "Data Scientist – Clinical Trials",
        "Python Developer, Real Estate Data",
        "Backend Engineer, Automotive Platform",
        "Full-stack utvikler, helse og medisin (medical)",
    ]

    def job(self, title, salary="$60/hr", job_type="contract"):
        url = "https://example.com/jobs/" + str(abs(hash(title)))
        return {
            "id": url, "title": title, "url": url, "salary": salary, "job_type": job_type,
            "status": "open", "first_seen": "2026-10-14T10:00:00+00:00",
            "last_seen": "2026-10-16T08:00:00+00:00", "full_time": False,
        }

    def test_word_lists_match_worker_leads_js(self):
        leads_js = (Path(__file__).resolve().parent.parent / "worker" / "src" / "leads.js").read_text(encoding="utf-8")
        for name, py_tuple in (
            ("OWN_WORK_TERMS", pc.OWN_WORK_TERMS),
            ("OTHER_PROFESSION_ALLOW", pc.OTHER_PROFESSION_ALLOW),
            ("OTHER_PROFESSION_TERMS", pc.OTHER_PROFESSION_TERMS),
        ):
            start = leads_js.index(f"export const {name} = [")
            end = leads_js.index("];", start)
            js_terms = tuple(pc.re.findall(r'"([^"]+)"', leads_js[start:end]))
            self.assertEqual(py_tuple, js_terms, f"{name} drifted from worker/src/leads.js")

    def test_drops_all_must_go_titles_with_another_profession(self):
        for title in self.MUST_GO:
            with self.subTest(title=title):
                lead_, reason = pc.job_lead("himalayas", self.job(title), self.NOW)
                self.assertIsNone(lead_)
                self.assertEqual(reason, "another profession")

    def test_keeps_must_stay_titles_and_tech_architects(self):
        for title in self.MUST_STAY:
            with self.subTest(title=title):
                self.assertFalse(pc.is_other_profession(title))
        for title in ("Software Architect", "Data Architect", "Solution Architect", "Data Warehouse Engineer"):
            self.assertFalse(pc.is_other_profession(title))
        lead_, reason = pc.job_lead("cinode", self.job("Solution Architect - Data Platform", salary=""), self.NOW)
        self.assertIsNone(reason)
        self.assertEqual(lead_["kind"], "consulting")


if __name__ == "__main__":
    unittest.main()
