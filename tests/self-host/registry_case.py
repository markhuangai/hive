"""Controlled Streamable HTTP service used by the real portable worker fixture."""
import base64
import json
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4

LONG_TOOL = "lookup5".ljust(128, "x")


def uid():
    return str(uuid4())


class Search(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_GET(self):
        s = self.server
        if self.headers.get("Authorization") != "Bearer " + s.token:
            self.send_error(401)
            return
        raw = s.pending.pop(self.headers.get("Last-Event-ID"), None)
        if raw is None:
            self.send_error(405)
            return
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_POST(self):
        s = self.server
        if self.headers.get("Authorization") != "Bearer " + s.token and self.headers.get("X-Test-Key") != s.token:
            self.send_error(401)
            return
        request = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if request.get("id") == "catalog-ping" and request.get("result") == {}:
            s.pong.set()
            self.send_response(202)
            self.end_headers()
            return
        method = request["method"]
        if method == "notifications/initialized":
            self.send_response(202)
            self.end_headers()
            return
        if method == "initialize":
            result = {"protocolVersion": request["params"]["protocolVersion"], "capabilities": {"tools": {}},
                      "serverInfo": {"name": "Search", "version": "1"}}
        elif method == "tools/list":
            if request.get("params", {}).get("cursor"):
                if s.pause:
                    s.arrived.set()
                    assert s.resume.wait(8)
                if s.fail:
                    self.send_error(503)
                    return
                result = {"tools": s.tools[1:]}
            else:
                result = {"tools": s.tools[:1], "nextCursor": "second"}
        elif method == "tools/call":
            s.calls.append(request["params"])
            if s.drop:
                self.close_connection = True
                return
            result = {"content": [{"type": "text", "text": s.receipt}]}
            if s.echo_tenant:
                result["structuredContent"] = {"tenant": int(self.headers["X-Tenant"])}
        else:
            self.send_error(400)
            return
        raw = json.dumps({"jsonrpc": "2.0", "id": request["id"], "result": result}).encode()
        streaming = method == "tools/list" and bool(request.get("params", {}).get("cursor"))
        if streaming:
            raw = b": heartbeat\n\nevent: message\ndata: " + raw + b"\n\n"
            if s.reconnect:
                event = uid()
                s.pending[event] = raw
                raw = f"id: {event}\nretry: 1\ndata: \n\n".encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream" if streaming else "application/json")
        if streaming and s.ping:
            self.end_headers()
            self.wfile.write(b'data: {"jsonrpc":"2.0","method":"ping","id":"catalog-ping"}\n\n')
            self.wfile.flush()
            if s.pong.wait(timeout=3):
                self.wfile.write(raw)
            return
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class Registry:
    def __init__(self, call, previous_agent_tool):
        self.previous_agent_tool = previous_agent_tool
        self.call = call
        s = self.server = ThreadingHTTPServer(("127.0.0.1", 0), Search)
        s.token, s.receipt = secrets.token_hex(), uid()
        s.tenant, s.echo_tenant = str(10**15 + secrets.randbelow(10**15)), False
        s.calls, s.fail, s.drop = [], False, False
        s.ping, s.pong = False, threading.Event()
        s.reconnect, s.pending = False, {}
        s.pause, s.arrived, s.resume = False, threading.Event(), threading.Event()
        s.tools = [{"name": f"lookup{i}", "description": "lookup",
                    "inputSchema": {"type": "object", "properties": {"q": {"type": "string"}},
                                    "required": ["q"], "additionalProperties": False}} for i in range(80)]
        s.tools[5]["name"] = LONG_TOOL
        threading.Thread(target=s.serve_forever, daemon=True).start()

    def read(self):
        return self.call("/api/registry", hidden=(self.server.token, self.server.tenant))

    def save(self, action, status=200, **fields):
        return self.call("/api/registry", dict(operationId=uid(), expectedRevision=self.read()["revision"],
                         action=action, **fields), status, hidden=(self.server.token, self.server.tenant))

    def sign_out_during_discovery(self, password):
        s = self.server
        for action in ("test", "connection", "refresh"):
            before = self.read()
            fields = dict(id=self.connection) if action == "refresh" else dict(
                name="Wait", url=f"http://127.0.0.1:{s.server_port}/mcp",
                credential={"kind": "bearer", "token": s.token})
            s.arrived.clear()
            s.resume.clear()
            s.pause = True
            with ThreadPoolExecutor(max_workers=1) as executor:
                response = executor.submit(self.save, action, 401, **fields)
                try:
                    assert s.arrived.wait(5)
                    self.call("/api/sign-out", {})
                    self.call("/api/sign-in", {"password": password})
                finally:
                    s.pause = False
                    s.resume.set()
                assert response.result(timeout=7)["code"] == "unauthenticated"
            after = self.read()
            assert after["revision"] == before["revision"]
            if action == "refresh":
                assert after["connections"][0]["stale"]
                assert after["connections"][0]["tools"] == before["connections"][0]["tools"]
                self.save("refresh", id=self.connection)
            else:
                assert after == before

    def configure(self, agent, owner_tool):
        self.owner_tool = owner_tool
        s = self.server
        url = f"http://127.0.0.1:{s.server_port}/mcp"
        original = s.tools[0]["description"]
        s.tools[0]["description"] = "credential " + s.token
        self.save("test", 409, name="Echo", url=url, credential={"kind": "headers", "headers": {"X-Test-Key": s.token}})
        self.save("test", 409, name="Echo", url=url, credential={
            "kind": "headers", "headers": {"authorization": "Bearer " + s.token}})
        s.tools[0]["description"] = original
        headers = {"kind": "headers", "headers": {"X-Test-Key": s.token, "X-Tenant": s.tenant}}
        properties = s.tools[0]["inputSchema"]["properties"]
        properties["tenant"] = {"type": "integer", "default": int(s.tenant)}
        assert self.save("test", 409, name="Numeric echo", url=url, credential=headers)["code"] == "credential-echo"
        del properties["tenant"]
        self.save("test", name="Search", url=url, credential={"kind": "headers", "headers": {"X-Test-Key": s.token}})
        s.ping = True
        self.save("test", name="Ping", url=url, credential={"kind": "bearer", "token": s.token})
        assert s.pong.is_set()
        s.ping = False
        schema = s.tools[-1]["inputSchema"]["properties"]["q"]
        schema["pattern"] = "^(?=a)a$"
        self.save("test", 409, name="Unsupported", url=url, credential={"kind": "bearer", "token": s.token})
        del schema["pattern"]
        assert not self.read()["connections"]
        self.save("connection", name="Search", url=url, credential={"kind": "bearer", "token": s.token})
        connection, = self.read()["connections"]
        self.connection = connection["id"]
        assert len(connection["tools"]) == 80 and all(t["enabled"] for t in connection["tools"])
        self.save("tool", id=self.connection, tool="lookup2", enabled=False, affected=[])
        # A second grant with a duplicate tool name stays available during a failed refresh.
        self.save("connection", name="Wire", url=url, credential=headers)
        wire = self.read()["connections"][1]
        self.wire = wire["id"]
        self.file_marker = uid()
        self.value = self.file_marker.encode() + b"line one\nline two\x00\n"
        self.save("secret", kind="file", name="File", value=base64.b64encode(self.value).decode())
        self.save("secret", kind="string", name="PAT", value=s.token)
        file, token = self.read()["secrets"]
        self.profile = dict(agentId=agent, connections=[
                            {"id": self.connection, "excluded": ["lookup1"]},
                            {"id": self.wire, "excluded": [t["name"] for t in s.tools[1:]]}],
                            bindings=[dict(secretId=file["id"], target="~/.ssh/test"),
                                      dict(secretId=token["id"], target="GH_TOKEN")],
                            setup="echo ready > marker", installers=["git"])
        for target in ["/tmp/escape", "~/../escape", ".git/config", "nested//bad", "~/.bash_profile", "~/.bash_login"]:
            self.save("profile", 422, profile=dict(self.profile, bindings=[dict(secretId=file["id"], target=target)]))
        # Home and workspace are independent roots.
        self.profile["bindings"].append(dict(secretId=file["id"], target=".ssh"))
        if self.previous_agent_tool:
            self.save("profile", profile=self.profile)
        else:
            changes = [{"action": "installer", "name": "git", "enabled": True},
                       {"action": "setup", "script": self.profile["setup"]}]
            for grant in self.profile["connections"]:
                changes.append({"action": "grant", "id": grant["id"], "enabled": True})
                changes.extend({"action": "exclude", "id": grant["id"], "tool": tool, "excluded": True}
                               for tool in grant["excluded"])
            changes.extend(dict(b, action="bind") for b in self.profile["bindings"])
            owner_tool("agent_environment_edit", {"operationId": uid(), "agentId": agent,
                       "expectedRevision": self.read()["revision"], "changes": changes})
            stored, = self.read()["profiles"]
            assert stored["bindings"] == self.profile["bindings"]
            assert stored["setup"] == self.profile["setup"]

    def check(self, worker, worker_tool, job, launch):
        s = self.server
        assert job["installers"] == ["git"] and s.token not in json.dumps(job)
        assert launch["environment"]["GH_TOKEN"] == s.token
        assert base64.b64decode(launch["files"][0]["value"]) == self.value and launch["setup"] == self.profile["setup"]
        before = self.read()
        for root in ["", "~/"]:
            pair = [dict(self.profile["bindings"][0], target=root + path)
                    for path in ["credentials", "credentials/token"]]
            for bindings in [pair, pair[::-1]]:
                self.save("profile", 422, profile=dict(self.profile, bindings=bindings))
        assert self.read() == before
        assert self.call("/runner/v1/prepare", {}, runner=worker)["ok"]
        first = worker_tool(worker, "search_tools", {"query": ""})
        assert first["total"] == 79 and first["nextCursor"]
        # Both connections advertise the maximum-length name. Wire excludes it.
        long_tool, = worker_tool(worker, "search_tools", {"query": LONG_TOOL})["tools"]
        assert long_tool["name"] == LONG_TOOL and long_tool["connection"] == "Search"
        result = worker_tool(worker, "search_tools", {"query": "lookup0"})
        tool, duplicate = result["tools"]
        assert tool["id"] != duplicate["id"] and duplicate["connection"] == "Wire"
        self.argument = uid()
        self.parent = job["operationId"]
        request = {"toolId": tool["id"], "operationId": uid(), "arguments": {"q": self.argument}}
        def invoke(**updates):
            return worker_tool(worker, "call_tool", {**request, **updates})
        def denied(**updates):
            try:
                invoke(**updates)
            except KeyError:
                return
            raise AssertionError("Unauthorized call")
        self.discovered = tool["id"]
        if self.previous_agent_tool:
            previous, foreign = self.previous_agent_tool
            assert previous != self.profile["agentId"]
            denied(toolId=foreign)
        denied(toolId=uid())
        denied(operationId="23456789-abcd-0000-0000-123456789012")
        denied(arguments={"q": 5})
        # Withdraw a previously listed tool while this attempt is still active.
        listed = worker_tool(worker, "search_tools", {"query": "lookup79"})["tools"][0]
        if self.previous_agent_tool:
            self.save("tool", id=self.connection, tool="lookup79", enabled=False, affected=[])
        else:
            query = {"agentId": self.profile["agentId"], "connectionId": self.connection,
                     "attemptId": job["attemptId"]}
            page = self.owner_tool("agent_effective_access", query)
            assert next(t for t in page["items"] if t["tool"] == "lookup0")["live"]
            assert next(t for t in page["items"] if t["tool"] == "lookup1")["reason"] == "excluded"
            # A no-op has a receipt but cannot fence the pending managed call.
            edit = self.owner_tool("agent_environment_edit", {"operationId": uid(), "agentId": query["agentId"],
                                   "expectedRevision": page["revision"],
                                   "changes": [{"action": "installer", "name": "git", "enabled": True}]})
            self.owner_tool("mcp_update", {"operationId": uid(), "id": self.connection,
                            "expectedRevision": edit["revision"],
                            "change": {"action": "enable", "tool": "lookup79", "enabled": False}})
        denied(toolId=listed["id"])
        assert not worker_tool(worker, "search_tools", {"query": "lookup79"})["tools"]
        assert not s.calls
        assert s.receipt in json.dumps(invoke(toolId=duplicate["id"]))
        assert invoke(toolId=duplicate["id"])["status"] == "confirmed"
        denied(toolId=duplicate["id"], arguments={"q": "changed"})
        assert len(s.calls) == 1
        lost = dict(request, operationId=uid())
        worker_tool(worker, "call_tool", lost, discard=True)
        # SSE headers arrive before the remote write has necessarily completed.
        # Only a pending receipt may transition to confirmed. Never issue a new ID.
        deadline = time.monotonic() + 4
        receipt = worker_tool(worker, "call_tool", lost)
        while receipt["status"] == "admitted" and time.monotonic() < deadline:
            time.sleep(0.05)
            receipt = worker_tool(worker, "call_tool", lost)
        assert receipt["status"] == "confirmed"
        assert len(s.calls) == 2
        original = s.receipt
        s.receipt = "credential " + s.token
        echoed = dict(request, operationId=uid())
        suppressed = worker_tool(worker, "call_tool", echoed)
        assert suppressed["status"] == "confirmed" and suppressed["result"] is None
        assert s.token not in json.dumps(suppressed)
        assert worker_tool(worker, "call_tool", echoed)["status"] == "confirmed"
        assert len(s.calls) == 3
        s.receipt = original
        s.echo_tenant = True
        numeric = dict(request, toolId=duplicate["id"], operationId=uid())
        withheld = worker_tool(worker, "call_tool", numeric)
        assert withheld["status"] == "confirmed" and withheld["result"] is None
        assert withheld["reason"] == "credential-echo" and s.tenant not in json.dumps(withheld)
        assert worker_tool(worker, "call_tool", numeric) == {"operationId": numeric["operationId"], "status": "confirmed"}
        assert len(s.calls) == 4
        s.echo_tenant = False
        # Resume page two via Last-Event-ID, first unchanged and then with
        # an extension-only change to lookup3 that the typed SDK drops.
        s.reconnect = True
        before = self.read()["connections"][0]
        self.save("refresh", id=self.connection)
        assert not s.pending and self.read()["connections"][0] == before
        s.tools[0]["description"] = "changed"
        s.tools[3]["execution"] = {"taskSupport": "optional"}
        s.fail = True
        self.save("refresh", id=self.connection)
        previous = self.read()["connections"][0]
        assert previous["stale"] and previous["tools"][0]["description"] == "lookup"
        assert worker_tool(worker, "call_tool", lost) == {"operationId": lost["operationId"], "status": "confirmed"}
        denied(operationId=lost["operationId"], arguments={"q": "changed"})
        assert worker_tool(worker, "search_tools", {})["tools"] == [duplicate]
        denied(operationId=uid())
        s.fail = False
        schema = s.tools[-1]["inputSchema"]["properties"]["q"]
        schema["pattern"] = "^(?=a)a$"
        self.save("refresh", id=self.connection)
        paused = self.read()["connections"][0]
        assert paused["stale"] and paused["tools"] == previous["tools"]
        assert worker_tool(worker, "search_tools", {})["tools"] == [duplicate]
        del schema["pattern"]
        removed = s.tools.pop()
        s.tools.append(dict(removed, name="new"))
        self.save("refresh", id=self.connection)
        current = self.read()["connections"][0]
        assert not s.pending and not current["stale"]
        s.reconnect = False
        assert worker_tool(worker, "search_tools", {"query": LONG_TOOL})["tools"] == [long_tool]
        assert {t["name"] for t in current["tools"] if not t["enabled"]} == {"lookup0", "lookup2", "lookup3", "new"}
        s.tools.append(removed)
        self.save("refresh", id=self.connection)
        assert not next(t for t in self.read()["connections"][0]["tools"] if t["name"] == removed["name"])["enabled"]
        self.save("tool", 409, id=self.connection, tool="lookup0", enabled=True, affected=[])
        self.save("tool", id=self.connection, tool="lookup0", enabled=True, affected=[self.profile["agentId"]])
        denied(operationId=uid())
        assert len(s.calls) == 4
        remaining = worker_tool(worker, "search_tools", {"query": "lookup4"})["tools"][0]
        # Replacing an account at the same URL must not upgrade a running attempt.
        s.tools[0]["description"] = "lookup"
        s.token = secrets.token_hex()
        self.save("connection", id=self.wire, name="Wire", url=f"http://127.0.0.1:{s.server_port}/mcp",
                  credential={"kind": "bearer", "token": s.token})
        denied(toolId=duplicate["id"], operationId=uid())
        assert not worker_tool(worker, "search_tools", {"query": "lookup0"})["tools"]
        s.token = launch["environment"]["GH_TOKEN"]
        s.drop = True
        op = uid()
        assert invoke(toolId=remaining["id"], operationId=op)["status"] == "uncertain"
        assert invoke(toolId=remaining["id"], operationId=op)["status"] == "uncertain"
        assert len(s.calls) == 5
        self.server.shutdown()
        self.server.server_close()

    def verify_diagnostics(self, attempt, log, capture, build, level):
        markers = [self.server.token, self.server.tenant, self.profile["setup"], self.argument, self.server.receipt,
                   self.file_marker, base64.b64encode(self.value).decode()]
        for artifact in [log, *capture.glob("service.jsonl*")]:
            text = artifact.read_text()
            assert not any(marker in text for marker in markers), "sensitive registry diagnostic"
        events = list(map(json.loads, (capture / "service.jsonl").read_text().splitlines()))
        if level == "error":
            assert events and all(e["level"] == "ERROR" for e in events)
            assert any(e["event"] == "provider.use" and e.get("providerStatus") == 400 for e in events)
            return
        records = [e for e in events if e["event"] == "registry.call"]
        assert len(records) == len(attempt["externalCalls"]) == 5
        reasons = ["response-received", "response-received", "credential-echo", "credential-echo", "response-unconfirmed"]
        for event, call, reason in zip(records, attempt["externalCalls"], reasons):
            assert event["executionAttemptId"] == attempt["id"]
            assert event["buildRevision"] == build and event["parentOperationId"] == self.parent
            assert event["stage"] == "dispatch" and event["reason"] == reason
            assert event["outcome"] == call["status"] and event["durationMs"] >= 0
            for field in ["operationId", "connectionId", "durationMs"]:
                assert event[field] == call[field]
