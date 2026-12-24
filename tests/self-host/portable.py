"""Exercise the standalone YAML entry point without issuing paid requests."""
from http.cookiejar import CookieJar
from pathlib import Path
import json
import os
import secrets
import subprocess
import sys
import tempfile
import time
from urllib.error import HTTPError
from urllib.request import build_opener, HTTPCookieProcessor, Request

binary = Path(sys.argv[1]).resolve()
opener = build_opener(HTTPCookieProcessor(CookieJar()))


def request(route, body=None, status=200):
    payload = None if body is None else json.dumps(body).encode()
    req = Request(base + route, data=payload, headers={"Content-Type": "application/json", "Origin": base})
    try:
        response = opener.open(req, timeout=5)
    except HTTPError as error:
        response = error
    with response:
        assert response.status == status, (route, response.status, status)
        return json.load(response) if response.headers.get_content_type() == "application/json" else None


with tempfile.TemporaryDirectory() as root:
    path = Path(root)
    config = path / "config.yaml"
    data = path / "data"
    secret, replacement = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
    check = [binary, "check-config", "--config", config]
    config.write_text(f"portal:\n  secret: {secret}\nlogging:\n  level: info\nproviders: []\n")
    result = subprocess.run(check, capture_output=True)
    assert result.returncode == 0, "check-config must accept a minimal portable installation"
    assert not data.exists()
    fifo = path / "pipe"
    os.mkfifo(fifo)
    invalid = subprocess.run([binary, "check-config", "--config", fifo], capture_output=True, timeout=3)
    assert invalid.returncode and b"config-not-file" in invalid.stderr
    original = config.read_text()
    for invalid in ["unknown: true", "providers: []", "---\nfoo: bar", "broken: ["]:
        config.write_text(original + invalid)
        result = subprocess.run([binary, "serve", "--config", config, "--data-dir", data], capture_output=True, timeout=8)
        assert result.returncode and secret.encode() not in result.stderr and not data.exists()
    config.write_text(original)
    for entry,mode in [(config,0o400),(path,0o500)]:
        prior=entry.stat().st_mode
        entry.chmod(mode)
        try:
            result=subprocess.run([binary,"serve","--config",config,"--data-dir",data],capture_output=True,timeout=8)
            assert result.returncode and b"unwritable" in result.stderr and not data.exists()
        finally:
            entry.chmod(prior)
    # Exercise standalone startup without an issuer or a Compose port hint.
    env = os.environ.copy()
    env.pop("HIVE_COMPOSE_PORT", None)
    listen = "0.0.0.0:0"
    for index, password in enumerate([secret, secret, replacement]):
        config.write_text(original.replace(secret, password))
        log = path / f"startup-{index}"
        with log.open("wb") as output:
            service = subprocess.Popen([binary, "serve", "--config", config, "--data-dir", data,
                                        "--listen", listen], env=env, stderr=output)
        try:
            for _ in range(250):
                assert service.poll() is None, "portable server exited before startup"
                events = [json.loads(line) for line in log.read_text().split("\n")[:-1]]
                ready = next((e for e in events if e["event"] == "listening"), None)
                if ready:
                    host, port = ready["address"].split(":")
                    assert host == listen.split(":")[0] and int(port) > 0
                    if index == 0:
                        subprocess.run([binary, "health", "--listen", ready["address"]],
                                       env=env, check=True, timeout=10)
                        listen = f"127.0.0.1:{port}"
                    base = "http://" + listen
                    break
                time.sleep(0.04)
            else:
                raise AssertionError("no listener")
            assert request("/api/session")["status"] == ("authenticated" if index == 1 else "sign-in-required")
            if index == 2:
                request("/api/sign-in", {"password": secret}, 401)
            owner = request("/api/sign-in", {"password": password})["ownerId"]
            if index == 0:
                first = owner
            assert owner == first
            for route in ["/v1/messages", "/v1/responses"]:
                request(route, {}, 403)
            request("/v1/chat/completions", {}, 404)
        finally:
            service.terminate()
            service.wait(timeout=10)
        for value in [secret, replacement]:
            assert value not in log.read_text()
            assert all(value.encode() not in f.read_bytes() for f in data.glob("*.sqlite3*"))
