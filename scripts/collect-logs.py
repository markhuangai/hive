#!/usr/bin/env python3
"""Collect bounded Hive JSON logs and report capture completeness on read."""

import argparse
import json
import logging
from logging.handlers import RotatingFileHandler
import os
from pathlib import Path
import stat
import sys

FIELDS = {
    "upstreamRequestId", "confirmedInputTokens", "confirmedOutputTokens", "confirmedCostUsd", "retryCount",
    "compatible", "toolCount", "hiveToolCount", "streamStage", "reapedCount",
    "bindingId", "bindingVersion", "grantRevision", "modelCount", "page", "protocol",
    "cliVersion", "buildRevision", "protocolVersion", "occupied", "quarantined",
    "physicalSlot", "previous", "freeCount",
    "limitBytes", "attemptCount", "callCount", "attemptIds", "callPairs", "omittedAttempts",
    "omittedCalls", "runnerAvailable",
    "provider", "connectionRevision", "priceSource", "priceRevision", "rates", "source",
    "catalogProvider", "catalogModel", "cacheRead", "cacheWrite", "reasoningTokens", "durationMs",
    "runnerId", "runnerEpoch", "expectedGeneration", "observedGeneration", "capabilities",
    "runnerCapacity", "runnerStatus", "workspace", "shell", "workspaceId", "policyId", "callId",
    "policyMode", "toolKind", "toolTarget", "decision", "hop", "addressClass", "exitStatus",
    "attachmentId", "byteCount", "observedAttemptId", "rule", "price", "adapterVersion",
    "snapshotId", "cutoff", "sourceInstallationId", "manifestSha256", "databaseSha256", "credentialCount",
    "outstandingCount", "paused", "firstSequence", "lastSequence", "reportSha256", "installationId",
    "vaultId", "recoveryKeyId", "connectionId", "destinationRevision", "keyId", "keyVersion", "scope",
    "grant", "model", "effort", "effectiveEffort", "adapter", "sdkVersion", "maxTurns", "seconds",
    "generation", "budget", "tool", "subtype", "usage", "fence", "actionKind", "providerStatus", "admitted",
    "attemptId", "runnerInstance", "leaseUntil", "inputTokens", "outputTokens", "costUsd",
    "timestamp", "level", "target", "event", "outcome", "reason", "operationId",
    "requestId", "parentOperationId", "sessionPresent", "instanceId", "sequence", "elapsedMs", "transport", "routeFamily",
    "ownerId", "status", "committed", "attempt", "appVersion", "schemaVersion",
    "uiBuild", "address", "allowedOrigins", "secureCookie", "inactivitySeconds",
    "previousExpiryUnix", "resultingExpiryUnix", "rowsMatched",
    "principalKind", "principalId", "companyId", "agentId", "boardId", "prefix",
    "credentialId", "previousManagerId", "resultingManagerId", "expectedRevision",
    "observedRevision", "resultingRevision", "previousScale", "resultingScale",
    "pathPart", "decisionPart", "decisionParts",
    "stage", "ticketId", "ticketKey", "requestedKey", "eligibleTicketId", "activeTicketId",
    "executionAttemptId", "targetCapacity", "messageId", "messageSequence",
    "activeCount", "slot", "readyMs", "candidateId", "recipientId", "actionId", "expectedAttemptId",
    "expectedActivityCount", "expectedMessageCount", "activityCount", "messageCount", "effectiveLevel",
    "deliveryId","evidenceCount","resultPresent","revisionId","reviewerId","beforeCount","afterCount","blockerId","clarificationId","respondentId","sourceMessageId","originTicketId", "assigneeId",
    "beforeState", "afterState", "replayed",
    "mode", "method", "providerScheme", "providerHost", "providerPort", "routeSuffix",
    "prefixSegments", "omittedSegments", "authType", "keySource", "cursorPosition",
    "dispatched", "modelPart", "modelParts", "modelData", "omissionReason", "changedFields",
    "omittedModelCount", "pageTimeoutMs", "overallTimeoutMs", "pageLimit",
}


def validate_discovery(event):
    if not {"modelPart", "modelParts", "modelData"} & event.keys():
        return
    if event.get("event") not in ("provider.discovery", "config.save") or any(
        not isinstance(event.get(key), str) or not event[key]
        for key in ("instanceId", "operationId", "requestId")
    ):
        raise ValueError("Invalid provider discovery record")
    parts = event.get("modelParts")
    if type(parts) is not int or not 0 <= parts <= 4096:
        raise ValueError("Invalid provider model part count")
    if "modelPart" not in event and "modelData" not in event:
        count = event.get("modelCount")
        if type(count) is not int or not parts <= count <= 4096 or (count > 0) != (parts > 0):
            raise ValueError("Invalid provider model count")
        return
    part, data = event.get("modelPart"), event.get("modelData")
    if type(part) is not int or not 1 <= part <= parts or not isinstance(data, str):
        raise ValueError("Invalid provider model part")
    if len(data.encode("utf-8")) > 4096:
        raise ValueError("Provider model part exceeds its byte limit")
    try:
        models = json.loads(data)
    except json.JSONDecodeError:
        raise ValueError("Invalid provider model data") from None
    levels = {"none", "minimal", "low", "medium", "high", "xhigh", "max"}
    if not isinstance(models, list) or not models or not all(
        isinstance(model, list) and len(model) == 2
        and isinstance(model[0], str) and 1 <= len(model[0].encode("utf-8")) <= 200
        and isinstance(model[1], list) and all(isinstance(level, str) and level in levels for level in model[1])
        for model in models
    ):
        raise ValueError("Invalid provider model data")


def incomplete_model_captures(events):
    groups = {}
    for event in events:
        if "modelParts" not in event:
            continue
        key = tuple(event[k] for k in ("event", "instanceId", "operationId", "requestId"))
        group = groups.setdefault(key, {"counts": set(), "seen": set(), "rows": 0, "duplicates": False, "terminal": []})
        group["counts"].add(event["modelParts"])
        part = event.get("modelPart")
        if part is None:
            group["terminal"].append(event["modelCount"])
        else:
            group["duplicates"] |= part in group["seen"]
            group["seen"].add(part)
            group["rows"] += len(json.loads(event["modelData"]))
    incomplete = []
    for (name, instance, operation, request), group in groups.items():
        expected = max(group["counts"])
        if (len(group["counts"]) == 1 and len(group["seen"]) == expected
                and not group["duplicates"] and group["terminal"] == [group["rows"]]):
            continue
        incomplete.append({
            "event": name, "instanceId": instance, "operationId": operation, "requestId": request,
            "expectedParts": expected, "retainedParts": len(group["seen"]),
            "terminalRetained": bool(group["terminal"]),
        })
    return incomplete


class CaptureHandler(RotatingFileHandler):
    def handleError(self, record):
        raise


CAPTURE_FILES = ("service.jsonl.3", "service.jsonl.2", "service.jsonl.1", "service.jsonl")


def private_destination(directory):
    os.umask(0o077)
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    metadata = directory.lstat()
    if not stat.S_ISDIR(metadata.st_mode) or metadata.st_uid != os.getuid() or metadata.st_mode & 0o077:
        raise ValueError("Diagnostic capture requires a private, owner-only directory")
    for name in CAPTURE_FILES:
        try:
            metadata = (directory / name).lstat()
        except FileNotFoundError:
            continue
        if (not stat.S_ISREG(metadata.st_mode) or metadata.st_uid != os.getuid()
                or metadata.st_mode & 0o077 or metadata.st_nlink != 1):
            raise ValueError("Diagnostic capture requires private, owner-only log files")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--read", action="store_true")
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    if args.read:
        events = []
        for name in CAPTURE_FILES:
            file = args.directory / name
            if file.exists():
                events.extend(json.loads(line) for line in file.read_text().splitlines())
        for event in events:
            if not isinstance(event, dict) or set(event) - FIELDS or not all(
                isinstance(event.get(key), str) for key in ("timestamp", "event", "level")
            ):
                raise ValueError("Invalid diagnostic record")
            validate_discovery(event)
        instances = {}
        for event in events:
            if "sequence" in event:
                instances.setdefault(event["instanceId"], []).append(event["sequence"])
        for sequence in instances.values():
            sequence.sort()
        summary = {
            "earliestRetainedUtc": min((event["timestamp"] for event in events), default=None),
            "instances": {
                key: {
                    "firstSequence": seq[0],
                    "gaps": [[a, b] for a, b in zip(seq, seq[1:]) if b != a + 1],
                    "truncated": seq[0] > 1,
                } for key, seq in instances.items()
            },
        }
        incomplete = incomplete_model_captures(events)
        if incomplete:
            summary["incompleteModelCaptures"] = incomplete
        print(json.dumps(summary), file=sys.stderr)
        for event in events:
            print(json.dumps(event, separators=(",", ":")))
        return
    private_destination(args.directory)
    handler = CaptureHandler(args.directory / "service.jsonl", maxBytes=1024 * 1024, backupCount=3)
    logger = logging.getLogger("hive.collector")
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    for line in sys.stdin:
        event = json.loads(line)
        unknown = set(event) - FIELDS
        if unknown:
            raise ValueError(f"Unsupported diagnostic fields {sorted(unknown)}")
        validate_discovery(event)
        logger.info(json.dumps(event, separators=(",", ":")))
    handler.close()


if __name__ == "__main__":
    main()
