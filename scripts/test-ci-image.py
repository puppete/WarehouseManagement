#!/usr/bin/env python3
"""Exercise registry decision logic entirely offline; no Docker or secrets required."""

import base64
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import unittest
import urllib.error
import urllib.parse


spec = importlib.util.spec_from_file_location("ci_resolve_image", Path(__file__).with_name("ci-resolve-image.py"))
resolver = importlib.util.module_from_spec(spec)
spec.loader.exec_module(resolver)
REPOSITORY = "ghcr.io/puppete/warehousemanagement"
SHA = "a" * 40
AUTH = json.dumps({"token": "synthetic-registry-token"}).encode()
MANIFEST = json.dumps({"schemaVersion": 2, "mediaType": resolver.MANIFEST_TYPES[0], "manifests": []}).encode()
DIGEST = "sha256:" + hashlib.sha256(MANIFEST).hexdigest()


class Response(io.BytesIO):
    def __init__(self, body, headers=None):
        super().__init__(body)
        self.headers = headers or {}


def http_error(code, body=None):
    if body is None:
        body = json.dumps({"errors": [{"code": "DENIED"}]}).encode()
    return urllib.error.HTTPError("https://ghcr.io/test", code, "synthetic", {}, io.BytesIO(body))


class RegistryDecisionTests(unittest.TestCase):
    def lookup(self, replies, repository=REPOSITORY, sha=SHA):
        calls = []

        def open_url(request, timeout):
            self.assertEqual(timeout, 20)
            calls.append(request)
            if not replies:
                self.fail("Unexpected registry request")
            reply = replies.pop(0)
            if isinstance(reply, Exception):
                raise reply
            return reply

        result = resolver.find_existing_digest(repository, sha, "puppete", "synthetic-job-token", open_url)
        self.assertEqual(len(calls), 2)
        auth_url = urllib.parse.urlsplit(calls[0].full_url)
        self.assertEqual(auth_url.netloc, "ghcr.io")
        self.assertEqual(urllib.parse.parse_qs(auth_url.query)["scope"], ["repository:puppete/warehousemanagement:pull,push"])
        self.assertEqual(calls[0].get_header("Authorization"), "Basic " + base64.b64encode(b"puppete:synthetic-job-token").decode())
        self.assertEqual(calls[1].get_header("Authorization"), "Bearer synthetic-registry-token")
        self.assertEqual(calls[1].full_url, f"https://ghcr.io/v2/puppete/warehousemanagement/manifests/sha-{SHA}")
        return result

    def test_existing_digest_is_returned_without_rebuild(self):
        self.assertEqual(self.lookup([Response(AUTH), Response(MANIFEST, {"Docker-Content-Digest": DIGEST})]), DIGEST)

    def test_only_explicit_missing_manifest_or_repository_allows_build(self):
        for code in ["MANIFEST_UNKNOWN", "NAME_UNKNOWN"]:
            with self.subTest(code=code):
                missing = json.dumps({"errors": [{"code": code}]}).encode()
                self.assertIsNone(self.lookup([Response(AUTH), http_error(404, missing)]))

    def test_authentication_and_registry_errors_fail_closed(self):
        for position in [0, 1]:
            for code in [301, 401, 403, 404, 429, 500, 503]:
                with self.subTest(position=position, code=code):
                    replies = ([Response(AUTH)] if position else []) + [http_error(code)]
                    with self.assertRaises(resolver.RegistryError):
                        self.lookup(replies)

    def test_network_failures_fail_closed(self):
        for error in [urllib.error.URLError("offline"), TimeoutError(), ConnectionResetError()]:
            for position in [0, 1]:
                with self.subTest(position=position, error=type(error).__name__):
                    with self.assertRaises(resolver.RegistryError):
                        self.lookup(([Response(AUTH)] if position else []) + [error])

    def test_unrecognized_404_bodies_do_not_allow_build(self):
        for body in [b"<html>Not Found</html>", b"{}", b'{"errors":[]}', b'{"errors":[{"code":"MANIFEST_UNKNOWN"},{"code":"UNAUTHORIZED"}]}']:
            with self.subTest(body=body), self.assertRaises(resolver.RegistryError):
                self.lookup([Response(AUTH), http_error(404, body)])

    def test_invalid_authentication_response_is_rejected(self):
        for body in [b"invalid", b"[]", b"{}", b'{"token":42}', b'{"token":"line\\nbreak"}']:
            with self.subTest(body=body), self.assertRaises(resolver.RegistryError):
                self.lookup([Response(body)])

    def test_invalid_or_changed_digest_is_rejected(self):
        for digest in ["", "sha256:bad", "sha256:" + "b" * 64]:
            with self.subTest(digest=digest), self.assertRaises(resolver.RegistryError):
                self.lookup([Response(AUTH), Response(MANIFEST, {"Docker-Content-Digest": digest})])

    def test_unsupported_or_invalid_manifest_is_rejected(self):
        for body in [b"not JSON", b"[]", b"{}", b'{"schemaVersion":1}', b'{"schemaVersion":2,"mediaType":"text/plain"}']:
            with self.subTest(body=body), self.assertRaises(resolver.RegistryError):
                self.lookup([Response(AUTH), Response(body, {"Docker-Content-Digest": "sha256:" + hashlib.sha256(body).hexdigest()})])

    def test_input_validation_precedes_network_requests(self):
        for repository, sha in [("http://example.com/image", SHA), (REPOSITORY + ";cmd", SHA), (REPOSITORY, "short"), (REPOSITORY, SHA + "\n")]:
            with self.subTest(repository=repository, sha=sha), self.assertRaises(resolver.RegistryError):
                self.lookup([], repository=repository, sha=sha)

    def test_redirect_handler_never_forwards_credentials(self):
        self.assertIsNone(resolver.NoRedirects().redirect_request(None, None, 302, "redirect", {}, "https://another.example"))


if __name__ == "__main__":
    unittest.main()
