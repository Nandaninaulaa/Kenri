"""Tests for the zero-dependency Kenri SDK (SynthReaper/Kenri#200)."""

from __future__ import annotations

import json
import threading
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer

from kenri_client import AsyncClient, KenriApiError, KenriClient


class _Handler(BaseHTTPRequestHandler):
    body = b""
    status = 200
    content_type = "application/json"

    def do_GET(self):  # noqa: N802 - http.server API
        self.send_response(self.status)
        self.send_header("Content-Type", self.content_type)
        self.send_header("Content-Length", str(len(self.body)))
        self.end_headers()
        self.wfile.write(self.body)

    def log_message(self, *args):  # keep the test output quiet
        pass


class KenriClientErrorTests(unittest.TestCase):
    def _serve(self, status: int, body: bytes, content_type: str = "application/json") -> str:
        handler = type("Handler", (_Handler,), {"body": body, "status": status, "content_type": content_type})
        server = HTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.handle_request, daemon=True).start()
        self.addCleanup(server.server_close)
        return f"http://127.0.0.1:{server.server_address[1]}"

    def test_error_details_are_preserved(self):
        body = json.dumps({"error": {"code": "invalid_rulepack", "message": "bad", "details": {"field": "as_of"}}}).encode()
        client = KenriClient(self._serve(400, body))
        with self.assertRaises(KenriApiError) as caught:
            client.list_schemes()
        self.assertEqual(caught.exception.code, "invalid_rulepack")
        self.assertEqual(caught.exception.details, {"field": "as_of"})

    def test_a_non_json_error_body_is_still_an_api_error(self):
        # A proxy or gateway answers with plain text or HTML on failure; the SDK
        # must report the HTTP error, not crash with a JSONDecodeError.
        client = KenriClient(self._serve(502, b"<html>Bad Gateway</html>", "text/html"))
        with self.assertRaises(KenriApiError) as caught:
            client.list_schemes()
        self.assertEqual(caught.exception.status, 502)
        self.assertEqual(caught.exception.code, "unknown_error")


class KenriClientQueryTests(unittest.TestCase):
    def test_zero_valued_params_are_preserved(self):
        client = KenriClient("http://localhost")
        client._request = lambda path, method="GET", payload=None: path  # type: ignore[method-assign]
        self.assertEqual(client.list_schemes(page=0, per_page=0), "/v1/schemes?page=0&per_page=0")
        self.assertEqual(client.list_schemes(jurisdiction="IN"), "/v1/schemes?jurisdiction=IN&page=1&per_page=20")

    def test_url_scheme_validation(self):
        for bad in ("", "file:///etc/passwd", "ftp://example.com", "javascript:alert(1)", "http:///nohost"):
            with self.assertRaises(ValueError, msg=bad):
                KenriClient(bad)
            with self.assertRaises(ValueError, msg=bad):
                AsyncClient(bad)
        self.assertEqual(KenriClient("http://localhost:8080/").base_url, "http://localhost:8080")
        self.assertEqual(KenriClient("https://api.example.com").base_url, "https://api.example.com")

    def test_non_json_200_raises_api_error(self):
        handler = type("Handler", (_Handler,), {"body": b"<html>ok</html>", "status": 200, "content_type": "text/html"})
        server = HTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.handle_request, daemon=True).start()
        self.addCleanup(server.server_close)
        client = KenriClient(f"http://127.0.0.1:{server.server_address[1]}")
        with self.assertRaises(KenriApiError) as caught:
            client.list_schemes()
        self.assertEqual(caught.exception.status, 200)
        self.assertEqual(caught.exception.code, "invalid_json")

    def test_evaluate_and_screen_optional_params(self):
        captured: list[tuple[str, str, dict | None]] = []
        client = KenriClient("http://localhost")
        client._request = lambda path, method="GET", payload=None: captured.append((path, method, payload))  # type: ignore[method-assign]

        client.evaluate({"id": "s1"}, {}, "2026-12-20")
        self.assertEqual(captured[-1][2], {"rulepack": {"id": "s1"}, "inputs": {}, "as_of": "2026-12-20"})

        client.evaluate({"id": "s1"}, {}, "2026-12-20", include_hints=True)
        self.assertEqual(
            captured[-1][2],
            {"rulepack": {"id": "s1"}, "inputs": {}, "as_of": "2026-12-20", "include_hints": True},
        )

        with self.assertRaises(ValueError):
            client.evaluate({"id": "s1"}, {}, "2026-12-20", provenances={"dob": "verified"})

        with self.assertRaises(ValueError):
            client.screen([{"id": "s1"}], {}, "2026-12-20", provenances={"dob": "verified"})

        client.screen([{"id": "s1"}], {}, "2026-12-20", include_hints=False)
        self.assertEqual(captured[-1][2], {"rulepacks": [{"id": "s1"}], "inputs": {}, "as_of": "2026-12-20", "include_hints": False})

    def test_invalid_utf8_200_raises_api_error(self):
        handler = type("Handler", (_Handler,), {"body": b'{"data":{"scheme_id":"caf\xff"}}', "status": 200, "content_type": "application/json"})
        server = HTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.handle_request, daemon=True).start()
        self.addCleanup(server.server_close)
        client = KenriClient(f"http://127.0.0.1:{server.server_address[1]}")
        with self.assertRaises(KenriApiError) as caught:
            client.list_schemes()
        self.assertEqual(caught.exception.status, 200)
        self.assertEqual(caught.exception.code, "invalid_json")

    def test_generate_packet_sync_and_async(self):
        import asyncio

        captured: list[tuple[str, str, dict | None]] = []
        sync_client = KenriClient("http://localhost")
        sync_client._request = lambda path, method="GET", payload=None: captured.append((path, method, payload)) or {"data": {}}  # type: ignore[method-assign]
        res = sync_client.generate_packet("s1", "0.1.0", {"dob": "2005-01-01"}, "2026-12-20", True)
        self.assertEqual(res, {"data": {}})
        self.assertEqual(captured[-1][0], "/v1/packets")
        self.assertEqual(captured[-1][1], "POST")
        self.assertEqual(captured[-1][2]["consent"], True)

        async def _run():
            async with AsyncClient("http://localhost") as client:
                client._sync._request = lambda path, method="GET", payload=None: {"data": {"ok": True}}  # type: ignore[method-assign]
                out = await client.generate_packet("s1", "0.1.0", {}, "2026-12-20", True)
                self.assertEqual(out, {"data": {"ok": True}})
                eval_out = await client.evaluate({"id": "s1"}, {}, "2026-12-20", include_hints=True)
                self.assertEqual(eval_out, {"data": {"ok": True}})
            with self.assertRaises(RuntimeError):
                await client.list_schemes()

        asyncio.run(_run())


if __name__ == "__main__":
    unittest.main()
