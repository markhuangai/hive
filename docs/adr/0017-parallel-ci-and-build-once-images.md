---
status: accepted
---

# Parallelize CI and build each container image once

[ADR 0004](0004-test-driven-development-and-ci.md) introduced the single sequential `Hive CI` job. As live integration, coverage, packaging, Compose, and two-host VM checks grew, the `main` workflow reached 52–54 minutes. Container images were also rebuilt across CI, Compose drills, remote worker tests, and the release candidate workflow.

## Decision

Split [Pull request checks](../../.github/workflows/ci.yml) into parallel jobs while keeping the required `Hive CI` status name:

1. **Matched images** builds the `server`, `codex`, and `claude` targets once via [`.github/scripts/images.sh`](../../.github/scripts/images.sh) (`--export-only`), validates each image with `image-smoke.sh`, records digests, `revision`, and `checksums`, and uploads them as `tested-images-<attempt>` (7-day retention).
2. **Web and E2E** starts immediately and runs whitespace and Markdown link checks, runner and UI type-checking, UI lint/formatting/build, UI unit and integration tests, the full Playwright suite, and the executable-only packaging check.
3. **Rust tests**, **Coverage**, and **Infrastructure tests** depend on **Matched images**, verify checksums and revision, load only the needed images, and disable implicit Compose rebuilds and replacement pulls (`--no-build --pull never`) for shared images. The [candidate Compose override](../../tests/self-host/candidate.yaml) also removes build instructions and disables pulls for one-off backup and recovery commands.
4. **Hive CI** runs with `if: always()` after all five jobs and fails unless every dependency reports `success`. Failed, cancelled, or skipped dependencies cannot produce a green required check.

The [Paired release candidate workflow](../../.github/workflows/release-rc.yml) no longer rebuilds images. It selects the verified `tested-images-<attempt>` artifact from the latest successful `Matched images` attempt of the exact `main` push CI run (even when CodeQL completes last), validates the run, branch, repository IDs, revision, artifact ID, checksums, and OCI digests in [`.github/scripts/release.mjs`](../../.github/scripts/release.mjs) and [`.github/scripts/policy.mjs`](../../.github/scripts/policy.mjs), and imports those exact digests for candidate publication and later manual stable promotion.

The [promotion workflow](../../.github/workflows/release.yml) requires the latest complete candidate and a new stable version. This lets an operator choose a release boundary such as `1.0.0` independently of the version embedded in the tested images. The stable tag must advance release history. A retry must match the original reservation. The next eligible build uses the next patch series unless the matching package versions specify a higher base.

After the first stable release, both automatic candidates and manual promotions may advance at most one major beyond the latest stable tag. A candidate alone cannot raise that limit. Reserving a higher tag would prevent publishing the intervening stable release needed for [one-major upgrades](0014-native-runners.md#major-version-baselines). The operator still verifies the candidate's migration support before [promotion](../self-hosting.md#upgrade-and-rollback).

Both independent 90% executable-line coverage floors, the source inventory validation in [`scripts/check-coverage.mjs`](../../scripts/check-coverage.mjs), the intentional executable rebuild tests in [`scripts/check-release.py`](../../scripts/check-release.py), and the mismatched-worker revision checks remain unchanged.

## Consequences

- Each Hive container image is built once per CI run and reused by consumers and trusted `main` release candidates.
- Partial reruns of failed CI jobs reuse the exact `Matched images` artifact via job outputs and `latestJobAttempt`. If the producer runs again, all three image consumers must succeed on that attempt or a later one. The final gate must be at least as recent as every job it checks.
- The release plan passes between jobs as a workflow output. Before reserving a tag, the publisher saves a seven-day copy of the tested images in the release run. An interrupted upload can use that copy only when its digests match the original reservation. If both archives expire, the original run can finish publication by verifying all three reserved digests and image labels in GHCR. It cannot replace a missing image or rebuild it.
- The `scripts/check-mcp-coverage.mjs` guard fails CI if a newly exposed MCP tool lacks a mapped behavioral test.
