"""Exercise provider discovery and proxying, worker admission, and offline cutover."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from http.cookiejar import CookieJar
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.request import Request, build_opener, HTTPCookieProcessor
from urllib.error import HTTPError
from uuid import UUID, uuid4
import base64
import hashlib
import http.client
import json
import os
import secrets
import socket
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
        messages = self.path.partition("?")[0] == "/prefix/v1/models"
        auth = "bearer" if messages == mode.startswith("gateway") else "x-api-key"
        if auth == "bearer":
            valid = self.headers.get("Authorization") == "Bearer " + key and "x-api-key" not in self.headers
        else:
            valid = self.headers.get("x-api-key") == key and "Authorization" not in self.headers
        version = self.headers.get("anthropic-version")
        calls.append((self.path, valid and version == ("2023-06-01" if messages else None)))
        more = "?" not in self.path
        model = "exact.A" if more or scenario == "duplicate" else "exact.B"
        if mode == "tool-default" and model == "exact.A":
            model = "auto"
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
        calls.append((self.path, valid and data["model"] == selected and data["stream"] is True))
        if len(calls) == 2 and mode in ("search-overlap", "search-both"):
            field = "allowed_domains" if mode == "search-overlap" else "blocked_domains"
            assert data["tools"][0][field] == ["example.org"]
        if scenario in ("json-success", "broken-stream", "oversize-stream"):
            self.send_response(200)
            stream = scenario != "json-success"
            self.send_header("Content-Type", "text/event-stream" if stream else "application/json")
            raw = b": partial response\n\n" if stream else b'{"error":"unexpected JSON"}'
            if scenario == "oversize-stream":
                raw += (b":" + b"x"*8190 + b"\n") * 2048
            self.send_header("Content-Length", str(len(raw) + int(scenario == "broken-stream")))
            self.end_headers()
            self.wfile.write(raw)
            return
        if mode == "registry-responses":
            self.send_response(400)
            self.end_headers()
            self.wfile.write(json.dumps({"error": {"message": registry.server.token + registry.profile["setup"]}}).encode())
            return
        if scenario == "locked-rejection":
            started.set()
            release.wait(5)
            self.send_response(400)
            self.end_headers()
            return
        if scenario in ("oversize-error", "stalled-error", "cancel-rejection", "disconnect-rejection"):
            self.send_response(400)
            self.end_headers()
            self.wfile.write(b"<html>unfamiliar error\n" + b"." * (9000 if scenario == "oversize-error" else 1))
            if scenario in ("cancel-rejection", "disconnect-rejection"):
                started.set()
                release.wait(5)
            if scenario == "stalled-error":
                time.sleep(5)
            return
        if scenario in ("tool-effort", "tool-default"):
            assert data["tools"]
            if scenario == "tool-default":
                assert data["model"] == "auto" and "output_config" not in data
            else:
                assert data["output_config"]["effort"] == "high"
            self.send_response(400)
            self.end_headers()
            self.wfile.write(json.dumps({"error": {"type": "invalid_request_error",
                "message": "Function tools with reasoning_effort are not supported for gpt-6-luna in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.",
                "context": "private-echo " + key}}).encode())
            return
        if scenario == "redirect":
            self.send_response(307)
            self.send_header("Location", "/other")
            self.end_headers()
            return
        if scenario in ("revoke", "runtime-revoke") or (scenario in ("retry","retry-write-failure") and len(calls) == 1):
            self.send_response(429)
            self.end_headers()
            started.set()
            return
        self.send_response(200)
        self.send_header("content-type", "Text/Event-Stream ; charset=utf-8" if mode == "responses" else "text/event-stream")
        if scenario in ("continuous", "disconnect"):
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
            if mode.startswith(("fetch-", "search-")) and data["tools"] and len(calls) == 1:
                events[1]["delta"]["stop_reason"] = "tool_use"
                name = "WebSearch" if mode.startswith("search-") else "WebFetch"
                if mode == "fetch-unrelated":
                    name = "Bash"
                events[1:1] = tool_events(name, {})
                if mode == "search-both":
                    events[1:1] = tool_events("WebFetch", {})
            if (mode == "search-invalid" and len(calls) == 2) or (mode == "fetch-invalid" and not data["tools"]):
                events[1:1] = tool_events("mcp__hive__ticket_read", {})
            if mode in ("search-client", "search-mixed", "search-partial", "search-hosted") and len(calls) == 2:
                events[1]["delta"]["stop_reason"] = "tool_use"
                events[1:1] = tool_events("web_search", {"query": "never-execute"})
                if mode == "search-mixed":
                    events[4:4] = tool_events("Bash", {})
                if mode == "search-partial":
                    del events[-2]
                if mode == "search-hosted":
                    events[1]["content_block"]["type"] = "server_tool_use"
                    events[-2]["delta"]["stop_reason"] = "end_turn"
            if mode.startswith("commit-") and (mode != "commit-partial" or len(calls) == 2):
                events[1]["delta"]["stop_reason"] = "tool_use"
                events[1:1] = tool_events("mcp__hive__ticket_message_append", reply)
                if mode in ("commit-missing", "commit-partial"):
                    del events[-2]
            elif mode == "commit-partial":
                events[1]["delta"]["stop_reason"] = "tool_use"
        else:
            events = [{"type": "response.completed", "response": {"usage": {
                "input_tokens": 4, "output_tokens": 2, "total_tokens": 6,
                "output_tokens_details": {"reasoning_tokens": 1}}}}]
        events[0]["text"] = "文"
        if mode.startswith("registry"):
            events[0]["text"] += registry.server.token + registry.profile["setup"]
        if scenario == "late-error":
            events = [{"type":"content_block_delta", "text":"prior-output" * 900},
                      {"type":"error", "error":{"message":"final stream failure"}}]
        if scenario == "bad":
            events = [{"type": "message_stop", "text":"missing receipt"}]
        raw = b"".join(b"data: " + json.dumps(e, ensure_ascii=False).encode() + b"\n\n" for e in events)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        split = raw.find("文".encode()) + 1
        if ((mode in ("fetch-overlap", "search-overlap") and len(calls) == 1) or
                (mode.startswith("commit-") and mode != "commit-before" and b"content_block_stop" in raw)):
            split = raw.index(b"\n\n", raw.index(b"content_block_stop")) + 2
            self.wfile.write(raw[:split])
            started.set()
            assert release.wait(8)
            self.wfile.write(raw[split:])
            return
        if scenario == "disconnect-terminal":
            started.set()
            release.wait(5)
        self.wfile.write(raw[:split])
        time.sleep(.05)
        self.wfile.write(raw[split:])


def tool_events(name, arguments):
    return [
        {"type": "content_block_start", "index": 0, "content_block": {
            "type": "tool_use", "id": "toolu_" + uid(), "name": name, "input": {}}},
        {"type": "content_block_delta", "index": 0, "delta": {
            "type": "input_json_delta", "partial_json": json.dumps(arguments)}},
        {"type": "content_block_stop", "index": 0},
    ]


def call(path, body=None, status=200, runner=None, *, operation=None, parent=None, hidden=()):
    client = browser if runner is None else build_opener()
    h = {"Origin": base} if runner is None else {**headers, **runner}
    h["Content-Type"] = "application/json"
    if isinstance(body, dict) and "operationId" in body:
        h["X-Operation-Id"] = body["operationId"]
    if operation is not None:
        h["X-Operation-Id"] = operation
    if parent is not None:
        h["X-Parent-Operation-Id"] = parent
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
        expected = status if isinstance(status, range) else (status,)
        assert response.status in expected, (path, status, response.status)
        content = response.read()
        assert all(value.encode() not in content for value in (key,) + hidden)
        return json.loads(content) if content and response.headers.get_content_type() == "application/json" else content


def cli(cmd, *args, store=None, stdin=None, fail=False):
    result = subprocess.run([binary, cmd, "--config", config, "--data-dir", store or data, *args],
                            input=stdin, text=True, capture_output=True, timeout=20)
    assert key not in result.stderr and password not in result.stderr
    assert (result.returncode != 0) == fail, (cmd, result.returncode)
    return json.loads(result.stdout) if result.stdout and not fail else None


@contextmanager
def serve(portable=True, quiet=False):
    global base, browser
    jar = CookieJar()
    browser = build_opener(HTTPCookieProcessor(jar))
    log = root / uid()
    port = 0
    if quiet:
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
    args = [binary, "serve", "--data-dir", data, "--listen", f"127.0.0.1:{port}",
            "--public-origin", headers["Origin"]]
    if portable:
        args.extend(["--config", config])
    with log.open("wb") as output:
        child = subprocess.Popen(args, env={**os.environ, "SSL_CERT_FILE": str(cert), "HIVE_BUILD_REVISION": "test"},
                                 stderr=output)
    try:
        for _ in range(300):
            assert child.poll() is None, "startup failed"
            if quiet:
                try:
                    with socket.create_connection(("127.0.0.1", port), timeout=.1):
                        base = f"http://127.0.0.1:{port}"
                        break
                except OSError:
                    time.sleep(.05)
                    continue
            ready = next((e for e in map(json.loads, log.read_text().split("\n")[:-1]) if e["event"] == "listening"), None)
            if ready:
                base = "http://" + ready["address"]
                break
            time.sleep(.05)
        else:
            raise AssertionError("no listener")
        yield log
    finally:
        child.terminate()
        child.wait(timeout=12)
        assert key not in log.read_text() and password not in log.read_text()


def enroll(name):
    op = {"operationId": uid(), "action": "enroll", "name": name}
    r = call("/api/runners", op)
    assert "token" not in call("/api/runners", op)
    return r, {"X-Hive-Runner": r["token"], "X-Hive-Instance": uid(), "X-Hive-Epoch": "0"}


@contextmanager
def listing_source(tls, credential, protocol, header, body_marker):
    class Listing(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass

        def reply(self):
            auth = self.headers.get("Authorization")
            api_key = self.headers.get("x-api-key")
            version = self.headers.get("anthropic-version")
            valid = (auth == "Bearer " + server.credential and api_key is None
                     if server.header == "bearer" else api_key == server.credential and auth is None)
            observed_auth = ("bearer" if auth and auth.startswith("Bearer ") and api_key is None else
                             "x-api-key" if api_key is not None and auth is None else "other")
            server.requests.append((self.command, self.path, observed_auth, valid,
                                    version == ("2023-06-01" if protocol == "messages" else None)))
            run = uid()
            mode, status = server.mode, server.status
            if mode == "wait":
                server.arrived.set()
                if not server.resume.wait(9):
                    return
            server.models = [f"Vendor/{run}:Z", f"vendor/{run}:a"] + server.fixed
            if mode == "empty":
                server.models = []
            elif mode == "large":
                server.models = [f"Vendor/{i:04d}-".ljust(200, 'X') for i in range(4096)]
            elif mode == "too-many":
                server.models = [f"vendor/{i}" for i in range(4097)]
            elif mode == "echo":
                server.models.append(f"reflected/{server.credential}")
            listing = [{"id": m} for m in server.models]
            if server.listing is not None:
                listing = server.listing
                server.models = [row["id"] for row in listing]
            elif listing:
                listing[0]["capabilities"] = {"effort": {"high": {"supported": True}}}
            page = {"data": listing, "has_more": False}
            raw = json.dumps(page).encode()
            if status != 200:
                raw = json.dumps({"message": body_marker, "reflection": server.credential}).encode()
            elif mode == "oversized":
                raw = b" " * (1024 * 1024 + 1)
            elif mode == "bad-second-page":
                raw = (b"<html>invalid listing" if "?" in self.path else
                       json.dumps({"data": [{"id": server.cursor}], "has_more": True, "last_id": server.cursor}).encode())
            self.send_response(status)
            if mode == "redirect":
                self.send_header("Location", server.redirect)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            try:
                self.wfile.write(raw)
            except (BrokenPipeError, ConnectionResetError):
                if mode != "wait":
                    raise

        do_GET = do_POST = reply

    with ThreadingHTTPServer(("127.0.0.1", 0), Listing) as server:
        if tls:
            server.socket = tls.wrap_socket(server.socket, server_side=True)
        server.requests, server.models, server.status = [], [], 200
        server.credential, server.header = credential, header
        server.mode, server.fixed, server.cursor = "normal", [], "cursor." + uid()
        server.listing = None
        server.arrived, server.resume = threading.Event(), threading.Event()
        server.url = f"{'https' if tls else 'http'}://127.0.0.1:{server.server_port}"
        thread = threading.Thread(target=server.serve_forever, args=(0.05,), daemon=True)
        thread.start()
        try:
            yield server
        finally:
            server.shutdown()
            thread.join()


def check_preview(result, models, revision, new=False):
    keys = {"models", "revision", "previewReceipt"} | ({"draftId"} if new else set())
    assert set(result) == keys and result["models"] == models and result["revision"] == revision
    for field in keys - {"models", "revision"}:
        value = UUID(result[field])
        assert value.version == 4 and str(value) == result[field]
    if new:
        assert result["draftId"] != result["previewReceipt"]


def discovery_state():
    with sqlite3.connect(f"file:{data / 'hive.sqlite3'}?mode=ro", uri=True) as db:
        receipts = db.execute("SELECT operation_id,revision,status FROM provider_writes ORDER BY operation_id").fetchall()
        eligible = db.execute("SELECT connection_id,model FROM eligible_models ORDER BY connection_id,model").fetchall()
        pending = db.execute("SELECT operation_id FROM portable_pending").fetchall()
        disabled = db.execute("SELECT providers_disabled FROM portable_store").fetchone()
    return (config.stat().st_ino, hashlib.sha256(config.read_bytes()).digest(), call("/api/providers"),
            receipts, eligible, pending, disabled)


def restricted_effort_case(source, discover, agent_id):
    models = ["claude-opus-4-7", "vendor/explicit-refusal", "vendor/omitted", "vendor/unselected"]
    preview_rows = [[models[0], ["high"], "explicit", "provider", ["none", "high"]],
                    [models[1], [], "refused", "provider", []],
                    [models[2], [], "omitted", "unknown-model", []],
                    [models[3], ["low"], "explicit", "provider", ["low"]]]
    saved_rows = preview_rows[:3]
    refresh_rows = [[model, levels, "omitted", provenance, []]
                    for model, levels, _, provenance, _ in saved_rows]
    refresh_rows.append([models[3], [], "omitted", "unknown-model", []])
    source.listing = [
        {"id": models[0], "capabilities": {"effort": {"none": {"supported": True}, "high": {"supported": True}}}},
        {"id": models[1], "capabilities": {"effort": {"supported": False}}},
        {"id": models[2]},
        {"id": models[3], "capabilities": {"effort": {"low": {"supported": True}}}},
    ]
    source.credential = secret()
    name = "private-provider-label-" + uid()
    prefix = "/private-effort-path-" + uid()
    draft = {"baseUrl": source.url + prefix, "protocol": "messages",
             "auth": "x-api-key", "apiKey": source.credential}
    hidden = [name, prefix[1:], draft["baseUrl"], source.credential]
    for label in ("", name):  # Both preview/destination and published-file verifier forms.
        verifier = hashlib.sha256(json.dumps(
            [label, draft["protocol"], draft["baseUrl"], draft["apiKey"], draft["auth"]],
            separators=(",", ":")).encode()).digest()
        hidden.extend((verifier.hex(), verifier.hex().upper(), base64.b64encode(verifier).decode(),
                       base64.urlsafe_b64encode(verifier).decode().rstrip("="), str(list(verifier)),
                       json.dumps(list(verifier), separators=(",", ":"))))

    ops = {phase: uid() for phase in ("preview", "save", "refresh", "stale", "reject", "correct")}
    before = discovery_state()
    revision = before[2]["revision"]
    calls_before = len(source.requests)
    listing_call = ("GET", prefix + "/v1/models", "x-api-key", True, True)
    preview = discover({"expectedRevision": revision, "draft": draft}, op=ops["preview"])
    check_preview(preview, models, revision, new=True)
    assert discovery_state() == before and source.requests[calls_before:] == [listing_call]

    save = dict(draft, name=name, allowedModels=models[:3], operationId=ops["save"],
                expectedRevision=revision, previewReceipt=preview["previewReceipt"], draftId=preview["draftId"])
    receipt = call("/api/providers/file", save, parent=ops["preview"])
    assert receipt == {"operationId": ops["save"], "revision": revision + 1}
    catalog = call("/api/providers")
    connection = next(c for c in catalog["connections"] if c["name"] == name)
    connection_id, destination_revision = connection["id"], connection["destinationRevision"]

    def check_catalog(state, rows):
        config_row = next(c for c in state["configured"] if c["id"] == connection_id)
        assert config_row["allowedModels"] == models[:3]
        present = {c["model"]: (c["levels"], c["source"], c["verified"], c["destinationRevision"])
                   for c in state["capabilities"] if c["connectionId"] == connection_id}
        assert present == {model: (levels, provenance, provenance == "provider", destination_revision)
                           for model, levels, _, provenance, _ in rows}

    check_catalog(catalog, saved_rows)
    assert source.requests[calls_before:] == [listing_call]
    source.listing = [{"id": model} for model in models]
    refreshed = discover({"id": connection_id, "expectedRevision": receipt["revision"]},
                         op=ops["refresh"], parent=ops["save"])
    assert refreshed == {"models": models, "revision": revision + 2}
    after_refresh = discovery_state()
    check_catalog(after_refresh[2], refresh_rows)
    assert source.requests[calls_before:] == [listing_call, listing_call]

    binding = {"kind": "direct", "agentId": agent_id, "connectionId": connection_id, "model": models[0],
               "effort": "none", "maxTurns": 2, "seconds": 60}
    stale = dict(binding, operationId=ops["stale"], expectedRevision=receipt["revision"])
    assert call("/api/providers", stale, 409, parent=ops["refresh"])["code"] == "stale-revision"
    denied = dict(binding, operationId=ops["reject"], expectedRevision=refreshed["revision"])
    assert call("/api/providers", denied, 422, parent=ops["refresh"])["code"] == "unsupported-effort"
    assert discovery_state() == after_refresh
    fix = dict(denied, operationId=ops["correct"], effort="max")
    assert call("/api/providers", fix, parent=ops["reject"]) == {
        "operationId": ops["correct"], "revision": revision + 3}
    actual = next(b for b in call("/api/providers")["bindings"] if b["agentId"] == agent_id)
    assert actual["enabled"] and actual["connectionId"] == connection_id
    assert actual["model"] == models[0] and actual["effort"] == "max"
    assert not call("/api/runtime")["attempts"]
    assert not any(row["approved"] for row in call("/api/tool-policy")["authorizations"])
    assert source.requests[calls_before:] == [listing_call, listing_call]
    return (ops, revision, connection_id, destination_revision, agent_id, after_refresh[2]["companyId"],
            source.server_port, preview_rows, saved_rows, refresh_rows, tuple(hidden))


def check_effort_capture(events, summary, case):
    (ops, revision, connection, destination, agent, company, port,
     preview_rows, saved_rows, refresh_rows, _) = case
    traces = {phase: [e for e in events if e.get("operationId") == op] for phase, op in ops.items()}

    def one(phase, event, **fields):
        rows = [e for e in traces[phase] if e["event"] == event
                and all(e.get(k) == v for k, v in fields.items())]
        assert len(rows) == 1, (phase, event, fields, len(rows))
        return rows[0]

    def fields(row, **expected):
        assert {k: row[k] for k in expected} == expected

    # Match producer events to one actual browser request per operation and link the requests
    # across the workflow. The parent IDs group the case, not grant authority.
    transport = {"preview": (None, "completed", 200, False),
                 "save": ("preview", "completed", 200, True),
                 "refresh": ("save", "completed", 200, True),
                 "stale": ("refresh", "stale-revision", 409, False),
                 "reject": ("refresh", "unsupported-effort", 422, False),
                 "correct": ("reject", "completed", 200, True)}
    starts, terminals = {}, {}
    for phase, (parent, terminal, status, committed) in transport.items():
        begin = one(phase, "request", outcome="started")
        end = one(phase, terminal, status=status, transport="http")
        fields(end, level="INFO" if status == 200 else "WARN", committed=committed,
               parentOperationId=ops[parent] if parent is not None else "")
        for event in traces[phase]:
            fields(event, instanceId=end["instanceId"], requestId=end["requestId"])
            assert begin["sequence"] <= event["sequence"] <= end["sequence"]
        assert begin["sequence"] < end["sequence"]
        if parent is not None:
            assert terminals[parent]["sequence"] < begin["sequence"]
        starts[phase], terminals[phase] = begin, end
    instance, = {e["instanceId"] for e in terminals.values()}
    assert len({e["requestId"] for e in starts.values()}) == len(transport)
    capture = summary["instances"][instance]
    first, last = starts["preview"]["sequence"], terminals["correct"]["sequence"]
    assert summary["earliestRetainedUtc"] and not capture["truncated"]
    assert capture["firstSequence"] <= first < last
    assert all(after <= first or before >= last for before, after in capture["gaps"])
    owner = terminals["save"]["ownerId"]
    assert owner and terminals["refresh"]["ownerId"] == terminals["correct"]["ownerId"] == owner

    def model_capture(phase, event, terminal, expected_rows, expected_connection):
        parts = sorted((e for e in traces[phase] if e["event"] == event and "modelData" in e),
                       key=lambda e: e["modelPart"])
        fields(terminal, modelCount=len(expected_rows), modelParts=len(parts),
               omittedModelCount=0, stage="result", level="INFO")
        for index, part in enumerate(parts, 1):
            fields(part, modelPart=index, modelParts=len(parts), stage="result", outcome="models", level="INFO")
            assert part["sequence"] < terminal["sequence"]
        assert all(e.get("connectionId") == expected_connection for e in [*parts, terminal])
        actual = [row for part in parts for row in json.loads(part["modelData"])]
        assert actual == expected_rows
        return actual

    for phase, key_source, start_revision in (("preview", "entered", revision), ("refresh", "stored", revision + 1)):
        event = "provider.discovery"
        dispatched = one(phase, event, outcome="dispatched")
        fields(dispatched, level="INFO", stage="dispatch", mode=phase, method="GET", protocol="Messages",
               page=1, cursorPosition=0, providerScheme="https", providerHost="127.0.0.1", providerPort=port,
               routeSuffix="/v1/models", prefixSegments=1, omittedSegments=1, omissionReason="sensitive-prefix",
               authType="x-api-key", keySource=key_source, pageTimeoutMs=5000, overallTimeoutMs=20000,
               limitBytes=1024 * 1024, pageLimit=16)
        received = one(phase, event, outcome="received")
        fields(received, level="INFO", stage="headers", method="GET", page=1, status=200,
               mode=phase, dispatched=True, committed=False)
        assert type(received["durationMs"]) is int and received["durationMs"] >= 0
        commit = phase == "refresh"
        terminal = one(phase, event, outcome="committed" if commit else "preview")
        fields(terminal, ownerId=owner, companyId=company, mode=phase, expectedRevision=start_revision,
               observedRevision=start_revision, resultingRevision=start_revision + int(commit),
               dispatched=True, committed=commit)
        assert dispatched["sequence"] < received["sequence"] < terminal["sequence"]
        rows = model_capture(phase, event, terminal, refresh_rows if commit else preview_rows,
                             connection if commit else None)
        if commit:
            retained_refresh = rows

    saved = one("save", "config.save", outcome="committed")
    fields(saved, resultingRevision=revision + 1, omittedModelCount=0, committed=True)
    assert {"allowedModels", "baseUrl", "protocol"} <= set(saved["changedFields"].split(","))
    model_capture("save", "config.save", saved, saved_rows, connection)
    stale = one("stale", "provider.settings", stage="revision", reason="stale-revision", outcome="rejected")
    fields(stale, level="WARN", ownerId=owner, companyId=company, expectedRevision=revision + 1,
           observedRevision=revision + 2, committed=False)
    assert not {"agentId", "connectionId", "model", "effort"} & stale.keys()
    denied = one("reject", "provider.settings", stage="binding", reason="unsupported-effort", outcome="rejected")
    fixed = one("correct", "provider.settings", stage="binding", outcome="committed")
    for row in (denied, fixed):
        fields(row, ownerId=owner, companyId=company, agentId=agent, connectionId=connection,
               destinationRevision=destination, model=refresh_rows[0][0], omittedModelCount=0,
               expectedRevision=revision + 2, observedRevision=revision + 2)
    fields(denied, level="WARN", effort="none", committed=False)
    fields(fixed, level="INFO", effort="max", resultingRevision=revision + 3, committed=True)
    # The high-only report survives refresh. Claude can use max but not OpenAI's none.
    model, = [row for row in retained_refresh if row[0] == denied["model"]]
    assert model[2:] == ["omitted", "provider", []]
    assert model[1] == ["high"] and fixed["effort"] not in model[1]


def discovery_capture(log, level, hidden, requests, failed, saves, rejected_rotation, rotation_secret,
                      auth_rejections, effort_case):
    capture = root / ("capture-" + level)
    collector = Path(__file__).resolve().parents[2] / "scripts" / "collect-logs.py"
    raw = log.read_bytes()
    assert all(value.encode() not in raw for value in hidden if not value.startswith("private-error-body-"))
    assert any(value.encode() in raw for value in hidden if value.startswith("private-error-body-"))
    subprocess.run([sys.executable, collector, capture], input=raw, capture_output=True, check=True, timeout=10)
    assert capture.stat().st_mode & 0o777 == 0o700
    assert all(file.stat().st_mode & 0o777 == 0o600 for file in capture.glob("service.jsonl*"))
    if level == "info":
        public = root / "public-diagnostic-directory"
        public.mkdir()
        public.chmod(0o755)
        private = root / "private-diagnostics-with-public-file"
        private.mkdir(mode=0o700)
        public_file = private / "service.jsonl"
        public_file.write_bytes(b"existing fixture")
        public_file.chmod(0o644)
        first_event = raw.splitlines()[0] + b"\n"
        for target in (public, private):
            refused = subprocess.run([sys.executable, collector, target], input=first_event,
                                     capture_output=True, timeout=10)
            assert refused.returncode != 0
        assert not list(public.iterdir())
        assert list(private.iterdir()) == [public_file] and public_file.read_bytes() == b"existing fixture"
    result = subprocess.run([sys.executable, collector, "--read", capture], capture_output=True, check=True, timeout=10)
    assert all(value.encode() not in result.stdout for value in hidden)
    all_events = [json.loads(line) for line in result.stdout.splitlines()]
    events = [e for e in all_events if e["event"] == "provider.discovery"]
    summary = json.loads(result.stderr)
    assert "incompleteModelCaptures" not in summary
    if effort_case is not None:
        assert any(e.get("responseBody") == "<html>invalid listing" and e["level"] == "ERROR"
                   for e in map(json.loads, raw.splitlines()))
        assert b"invalid listing" not in result.stdout
        assert level == "info"
        assert (capture / "service.jsonl.1").exists()  # The existing large listing rotates the strict collector.
        check_effort_capture(all_events, summary, effort_case)
    denial = [e for e in events if e.get("operationId") == failed and e.get("status") == 405]
    assert any(e.get("reason") == "provider-method-not-allowed" and e.get("stage") == "headers"
               and type(e.get("durationMs")) is int and not e["committed"] for e in denial)
    for op, (stage, dispatched) in auth_rejections.items():
        trace = [e for e in events if e.get("operationId") == op]
        rejected = [e for e in trace if e["outcome"] == "rejected"]
        assert len(rejected) == 1
        rejection = rejected[0]
        assert rejection["level"] == "WARN" and rejection["reason"] == "unauthenticated"
        assert rejection["stage"] == stage and rejection["dispatched"] is dispatched and rejection["committed"] is False
        if not dispatched:
            assert rejection["omissionReason"] == "revisions-not-read"
            assert not {"ownerId", "expectedRevision", "observedRevision"} & rejection.keys()
        if level != "warn":
            assert sum(e["outcome"] == "dispatched" for e in trace) == int(dispatched)
    if level == "warn":
        assert events and all(e["level"] in ("WARN", "ERROR") for e in events)
        assert not any("modelData" in e or e["outcome"] in ("preview", "committed") for e in events)
        return
    for op, (models, b_port) in requests.items():
        trace = [e for e in events if e.get("operationId") == op]
        terminal = [e for e in trace if e["outcome"] == "preview"]
        target = [e for e in trace if e["outcome"] == "dispatched"]
        parts = sorted((e for e in trace if "modelData" in e), key=lambda e: e["modelPart"])
        assert len(target) == len(terminal) == 1
        assert {k: target[0][k] for k in ("pageTimeoutMs", "overallTimeoutMs", "limitBytes", "pageLimit")} == {
            "pageTimeoutMs": 5000, "overallTimeoutMs": 20000, "limitBytes": 1024 * 1024, "pageLimit": 16}
        assert {k: target[0][k] for k in ("method", "providerScheme", "providerHost", "providerPort",
                 "prefixSegments", "routeSuffix", "authType", "keySource")} == {
                     "method": "GET", "providerScheme": "http", "providerHost": "127.0.0.1", "providerPort": b_port,
                     "prefixSegments": 2, "routeSuffix": "/models", "authType": "bearer", "keySource": "entered"}
        assert terminal[0]["modelCount"] == len(models) and terminal[0]["modelParts"] == len(parts)
        recovered = [model for part in parts for model in json.loads(part["modelData"])]
        assert recovered == [[model, ["high"], "explicit", "provider", ["high"]] if i == 0
                             else [model, [], "omitted", "unknown-model", []] for i, model in enumerate(models)]
    if level == "trace":
        assert any(e["level"] == "DEBUG" and e["outcome"] == "validated" for e in events)
        assert any(e["level"] == "TRACE" and e["stage"] == "body" and type(e.get("durationMs")) is int for e in events)
    for op, (connection, models, field) in saves.items():
        save_events = [e for e in all_events if e["event"] == "config.save" and e["operationId"] == op]
        terminal = [e for e in save_events if e["outcome"] == "committed"]
        parts = sorted((e for e in save_events if "modelData" in e), key=lambda e: e["modelPart"])
        assert len(terminal) == 1 and all(e["connectionId"] == connection for e in terminal + parts)
        assert terminal[0]["modelCount"] == len(models) and terminal[0]["modelParts"] == len(parts)
        assert field in terminal[0]["changedFields"].split(",")
        recovered = [model for part in parts for model in json.loads(part["modelData"])]
        # The rename retains the observed ID; the manual-only ID was never in a listing.
        assert recovered == [[model, [], "omitted",
                              "unknown-model" if field == "name" and model == "only.a" else "needs-refresh", []]
                             for model in models]
    if rejected_rotation:
        record = [e for e in all_events if e.get("operationId") == rejected_rotation]
        assert record and rotation_secret not in json.dumps(record)
        assert any(e.get("reason") == "model-credential-echo" and not e.get("committed", False) for e in record)
        assert not any(e.get("committed") or "modelData" in e or e.get("outcome") == "pending" for e in record)
    if len(requests) > 2:
        # Re-read a deliberately incomplete capture to exercise the operator's omission signal.
        largest = max(requests, key=lambda op: len(requests[op][0]))
        assert len([e for e in events if e.get("operationId") == largest and "modelPart" in e]) > 1
        truncated = root / "partial-capture"
        partial = b"\n".join(line for line in result.stdout.splitlines()
            if not ((e := json.loads(line)).get("operationId") == largest and e.get("modelPart") == 1)) + b"\n"
        subprocess.run([sys.executable, collector, truncated], input=partial, capture_output=True, check=True, timeout=10)
        result = subprocess.run([sys.executable, collector, "--read", truncated], capture_output=True, check=True, timeout=10)
        partial_summary = json.loads(result.stderr)
        assert any(e["operationId"] == largest and e["expectedParts"] == e["retainedParts"] + 1 and e["terminalRetained"]
                   for e in partial_summary["incompleteModelCaptures"])
        missing, = [e for e in events if e.get("operationId") == largest and e.get("modelPart") == 1]
        assert any(before < missing["sequence"] < after
                   for before, after in partial_summary["instances"][missing["instanceId"]]["gaps"])
    if effort_case is not None:
        print("Retained provider logs show that stale settings and a cross-provider effort were rejected, "
              "and an unlisted Claude effort was saved without inference.", flush=True)


def discovery_acceptance(tls, case, level="info"):
    global data, config
    data = root / ("discovery-" + level)
    config = root / ("discovery-" + level + ".yaml")
    config.write_text(f'portal:\n  secret: "{password}"\nlogging:\n  level: {level}\n')
    fresh_key = secret()
    body_marker = "private-error-body-" + uid()
    secret_prefix = "private-prefix-" + uid()
    requests, saves = {}, {}
    rejected_rotation = effort_case = None
    rotation_secret = "rotated-" + uid()
    path = "/api/providers/discover"
    failed = uid()
    signed_out = uid()
    auth_rejections = {signed_out: ("authorization", False)}
    with (listing_source(tls, key, "messages", "x-api-key", body_marker) as a,
          listing_source(None, fresh_key, "responses", "bearer", body_marker) as b, serve(quiet=level == "warn") as log):
        hidden = (fresh_key, body_marker, a.cursor, b.cursor, secret_prefix)

        handles = set()

        def discover(body, status=200, op=None, *, parent=None):
            result = call(path, body, status, operation=op, parent=parent, hidden=hidden)
            if "previewReceipt" in result:
                handles.add(result["previewReceipt"])
                if "draftId" in result:
                    handles.add(result["draftId"])
            return result

        denied = discover({"expectedRevision": 0, "draft": {"baseUrl": b.url + "/gateway/v1/", "protocol": "responses",
                                                           "auth": "bearer", "apiKey": fresh_key}}, 401, signed_out)
        assert denied["code"] == "unauthenticated" and not a.requests and not b.requests
        call("/api/sign-in", {"password": password})
        company = call("/api/company", {"operationId": uid(), "companyName": "Fixture", "rootManagerName": "Rowan"})
        revision = call("/api/providers")["revision"]
        a.fixed = ["only.a"]
        missing_id = f"prior/{rotation_secret}:missing"
        edit = {"name": "A", "protocol": "messages", "baseUrl": a.url + "/saved",
                "allowedModels": ["only.a", missing_id]}
        added = uid()
        call("/api/providers/file", dict(edit, operationId=added, expectedRevision=revision, apiKey=key))
        catalog = call("/api/providers")
        provider = catalog["configured"][0]["id"]
        saves[added] = (provider, edit["allowedModels"], "baseUrl")
        prior = catalog["revision"]
        refreshed = discover({"id": provider, "expectedRevision": prior})
        assert a.requests == [("GET", "/saved/v1/models", "x-api-key", True, True)] and not b.requests
        assert refreshed == {"models": a.models, "revision": prior + 1}
        catalog = call("/api/providers")
        assert catalog["configured"][0]["models"] == a.models and catalog["revision"] == refreshed["revision"]
        assert missing_id not in a.models and missing_id in catalog["configured"][0]["allowedModels"]
        call("/api/providers", {"kind": "direct", "agentId": company["organization"]["rootAgentId"],
             "connectionId": provider, "model": "only.a", "enabled": True, "seconds": 60, "maxTurns": 2,
             "operationId": uid(), "expectedRevision": catalog["revision"]})
        catalog = call("/api/providers")
        assert catalog["bindings"][0]["enabled"] and catalog["capabilities"]
        unchanged = discovery_state()
        saved = {"id": provider, "expectedRevision": catalog["revision"]}
        prefix = f"/{secret_prefix}/v1"
        draft = {"id": provider, "protocol": "responses", "auth": "bearer", "baseUrl": b.url + prefix + "/"}
        body = {"expectedRevision": catalog["revision"], "draft": dict(draft, apiKey=fresh_key)}

        if case != "--discovery-405":
            previous = a.models
            for count in (1, 2):
                op = uid()
                result = discover(body, op=op)
                requests[op] = (result["models"], b.server_port)
                assert b.requests == [("GET", prefix + "/models", "bearer", True, True)] * count
                check_preview(result, b.models, catalog["revision"])
                assert b.models != previous
                previous = b.models
                assert len(a.requests) == 1 and discovery_state() == unchanged
            assert discover(dict(body, draft=draft), 409)["code"] == "replacement-key-required"
            assert len(a.requests) == 1 and len(b.requests) == 2 and discovery_state() == unchanged

        if case != "--discovery-preview":
            a.status = 405
            error = discover(saved, range(400, 600), failed)
            assert a.requests == [("GET", "/saved/v1/models", "x-api-key", True, True)] * 2 and discovery_state() == unchanged
            assert error["code"] == "provider-method-not-allowed", error["code"]
            a.status = 200

        if case is None:
            b.mode = "echo"
            assert discover(body, 409)["code"] == "model-credential-echo"
            b.mode = "normal"
            assert discovery_state() == unchanged
            if level == "info":
                rejected_rotation = uid()
                rotation = dict(edit, **saved, apiKey=rotation_secret, operationId=rejected_rotation)
                assert call("/api/providers/file", rotation, 409, hidden=(rotation_secret,))["code"] == "model-credential-echo"
                assert discovery_state() == unchanged
                in_flight = uid()
                discovery_guards(discover, body, edit, saved, a, b, unchanged, requests, saves, in_flight)
                auth_rejections[in_flight] = ("reauthorization", True)
                prior_other_destination = len(b.requests)
                effort_case = restricted_effort_case(a, discover, company["organization"]["rootAgentId"])
                assert len(b.requests) == prior_other_destination
    raw_log = log.read_text()
    assert all(handle not in raw_log for handle in handles)
    if case is None:
        privacy_markers = effort_case[-1] if effort_case is not None else ()
        discovery_capture(log, level, (key, password, *hidden, *handles, *privacy_markers), requests,
                          failed, saves, rejected_rotation, rotation_secret, auth_rejections, effort_case)


def discovery_guards(discover, body, edit, saved, a, b, unchanged, requests, saves, in_flight):
    def no_dispatch(request, status, reason):
        before = len(a.requests), len(b.requests)
        assert discover(request, status)["code"] == reason
        assert (len(a.requests), len(b.requests)) == before and discovery_state() == unchanged

    no_dispatch(dict(body, id=saved["id"]), 422, "invalid-input")
    no_dispatch(dict(body, draft=dict(body["draft"], name="not a connection field")), 422, "invalid-input")
    no_dispatch(dict(body, draft=dict(body["draft"], id=None)), 422, "invalid-input")
    no_dispatch(dict(body, expectedRevision=body["expectedRevision"] - 1), 409, "stale-revision")
    no_dispatch(dict(body, draft=dict(body["draft"], baseUrl=b.url + "/gateway?query=ignored")), 422, "invalid-url")
    no_dispatch(dict(body, draft=dict(body["draft"], protocol="chat_completions")), 422, "invalid-provider")
    no_dispatch(dict(body, draft=dict(body["draft"], apiKey="x" * 8193)), 422, "invalid-provider")
    no_dispatch(dict(body, unexpected="x" * (32 * 1024)), 413, "invalid-input")
    db_path = data / "hive.sqlite3"
    pending_id = uid()
    guards = [
        ("paused", [("UPDATE hive_runtime SET paused=1", ())],
         [("UPDATE hive_runtime SET paused=0", ())]),
        ("providers-disabled", [("UPDATE portable_store SET providers_disabled=1", ())],
         [("UPDATE portable_store SET providers_disabled=0", ())]),
        ("pending-write",
         [("INSERT INTO provider_writes(operation_id,revision,intent,status) SELECT ?,revision+1,randomblob(32),'pending' FROM hive_runtime", (pending_id,)),
          ("INSERT INTO portable_pending VALUES(1,?,randomblob(32),'.tmp-discovery-guard',1)", (pending_id,))],
         [("DELETE FROM portable_pending WHERE operation_id=?", (pending_id,)),
          ("DELETE FROM provider_writes WHERE operation_id=?", (pending_id,))]),
    ]
    for reason, setup, cleanup in guards:
        with sqlite3.connect(db_path) as db:
            for command, args in setup:
                db.execute(command, args)
        try:
            guarded = discovery_state()
            calls_before = len(a.requests), len(b.requests)
            for request in (body, saved):
                assert discover(request, 409)["code"] == reason
            assert (len(a.requests), len(b.requests)) == calls_before and discovery_state() == guarded
        finally:
            with sqlite3.connect(db_path) as db:
                for command, args in cleanup:
                    db.execute(command, args)
    assert discovery_state() == unchanged
    for change in ({"baseUrl": a.url + "/different"}, {"protocol": "responses"}, {"baseUrl": b.url},
                   {"baseUrl": edit["baseUrl"].replace("https://", "http://", 1)}):
        without_key = {"id": saved["id"], "baseUrl": edit["baseUrl"], "protocol": "messages", "auth": "bearer"}
        no_dispatch(dict(body, draft=dict(without_key, **change)), 409, "replacement-key-required")

    a.header = "bearer"
    reusable = {"id": saved["id"], "baseUrl": edit["baseUrl"], "protocol": "messages", "auth": "bearer", "apiKey": ""}
    assert discover(dict(body, draft=reusable))["models"] == a.models
    assert a.requests[-1] == ("GET", "/saved/v1/models", "bearer", True, True)
    a.header = "x-api-key"
    assert discovery_state() == unchanged

    new_entry = {k: v for k, v in body["draft"].items() if k != "id"}
    new_preview = discover(dict(body, draft=new_entry))
    check_preview(new_preview, b.models, saved["expectedRevision"], new=True)
    no_dispatch(dict(body, draft={k: v for k, v in new_entry.items() if k != "apiKey"}), 409, "replacement-key-required")
    b.mode = "empty"
    check_preview(discover(body), [], saved["expectedRevision"])
    b.mode = "large"
    op = uid()
    large = discover(body, op=op)
    check_preview(large, b.models, saved["expectedRevision"])
    assert len(large["models"]) == 4096 and all(len(model) == 200 for model in large["models"])
    requests[op] = (large["models"], b.server_port)
    for mode, reason in [("too-many", "invalid-model-list"), ("oversized", "model-page-limit"),
                         ("bad-second-page", "invalid-model-page")]:
        b.mode = mode
        assert discover(body, 409)["code"] == reason and discovery_state() == unchanged
    assert b.requests[-1] == ("GET", b.requests[-2][1] + "?after=" + b.cursor, "bearer", True, True)

    b.mode = "redirect"
    b.redirect = a.url + "/redirect-target"
    before = len(a.requests)
    b.status = 307
    assert discover(body, 409)["code"] == "provider-redirect" and len(a.requests) == before
    b.mode = "normal"
    for status, reason in [(401, "provider-authentication"), (403, "provider-authentication"),
                           (404, "provider-not-found"), (429, "provider-rate-limit"), (500, "provider-rejected")]:
        b.status = status
        before = len(b.requests)
        assert discover(body, 409)["code"] == reason and len(b.requests) == before + 1
    b.status = 200
    before = len(b.requests)
    tls_only = dict(body["draft"], baseUrl=body["draft"]["baseUrl"].replace("http://", "https://", 1))
    assert discover(dict(body, draft=tls_only), 409)["code"] == "provider-transport"
    assert len(b.requests) == before
    ordinary = b.credential
    b.credential = ordinary.ljust(8192, '"')
    assert discover(dict(body, draft=dict(body["draft"], apiKey=b.credential)))["models"] == b.models
    assert b.requests[-1][2:] == ("bearer", True, True)
    b.credential = ordinary
    assert discovery_state() == unchanged

    original = config.read_bytes()
    config.write_bytes(original + b"\n# fixture changed while running\n")
    before = len(b.requests)
    assert discover(body, 409)["code"] == "config-changed" and len(b.requests) == before
    config.write_bytes(original)
    assert discovery_state() == unchanged

    @contextmanager
    def paused_request(provider, request, status=409, op=None):
        provider.mode = "wait"
        provider.arrived.clear()
        provider.resume.clear()
        with ThreadPoolExecutor(max_workers=1) as executor:
            pending = executor.submit(discover, request, status, op)
            try:
                assert provider.arrived.wait(4), "Hive made no listing request"
                yield pending
            finally:
                provider.resume.set()
                provider.mode = "normal"

    with paused_request(a, saved) as pending:
        config.write_bytes(original + b"\n# fixture changed during saved refresh\n")
        a.resume.set()
        assert pending.result(timeout=7)["code"] == "config-changed"
        config.write_bytes(original)
    assert discovery_state() == unchanged

    b.status = 405
    before_a, before_b = len(a.requests), len(b.requests)
    with paused_request(b, body, 401, in_flight) as pending:
        call("/api/sign-out", {})
        b.resume.set()
        assert pending.result(timeout=7)["code"] == "unauthenticated"
    assert len(a.requests) == before_a and len(b.requests) == before_b + 1
    call("/api/sign-in", {"password": password})
    assert discovery_state() == unchanged

    with paused_request(b, body) as pending:
        updated = call("/api/providers/file", dict(edit, **saved, operationId=uid()))
        after_save = discovery_state()
        b.resume.set()
        assert pending.result(timeout=7)["code"] == "stale-revision"
    assert discovery_state() == after_save
    body = dict(body, expectedRevision=updated["revision"])

    b.status = 200
    with paused_request(b, body) as pending:
        assert pending.result(timeout=7)["code"] == "provider-timeout"
    assert discovery_state() == after_save

    rename = uid()
    renamed = call("/api/providers/file", dict(edit, name="Renamed", id=saved["id"], operationId=rename,
                   expectedRevision=updated["revision"]))
    assert next(c for c in call("/api/providers")["connections"] if c["id"] == saved["id"])["name"] == "Renamed"
    saves[rename] = (saved["id"], edit["allowedModels"], "name")
    remove = uid()
    removed = call("/api/providers/file", {"removeId": saved["id"], "operationId": remove,
                   "expectedRevision": renamed["revision"]})
    saves[remove] = (saved["id"], [], "remove")
    before = len(b.requests)
    after_remove = discovery_state()
    assert discover(dict(body, expectedRevision=removed["revision"]), 404)["code"] == "not-found"
    assert len(b.requests) == before and discovery_state() == after_remove


def legacy_https_only(http_port):
    global data
    data = root / "legacy"
    code = subprocess.run([binary, "enroll-code", "--data-dir", data], capture_output=True,
                          check=True, timeout=15).stdout.decode().strip()
    with serve(portable=False):
        call("/api/enroll", {"code": code, "password": password})
        call("/api/sign-in", {"password": password})
        call("/api/company", {"operationId": uid(), "companyName": "Legacy", "rootManagerName": "Rowan"})
        catalog = call("/api/providers")
        assert not catalog["portable"]
        change = {"operationId": uid(), "expectedRevision": catalog["revision"], "kind": "connection", "id": uid(),
                  "name": "Legacy", "provider": "claude", "protocol": "messages", "enabled": True,
                  "baseUrl": f"http://127.0.0.1:{http_port}/prefix"}
        assert call("/api/providers", change, 422)["code"] == "invalid-url"
        assert call("/api/providers") == catalog


def runtime_permission(runner_id, agent_id, harness=None):
    policy = call("/api/tool-policy")
    change = {"kind": "revokeRuntime", "runnerId": runner_id, "agentId": agent_id,
              "operationId": uid(), "expectedRevision": policy["revision"]}
    if harness is not None:
        worker = next(r for r in call("/api/runners")["runners"] if r["id"] == runner_id)
        assert worker["available"] and worker["compatible"] and not worker["revoked"]
        assert worker["workspace"] and worker["shell"] and worker["harness"] == harness and worker["epoch"] > 0
        change.update(kind="approveRuntime", harness=harness, mode="native_networked")
    receipt = call("/api/tool-policy", change)
    updated = call("/api/tool-policy")
    assert receipt["operationId"] == change["operationId"] and receipt["revision"] == updated["revision"]
    active = [row for row in updated["authorizations"] if row["runnerId"] == runner_id and
              row["agentId"] == agent_id and row["approved"]]
    if harness is None:
        assert not active
    else:
        assert len(active) == 1 and active[0]["harness"] == harness
        assert active[0]["mode"] == "native_networked" and active[0]["version"] > 0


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
    assert models["models"] == [selected, "exact.B"]
    models_path, cursor_param = (("/prefix/v1/models", "after_id") if harness == "claude"
                                 else ("/prefix/models", "after"))
    assert calls == [(models_path, True), (models_path + "?" + cursor_param + "=" + selected, True)]
    scenario = "duplicate"
    call("/api/providers/discover", dict(page, expectedRevision=rev + 2), 409)
    assert call("/api/providers")["configured"][0]["models"] == models["models"]
    edit.update(expectedRevision=rev + 2, allowedModels=[selected])
    call("/api/providers/file", edit)
    binding = {"kind": "direct", "agentId": agent, "connectionId": provider, "model": selected,
               "enabled": True, "seconds": 60, "maxTurns": 4 if mode == "search-both" else 3 if mode in ("fetch-overlap", "fetch-sequential", "search-overlap", "search-sequential", "search-client", "search-hosted") else 2,
               "operationId": uid(),
               "expectedRevision": call("/api/providers")["revision"]}
    wrong_provider = "none" if harness == "claude" else "max"
    assert call("/api/providers", dict(binding, effort=wrong_provider), 422)["code"] == "unsupported-effort"
    call("/api/providers", dict(binding, model="exact.B"), 409)
    registration, worker = enroll("One")
    assert not call("/api/runners")["canReplaceLocal"]
    other, denied = enroll("Two")
    call("/api/runners", {"action":"revoke", "expectedEpoch":0, "id":other["id"], "operationId":uid()})
    heartbeat = {"name": "One", "capacity": 1, "occupied": 0, "quarantined": 0, "active": [],
                 "reports": [], "harness": harness, "cliVersion": "1.0.0", "protocolVersion": 2,
                 "buildRevision": os.getenv("HIVE_BUILD_REVISION", "test")}
    call("/runner/v1/poll", heartbeat, 401, denied)
    call("/runner/v1/poll", dict(heartbeat, name="Wrong"), 409, worker)
    call("/api/tickets", {"operationId": uid(), "body": "Check the fixture."})
    poll = call("/runner/v1/poll", heartbeat, runner=worker)
    assert poll["runnerId"] == registration["id"] and poll["epoch"] > 0 and poll["job"] is None
    worker["X-Hive-Epoch"] = str(poll["epoch"])
    call("/api/providers", binding)
    blocked = call("/runner/v1/poll", heartbeat, runner=worker)
    assert blocked["runnerId"] == registration["id"] and blocked["job"] is None
    assert not call("/api/runtime")["attempts"] and all("/models" in path for path, _ in calls)
    assert not any(row["approved"] for row in call("/api/tool-policy")["authorizations"])
    runtime_permission(registration["id"], agent, harness)
    if mode == "retry":
        before = call("/api/providers")
        call("/api/providers/file", dict(edit, name="Renamed", operationId=uid(),
             expectedRevision=before["revision"]))
        after = call("/api/providers")
        assert after["connections"][0]["name"] == "Renamed"
        assert after["connections"][0]["destinationRevision"] == before["connections"][0]["destinationRevision"]
        assert after["bindings"] == before["bindings"] and after["configured"] == before["configured"]
    if mode.startswith("registry"):
        def owner_tool(name, arguments):
            return worker_tool({"Authorization": "Bearer " + admin}, name, arguments, owner=True)
        registry.configure(agent, owner_tool)
        if mode == "registry":
            registry.sign_out_during_discovery(password)
    job = call("/runner/v1/poll", heartbeat, runner=worker)["job"]
    if mode == "fetch-sequential":
        prompt = json.loads(job["prompt"])
        assert prompt["maxTurns"] == job["maxTurns"] == 3
        assert "remainingTurns" in prompt["instructions"] and "ticket_submit" in prompt["instructions"]
    assert job["direct"] and job["budget"] is None and job["price"] is None
    assert any(r["assignedAgents"] and "Rowan" in r["assignedAgents"][0] for r in call("/api/runners")["runners"])
    if mode == "registry":
        access = registry.owner_tool("agent_effective_access", {
            "agentId": agent, "connectionId": registry.connection, "attemptId": job["attemptId"]})
        granted = next(t for t in access["items"] if t["tool"] == "lookup0")
        assert granted["nextRun"] and granted["liveReason"] == "not-running"
        assert all(t["live"] is False for t in access["items"])
    worker["Authorization"] = "Bearer " + job["token"]
    launch = call("/runner/v1/launch", {"attemptId":job["attemptId"], "instanceId":job["instance"]}, runner=worker)
    if mode.startswith("registry"):
        registry.check(worker, worker_tool, job, launch)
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
    if mode.startswith("inventory"):
        assert call(route, dict(body, tools=[]), 400, worker)["error"]["message"]=="unexpected-tools"
    if mode == "inventory-responses":
        for child in [{"type": "mcp"}, {"type": "function", "name": "mcp__other__read"},
                      {"type": "namespace", "name": "nested", "tools": []}]:
            extra = {"type": "namespace", "name": "other", "tools": [child]}
            assert call(route, dict(body, tools=tools + [extra]), 400, worker)["error"]["message"] == "unexpected-tools"
    call(route, dict(body, stream=False), 400, worker)
    if harness == "claude":
        call(route, body, 400, dict(worker, **{"anthropic-beta": "invalid!"}))
    call(route, dict(body, reasoning={"effort": 1}), 400, worker)
    assert not calls
    return worker, registration, agent, body, route


def worker_tool(worker, name, arguments, *, discard=False, owner=False):
    # Use the worker's actual MCP transport while the inference response is in flight.
    auth = {**({} if owner else headers), **worker, "Accept": "application/json, text/event-stream",
            "Content-Type": "application/json"}

    def rpc(method, params, number=None):
        payload = {"jsonrpc": "2.0", "method": method, "params": params}
        if number is not None:
            payload["id"] = number
        req = Request(base + ("/mcp" if owner else "/runner/mcp"), headers=auth, data=json.dumps(payload).encode())
        with build_opener().open(req, timeout=4) as response:
            if number is None:
                assert response.status == 202
                return
            if session := response.headers.get("mcp-session-id"):
                auth["mcp-session-id"] = session
            if discard and method == "tools/call":
                return {"structuredContent": None}
            if response.headers.get_content_type() == "text/event-stream":
                for line in response:
                    if line.startswith(b"data:") and line[5:].strip():
                        message = json.loads(line[5:])
                        if message.get("id") == number:
                            return message["result"]
                raise AssertionError("No MCP response")
            return json.load(response)["result"]

    init = rpc("initialize", {"protocolVersion": "2025-11-25", "capabilities": {},
                             "clientInfo": {"name": "usage-fixture", "version": "1"}}, 1)
    auth["mcp-protocol-version"] = init["protocolVersion"]
    rpc("notifications/initialized", {})
    return rpc("tools/call", {"name": name, "arguments": arguments}, 2)["structuredContent"]


def check_web(body, route, runner):
    tools = body["tools"] + [{"name": "WebFetch"}, {"name": "WebSearch"}]
    tools.extend({"name": f"Native{i}"} for i in range(27 - len(tools)))
    main = dict(body, tools=tools)
    search = {"name": "web_search", "type": "web_search_20250305", "max_uses": 8}
    if mode == "search-overlap":
        search["allowed_domains"] = ["example.org"]
    if mode == "search-both":
        search["blocked_domains"] = ["example.org"]
    fetching = dict(body, tools=[])
    searching = dict(body, tools=[search], tool_choice={"type": "auto"})
    summary = searching if mode.startswith("search-") else fetching
    if mode == "search-sequential":
        assert call(route, summary, 400, runner)["error"]["message"] == "unexpected-tools"
        assert not calls
    if mode in ("fetch-overlap", "search-overlap"):
        release.clear()
        with ThreadPoolExecutor() as executor:
            first = executor.submit(call, route, main, 200, runner)
            assert started.wait(4)
            follow = executor.submit(call, route, summary, 200, runner)
            try:
                time.sleep(.25)
                assert len(calls) == 1 and not follow.done(), "summary must wait for initial usage"
            finally:
                release.set()
            assert (b"WebSearch" if mode.startswith("search-") else b"WebFetch") in first.result()
            assert b"end_turn" in follow.result()
    else:
        call(route, main, runner=runner)
        if mode == "fetch-unrelated":
            assert call(route, summary, 400, runner)["error"]["message"] == "unexpected-tools"
            assert len(calls) == 1
            return
        if mode == "search-sequential":
            for inventory in [[], [dict(search, max_uses=9)], [dict(search, type="function")],
                              [dict(search, name="other")], [dict(search, extra=True)], [search, search],
                              [dict(search, allowed_domains="example.org")], [dict(search, blocked_domains=[1])],
                              [dict(search, allowed_domains=None)], [dict(search, blocked_domains=None)],
                              [dict(search, allowed_domains=["one.example"], blocked_domains=None)],
                              [dict(search, allowed_domains=["one.example"], blocked_domains=["two.example"])],
                              [search, {"name": "Bash"}], tools + [search]]:
                assert call(route, dict(body, tools=inventory), 400, runner)["error"]["message"] == "unexpected-tools"
            assert len(calls) == 1
        if mode == "fetch-sequential":
            read = worker_tool(runner, "ticket_read", {"ticketKey": "NS-1"})
            assert read["remainingTurns"] == 2
            progress = {"operationId": uid(), "ticketKey": "NS-1",
                        "expectedAttemptId": read["ticket"]["state"]["executionAttemptId"],
                        "completed": "Gathered evidence", "next": "Write file"}
            saved = worker_tool(runner, "ticket_progress", progress)
            assert saved["remainingTurns"] == 2 and not saved["attemptFinished"]
            assert call(route, searching, 400, runner)["error"]["message"] == "unexpected-tools"
        if mode in ("fetch-invalid", "search-invalid", "search-mixed", "search-partial"):
            try:
                call(route, summary, runner=runner)
                raise AssertionError("client tool call accepted in auxiliary request")
            except http.client.IncompleteRead:
                pass
            assert call("/api/runtime")["attempts"][0]["usageIncomplete"]
            return
        result = call(route, summary, runner=runner)
        if mode == "fetch-sequential":
            replay = worker_tool(runner, "ticket_progress", progress)
            assert replay["remainingTurns"] == 1 and replay["progress"] == saved["progress"]
            assert worker_tool(runner, "ticket_read", {"ticketKey": "NS-1"})["remainingTurns"] == 1
        if mode == "search-client":
            assert b"web_search_tool_result_error" in result and b"unavailable" in result
            assert b"never-execute" not in result and b'"tool_use"' not in result
            assert b"end_turn" in result and b"message_stop" in result
        if mode == "search-hosted":
            assert b"server_tool_use" in result and b"unavailable" not in result
        if mode == "search-both":
            call(route, fetching, runner=runner)
        if mode in ("fetch-limit", "search-limit"):
            assert call(route, main, 400, runner)["error"]["message"] == "turn-limit"
            assert len(calls) == 2
            attempt, = call("/api/runtime")["attempts"]
            assert not attempt["usageIncomplete"]
            assert (attempt["inputTokens"], attempt["outputTokens"]) == (8, 4)
            failure = attempt["providerExchanges"][-1]
            assert failure["status"] is None and failure["reason"] == "turn-limit"
            assert any(e.get("operationId") == failure["requestId"] and e.get("stage") == "turns"
                       and e.get("dispatched") is False for e in map(json.loads, log.read_text().splitlines()))
            return
    assert call(route, summary, 400, runner)["error"]["message"] == "unexpected-tools"
    assert b"end_turn" in call(route, main, runner=runner)
    assert call(route, main, 400, runner)["error"]["message"] == "unexpected-retry"
    attempt, = call("/api/runtime")["attempts"]
    count = 4 if mode == "search-both" else 3
    assert len(calls) == count and (attempt["inputTokens"], attempt["outputTokens"]) == (4 * count, 2 * count)
    assert not attempt["usageIncomplete"]


def check_commit(body, route, runner, agent, registration):
    missing = mode in ("commit-missing", "commit-partial", "commit-revoke", "commit-cancel")
    if mode == "commit-partial":
        call(route, body, runner=runner)
    release.clear()
    with ThreadPoolExecutor() as executor:
        stream = executor.submit(call, route, body, 200, runner)
        if mode == "commit-before":
            assert b"message_stop" in stream.result(timeout=4)
        else:
            assert started.wait(4)
        try:
            assert worker_tool(runner, "ticket_message_append", reply)["attemptFinished"]
            call(route, body, 401, runner)
            call("/runner/mcp", {}, 401, runner)
            if mode == "commit-revoke":
                runtime_permission(registration["id"], agent)
            elif mode == "commit-cancel":
                attempt, = call("/api/runtime")["attempts"]
                call("/api/runtime", {"operationId": uid(), "action": "cancel", "attemptId": attempt["id"]})
            if mode == "commit-after":
                time.sleep(.55)  # cross the periodic stream authorization check
        finally:
            release.set()
        try:
            assert b"message_stop" in stream.result(timeout=5)
            assert not missing
        except http.client.IncompleteRead:
            assert missing
    for query in ("ticketKey=NS-1", "agentId=" + agent):
        attempt, = call("/api/runtime?" + query)["attempts"]
        assert attempt["tool"] == "ticket_message_append" and attempt["usageIncomplete"] == missing
        counts = (4, 2) if not missing or mode == "commit-partial" else (None, None)
        assert (attempt["inputTokens"], attempt["outputTokens"]) == counts
    messages = call("/api/tickets/NS-1")["messages"]
    assert [m["body"] for m in messages].count(reply["body"]) == 1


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
    tls = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    tls.load_cert_chain(leaf, private)
    case = sys.argv[2] if len(sys.argv) > 2 else None
    if case is None or case == "--registry":
        from registry_case import Registry
        selected = "exact.A"
        server = ThreadingHTTPServer(("127.0.0.1", 0), Provider)
        server.socket = tls.wrap_socket(server.socket, server_side=True)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        endpoint = f"https://127.0.0.1:{server.server_port}/prefix"
        previous_agent_tool = None
        for mode, level in [("registry", "debug"), ("registry-responses", "debug"), ("registry-responses", "error")]:
            data = root / (mode + level)
            config = root / (mode + level + ".yaml")
            config.write_text(f'portal:\n  secret: "{password}"\nlogging:\n  level: {level}\n')
            calls.clear()
            registry = Registry(call, previous_agent_tool)
            with serve(quiet=level == "error") as log:
                runner, registration, agent, body, route = setup("codex" if mode.endswith("responses") else "claude")
                previous_agent_tool = (agent, registry.discovered)
                if mode == "registry-responses":
                    call(route, body, 400, runner, hidden=(registry.server.token,))
                else:
                    assert b"data:" in call(route, body, runner=runner)
                if mode == "registry":
                    active = call("/api/runtime")["attempts"][0]
                    assert active["status"] == "running"
                    history = registry.owner_tool("runtime_history", {"agentId": agent})
                    assert history["items"][0]["id"] == active["id"]
                    assert registry.owner_tool("runtime_history", {"attemptId": active["id"]})["total"] == 5
                    file = registry.read()["secrets"][0]
                    registry.save("revoke", id=file["id"])
                    access = registry.owner_tool("agent_effective_access", {"agentId": agent,
                        "connectionId": registry.connection, "attemptId": active["id"]})
                    assert not access["environmentReady"] and access["brokenBindings"][0]["reason"] == "revoked-secret"
                    assert not any(row["live"] for row in access["items"])
                    cancelled = call("/api/runtime")["attempts"][0]
                    assert cancelled["status"] == "cancelling" and cancelled["reason"] == "environment-changed"
                    call("/runner/v1/prepare", {}, 401, runner)
                    call("/runner/v1/launch", {"attemptId": active["id"], "instanceId": runner["X-Hive-Instance"]},
                         401, runner)
                    registry.save("secret", id=file["id"], kind="file", name="File", value="Yg==")
                attempt = call("/api/runtime")["attempts"][0]
            capture = root / ("registry-capture-" + mode + level)
            collector = Path(__file__).resolve().parents[2] / "scripts" / "collect-logs.py"
            subprocess.run([sys.executable, collector, capture], input=log.read_bytes(), check=True)
            registry.verify_diagnostics(attempt, log, capture, os.getenv("HIVE_BUILD_REVISION", "test"), level)
            if level == "error":
                continue
            # Simulate a crash between durable admission and writing the final receipt.
            with sqlite3.connect(data / "hive.sqlite3") as db:
                assert db.execute("UPDATE registry_calls SET status='admitted' WHERE status='uncertain'").rowcount == 1
            with serve():
                call("/api/sign-in", {"password": password})
                attempts = call("/api/runtime")["attempts"]
                assert [c["status"] for c in attempts[0]["externalCalls"]] == ["confirmed"] * 4 + ["uncertain"]
                assert len(attempts) == 1 and attempts[0]["status"] == "uncertain"
                intent = {"attemptId": attempts[0]["id"], "action": "retry"}
                call("/api/runtime", dict(intent, operationId=uid()), 409)
                resolve = dict(intent, operationId=uid(), action="resolve",
                               expectedGeneration=attempts[0]["generation"],
                               note="Checked Search receipt before allowing another attempt.")
                if mode == "registry":
                    receipt = registry.owner_tool("runtime_control", resolve)
                    assert registry.owner_tool("runtime_control", resolve) == receipt
                else:
                    call("/api/runtime", resolve)
                assert call("/api/runtime")["attempts"][0]["status"] == "resolved"
                vault = config.with_name("registry.key")
                saved = vault.read_bytes()
                assert len(saved) == 32 and vault.stat().st_mode & 0o777 == 0o600
                vault.rename(vault.with_suffix(".saved"))
                registry.save("refresh", 409, id=registry.connection)
                assert not vault.exists()
                vault.write_bytes(os.urandom(32))
                vault.chmod(0o600)
                registry.save("refresh", 409, id=registry.connection)
                vault.with_suffix(".saved").replace(vault)
                assert registry.read()["connections"][0]["stale"]
            backup = root / (mode + "-backup")
            manifest = cli("backup", "--output", backup)
            with serve():
                call("/api/sign-in", {"password": password})
                file, token = registry.read()["secrets"]
                registry.save("secret", id=token["id"], kind="string", name="PAT", value=secret())
                registry.save("revoke", id=token["id"])
                assert registry.read()["secrets"][1]["revoked"]
                registry.save("secret", id=file["id"], kind="file", name="File", value="YQ==")
                registry.save("enable", id=registry.wire, enabled=False)
            report = root / (mode + "-report")
            digest = cli("source-report", "--input", backup, "--manifest-sha256", manifest["manifestSha256"],
                         "--output", report)["reportSha256"]
            assert json.loads(report.read_bytes())["externalCalls"] == sorted(
                [[c["operationId"], attempts[0]["id"], c["connectionId"], c["status"]]
                 for c in attempts[0]["externalCalls"]])
            restored = root / (mode + "-restored")
            restored.mkdir()
            cli("restore", "--input", backup, "--manifest-sha256", manifest["manifestSha256"], store=restored)
            with sqlite3.connect(restored / "hive.sqlite3") as db:
                assert not db.execute("SELECT 1 FROM registry_profiles").fetchall()
                assert db.execute("SELECT enabled,stale FROM registry_connections").fetchall() == [(0, 1)] * 2
            original = config.read_text()
            replacement = secret()
            config.write_text(original.replace(password, replacement))
            cli("recover-owner", stdin=replacement, store=restored)
            cli("reconcile", "--report", report, "--report-sha256", digest, "--source-isolated",
                "--effects-settled", "--confirm-access", stdin=replacement, store=restored)
            cli("resume", "--report-sha256", digest, stdin=replacement, store=restored)
            data = restored
            with serve():
                call("/api/sign-in", {"password": replacement})
                assert all(item["revoked"] for item in registry.read()["secrets"])
                registry.save("refresh", 409, id=registry.wire)
            database = (data / "hive.sqlite3").read_bytes()
            assert registry.server.token.encode() not in database and registry.server.tenant.encode() not in database
        server.shutdown()
        server.server_close()
        calls.clear()
        if case == "--registry":
            sys.exit(0)
    assert case in (None, "--discovery-preview", "--discovery-405")
    discovery_acceptance(tls, case)
    if case is not None:
        sys.exit(0)
    discovery_acceptance(tls, None, "trace")
    discovery_acceptance(tls, None, "warn")
    server = ThreadingHTTPServer(("127.0.0.1",0),Provider)
    http_server = ThreadingHTTPServer(("127.0.0.1",0),Provider)
    server.socket = tls.wrap_socket(server.socket, server_side=True)
    threading.Thread(target=server.serve_forever,daemon=True).start()
    threading.Thread(target=http_server.serve_forever,daemon=True).start()
    legacy_https_only(http_server.server_port)
    for mode in ["fetch-overlap", "fetch-sequential", "fetch-unrelated", "fetch-invalid", "fetch-limit",
                 "search-overlap", "search-sequential", "search-invalid", "search-limit", "search-both",
                 "search-client", "search-hosted", "search-mixed", "search-partial",
                 "inventory", "inventory-responses",
                 "commit-after", "commit-before", "commit-partial", "commit-missing", "commit-revoke", "commit-cancel",
                 "disconnect-terminal","locked-rejection","disconnect-rejection","disconnect","cancel-rejection","retry-write-failure","broken-stream","oversize-stream","json-success","tool-default","debug","late-error","tool-effort","oversize-error","stalled-error","continuous","pending","retry","responses","redirect","revoke","runtime-revoke","stall","bad","gateway",
                 "gateway-responses","remove","http-messages","http-responses"]:
        selected = "auto" if mode == "tool-default" else "exact.A"
        endpoint = (f"http://127.0.0.1:{http_server.server_port}/prefix" if mode.startswith("http-")
                    else f"https://127.0.0.1:{server.server_port}/prefix")
        data = root / mode
        config = root / (mode + ".yaml")
        config.write_text(f'portal:\n  secret: "{password}"\n')
        calls.clear()
        started.clear()
        if mode == "debug":
            config.write_text(config.read_text() + "logging:\n  level: debug\n")
        with serve() as log:
            runner, registration, agent, body, route = setup("codex" if mode.endswith("responses") else "claude")
            scenario = mode
            if mode.startswith(("fetch-", "search-")):
                check_web(body, route, runner)
            elif mode.startswith("commit-"):
                reply = {"operationId": uid(), "ticketKey": "NS-1", "body": "Reply once"}
                check_commit(body, route, runner, agent, registration)
            elif mode.startswith("inventory"):
                for extra in [body["tools"][0], {"name": "mcp__hive__unknown"}, {"name": "mcp__other__read"}]:
                    invalid = dict(body, tools=body["tools"] + [extra])
                    assert call(route, invalid, 400, runner)["error"]["message"] == "unexpected-tools"
                assert not calls
                attempt, = call("/api/runtime")["attempts"]
                failure = attempt["providerExchanges"][-1]
                assert failure["status"] is None and failure["reason"] == "unexpected-tools"
                assert any(e.get("operationId") == failure["requestId"] and e.get("stage") == "inventory"
                           for e in map(json.loads, log.read_text().splitlines()))
            elif mode == "locked-rejection":
                release.clear()
                with ThreadPoolExecutor() as executor, sqlite3.connect(data/"hive.sqlite3") as db:
                    pending = executor.submit(call,route,body,400,runner)
                    assert started.wait(4)
                    db.execute("BEGIN IMMEDIATE")
                    release.set()
                    assert pending.result(timeout=2)["error"]["message"] == "provider-rejected"
                    assert "diagnostic-unconfirmed" in log.read_text()
            elif mode == "disconnect-rejection":
                release.clear()
                conn = http.client.HTTPConnection(base.split("://")[1], timeout=5)
                try:
                    conn.request("POST",route,json.dumps(body),{**headers, **runner, "Content-Type":"application/json"})
                    assert started.wait(4)
                    deadline = time.monotonic() + 1
                    while not any(e.get("providerStatus")==400 for e in map(json.loads,log.read_text().splitlines())):
                        assert time.monotonic() < deadline
                        time.sleep(.01)
                    conn.close()
                    deadline = time.monotonic() + 4
                    while not (exchanges := call("/api/runtime")["attempts"][0]["providerExchanges"]):
                        assert time.monotonic() < deadline, "missing rejection after disconnect"
                        time.sleep(.05)
                    exchange, = exchanges
                    assert exchange["status"] == 400 and len(calls)==1
                    event, = [e for e in map(json.loads,log.read_text().splitlines())
                              if e.get("operationId")==exchange["requestId"] and "responseBody" in e]
                    assert event["level"]=="ERROR" and event["truncated"] and "unfamiliar error" in event["responseBody"]
                finally:
                    conn.close()
                    release.set()
            elif mode in ("disconnect", "disconnect-terminal"):
                release.clear()
                request = Request(base + route, data=json.dumps(body).encode(),
                                  headers={**headers, **runner, "Content-Type": "application/json"})
                try:
                    with build_opener().open(request, timeout=5) as stream:
                        if mode == "disconnect-terminal":
                            assert started.wait(4)
                            with sqlite3.connect(data/"hive.sqlite3") as db:
                                db.execute("BEGIN IMMEDIATE")
                                release.set()
                                time.sleep(.2)
                                stream.close()
                                time.sleep(.1)
                        else:
                            assert stream.readline() == b": keep-alive\n"
                    deadline = time.monotonic() + 3
                    while not (exchanges := call("/api/runtime")["attempts"][0]["providerExchanges"]):
                        assert time.monotonic() < deadline, "missing interrupted provider exchange"
                        time.sleep(.05)
                    exchange, = exchanges
                    assert exchange["status"] == 200 and exchange["reason"] == "provider-transport"
                    event, = [e for e in map(json.loads,log.read_text().splitlines())
                              if e.get("operationId")==exchange["requestId"] and "responseBody" in e]
                    assert event["providerStatus"]==200 and event["durationMs"]>=0
                    assert event["level"]=="ERROR" and event["truncated"]
                    assert ("message_stop" if mode == "disconnect-terminal" else ": keep-alive") in event["responseBody"]
                finally:
                    release.set()
            elif mode == "cancel-rejection":
                release.clear()
                with ThreadPoolExecutor() as executor:
                    pending = executor.submit(call,route,body,400,runner)
                    assert started.wait(4)
                    try:
                        deadline = time.monotonic() + 1
                        while not any(e.get("providerStatus") == 400 for e in map(json.loads, log.read_text().splitlines())):
                            assert time.monotonic() < deadline
                            time.sleep(0.01)
                        call("/api/runners",{"operationId":uid(),"action":"revoke","id":registration["id"],"expectedEpoch":int(runner["X-Hive-Epoch"])})
                        pending.result(timeout=5)
                    finally:
                        release.set()
                exchange, = call("/api/runtime")["attempts"][0]["providerExchanges"]
                assert exchange["status"] == 400 and len(calls)==1
                assert any(e.get("operationId")==exchange["requestId"] and e.get("truncated") for e in map(json.loads,log.read_text().splitlines()))
            elif mode == "retry-write-failure":
                with sqlite3.connect(data/"hive.sqlite3") as db:
                    db.execute("""CREATE TRIGGER reject_diagnostic BEFORE INSERT ON runtime_events
                       WHEN NEW.kind='provider.response'
                       BEGIN SELECT RAISE(FAIL,'diagnostic unavailable'); END""")
                assert b"data:" in call(route,body,runner=runner)
                assert len(calls)==2 and log.read_text().count("diagnostic-unconfirmed")==1
                success, = call("/api/runtime")["attempts"][0]["providerExchanges"]
                assert success["reason"] == "confirmed" and success["status"] == 200
                with sqlite3.connect(data/"hive.sqlite3") as db:
                    assert db.execute("SELECT count(*) FROM runtime_events WHERE kind='provider.usage'").fetchone()==(1,)
                collector = Path(__file__).resolve().parents[2] / "scripts" / "collect-logs.py"
                subprocess.run([sys.executable, collector, root / "retry-capture"], input=log.read_bytes(), check=True)
            elif mode in ("broken-stream", "oversize-stream", "json-success"):
                if mode == "json-success":
                    assert call(route,body,400,runner)["error"]["message"] == "unexpected-provider-response"
                else:
                    try:
                        call(route,body,runner=runner)
                        raise AssertionError("expected interrupted stream")
                    except (OSError, http.client.HTTPException):
                        pass
                exchange, = call("/api/runtime")["attempts"][0]["providerExchanges"]
                assert exchange["reason"] == {"json-success":"unexpected-provider-response",
                    "broken-stream":"provider-transport", "oversize-stream":"provider-response-too-large"}[mode]
                event, = [e for e in map(json.loads, log.read_text().splitlines())
                          if e.get("operationId") == exchange["requestId"] and "responseBody" in e]
                assert event["level"] == "ERROR"
                if mode == "json-success":
                    assert "unexpected JSON" in event["responseBody"]
                else:
                    assert event["truncated"] and event["responseBody"].startswith(": partial response")
            elif mode in ("oversize-error", "stalled-error"):
                before = time.monotonic()
                assert call(route, body, 400, runner)["error"]["message"] == "provider-rejected"
                assert time.monotonic() - before < 4
                event, = [e for e in map(json.loads, log.read_text().splitlines()) if e["event"] == "provider.use" and "responseBody" in e]
                assert event["truncated"] and event["responseBody"].startswith("<html>unfamiliar error")
                assert len(event["responseBody"]) <= 8192
            elif mode in ("tool-effort", "tool-default"):
                if mode == "tool-effort":
                    body.update(output_config={"effort":"high"}, thinking={"type":"adaptive"})
                assert call(route, body, 400, runner)["error"]["message"] == "provider-rejected"
                history = call("/api/runtime")
                attempt = history["attempts"][0]
                failure, = attempt["providerExchanges"]
                assert failure["durationMs"] >= 0
                assert failure["status"] == 400 and failure["reason"] == "tools-with-reasoning"
                assert "private-echo" not in json.dumps(history)
                event, = [e for e in map(json.loads, log.read_text().splitlines())
                          if e.get("operationId") == failure["requestId"] and "responseBody" in e]
                assert event["level"] == "ERROR" and event["executionAttemptId"] == attempt["id"]
                assert "Function tools with reasoning_effort" in event["responseBody"]
                assert "[REDACTED]" in event["responseBody"]
                collector = Path(__file__).resolve().parents[2] / "scripts" / "collect-logs.py"
                capture = root / ("provider-capture-" + mode)
                subprocess.run([sys.executable, collector, capture], input=log.read_bytes(), check=True)
                saved = (capture / "service.jsonl").read_text()
                assert failure["requestId"] in saved and "private-echo" not in saved
            elif mode == "pending":
                op = uid()
                with sqlite3.connect(data/"hive.sqlite3") as db:
                    attempt = db.execute("SELECT id FROM runtime_attempts").fetchone()[0]
                    db.execute("INSERT INTO provider_writes(operation_id,revision,intent,status) SELECT ?,revision+1,randomblob(32),'pending' FROM hive_runtime", (op,))
                    db.execute("INSERT INTO portable_pending VALUES(1,?,randomblob(32),'.tmp-test',1)", (op,))
                cancel = {"operationId":uid(),"action":"cancel","attemptId":attempt}
                before = call("/api/providers")["revision"]
                assert call("/api/runtime", cancel)["revision"] == before
                call("/api/runtime", dict(cancel, action="retry", operationId=uid()), 409)
                assert not calls
            elif mode in ("revoke","runtime-revoke","stall","continuous"):
                release.clear()
                with ThreadPoolExecutor() as executor:
                    pending = executor.submit(call,route,body,400 if mode in ("revoke","runtime-revoke") else 200,runner)
                    assert started.wait(4)
                    assert call(route,body,400,runner)["error"]["message"]=="unexpected-retry"
                    if mode == "continuous":
                        c = call("/api/providers")
                        call("/api/providers", {"kind": "off", "agentId": c["bindings"][0]["agentId"],
                             "operationId": uid(), "expectedRevision": c["revision"]})
                    elif mode == "runtime-revoke":
                        runtime_permission(registration["id"], agent)
                    else:
                        call("/api/runners",{"operationId":uid(),"action":"revoke","id":registration["id"],"expectedEpoch":int(runner["X-Hive-Epoch"])})
                    try:
                        pending.result(timeout=5)
                        assert mode in ("revoke","runtime-revoke")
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
            elif mode in ("bad", "late-error"):
                try:
                    call(route,body,runner=runner)
                    raise AssertionError("expected stream failure")
                except (OSError,http.client.HTTPException):
                    pass
                if mode == "bad":
                    assert "missing receipt" in log.read_text()
                if mode == "late-error":
                    assert "final stream failure" in log.read_text() and "prior-output" not in log.read_text()
                    assert call("/api/runtime")["attempts"][0]["providerExchanges"][0]["reason"] == "provider-stream-error"
            else:
                assert b"data:" in call(route,body,runner=runner)
                assert call(route,body,400,runner)["error"]["message"]=="unexpected-retry"
                events = [e for e in map(json.loads, log.read_text().splitlines()) if e["event"] == "provider.use"]
                assert any(e["level"] == "INFO" and e["outcome"] == "confirmed" for e in events)
                captured = [e for e in events if e["outcome"] == "captured"]
                if mode == "debug":
                    assert captured[0]["level"] == "DEBUG" and "message_stop" in captured[0]["responseBody"]
                else:
                    assert not captured
                if mode == "retry":
                    assert any(e["level"] == "WARN" and e["outcome"] == "retryable" for e in events)
                exchanges = call("/api/runtime")["attempts"][0]["providerExchanges"]
                assert [e["status"] for e in exchanges] == ([429, 200] if mode == "retry" else [200])
                assert exchanges[-1]["reason"] == "confirmed" and exchanges[-1]["durationMs"] >= 0
                assert len(calls)==(2 if mode=="retry" else 1)
                assert all(valid and path==("/prefix/responses" if mode.endswith("responses") else "/prefix/v1/messages") for path,valid in calls)
                with sqlite3.connect(data/"hive.sqlite3") as db:
                    assert db.execute("SELECT json_extract(detail,'$.usage.inputTokens'),json_extract(detail,'$.usage.costUsd') FROM runtime_events WHERE kind='provider.usage'").fetchall()==[(4,None)]
        if mode == "tool-effort":
            with serve():
                call("/api/sign-in", {"password": password})
                assert call("/api/runtime")["attempts"][0]["providerExchanges"] == [failure]
        if mode == "retry":
            with sqlite3.connect(data/"hive.sqlite3") as db:
                assert db.execute("SELECT json_extract(detail,'$.status') FROM runtime_events WHERE kind='provider.response' AND detail->>'$.reason'!='confirmed'").fetchall() == [(429,)]
            cli("backup", "--output", root/"unpriced-valid")
            with sqlite3.connect(data/"hive.sqlite3") as db:
                assert db.execute("UPDATE runtime_attempts SET config=json_set(config,'$.revision',(SELECT revision+1 FROM hive_runtime))").rowcount
            failed = subprocess.run([binary, "backup", "--config", config, "--data-dir", data,
                                     "--output", root/"unpriced-invalid"], capture_output=True, timeout=20)
            assert failed.returncode and b"invalid-model-pricing" in failed.stderr
        for file in data.glob("*.sqlite3*"):
            assert key.encode() not in file.read_bytes()
    server.shutdown()
    http_server.shutdown()
    endpoint = f"https://127.0.0.1:{server.server_port}/prefix"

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
            db.execute("INSERT INTO provider_writes(operation_id,revision,intent,status) SELECT ?,revision+1,randomblob(32),'pending' FROM hive_runtime",(operation,))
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
        call("/api/runners",{"operationId":uid(),"action":"revoke","id":r["id"],"expectedEpoch":next(w["epoch"] for w in call("/api/runners")["runners"] if w["id"]==r["id"])})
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
        assert not any(row["approved"] for row in call("/api/tool-policy")["authorizations"])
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
