#!/usr/bin/env python3
"""Collect bounded Hive JSON logs and report capture completeness on read."""

import argparse
import json
import logging
from logging.handlers import RotatingFileHandler
from pathlib import Path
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
}


class CaptureHandler(RotatingFileHandler):
    def handleError(self, record):
        raise


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--read", action="store_true")
    parser.add_argument("directory", type=Path)
    args = parser.parse_args()
    if args.read:
        events = []
        for name in ["service.jsonl.3", "service.jsonl.2", "service.jsonl.1", "service.jsonl"]:
            file = args.directory / name
            if file.exists():
                events.extend(json.loads(line) for line in file.read_text().splitlines())
        for event in events:
            if not isinstance(event, dict) or set(event) - FIELDS or not all(
                isinstance(event.get(key), str) for key in ("timestamp", "event", "level")
            ):
                raise ValueError("Invalid diagnostic record")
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
        print(json.dumps(summary), file=sys.stderr)
        for event in events:
            print(json.dumps(event, separators=(",", ":")))
        return
    args.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    handler = CaptureHandler(args.directory / "service.jsonl", maxBytes=1024 * 1024, backupCount=3)
    logger = logging.getLogger("hive.collector")
    logger.addHandler(handler)
    logger.setLevel(logging.INFO)
    for line in sys.stdin:
        event = json.loads(line)
        unknown = set(event) - FIELDS
        if unknown:
            raise ValueError(f"Unsupported diagnostic fields {sorted(unknown)}")
        logger.info(json.dumps(event, separators=(",", ":")))
    handler.close()


if __name__ == "__main__":
    main()
