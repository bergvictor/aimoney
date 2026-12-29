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
import urllib.error
import urllib.request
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


class FakeBraintrustResponse:
    """Minimal HTTP response for testing Braintrust fetches without network."""

    def __init__(self, body, status=200, url=pc.BRAINTRUST_API_URL):
        self._buf = io.BytesIO(body if isinstance(body, bytes) else json.dumps(body).encode("utf-8"))
        self.status = status
        self._url = url

    def read(self, n=-1):
        return self._buf.read(n)

    def geturl(self):
        return self._url

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False


class FakeBraintrustOpener:
    """Fake opener mapping URLs (or a callable) to responses or exceptions."""

    def __init__(self, routes):
        self.routes = routes
        self.requests = []

    def open(self, req, timeout=None):
        self.requests.append({
            "url": req.full_url,
            "method": req.get_method(),
            "headers": dict(req.header_items()),
            "timeout": timeout,
        })
        reply = self.routes(req, timeout) if callable(self.routes) else self.routes.get(req.full_url)
        if reply is None:
            raise AssertionError(f"unexpected Braintrust URL: {req.full_url}")
        if isinstance(reply, BaseException):
            raise reply
        if isinstance(reply, FakeBraintrustResponse):
            return reply
        return FakeBraintrustResponse(reply, url=req.full_url)


def bt_job(job_id, title="Senior AI Engineer", **over):
    j = {
        "id": job_id,
        "title": title,
        "job_type": "freelance",
        "budget_minimum_usd": "75.00",
        "budget_maximum_usd": "90.00",
        "payment_type": "hourly",
        "contract_type": "not_sure",
        "expected_hours_per_week": None,
        "created": "2026-12-17T10:00:00Z",
        "openings_left": 5,
        "locations": [],
    }
    j.update(over)
    return j


def bt_page(results, count=None, next_url=None):
    return {
        "count": len(results) if count is None else count,
        "next": next_url,
        "previous": None,
        "results": results,
    }


def _block_braintrust(req, timeout=None):
    raise AssertionError(f"test tried to reach Braintrust unexpectedly: {req.full_url}")


class PushCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.api = FakeApi()
        self.addCleanup(self.api.close)
        # Never the real .dev.vars, never a real token, no real network, no wait before a retry.
        for patch in (mock.patch.object(pc, "DEV_VARS", self.dir / "absent.dev.vars"),
                      mock.patch.object(pc, "RETRY_DELAY", 0),
                      mock.patch.object(pc, "_BRAINTRUST_OPENER", FakeBraintrustOpener(_block_braintrust)),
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
        bt_closed = [bt_job(1000 + i, "US Only Python Engineer", locations=[{"custom_location": "united_states_only", "country": None}]) for i in range(20)]
        opener = FakeBraintrustOpener({pc.BRAINTRUST_API_URL: bt_page(bt_closed)})
        with mock.patch.object(pc, "_BRAINTRUST_OPENER", opener):
            code, r = self.push({"leads": [lead(1)]}, "--local-jobs", "--jobs-dir", str(jobs), "--dry-run")
        self.assertEqual(code, 0)
        sent = r["would_send"][0]["body"]["leads"]
        self.assertEqual([(l["source"], l["title"]) for l in sent], [("respondent", "Study 1"), ("cinode", "Data Analyst")])
        self.assertEqual(r["local_jobs"]["added"], 1)
        self.assertEqual(r["local_jobs"]["by_source"], {"cinode": 1})
        self.assertEqual(r["braintrust"]["read"], 20)
        self.assertEqual(r["braintrust"]["open_to_norway"], 0)


class BraintrustDirect(unittest.TestCase):
    NOW = dt.datetime(2026, 12, 29, 8, 0, tzinfo=dt.timezone.utc)

    REAL_19303 = bt_job(
        19303,
        "Senior Application Security Engineer – Python & AI Evaluation",
        budget_minimum_usd="75.00",
        budget_maximum_usd="90.00",
        payment_type="hourly",
        role={"name": "Engineering"},
        expected_hours_per_week=None,
        main_skills=[{"name": "Python"}, {"name": "Code Review"}],
        locations=[
            {"location": "Norway", "custom_location": None, "location_type": "google", "country": "NO", "state": None, "city": None},
            {"location": "Europe", "custom_location": "europe", "location_type": "custom", "country": None, "state": None, "city": None},
        ],
    )
    REAL_18128 = bt_job(
        18128,
        "Senior AI Consultant | Braintrust AI Experts Network (Remote)",
        budget_minimum_usd="100.00",
        budget_maximum_usd="150.00",
        payment_type="hourly",
        role={"name": "Engineering"},
        expected_hours_per_week=20,
        main_skills=[{"name": "Artificial Intelligence"}],
        locations=[],
    )
    REAL_18226 = bt_job(
        18226,
        "Senior Full-Stack Engineer: Independent Technical Audit (React Native / Expo + NestJS / PostgreSQL)",
        budget_minimum_usd="1500.00",
        budget_maximum_usd="1500.00",
        payment_type="fixed_project",
        role={"name": "Engineering"},
        expected_hours_per_week=20,
        main_skills=[{"name": "React"}, {"name": "TypeScript"}, {"name": "Next.js"}],
        locations=[
            {"location": "Europe", "custom_location": "europe", "location_type": "custom", "country": None, "state": None, "city": None},
            {"location": "South America", "custom_location": "south_america", "location_type": "custom", "country": None, "state": None, "city": None},
        ],
    )
    REAL_18137 = bt_job(
        18137,
        "Senior Coding, ML & Security Experts - AI Benchmarking",
        budget_minimum_usd="1350.00",
        budget_maximum_usd=None,
        payment_type="per_task",
        role={"name": "Engineering"},
        expected_hours_per_week=20,
        main_skills=[{"name": "Linux"}],
        locations=[{"location": f"Country {i}", "custom_location": None, "location_type": "google", "country": c}
                   for i, c in enumerate(
                       ["US", "CA", "GB", "DE", "FR", "ES", "IT", "NL", "BE", "SE", "DK", "FI", "NO",
                        "AT", "CH", "IE", "PT", "PL", "CZ", "AU", "NZ", "JP", "KR", "SG", "IL"])],
    )
    REAL_19239 = bt_job(
        19239,
        "Software Engineer – AI Code Evaluation (Part time)",
        budget_minimum_usd="75.00",
        budget_maximum_usd="105.00",
        payment_type="hourly",
        locations=[{"location": "United States Only", "custom_location": "united_states_only", "location_type": "custom", "country": None}],
    )
    REAL_US_CA = bt_job(
        19400,
        "Senior Software Engineer - Python / TypeScript",
        budget_minimum_usd="80.00",
        budget_maximum_usd="110.00",
        payment_type="hourly",
        locations=[
            {"location": "United States", "custom_location": None, "location_type": "google", "country": "US"},
            {"location": "Canada", "custom_location": None, "location_type": "google", "country": "CA"},
        ],
    )

    def test_country_rule_six_real_examples_and_edge_cases(self):
        self.assertEqual(pc.braintrust_location(self.REAL_19303), (True, "Open to people in Norway."))
        self.assertEqual(pc.braintrust_location(self.REAL_18128), (True, "Open to people everywhere."))
        self.assertEqual(pc.braintrust_location(self.REAL_18226), (True, "Open to people in Europe."))
        self.assertEqual(pc.braintrust_location(self.REAL_18137), (True, "Open to people in Norway."))
        self.assertEqual(pc.braintrust_location(self.REAL_19239), (False, "only for other countries"))
        self.assertEqual(pc.braintrust_location(self.REAL_US_CA), (False, "only for other countries"))
        # Empty list and global custom locations.
        self.assertEqual(pc.braintrust_location({"locations": []}), (True, "Open to people everywhere."))
        for custom in ("anywhere", "worldwide", "global"):
            with self.subTest(custom=custom):
                self.assertEqual(pc.braintrust_location({"locations": [{"custom_location": custom}]}), (True, "Open to people everywhere."))
        # Unknown custom locations and broken entries never open a job.
        for bad in (
            {"locations": [{"custom_location": "antarctica", "country": None}]},
            {"locations": [{"custom_location": "asia", "country": None}]},
            {"locations": ["Norway"]},
            {"locations": [None, 42, {}]},
            {"locations": [{"country": 47, "custom_location": ["europe"]}]},
            {"locations": [{"location": "Norway", "country": None, "custom_location": None}]},
            {"locations": None},
            {"locations": "anywhere"},
            {},
        ):
            with self.subTest(bad=bad):
                self.assertEqual(pc.braintrust_location(bad), (False, "only for other countries"))

    def test_four_real_open_examples_come_through_and_direct_hire_is_dropped(self):
        l19303, why1 = pc.braintrust_job_lead(self.REAL_19303, self.NOW)
        self.assertIsNone(why1)
        self.assertEqual(l19303["external_id"], "bt_19303")
        self.assertEqual(l19303["url"], "https://app.usebraintrust.com/jobs/19303/")
        self.assertEqual(l19303["pay_text"], "$75\u201390 an hour")
        self.assertEqual(l19303["hourly_usd"], 83)
        self.assertEqual(l19303["fit_note"], "Python. Open to people in Norway.")

        l18128, why2 = pc.braintrust_job_lead(self.REAL_18128, self.NOW)
        self.assertIsNone(why2)
        self.assertEqual(l18128["external_id"], "bt_18128")
        self.assertEqual(l18128["url"], "https://app.usebraintrust.com/jobs/18128/")
        self.assertEqual(l18128["pay_text"], "$100\u2013150 an hour")
        self.assertEqual(l18128["hourly_usd"], 125)
        self.assertEqual(l18128["fit_note"], "AI. Open to people everywhere.")

        l18226, why3 = pc.braintrust_job_lead(self.REAL_18226, self.NOW)
        self.assertIsNone(why3)
        self.assertEqual(l18226["external_id"], "bt_18226")
        self.assertEqual(l18226["url"], "https://app.usebraintrust.com/jobs/18226/")
        self.assertEqual(l18226["pay_text"], "$1,500 for the project")
        self.assertEqual(l18226["pay_usd"], 1500)
        self.assertNotIn("hourly_usd", l18226)
        self.assertEqual(l18226["fit_note"], "Web. Open to people in Europe.")

        l18137, why4 = pc.braintrust_job_lead(self.REAL_18137, self.NOW)
        self.assertIsNone(why4)
        self.assertEqual(l18137["external_id"], "bt_18137")
        self.assertEqual(l18137["url"], "https://app.usebraintrust.com/jobs/18137/")
        self.assertEqual(l18137["pay_text"], "$1,350 per task")
        self.assertEqual(l18137["pay_usd"], 1350)
        self.assertNotIn("hourly_usd", l18137)
        self.assertEqual(l18137["fit_note"], "AI. Open to people in Norway.")

        for closed in (self.REAL_19239, self.REAL_US_CA):
            lead_, why = pc.braintrust_job_lead(closed, self.NOW)
            self.assertIsNone(lead_)
            self.assertEqual(why, "only for other countries")

        direct, why_dh = pc.braintrust_job_lead(bt_job(19500, "Senior Python Engineer", job_type="direct_hire"), self.NOW)
        self.assertIsNone(direct)
        self.assertEqual(why_dh, "full-time employment")

    def test_real_open_to_norway_rows_filter_hours_role_and_purpose_skills(self):
        rows = [
            (19303, "Senior Application Security Engineer – Python & AI Evaluation", "Engineering", None,
             ["Python", "Code Review"], "hourly", "75.00", "90.00", "sent", "Python. Open to people in Norway."),
            (18226, "Senior Full-Stack Engineer: Independent Technical Audit (React Native / Expo + NestJS)", "Engineering", 20,
             ["React", "TypeScript", "Next.js"], "fixed_project", "1500.00", "1500.00", "sent", "Web. Open to people in Norway."),
            (18128, "Senior AI Consultant | Braintrust AI Experts Network (Remote)", "Engineering", 20,
             ["Artificial Intelligence"], "hourly", "100.00", "150.00", "sent", "AI. Open to people in Norway."),
            (18137, "Senior Coding, ML & Security Experts - AI Benchmarking", "Engineering", 20,
             ["Linux"], "per_task", "1350.00", None, "sent", "AI. Open to people in Norway."),
            (19326, "Sr Project Manager – Human Data & AI Training", "Project & Program Management", 40,
             ["Project Manager", "Human Data"], "hourly", "75.00", "90.00", "full-time employment", None),
            (19297, "Senior Backend Engineer (RoR)", "Engineering", 40,
             ["Ruby on Rails", "Node.js", "TypeScript"], "hourly", "80.00", "100.00", "full-time employment", None),
            (19289, "Biology PhD Expert - AI Annotation", "Science & Research", 10,
             ["Life Sciences"], "hourly", "70.00", "90.00", "another profession", None),
            (18223, "Senior Hardware Design Engineer, AI Dataset Review", "Engineering", 5,
             ["Electronics Engineering"], "hourly", "70.00", "90.00", "another profession", None),
            (18177, "Sr Product Designer (AI & Visual Design)", "Design", 20,
             ["Product Design", "Visual Design", "Artificial Intelligence"], "hourly", "70.00", "90.00", "another profession", None),
            (18144, "Senior Media, Audio & Linguistics Experts - AI Benchmarking", "Content Creation", 20,
             ["Linux"], "per_task", "1350.00", None, "another profession", None),
            (18142, "Senior Finance & Operations Experts - AI Benchmarking", "Finance & Accounting", 20,
             ["Linux"], "per_task", "1350.00", None, "another profession", None),
            (18138, "Senior Systems & Hardware Experts - AI Benchmarking", "Engineering", 20,
             ["Linux"], "per_task", "1350.00", None, "another profession", None),
            (19999, "Norwegian Language Reviewer - AI Training", "Content Creation", 10,
             ["Writing"], "hourly", "50.00", "60.00", "sent", "Norwegian. Open to people in Norway."),
        ]
        norway = [{"location": "Norway", "custom_location": None, "location_type": "google", "country": "NO"}]
        for jid, title, role_name, hours, skills, ptype, lo, hi, expected, expected_note in rows:
            with self.subTest(id=jid, title=title):
                job = bt_job(
                    jid,
                    title,
                    role={"name": role_name},
                    expected_hours_per_week=hours,
                    main_skills=[{"name": s} for s in skills],
                    payment_type=ptype,
                    budget_minimum_usd=lo,
                    budget_maximum_usd=hi,
                    locations=norway,
                )
                lead_, why = pc.braintrust_job_lead(job, self.NOW)
                if expected == "sent":
                    self.assertIsNone(why)
                    self.assertEqual(lead_["external_id"], f"bt_{jid}")
                    self.assertEqual(lead_["fit_note"], expected_note)
                else:
                    self.assertIsNone(lead_)
                    self.assertEqual(why, expected)

    def test_hours_role_and_main_skills_edge_cases(self):
        # 35 hours is full-time; 34, None, missing, string, and booleans are not skipped.
        lead_35, why_35 = pc.braintrust_job_lead(bt_job(1, "Python Engineer", expected_hours_per_week=35), self.NOW)
        self.assertIsNone(lead_35)
        self.assertEqual(why_35, "full-time employment")
        for hours in (34, None, "40", True, False):
            with self.subTest(hours=hours):
                lead_, why = pc.braintrust_job_lead(bt_job(2, "Python Engineer", expected_hours_per_week=hours), self.NOW)
                self.assertIsNone(why)
                self.assertEqual(lead_["external_id"], "bt_2")
        no_hours = bt_job(3, "Python Engineer")
        del no_hours["expected_hours_per_week"]
        self.assertIsNone(pc.braintrust_job_lead(no_hours, self.NOW)[1])

        # Unknown or missing role is not a reason to skip; excluded roles are skipped without a language match.
        for role in (None, {}, {"name": "Something New"}, {"name": "IT & System Admin"}):
            with self.subTest(role=role):
                self.assertIsNone(pc.braintrust_job_lead(bt_job(4, "Python Engineer", role=role), self.NOW)[1])
        for excluded_role in (
            "Design", "Marketing", "Content Creation", "Finance & Accounting",
            "Healthcare & Medicine", "Legal", "Sales", "Recruitment & HR", "Project & Program Management",
        ):
            with self.subTest(excluded_role=excluded_role):
                lead_, why = pc.braintrust_job_lead(bt_job(5, "Python Engineer", role={"name": excluded_role}), self.NOW)
                self.assertIsNone(lead_)
                self.assertEqual(why, "another profession")

        # Main skills matching (AI and web) vs non-matching skills with a neutral title.
        for skill, expected_label in (
            ("Artificial Intelligence", "AI"),
            ("Machine Learning", "AI"),
            ("React", "Web"),
            ("Next.js", "Web"),
            ("TypeScript", "Web"),
            ("JavaScript", "Web"),
            ("Node.js", "Web"),
        ):
            with self.subTest(skill=skill):
                lead_, why = pc.braintrust_job_lead(
                    bt_job(6, "Senior Technical Consultant", role={"name": "Engineering"}, expected_hours_per_week=20,
                           main_skills=[{"name": skill}]),
                    self.NOW,
                )
                self.assertIsNone(why)
                self.assertEqual(lead_["fit_note"], f"{expected_label}. Open to people everywhere.")

        for non_skill in ("Linux", "Writing", "Life Sciences", "Electronics Engineering"):
            with self.subTest(non_skill=non_skill):
                lead_, why = pc.braintrust_job_lead(
                    bt_job(7, "Senior Specialist - AI Training", role={"name": "Engineering"}, expected_hours_per_week=10,
                           main_skills=[{"name": non_skill}]),
                    self.NOW,
                )
                self.assertIsNone(lead_)
                self.assertEqual(why, "another profession")

    def test_pay_texts_and_lowest_amounts(self):
        self.assertEqual(pc.braintrust_pay_text(bt_job(1, budget_minimum_usd="75.00", budget_maximum_usd="90.00", payment_type="hourly")),
                         ("$75\u201390 an hour", "hourly"))
        self.assertEqual(pc.braintrust_pay_text(bt_job(1, budget_minimum_usd="1500.00", budget_maximum_usd="1500.00", payment_type="fixed_project")),
                         ("$1,500 for the project", "fixed_project"))
        self.assertEqual(pc.braintrust_pay_text(bt_job(1, budget_minimum_usd="1350.00", budget_maximum_usd=None, payment_type="per_task")),
                         ("$1,350 per task", "per_task"))
        # Lowest hourly pay ($25).
        low_hr, why = pc.braintrust_job_lead(bt_job(10, "Python Engineer", budget_minimum_usd="24.00", budget_maximum_usd="24.00", payment_type="hourly"), self.NOW)
        self.assertIsNone(low_hr)
        self.assertIn("25", why)
        ok_hr, why = pc.braintrust_job_lead(bt_job(11, "Python Engineer", budget_minimum_usd="25.00", budget_maximum_usd="25.00", payment_type="hourly"), self.NOW)
        self.assertIsNone(why)
        self.assertEqual(ok_hr["hourly_usd"], 25)
        # Lowest fixed_project and per_task pay ($300), without hourly_usd.
        for ptype, suffix in (("fixed_project", "for the project"), ("per_task", "per task")):
            with self.subTest(payment_type=ptype):
                low, why = pc.braintrust_job_lead(bt_job(20, "Python Engineer", budget_minimum_usd="299.00", budget_maximum_usd="299.00", payment_type=ptype), self.NOW)
                self.assertIsNone(low)
                self.assertIn("300", why)
                ok, why = pc.braintrust_job_lead(bt_job(21, "Python Engineer", budget_minimum_usd="300.00", budget_maximum_usd="300.00", payment_type=ptype), self.NOW)
                self.assertIsNone(why)
                self.assertEqual(ok["pay_text"], f"$300 {suffix}")
                self.assertEqual(ok["pay_usd"], 300)
                self.assertNotIn("hourly_usd", ok)

    def test_fetch_two_pages_headers_and_redirect_guard(self):
        p2 = "https://app.usebraintrust.com/api/jobs?page=2&page_size=100"
        opener = FakeBraintrustOpener({
            pc.BRAINTRUST_API_URL: bt_page([bt_job(i) for i in range(1, 16)], count=22, next_url=p2),
            p2: bt_page([bt_job(i) for i in range(16, 23)], count=22, next_url=None),
        })
        jobs, complete, warning = pc.fetch_braintrust_jobs(opener=opener)
        self.assertTrue(complete)
        self.assertIsNone(warning)
        self.assertEqual(len(jobs), 22)
        self.assertEqual([r["url"] for r in opener.requests], [pc.BRAINTRUST_API_URL, p2])
        for req in opener.requests:
            self.assertEqual(req["timeout"], 20.0)
            low_headers = {k.lower(): v for k, v in req["headers"].items()}
            self.assertNotIn("authorization", low_headers)
            self.assertEqual(low_headers["user-agent"], pc.BRAINTRUST_UA)

        # Redirect handler allows same-host /api/jobs/ and blocks other hosts or schemes.
        handler = pc._BraintrustRedirect()
        req = urllib.request.Request(p2)
        self.assertIsNotNone(handler.redirect_request(req, None, 301, "Moved", {}, "/api/jobs/?page=2&page_size=100"))
        self.assertIsNone(handler.redirect_request(req, None, 302, "Found", {}, "https://evil.example/api/jobs?page=2"))
        self.assertIsNone(handler.redirect_request(req, None, 302, "Found", {}, "http://app.usebraintrust.com/api/jobs?page=2"))
        self.assertIsNone(handler.redirect_request(req, None, 302, "Found", {}, "https://app.usebraintrust.com/login"))
        self.assertIsNone(handler.redirect_request(req, None, 302, "Found", {}, "https://app.usebraintrust.com:bad/api/jobs"))
        self.assertIsNone(handler.redirect_request(req, None, 302, "Found", {}, "https://[::1/api/jobs"))

    def test_fetch_failures_bad_next_oversize_timeout_non_json_count_mismatch_and_under_20(self):
        p2 = "https://app.usebraintrust.com/api/jobs?page=2&page_size=100"
        # Next link to another host or a malformed URL is refused and marks the read incomplete.
        for bad_url in (
            "https://other.example/api/jobs?page=2",
            "https://app.usebraintrust.com:bad/api/jobs?page=2",
            "https://[::1/api/jobs?page=2",
        ):
            with self.subTest(bad_url=bad_url):
                bad_next = FakeBraintrustOpener({
                    pc.BRAINTRUST_API_URL: bt_page([bt_job(1)], count=2, next_url=bad_url),
                })
                _, complete, warning = pc.fetch_braintrust_jobs(opener=bad_next)
                self.assertFalse(complete)
                self.assertIn("next page", warning)
                self.assertEqual(len(bad_next.requests), 1)

        # Page larger than 3 MB is refused.
        huge = FakeBraintrustOpener({
            pc.BRAINTRUST_API_URL: FakeBraintrustResponse(b"x" * (pc.BRAINTRUST_MAX_BYTES + 1)),
        })
        _, complete, warning = pc.fetch_braintrust_jobs(opener=huge)
        self.assertFalse(complete)
        self.assertIn("3 MB", warning)

        # Timeout on page two makes the whole read incomplete.
        slow_p2 = FakeBraintrustOpener({
            pc.BRAINTRUST_API_URL: bt_page([bt_job(1)], count=2, next_url=p2),
            p2: TimeoutError("timed out"),
        })
        _, complete, warning = pc.fetch_braintrust_jobs(opener=slow_p2)
        self.assertFalse(complete)
        self.assertIn("timed out", warning)
        self.assertIn("page 2", warning)

        # Non-JSON answer.
        not_json = FakeBraintrustOpener({
            pc.BRAINTRUST_API_URL: FakeBraintrustResponse(b"<html>bad gateway</html>"),
        })
        _, complete, warning = pc.fetch_braintrust_jobs(opener=not_json)
        self.assertFalse(complete)
        self.assertIn("JSON", warning)

        # Count mismatch (duplicate id across pages or missing item).
        mismatch = FakeBraintrustOpener({
            pc.BRAINTRUST_API_URL: bt_page([bt_job(1), bt_job(2)], count=3, next_url=p2),
            p2: bt_page([bt_job(2)], count=3, next_url=None),
        })
        _, complete, warning = pc.fetch_braintrust_jobs(opener=mismatch)
        self.assertFalse(complete)
        self.assertIn("reported 3 jobs", warning)

        # More than 5 pages stops at 5 and marks incomplete.
        pages = {}
        for i in range(1, 7):
            u = pc.BRAINTRUST_API_URL if i == 1 else f"https://app.usebraintrust.com/api/jobs?page={i}&page_size=100"
            nxt = f"https://app.usebraintrust.com/api/jobs?page={i + 1}&page_size=100" if i < 6 else None
            pages[u] = bt_page([bt_job(i)], count=6, next_url=nxt)
        too_many = FakeBraintrustOpener(pages)
        _, complete, warning = pc.fetch_braintrust_jobs(opener=too_many)
        self.assertFalse(complete)
        self.assertIn("more than 5 pages", warning)
        self.assertEqual(len(too_many.requests), 5)

        # Redirect or HTTP error from Braintrust marks the read incomplete.
        redir = FakeBraintrustOpener({
            pc.BRAINTRUST_API_URL: urllib.error.HTTPError(pc.BRAINTRUST_API_URL, 302, "Found", {}, None),
        })
        _, complete, warning = pc.fetch_braintrust_jobs(opener=redir)
        self.assertFalse(complete)
        self.assertIn("redirected", warning)

        # Fewer than 20 jobs: complete read, keeps leads, warns so nothing expires.
        small = FakeBraintrustOpener({
            pc.BRAINTRUST_API_URL: bt_page([self.REAL_19303, self.REAL_19239], count=2, next_url=None),
        })
        leads, stats, warning = pc.braintrust_leads(now=self.NOW, opener=small)
        self.assertTrue(stats["complete"])
        self.assertEqual((stats["read"], stats["open_to_norway"], len(leads)), (2, 1, 1))
        self.assertIn("only 2 jobs", warning)


class BraintrustInPush(PushCase):
    def _write_local_files(self, jobs_dir):
        jobs_dir.mkdir(exist_ok=True)
        now_s = pc.iso_z(pc.utc_now() - dt.timedelta(hours=2))
        (jobs_dir / "braintrust_jobs.json").write_text(json.dumps([{
            "id": "bt_99999", "title": "US Only Python Role From Stale File",
            "url": "https://app.usebraintrust.com/jobs/99999/", "salary": "$90 USD (hourly)",
            "job_type": "hourly", "status": "open", "first_seen": now_s, "last_seen": now_s, "full_time": False,
        }]), encoding="utf-8")
        (jobs_dir / "cinode_jobs.json").write_text(json.dumps([{
            "id": "https://cinode.com/market/requests/1", "title": "Data Analyst",
            "url": "https://cinode.com/market/requests/1", "salary": "",
            "job_type": "contract", "status": "open", "first_seen": now_s, "last_seen": now_s, "full_time": False,
        }]), encoding="utf-8")

    def _twenty_jobs(self):
        return [
            BraintrustDirect.REAL_19303,
            BraintrustDirect.REAL_18128,
            BraintrustDirect.REAL_18226,
            BraintrustDirect.REAL_18137,
            BraintrustDirect.REAL_19239,
            BraintrustDirect.REAL_US_CA,
        ] + [bt_job(20000 + i, "US Only Software Role", locations=[{"custom_location": "united_states_only"}]) for i in range(14)]

    def test_complete_read_ignores_local_file_sends_open_jobs_expires_only_new_braintrust_and_reports_counts(self):
        jobs_dir = self.dir / "jobs"
        self._write_local_files(jobs_dir)
        fresh = pc.iso_z(pc.utc_now() - dt.timedelta(hours=1))
        self.api.answers[("GET", "/api/leads?status=new&limit=200")] = lambda body, n: (200, {"leads": [
            {"id": 10, "source": "braintrust", "external_id": "bt_19303", "status": "new", "title": "Still open", "seen_at": fresh},
            {"id": 11, "source": "braintrust", "external_id": "bt_19239", "status": "new", "title": "US only gone", "seen_at": fresh},
            {"id": 12, "source": "braintrust", "external_id": "bt_19400", "status": "applied", "title": "Applied US job", "seen_at": fresh},
            {"id": 13, "source": "braintrust", "external_id": "bt_19401", "status": "skipped", "title": "Skipped job", "seen_at": fresh},
            {"id": 14, "source": "mercor", "external_id": "m_1", "status": "new", "title": "Mercor job", "seen_at": fresh},
            {"id": 15, "source": "cinode", "external_id": "c_1", "status": "new", "title": "Fresh cinode", "seen_at": fresh},
            {"id": 16, "source": "braintrust", "external_id": "bt_19326", "status": "new", "title": "Now skipped 40h PM", "seen_at": fresh},
            {"id": 17, "source": "braintrust", "external_id": "bt_18177", "status": "new", "title": "Now skipped Design", "seen_at": fresh},
        ]})
        jobs = self._twenty_jobs()
        jobs[-2] = bt_job(19326, "Sr Project Manager – Human Data & AI Training",
                          role={"name": "Project & Program Management"}, expected_hours_per_week=40,
                          main_skills=[{"name": "Project Manager"}, {"name": "Human Data"}], locations=[])
        jobs[-1] = bt_job(18177, "Sr Product Designer (AI & Visual Design)",
                          role={"name": "Design"}, expected_hours_per_week=20,
                          main_skills=[{"name": "Product Design"}, {"name": "Visual Design"}, {"name": "Artificial Intelligence"}], locations=[])
        opener = FakeBraintrustOpener({pc.BRAINTRUST_API_URL: bt_page(jobs)})
        with mock.patch.object(pc, "_BRAINTRUST_OPENER", opener):
            code, r = self.push({"leads": []}, "--local-jobs", "--jobs-dir", str(jobs_dir))
        self.assertEqual(code, 0)
        self.assertEqual(r["warnings"], [])
        posted = [l for req in self.api.requests if req["method"] == "POST" and req["path"] == "/api/leads" for l in req["body"]["leads"]]
        bt_posted = [l for l in posted if l["source"] == "braintrust"]
        self.assertEqual({l["external_id"] for l in bt_posted}, {"bt_19303", "bt_18128", "bt_18226", "bt_18137"})
        self.assertEqual(r["local_jobs"]["skipped_lists"].get("braintrust"), "read directly from source")
        patches = [(q["path"], q["body"]) for q in self.api.requests if q["method"] == "PATCH"]
        self.assertEqual(patches, [
            ("/api/leads/11", {"status": "expired"}),
            ("/api/leads/16", {"status": "expired"}),
            ("/api/leads/17", {"status": "expired"}),
        ])
        self.assertEqual(r["braintrust"]["read"], 20)
        self.assertEqual(r["braintrust"]["open_to_norway"], 6)
        self.assertEqual(r["braintrust"]["sent"], 4)
        self.assertEqual(r["braintrust"]["expired"], 3)
        self.assertEqual(r["report"]["braintrust"], {"read": 20, "open_to_norway": 6, "sent": 4, "expired": 3})

    def test_expiry_respects_per_run_limit(self):
        jobs_dir = self.dir / "jobs"
        jobs_dir.mkdir()
        fresh = pc.iso_z(pc.utc_now() - dt.timedelta(hours=1))
        board_rows = [{"id": i, "source": "braintrust", "external_id": f"bt_{9000 + i}", "status": "new", "title": f"Old {i}", "seen_at": fresh}
                      for i in range(1, 121)]
        self.api.answers[("GET", "/api/leads?status=new&limit=200")] = lambda body, n: (200, {"leads": board_rows})
        opener = FakeBraintrustOpener({pc.BRAINTRUST_API_URL: bt_page(self._twenty_jobs())})
        with mock.patch.object(pc, "_BRAINTRUST_OPENER", opener):
            code, r = self.push({"leads": []}, "--local-jobs", "--jobs-dir", str(jobs_dir))
        self.assertEqual(code, 0)
        patches = [q for q in self.api.requests if q["method"] == "PATCH"]
        self.assertEqual(len(patches), pc.MAX_EXPIRE)
        self.assertEqual(r["braintrust"]["expired"], pc.MAX_EXPIRE)

    def test_incomplete_read_sends_and_expires_nothing_for_braintrust_and_keeps_exit_code_zero(self):
        jobs_dir = self.dir / "jobs"
        self._write_local_files(jobs_dir)
        old = pc.iso_z(pc.utc_now() - dt.timedelta(days=20))
        self.api.answers[("GET", "/api/leads?status=new&limit=200")] = lambda body, n: (200, {"leads": [
            {"id": 11, "source": "braintrust", "external_id": "bt_19239", "status": "new", "title": "Old bt", "seen_at": old},
            {"id": 12, "source": "demand-watch", "external_id": "dw_1", "status": "new", "title": "Old tender", "seen_at": old},
        ]})
        opener = FakeBraintrustOpener({pc.BRAINTRUST_API_URL: TimeoutError("timed out")})
        with mock.patch.object(pc, "_BRAINTRUST_OPENER", opener):
            code, r = self.push({"leads": []}, "--local-jobs", "--jobs-dir", str(jobs_dir), "--expire-days", "14")
        self.assertEqual(code, 0)
        self.assertTrue(r["ok"])
        posted = [l for req in self.api.requests if req["method"] == "POST" and req["path"] == "/api/leads" for l in req["body"]["leads"]]
        self.assertEqual([l["source"] for l in posted], ["cinode"])
        patches = [q["path"] for q in self.api.requests if q["method"] == "PATCH"]
        self.assertEqual(patches, ["/api/leads/12"])  # demand-watch expires, braintrust does not
        self.assertEqual(r["braintrust"]["sent"], 0)
        self.assertEqual(r["braintrust"]["expired"], 0)
        self.assertTrue(any("Braintrust timed out" in w for w in r["warnings"]))

        # A malformed next URL also skips only Braintrust with a warning and keeps exit code 0.
        self.api.requests.clear()
        bad_next = FakeBraintrustOpener({
            pc.BRAINTRUST_API_URL: bt_page([bt_job(1)], count=2, next_url="https://app.usebraintrust.com:bad/api/jobs?page=2"),
        })
        with mock.patch.object(pc, "_BRAINTRUST_OPENER", bad_next):
            code2, r2 = self.push({"leads": []}, "--local-jobs", "--jobs-dir", str(jobs_dir))
        self.assertEqual(code2, 0)
        self.assertTrue(r2["ok"])
        self.assertEqual(r2["braintrust"]["sent"], 0)
        self.assertTrue(any("next page" in w for w in r2["warnings"]))

    def test_under_twenty_jobs_warns_and_expires_nothing_for_braintrust(self):
        jobs_dir = self.dir / "jobs"
        self._write_local_files(jobs_dir)
        old = pc.iso_z(pc.utc_now() - dt.timedelta(days=20))
        self.api.answers[("GET", "/api/leads?status=new&limit=200")] = lambda body, n: (200, {"leads": [
            {"id": 11, "source": "braintrust", "external_id": "bt_19239", "status": "new", "title": "Old bt", "seen_at": old},
        ]})
        opener = FakeBraintrustOpener({
            pc.BRAINTRUST_API_URL: bt_page([BraintrustDirect.REAL_19303, BraintrustDirect.REAL_19239], count=2),
        })
        with mock.patch.object(pc, "_BRAINTRUST_OPENER", opener):
            code, r = self.push({"leads": []}, "--local-jobs", "--jobs-dir", str(jobs_dir), "--expire-days", "14")
        self.assertEqual(code, 0)
        self.assertEqual([q for q in self.api.requests if q["method"] == "PATCH"], [])
        self.assertEqual(r["braintrust"]["sent"], 1)
        self.assertEqual(r["braintrust"]["expired"], 0)
        self.assertTrue(any("only 2 jobs" in w for w in r["warnings"]))

    def test_dry_run_reads_braintrust_lists_only_open_jobs_and_expires_nothing(self):
        jobs_dir = self.dir / "jobs"
        self._write_local_files(jobs_dir)
        opener = FakeBraintrustOpener({pc.BRAINTRUST_API_URL: bt_page(self._twenty_jobs())})
        with mock.patch.object(pc, "_BRAINTRUST_OPENER", opener):
            code, r = self.push({"leads": []}, "--local-jobs", "--jobs-dir", str(jobs_dir), "--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual(self.api.requests, [])
        self.assertEqual(len(opener.requests), 1)
        would_leads = r["would_send"][0]["body"]["leads"]
        bt_would = [l for l in would_leads if l["source"] == "braintrust"]
        self.assertEqual({l["external_id"] for l in bt_would}, {"bt_19303", "bt_18128", "bt_18226", "bt_18137"})
        self.assertEqual(r["braintrust"]["read"], 20)
        self.assertEqual(r["braintrust"]["open_to_norway"], 4)
        self.assertEqual(r["braintrust"]["sent"], 0)
        self.assertEqual(r["braintrust"]["expired"], 0)
        expiry_entry = [w for w in r["would_send"] if w["path"].startswith("/api/leads?")][0]
        self.assertEqual(expiry_entry["note"], "then PATCH new Braintrust leads absent from today's list to expired")

        with mock.patch.object(pc, "_BRAINTRUST_OPENER", opener):
            code2, r2 = self.push({"leads": []}, "--local-jobs", "--jobs-dir", str(jobs_dir), "--expire-days", "14", "--dry-run")
        self.assertEqual(code2, 0)
        expiry_entry2 = [w for w in r2["would_send"] if w["path"].startswith("/api/leads?")][0]
        self.assertEqual(
            expiry_entry2["note"],
            "then PATCH new loop leads not shown for 14 days and new Braintrust leads absent from today's list to expired",
        )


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

    def test_judge_stays_in_and_magistrate_stays_out(self):
        judge_title = "AI Image and Video Judge: Spot the Flaws, Pick the Winner"
        self.assertFalse(pc.is_other_profession(judge_title))
        kept, why = pc.job_lead("braintrust", self.job(judge_title, salary="$40 an hour", job_type="hourly"), self.NOW)
        self.assertIsNone(why)
        self.assertEqual(kept["title"], judge_title)

        magistrate_title = "Magistrate - AI Evaluation"
        self.assertTrue(pc.is_other_profession(magistrate_title))
        dropped, why_m = pc.job_lead("braintrust", self.job(magistrate_title, salary="$80 an hour", job_type="hourly"), self.NOW)
        self.assertIsNone(dropped)
        self.assertEqual(why_m, "another profession")


if __name__ == "__main__":
    unittest.main()
