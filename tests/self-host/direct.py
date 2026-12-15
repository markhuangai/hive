"""Exercise actual worker admission, HTTPS, config publication and offline cutover."""
from contextlib import contextmanager
from http.cookiejar import CookieJar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, build_opener, HTTPCookieProcessor
from urllib.error import HTTPError
from uuid import uuid4
import hashlib
import http.client
import json
import os
import secrets
import sqlite3
import ssl
import subprocess
import sys
import tempfile
import threading
import time

binary = Path(sys.argv[1]).resolve()
uid = lambda: str(uuid4())
secret = lambda: secrets.token_hex(24)
key, password = secret(), secret()
headers = {"Origin": "https://runners.test", "Host": "runners.test"}
calls = []
started = threading.Event()
release = threading.Event()


class Provider(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        calls.append((self.path, self.headers.get("x-api-key") == key or
                      self.headers.get("Authorization") == "Bearer " + key))
        more = "?" not in self.path
        model = "exact.A" if more or scenario == "duplicate" else "exact.B"
        self.send_response(200)
        raw = json.dumps({"data": [{"id": model}], "last_id": model, "has_more": more}).encode()
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        data = json.loads(self.rfile.read(int(self.headers["content-length"])))
        messages = self.path.endswith("/messages")
        valid = (self.headers.get("x-api-key") == key and self.headers.get("anthropic-version") == "2023-06-01"
                 if messages else self.headers.get("Authorization") == "Bearer " + key)
        if mode in ("gateway","gateway-responses"):
            valid=(self.headers.get("Authorization")=="Bearer "+key if messages else self.headers.get("x-api-key")==key)
        calls.append((self.path, valid and data["model"] == "exact.A" and data["stream"] is True))
        if scenario == "redirect":
            self.send_response(307)
            self.send_header("Location", "/other")
            self.end_headers()
            return
        if scenario == "revoke" or (scenario == "retry" and len(calls) == 1):
            self.send_response(429)
            self.end_headers()
            started.set()
            return
        self.send_response(200)
        self.send_header("content-type", "Text/Event-Stream ; charset=utf-8" if mode == "responses" else "text/event-stream")
        if scenario == "continuous":
            self.end_headers()
            started.set()
            try:
                while not release.wait(.05):
                    self.wfile.write(b": keep-alive\n\n")
            except OSError:
                pass
            return
        if scenario == "stall":
            self.end_headers()
            started.set()
            release.wait(10)
            return
        if messages:
            events = [
                {"type": "message_start", "message": {"usage": {"input_tokens": 3, "cache_read_input_tokens": 1}}},
                {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 2}},
                {"type": "message_stop"},
            ]
        else:
            events = [{"type": "response.completed", "response": {"usage": {
                "input_tokens": 4, "output_tokens": 2, "total_tokens": 6,
                "output_tokens_details": {"reasoning_tokens": 1}}}}]
        events[0]["text"] = "文"
        if scenario == "bad":
            events = [{"type": "message_stop"}]
        raw = b"".join(b"data: " + json.dumps(e, ensure_ascii=False).encode() + b"\n\n" for e in events)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        split = raw.find("文".encode()) + 1
        self.wfile.write(raw[:split])
        time.sleep(.05)
        self.wfile.write(raw[split:])


def call(path, body=None, status=200, runner=None):
    client = browser if runner is None else build_opener()
    h = {"Origin": base} if runner is None else {**headers, **runner}
    h["Content-Type"] = "application/json"
    if isinstance(body, dict) and "operationId" in body:
        h["X-Operation-Id"] = body["operationId"]
    if runner is None:
        for cookie in browser.handlers:
            if isinstance(cookie, HTTPCookieProcessor):
                for item in cookie.cookiejar:
                    item.secure=False
    try:
        response = client.open(Request(base + path, headers=h, data=None if body is None else json.dumps(body).encode()), timeout=12)
    except HTTPError as error:
        response = error
    with response:
        assert response.status == status, (path, status, response.status)
        content = response.read()
        assert key.encode() not in content
        return json.loads(content) if content and response.headers.get_content_type() == "application/json" else content


def cli(cmd, *args, store=None, stdin=None, fail=False):
    result = subprocess.run([binary, cmd, "--config", config, "--data-dir", store or data, *args],
                            input=stdin, text=True, capture_output=True, timeout=20)
    assert key not in result.stderr and password not in result.stderr
    assert (result.returncode != 0) == fail, (cmd, result.returncode)
    return json.loads(result.stdout) if result.stdout and not fail else None


@contextmanager
def serve():
    global base, browser
    jar = CookieJar()
    browser = build_opener(HTTPCookieProcessor(jar))
    log = root / uid()
    with log.open("wb") as output:
        child = subprocess.Popen([binary, "serve", "--config", config, "--data-dir", data, "--listen",
                                  "127.0.0.1:0", "--public-origin", headers["Origin"]],
                                 env={**os.environ, "SSL_CERT_FILE": str(cert), "HIVE_BUILD_REVISION": "test"},
                                 stderr=output)
    try:
        for _ in range(300):
            assert child.poll() is None, "startup failed"
            ready = next((e for e in map(json.loads, log.read_text().split("\n")[:-1]) if e["event"] == "listening"), None)
            if ready:
                base = "http://" + ready["address"]
                break
            time.sleep(.05)
        else:
            raise AssertionError("no listener")
        yield
    finally:
        child.terminate()
        child.wait(timeout=12)
        assert key not in log.read_text() and password not in log.read_text()


def enroll(name):
    op = {"operationId": uid(), "action": "enroll", "name": name}
    r = call("/api/runners", op)
    assert "token" not in call("/api/runners", op)
    return r, {"X-Hive-Runner": r["token"], "X-Hive-Instance": uid(), "X-Hive-Epoch": "0"}


def setup(harness):
    global scenario
    call("/api/sign-in", {"password": password})
    org = call("/api/company", {"operationId": uid(), "companyName": "Northstar Studio", "rootManagerName": "Rowan"})
    agent = org["organization"]["rootAgentId"]
    admin = call("/api/credential", {"operationId": uid()})["token"]
    rev = call("/api/providers")["revision"]
    edit = {"name": "Gateway", "protocol": "messages" if harness == "claude" else "responses",
            "baseUrl": endpoint, "apiKey": key, "allowedModels": [], "operationId": uid(), "expectedRevision": rev}
    if mode.startswith("gateway"):
        edit["auth"]="bearer" if harness=="claude" else "x-api-key"
    call("/api/providers/file", edit)
    assert call("/api/providers/file", edit)["revision"] == rev + 1
    assert config.stat().st_mode & 0o777 == 0o600 and key in config.read_text()
    call("/api/providers/file", dict(edit, operationId=uid()), 409)
    record = call("/api/providers")
    provider = record["configured"][0]["id"]
    assert not record["bindings"]
    edit.pop("apiKey")
    edit.update(id=provider, expectedRevision=rev + 1, operationId=uid())
    call("/api/providers/file", dict(edit, baseUrl=endpoint + "/new"), 409)
    scenario = "ok"
    page = {"id": provider, "expectedRevision": rev + 1}
    models = call("/api/providers/discover", page)
    assert models["models"] == ["exact.A", "exact.B"]
    assert len(calls) == 2 and all(ok for _, ok in calls)
    scenario = "duplicate"
    call("/api/providers/discover", dict(page, expectedRevision=rev + 2), 409)
    assert call("/api/providers")["configured"][0]["models"] == models["models"]
    edit.update(expectedRevision=rev + 2, allowedModels=["exact.A"])
    call("/api/providers/file", edit)
    for subject in [{"instance": True}, {"agentId": agent}]:
        call("/api/tool-policy", {**subject, "operationId": uid(), "nativeAllowed": True,
                                  "expectedRevision": call("/api/tool-policy")["revision"]})
    binding = {"kind": "direct", "agentId": agent, "connectionId": provider, "model": "exact.A",
               "enabled": True, "seconds": 60, "maxTurns": 2, "operationId": uid(),
               "expectedRevision": call("/api/providers")["revision"]}
    call("/api/providers", dict(binding, effort="high"), 422)
    call("/api/providers", dict(binding, model="exact.B"), 409)
    registration, worker = enroll("One")
    assert not call("/api/runners")["canReplaceLocal"]
    other, denied = enroll("Two")
    call("/api/runners", {"action":"revoke", "id":other["id"], "operationId":uid()})
    heartbeat = {"name": "One", "capacity": 1, "occupied": 0, "quarantined": 0, "active": [],
                 "reports": [], "harness": harness, "cliVersion": "1.0.0", "protocolVersion": 2,
                 "buildRevision": os.getenv("HIVE_BUILD_REVISION", "test")}
    call("/runner/v1/poll", heartbeat, 401, denied)
    call("/runner/v1/poll", dict(heartbeat, name="Wrong"), 409, worker)
    call("/api/tickets", {"operationId": uid(), "body": "Check the fixture."})
    poll = call("/runner/v1/poll", heartbeat, runner=worker)
    assert poll["job"] is None and all("/models" in path for path,_ in calls)
    worker["X-Hive-Epoch"] = str(poll["epoch"])
    call("/api/providers", binding)
    if mode == "retry":
        before = call("/api/providers")
        call("/api/providers/file", dict(edit, name="Renamed", operationId=uid(),
             expectedRevision=before["revision"]))
        after = call("/api/providers")
        assert after["connections"][0]["name"] == "Renamed"
        assert after["connections"][0]["destinationRevision"] == before["connections"][0]["destinationRevision"]
        assert after["bindings"] == before["bindings"] and after["configured"] == before["configured"]
    job = call("/runner/v1/poll", heartbeat, runner=worker)["job"]
    assert job["direct"] and job["budget"] is None and job["price"] is None
    assert any(r["assignedAgents"] and "Rowan" in r["assignedAgents"][0] for r in call("/api/runners")["runners"])
    worker["Authorization"] = "Bearer " + job["token"]
    call("/runner/v1/launch", {"attemptId":job["attemptId"], "instanceId":job["instance"]}, runner=worker)
    route = "/v1/messages" if harness == "claude" else "/v1/responses"
    tools = [{"name": "mcp__hive__" + t} for t in job["tools"]] if harness == "claude" else [
        {"name":"mcp__hive","type":"namespace","tools":[{"type":"function","name":t} for t in job["tools"]]}]
    if harness == "codex":
        tools.append({"type": "namespace", "name": "message_user",
                      "tools": [{"type": "function", "name": "request_user_input"}]})
    body = {"tools": tools, "model": job["model"], "stream": True}
    calls.clear()
    call(route, body, 401, dict(worker, Authorization="Bearer " + admin))
    wrong="/v1/messages" if route.endswith("responses") else "/v1/responses"
    assert call(wrong,body,400,worker)["error"]["message"]=="authorize-denied"
    assert call(route, dict(body, model="exact.B"), 400, worker)["error"]["message"]=="unexpected-model"
    assert call(route, dict(body, tools=[]), 400, worker)["error"]["message"]=="unexpected-tools"
    if harness == "codex":
        for child in [{"type": "mcp"}, {"type": "function", "name": "mcp__other__read"},
                      {"type": "namespace", "name": "nested", "tools": []}]:
            extra = {"type": "namespace", "name": "other", "tools": [child]}
            assert call(route, dict(body, tools=tools + [extra]), 400, worker)["error"]["message"] == "unexpected-tools"
    call(route, dict(body, stream=False), 400, worker)
    if harness == "claude":
        call(route, body, 400, dict(worker, **{"anthropic-beta": "invalid!"}))
    call(route, dict(body, reasoning={"effort": 1}), 400, worker)
    assert not calls
    return worker, registration, body, route


with tempfile.TemporaryDirectory() as tmp:
    root = Path(tmp)
    cert = root / "ca.pem"
    private = root / "fixture.pem"
    def openssl(*args):
        subprocess.run(["openssl", *args], check=True, capture_output=True)

    ca_key = root / "ca.key"
    leaf = root / "server.pem"
    csr = root / "server.csr"
    extensions = root / "extensions"
    extensions.write_text("basicConstraints=CA:FALSE\nsubjectAltName=IP:127.0.0.1\n")
    openssl("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj",
            "/CN=Fixture CA", "-addext", "basicConstraints=critical,CA:TRUE", "-keyout", ca_key, "-out", cert)
    openssl("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", private, "-out", csr)
    openssl("x509", "-req", "-in", csr, "-CA", cert, "-CAkey", ca_key, "-CAcreateserial",
            "-days", "1", "-extfile", extensions, "-out", leaf)
    server = ThreadingHTTPServer(("127.0.0.1",0),Provider)
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(leaf, private)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    endpoint = f"https://127.0.0.1:{server.server_port}/prefix"
    for mode in ["continuous","pending","retry","responses","redirect","revoke","stall","bad","gateway","gateway-responses","remove"]:
        data = root / mode
        config = root / (mode + ".yaml")
        config.write_text(f'portal:\n  secret: "{password}"\n')
        calls.clear()
        started.clear()
        with serve():
            runner, registration, body, route = setup("codex" if mode.endswith("responses") else "claude")
            scenario = mode
            if mode == "pending":
                op = uid()
                with sqlite3.connect(data/"hive.sqlite3") as db:
                    attempt = db.execute("SELECT id FROM runtime_attempts").fetchone()[0]
                    db.execute("INSERT INTO provider_writes SELECT ?,revision+1,randomblob(32),'pending' FROM hive_runtime", (op,))
                    db.execute("INSERT INTO portable_pending VALUES(1,?,randomblob(32),'.tmp-test',1)", (op,))
                cancel = {"operationId":uid(),"action":"cancel","attemptId":attempt}
                before = call("/api/providers")["revision"]
                assert call("/api/runtime", cancel)["revision"] == before
                call("/api/runtime", dict(cancel, action="retry", operationId=uid()), 409)
                assert not calls
            elif mode in ("revoke","stall","continuous"):
                release.clear()
                from concurrent.futures import ThreadPoolExecutor
                with ThreadPoolExecutor() as executor:
                    pending = executor.submit(call,route,body,400 if mode=="revoke" else 200,runner)
                    assert started.wait(4)
                    assert call(route,body,400,runner)["error"]["message"]=="unexpected-retry"
                    if mode == "continuous":
                        c = call("/api/providers")
                        call("/api/providers", {"kind": "off", "agentId": c["bindings"][0]["agentId"],
                             "operationId": uid(), "expectedRevision": c["revision"]})
                    else:
                        call("/api/runners",{"operationId":uid(),"action":"revoke","id":registration["id"]})
                    try:
                        pending.result(timeout=5)
                        assert mode=="revoke"
                    except TimeoutError:
                        raise
                    except (OSError, http.client.HTTPException):
                        assert mode in ("stall","continuous")
                    finally:
                        release.set()
                assert len(calls)==1
            elif mode=="remove":
                for models in [[],["exact.A"]]:
                    c=call("/api/providers")
                    call("/api/providers/file",{"operationId":uid(),"expectedRevision":c["revision"],"id":c["configured"][0]["id"],"protocol":"messages","baseUrl":endpoint,"name":"Gateway","allowedModels":models})
                    assert not call("/api/providers")["bindings"][0]["enabled"]
                call(route,body,401,runner)
                assert not calls
            elif mode=="redirect":
                assert call(route,body,400,runner)["error"]["message"]=="provider-redirect"
                assert len(calls)==1
            elif mode=="bad":
                try:
                    call(route,body,runner=runner)
                    raise AssertionError("missing usage")
                except (OSError,http.client.HTTPException):
                    pass
            else:
                assert b"data:" in call(route,body,runner=runner)
                assert call(route,body,400,runner)["error"]["message"]=="unexpected-retry"
                assert len(calls)==(2 if mode=="retry" else 1)
                assert all(valid and path==("/prefix/responses" if mode.endswith("responses") else "/prefix/v1/messages") for path,valid in calls)
                with sqlite3.connect(data/"hive.sqlite3") as db:
                    assert db.execute("SELECT json_extract(detail,'$.usage.inputTokens'),json_extract(detail,'$.usage.costUsd') FROM runtime_events WHERE kind='provider.usage'").fetchall()==[(4,None)]
        if mode == "retry":
            cli("backup", "--output", root/"unpriced-valid")
            with sqlite3.connect(data/"hive.sqlite3") as db:
                assert db.execute("UPDATE runtime_attempts SET config=json_set(config,'$.revision',(SELECT revision+1 FROM hive_runtime))").rowcount
            failed = subprocess.run([binary, "backup", "--config", config, "--data-dir", data,
                                     "--output", root/"unpriced-invalid"], capture_output=True, timeout=20)
            assert failed.returncode and b"invalid-model-pricing" in failed.stderr
        for file in data.glob("*.sqlite3*"):
            assert key.encode() not in file.read_bytes()
    server.shutdown()

    data=root/"source"
    config=root/"portable.yaml"
    config.write_text(f'portal:\n  secret: "{password}"\n')
    with serve():
        call("/api/sign-in",{"password":password})
        call("/api/company",{"operationId":uid(),"companyName":"Studio","rootManagerName":"Rowan"})
        r,_=enroll("Test")
        initial=call("/api/providers")
        edit={"operationId":uid(),"expectedRevision":initial["revision"],"name":"Main","protocol":"messages",
              "baseUrl":endpoint,"apiKey":key,"allowedModels":["exact.A"]}
        old=config.read_bytes()
        config.write_bytes(old+b"# manual edit\n")
        call("/api/providers/file",edit,409)
        config.write_bytes(old)
        root.chmod(0o300)
        try:
            denied = not os.access(root, os.R_OK)
            call("/api/providers/file", edit, 500 if denied else 200)
        finally:
            root.chmod(0o700)
        if denied:
            op = "/api/providers/operations/" + edit["operationId"]
            call(op, status=409)
            assert call(op, {})["revision"] == initial["revision"] + 1
        published=config.read_bytes()
        inode = config.stat().st_ino
        saved = call("/api/providers")
        same = dict(edit, id=saved["configured"][0]["id"], expectedRevision=saved["revision"], operationId=uid())
        same.pop("apiKey")
        receipt = call("/api/providers/file", same)
        assert receipt["revision"] == saved["revision"] + 1
        assert config.stat().st_ino == inode and config.read_bytes() == published
        settled = call("/api/providers/operations/" + same["operationId"], {})
        assert settled["revision"] == receipt["revision"]
        call("/api/providers/file", dict(same, name="Changed"), 409)
        assert call("/api/providers")["revision"] == receipt["revision"]
    for replace in [False,True]:
        operation=uid()
        changed=published.replace(b"exact.A",b"exact.B")
        staging=root/(".tmp"+uid())
        staging.write_bytes(changed)
        staging.chmod(0o600)
        other=root/(".tmp"+uid())
        other.write_bytes(changed)
        other.chmod(0o600)
        with sqlite3.connect(data/"hive.sqlite3") as db:
            db.execute("INSERT INTO provider_writes SELECT ?,revision+1,randomblob(32),'pending' FROM hive_runtime",(operation,))
            db.execute("INSERT INTO portable_pending VALUES(1,?,?,?,?)",(operation,hashlib.sha256(json.dumps([{"level":"info"},[{"name":"Main","protocol":"messages","base_url":endpoint,"api_key":key,"allowed_models":["exact.B"]}]],separators=(",",":")).encode()).digest(),staging.name,staging.stat().st_ino))
        cli("backup","--output",root/"pending",fail=True)
        if replace:
            staging.replace(config)
            # Keep file lookup working but prevent opening the directory for fsync.
            root.chmod(0o300)
            try:
                if not os.access(root, os.R_OK):
                    failure = subprocess.run([binary, "serve", "--config", config, "--data-dir", data,
                                              "--listen", "127.0.0.1:0"], capture_output=True, timeout=10)
                    assert failure.returncode and b"config-directory-sync" in failure.stderr
                    with sqlite3.connect(data/"hive.sqlite3") as db:
                        assert db.execute("SELECT status FROM provider_writes WHERE operation_id=?",
                                          (operation,)).fetchone() == ("pending",)
            finally:
                root.chmod(0o700)
        else:
            config.write_bytes(published.replace(b"exact.A",b"unknown"))
            failure=subprocess.run([binary,"serve","--config",config,"--data-dir",data],capture_output=True,timeout=10)
            assert failure.returncode and b"config-write-ambiguous" in failure.stderr and staging.exists()
            cli("backup","--output",root/"unknown",fail=True)
            config.write_bytes(published)
        with serve():
            call("/api/sign-in",{"password":password})
            assert not staging.exists() and other.read_bytes()==changed
            call("/api/providers/operations/"+operation,status=200 if replace else 409)
            assert call("/api/providers")["configured"][0]["allowedModels"]==["exact.B" if replace else "exact.A"]
    with serve():
        call("/api/sign-in", {"password": password})
        catalog = call("/api/providers")
        call("/api/providers/file", dict(edit, operationId=uid(), name="Other",
             apiKey=secret(), expectedRevision=catalog["revision"]))
        inode = config.stat().st_ino
        call("/api/providers/file", dict(same, operationId=uid(), allowedModels=["exact.B"],
             expectedRevision=call("/api/providers")["revision"]))
        assert config.stat().st_ino == inode
    backup=root/"backup"
    snapshot=cli("backup","--output",backup)
    backup_yaml = config.read_text()
    config.write_text(backup_yaml.replace(key, secret()))
    assert len(list(backup.iterdir()))==2 and all(key.encode() not in f.read_bytes() for f in backup.iterdir())
    with serve():
        call("/api/sign-in",{"password":password})
        call("/api/runners",{"operationId":uid(),"action":"revoke","id":r["id"]})
    args=["--input",backup,"--manifest-sha256",snapshot["manifestSha256"]]
    report=root/"report"
    with sqlite3.connect(data/"hive.sqlite3") as db:
        db.execute("INSERT INTO local_publication SELECT 1,id,'.tmp-staged' FROM remote_runners LIMIT 1")
    cli("source-report",*args,"--output",report,fail=True)
    with sqlite3.connect(data/"hive.sqlite3") as db:
        assert db.execute("SELECT paused FROM hive_runtime").fetchone() == (0,)
        db.execute("DELETE FROM local_publication")
    digest=cli("source-report",*args,"--output",report)["reportSha256"]
    data=root/"restored"
    data.mkdir()
    cli("restore",*args)
    previous=backup_yaml
    cli("recover-owner",stdin=password,fail=True)
    new=secret()
    config.write_text(previous.replace(password,new))
    cli("recover-owner",stdin=new)
    review=["--report",report,"--report-sha256",digest,"--source-isolated","--effects-settled","--confirm-access"]
    good=config.read_text()
    config.write_text(good.replace(key,secret()))
    cli("reconcile",*review,stdin=new,fail=True)
    cli("reconcile",*review[:-1],"--disable-providers",stdin=new)
    cli("resume","--report-sha256",digest,stdin=new)
    with serve():
        call("/api/sign-in",{"password":new})
        assert not call("/api/providers")["bindings"]
    data=root/"matching-restore"
    data.mkdir()
    config.write_text(good)
    cli("restore",*args)
    cli("recover-owner",stdin=new)
    cli("reconcile",*review,stdin=new)
    cli("resume","--report-sha256",digest,stdin=new)
    with serve():
        call("/api/sign-in",{"password":password},401)
        call("/api/sign-in",{"password":new})
        assert call("/api/runners")["runners"][0]["revoked"]
        assert [c["name"] for c in call("/api/providers")["connections"] if c["enabled"]] == ["Other"]
        assert not call("/api/providers")["bindings"]
        catalog = call("/api/providers")
        denied_id = next(c["id"] for c in catalog["connections"] if c["name"] == "Main")
        assert any(c["id"] == denied_id for c in catalog["configured"])
        remove = {"operationId": uid(), "expectedRevision": catalog["revision"], "removeId": denied_id}
        receipt = call("/api/providers/file", remove)
        assert call("/api/providers/file", remove) == receipt and key not in config.read_text()
        call("/api/providers/file", dict(edit, operationId=uid(), apiKey=secret(),
             expectedRevision=receipt["revision"]))
        current = call("/api/providers")
        assert any(c["enabled"] and c["name"] == "Main" and c["id"] != denied_id for c in current["connections"])
        assert not current["bindings"]
    config.write_text(good)
    data=root/"reused"
    with serve():
        call("/api/sign-in",{"password":new})
        call("/api/company",{"operationId":uid(),"companyName":"Other","rootManagerName":"Alex"})
        reused=call("/api/providers")
        assert reused["configured"][0]["allowedModels"]==["exact.B"] and not reused["bindings"]
        old_id = next(c["id"] for c in reused["connections"] if c["name"] == "Main")
    config.write_text(good.replace("Main", "Offline"))
    with serve():
        call("/api/sign-in", {"password": new})
        renamed = call("/api/providers")
        assert any(c["name"] == "Offline" and c["enabled"] and c["id"] != old_id for c in renamed["connections"])
        assert not any(c["enabled"] and c["id"] == old_id for c in renamed["connections"])
    config.write_text(f'portal:\n  secret: "{new}"\nproviders: []\n')
    with serve():
        call("/api/sign-in", {"password": new})
        remaining = call("/api/providers")
        assert not any(c["enabled"] for c in remaining["connections"])
        assert not remaining["bindings"]
