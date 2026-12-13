#!/usr/bin/env python3
"""Exercise the packaged release and Cargo's embedded-asset rebuild contract."""

import hashlib
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import secrets
import shutil
import socket
import subprocess
import tempfile
import time
from urllib.request import urlopen, Request
from urllib.error import HTTPError, URLError
import uuid

ROOT = Path(__file__).resolve().parent.parent
IMAGE = "ubuntu@sha256:b7521181b30c566b297c6b60a0a59124213353c05552c67c76285ffef2866486"


def run(*args, **kwargs):
    return subprocess.run(args, check=True, cwd=ROOT, **kwargs)


class References(HTMLParser):
    def __init__(self):
        super().__init__()
        self.paths = []

    def handle_starttag(self, tag, attrs):
        values = dict(attrs)
        if tag == "script" and values.get("type") == "module":
            self.paths.append(values["src"])
        if tag == "link" and values.get("rel") == "stylesheet":
            self.paths.append(values["href"])


def response(url):
    with urlopen(url, timeout=5) as result:
        return result.read(), result.headers["Content-Type"]


def wait(url):
    for _ in range(100):
        try:
            return response(url)
        except (URLError, TimeoutError):
            time.sleep(0.1)
    raise RuntimeError("Packaged executable did not become ready")


def main():
    run("docker", "pull", IMAGE)
    binary = ROOT / "server/target/release/hive"
    assert binary.is_file()
    binary_hash = hashlib.sha256(binary.read_bytes()).hexdigest()
    with tempfile.TemporaryDirectory(prefix="hive-release-") as temporary:
        directory = Path(temporary)
        with socket.socket() as probe:
            probe.bind(("127.0.0.1", 0))
            port = probe.getsockname()[1]
        url = f"http://127.0.0.1:{port}"
        name = f"hive-check-{uuid.uuid4()}"
        created = False
        try:
            run("docker", "create", "--name", name, "--network", "host", "--entrypoint", "/hive", IMAGE,
                "serve", "--data-dir", "/data", "--listen", f"127.0.0.1:{port}", stdout=subprocess.DEVNULL)
            created = True
            run("docker", "cp", str(binary), f"{name}:/hive")
            run("docker", "start", name, stdout=subprocess.DEVNULL)
            html, content_type = wait(url)
            assert "text/html" in content_type
            references = References()
            references.feed(html.decode())
            assert len(references.paths) >= 2
            for path in references.paths:
                assert path.startswith("/assets/")
                data, mime = response(url + path)
                assert data and ("javascript" in mime if path.endswith(".js") else "text/css" in mime)
            assert response(url + "/sign-in")[0] == html
            for path in ["/api/missing", "/mcp/missing", "/assets/missing.js"]:
                try:
                    response(url + path)
                except HTTPError as error:
                    assert error.code >= 400 and "text/html" not in error.headers.get("Content-Type", "")
                else:
                    raise AssertionError("Reserved path became a successful page")
            try:
                with urlopen(Request(url + "/sign-in", method="POST", headers={"Origin": url}), timeout=5):
                    raise AssertionError("UI method error became successful")
            except HTTPError as error:
                assert error.code == 405 and "text/html" not in error.headers.get("Content-Type", "")
            mounts = json.loads(run("docker", "inspect", name, stdout=subprocess.PIPE).stdout)[0]["Mounts"]
            assert not mounts
            absent = run("docker", "exec", name, "/bin/sh", "-c", "! command -v node && ! command -v npm && test ! -d /web && test ! -d /server", stdout=subprocess.PIPE)
            assert absent.returncode == 0
            code = run("docker", "exec", name, "/hive", "enroll-code", "--data-dir", "/data", stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout.decode().strip()
            fixture = directory / "clients.json"
            fixture.write_text(json.dumps({"url": url, "code": code, "password": secrets.token_urlsafe(24), "receipt": str(directory / "receipt")}))
            fixture.chmod(0o600)
            env = {**os.environ, "HIVE_PACKAGE_FIXTURE": str(fixture)}
            run("cargo", "test", "--locked", "--manifest-path", "server/Cargo.toml", "--test", "owner_access", "packaged_clients", "--", "--ignored", "--exact", env=env)
            receipt = json.loads((directory / "receipt").read_text())
            assert receipt["status"] == "browser-api-and-real-mcp-passed"
            values = json.loads(fixture.read_text())
            fixture.write_text(json.dumps({**values, "ownerId": receipt["ownerId"]}))
            run("docker", "restart", "--time", "10", name, stdout=subprocess.DEVNULL)
            wait(url)
            run("npm", "--prefix", "web", "exec", "--", "playwright", "test", "--config", "web/e2e/live/packaging.config.ts", env=env)
            run("docker", "stop", "--time", "10", name, stdout=subprocess.DEVNULL)
            logs = run("docker", "logs", name, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stderr
            values = json.loads(fixture.read_text())
            assert code.encode() not in logs and values["password"].encode() not in logs
            original_build = next(json.loads(line)["uiBuild"] for line in logs.splitlines() if json.loads(line).get("event") == "listening")
            collector = run("python3", "scripts/collect-logs.py", str(directory / "logs"), input=logs)
            assert collector.returncode == 0
            print(f"Packaged browser, API and MCP passed, binary SHA-256 {binary_hash}, image {IMAGE}")
        finally:
            if created:
                run("docker", "rm", "--force", name, stdout=subprocess.DEVNULL)
                remaining = run("docker", "ps", "--all", "--filter", f"name=^{name}$", "--format", "{{.ID}}", stdout=subprocess.PIPE).stdout
                assert not remaining, "Packaged test container remains"

        fixture_server = directory / "server"
        shutil.copytree(ROOT / "server", fixture_server, ignore=shutil.ignore_patterns("target", "hive-data"))
        fixture_assets = directory / "web/dist-live"
        shutil.copytree(ROOT / "web/dist-live", fixture_assets)
        build = ["cargo", "build", "--release", "--locked", "--manifest-path", str(fixture_server / "Cargo.toml"), "--target-dir", str(directory / "target")]
        entry = fixture_assets / "live.html"
        original_entry = entry.read_bytes()
        entry.unlink()
        missing_entry = subprocess.run(build, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert missing_entry.returncode != 0 and b"Run npm run build:live" in missing_entry.stderr
        entry.write_bytes(original_entry)
        asset = fixture_assets / references.paths[0].lstrip("/")
        saved = asset.read_bytes()
        asset.unlink()
        failed = subprocess.run(build, cwd=ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        assert failed.returncode != 0 and b"Referenced embedded asset is missing" in failed.stderr
        asset.write_bytes(saved)
        run(*build)
        packaged = directory / "target/release/hive"
        before = hashlib.sha256(packaged.read_bytes()).hexdigest()
        rust_hashes = {path: hashlib.sha256(path.read_bytes()).hexdigest() for path in fixture_server.rglob("*.rs")}
        html_path = fixture_assets / "live.html"
        marker = "hive-ui-only-rebuild-proof"
        html_path.write_text(html_path.read_text().replace("</body>", f"<!-- {marker} --></body>"))
        run(*build)
        after = hashlib.sha256(packaged.read_bytes()).hexdigest()
        assert before != after
        assert all(hashlib.sha256(path.read_bytes()).hexdigest() == digest for path, digest in rust_hashes.items())
        with subprocess.Popen([str(packaged), "serve", "--data-dir", str(directory / "data"), "--listen", f"127.0.0.1:{port}"], cwd=directory, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE) as process:
            try:
                assert marker.encode() in wait(url)[0]
            finally:
                process.terminate()
                output = process.communicate(timeout=10)[1]
                assert process.returncode == 0
            events = [json.loads(line) for line in output.splitlines()]
            assert any(event.get("event") == "listening" and event.get("uiBuild") != original_build for event in events)
        assert hashlib.sha256(binary.read_bytes()).hexdigest() == binary_hash
        print("Missing asset rejected, UI-only incremental rebuild served changed content, resources removed")


if __name__ == "__main__":
    main()
