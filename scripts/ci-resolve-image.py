#!/usr/bin/env python3
"""Resolve a previously published commit image without treating outages as absence."""

import base64
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request


MANIFEST_TYPES = (
    "application/vnd.oci.image.index.v1+json",
    "application/vnd.oci.image.manifest.v1+json",
    "application/vnd.docker.distribution.manifest.list.v2+json",
    "application/vnd.docker.distribution.manifest.v2+json",
)


class RegistryError(Exception):
    """Contains a safe diagnostic, never an authentication value or response body."""


class NoRedirects(urllib.request.HTTPRedirectHandler):
    # Do not forward credentials to a different endpoint, even on a registry error.
    def redirect_request(self, request, fp, code, message, headers, new_url):
        return None


def read_json(response, limit, label):
    data = response.read(limit + 1)
    if len(data) > limit:
        raise RegistryError(f"{label} response is too large; refusing to build.")
    try:
        return data, json.loads(data)
    except (ValueError, UnicodeError):
        raise RegistryError(f"{label} did not return valid JSON; refusing to build.") from None


def find_existing_digest(image_repository, release_id, username, password, open_url=None):
    if not re.fullmatch(r"ghcr\.io/[a-z0-9]+(?:[._-]+[a-z0-9]+)*/[a-z0-9]+(?:[._-]+[a-z0-9]+)*", image_repository):
        raise RegistryError("Invalid GHCR image repository.")
    if not re.fullmatch(r"[0-9a-f]{40}", release_id):
        raise RegistryError("The release ID must be a complete lowercase commit SHA.")
    if not username or not password:
        raise RegistryError("Authenticated GHCR access is required to check whether an image exists.")

    if open_url is None:
        open_url = urllib.request.build_opener(NoRedirects()).open
    name = image_repository.removeprefix("ghcr.io/")
    # Request the same scope needed by this publishing job. It must also work
    # before the package's first creation; denied access must never mean absent.
    query = urllib.parse.urlencode({"service": "ghcr.io", "scope": f"repository:{name}:pull,push"})
    basic = base64.b64encode(f"{username}:{password}".encode()).decode()
    auth_request = urllib.request.Request(
        "https://ghcr.io/token?" + query,
        headers={"Authorization": "Basic " + basic, "Accept": "application/json"},
    )
    try:
        with open_url(auth_request, timeout=20) as response:
            _, auth = read_json(response, 1024 * 1024, "GHCR authentication")
    except urllib.error.HTTPError as error:
        raise RegistryError(f"GHCR authentication returned HTTP {error.code}; refusing to build.") from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise RegistryError("GHCR authentication could not be reached; refusing to build.") from None
    token = auth.get("token", auth.get("access_token")) if isinstance(auth, dict) else None
    if not isinstance(token, str) or not token or "\r" in token or "\n" in token:
        raise RegistryError("GHCR authentication returned no usable token; refusing to build.")

    request = urllib.request.Request(
        f"https://ghcr.io/v2/{name}/manifests/sha-{release_id}",
        headers={"Authorization": "Bearer " + token, "Accept": ", ".join(MANIFEST_TYPES)},
    )
    try:
        with open_url(request, timeout=20) as response:
            digest = response.headers.get("Docker-Content-Digest", "")
            data, manifest = read_json(response, 4 * 1024 * 1024, "GHCR manifest")
    except urllib.error.HTTPError as error:
        if error.code == 404:
            _, body = read_json(error, 1024 * 1024, "GHCR not-found")
            errors = body.get("errors") if isinstance(body, dict) else None
            # An HTML 404, authorization error or unknown registry response is
            # not proof that this immutable commit has never been published.
            if isinstance(errors, list) and errors and all(
                isinstance(item, dict) and item.get("code") in {"MANIFEST_UNKNOWN", "NAME_UNKNOWN"}
                for item in errors
            ):
                return None
        raise RegistryError(f"GHCR manifest lookup returned HTTP {error.code}; refusing to build.") from None
    except (urllib.error.URLError, TimeoutError, OSError):
        raise RegistryError("GHCR manifest lookup could not be completed; refusing to build.") from None
    if not re.fullmatch(r"sha256:[0-9a-f]{64}", digest):
        raise RegistryError("GHCR returned no valid immutable digest; refusing to build.")
    if digest != "sha256:" + hashlib.sha256(data).hexdigest():
        raise RegistryError("GHCR manifest bytes do not match the returned digest; refusing to build.")
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 2 or manifest.get("mediaType") not in MANIFEST_TYPES:
        raise RegistryError("GHCR returned an unsupported image manifest; refusing to build.")
    return digest


def main():
    try:
        digest = find_existing_digest(
            os.environ.get("IMAGE_REPOSITORY", ""),
            os.environ.get("RELEASE_ID", ""),
            os.environ.get("GITHUB_ACTOR", ""),
            os.environ.get("GHCR_TOKEN", ""),
        )
        output_path = os.environ.get("GITHUB_OUTPUT")
        if not output_path:
            raise RegistryError("GITHUB_OUTPUT is required.")
        with open(output_path, "a", encoding="utf-8") as output:
            output.write(f"exists={str(digest is not None).lower()}\n")
            if digest:
                output.write(f"digest={digest}\n")
        print("An existing immutable commit image will be verified and reused." if digest else "GHCR confirmed this commit image is absent; a new build is allowed.")
    except RegistryError as error:
        print(f"::error::{error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
