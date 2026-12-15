"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const publishPrPolicy = require("./publish-pr-policy.js");

const HEAD_SHA = "1111111111111111111111111111111111111111";
const BASE_SHA = "0000000000000000000000000000000000000000";
const ADVANCED_BASE_SHA = "0101010101010101010101010101010101010101";
const MERGE_SHA = "2222222222222222222222222222222222222222";
const TRUSTED_BLOB = "4444444444444444444444444444444444444444";
const CHANGED_BLOB = "5555555555555555555555555555555555555555";
const TRUSTED_ENGINE_BLOB =
  "6666666666666666666666666666666666666666";
const CHANGED_ENGINE_BLOB =
  "7777777777777777777777777777777777777777";
const TRUSTED_HARNESS_BLOB =
  "8888888888888888888888888888888888888888";
const CHANGED_HARNESS_BLOB =
  "9999999999999999999999999999999999999999";
const TRUSTED_REVIEW_BLOB =
  "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CHANGED_REVIEW_BLOB =
  "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TRUSTED_INVOCATION_BLOB =
  "cccccccccccccccccccccccccccccccccccccccc";
const CHANGED_INVOCATION_BLOB =
  "dddddddddddddddddddddddddddddddddddddddd";
const SOURCE_MERGE_COMMIT_SHA =
  "abababababababababababababababababababab";
const PROMOTION_HEAD_SHA =
  "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const PROMOTION_MERGE_SHA =
  "ffffffffffffffffffffffffffffffffffffffff";
const COVERAGE_ENGINE_PATH = ".github/scripts/test-coverage-matrix.js";
const COVERAGE_HARNESS_PATH =
  ".github/scripts/test-test-coverage-matrix.js";
const COVERAGE_REVIEW_PATH =
  "infra/azure/agents/coverage-engine-review-stan.sh";
const COVERAGE_INVOCATION_PATH =
  "infra/azure/agents/test-deployment-safety-ci-stan.sh";
const COVERAGE_ALLOWED_PATHS = [
  COVERAGE_ENGINE_PATH,
  COVERAGE_HARNESS_PATH,
  "LEARNINGS.md",
  "docs/wiki/Engineering-Learnings.md",
];
const NOW = "2026-09-02T12:00:00.000Z";
const PULL_UPDATED_AT = "2026-09-02T09:00:00.000Z";
const TRANSITION_STATUS_CREATED_AT = "2026-09-02T09:30:00.000Z";
const PULL_TITLE = "Test pull request";
const PULL_BODY = "Test body";
const CLI_MANAGED_LABEL = "copilot-cli-managed";
const ACTIONS_BOT = Object.freeze({
  id: 41898282,
  login: "github-actions[bot]",
  type: "Bot",
});
function sourceFingerprint(headSha, baseSha) {
  return crypto
    .createHash("sha256")
    .update(`${headSha}\0${baseSha}`)
    .digest("hex")
    .slice(0, 32);
}

const PULL_CONTENT_FINGERPRINT = sourceFingerprint(HEAD_SHA, BASE_SHA);
const PULL_LABELS_FINGERPRINT = publishPrPolicy.labelsFingerprint([]);

function workflowRunUrl(id) {
  return `https://example.invalid/example/repo/actions/runs/${id}`;
}

function timestampAfter(timestamp, milliseconds) {
  return new Date(Date.parse(timestamp) + milliseconds).toISOString();
}

function permutations(values) {
  if (values.length <= 1) {
    return [values];
  }
  return values.flatMap((value, index) =>
    permutations([
      ...values.slice(0, index),
      ...values.slice(index + 1),
    ]).map((remaining) => [value, ...remaining]),
  );
}

function transitionDescription(options = {}) {
  const legacyFields =
    options.binding === "u" ||
    Object.prototype.hasOwnProperty.call(options, "contentFingerprint") ||
    Object.prototype.hasOwnProperty.call(options, "labelsFingerprint");
  const {
    version = legacyFields ? 3 : 4,
    number = 63,
    action = "synchronize",
    timestamp = PULL_UPDATED_AT,
    binding = 102,
    contentFingerprint = PULL_CONTENT_FINGERPRINT,
    labelsFingerprint = PULL_LABELS_FINGERPRINT,
  } = options;
  const cutoff = Date.parse(timestamp);
  const bindingText = binding === null ? "p" : binding;
  if (version === 4) {
    return `v4|${number}|${action}|${cutoff}|${bindingText}`;
  }
  return (
    `v${version}|${number}|${action}|${cutoff}|${bindingText}|` +
    `${contentFingerprint}|${labelsFingerprint}`
  );
}

function transitionBinding(description) {
  return description.split("|")[4];
}

function transitionLabelsFingerprint(description) {
  return description.split("|")[6];
}

function legacyTransitionDescription({
  action = "edited",
  timestamp = PULL_UPDATED_AT,
  runId = 102,
  contentFingerprint = PULL_CONTENT_FINGERPRINT,
} = {}) {
  return (
    `PR #63 ${action} ${timestamp} run ` +
    `${runId === null ? "pending" : runId} ` +
    `content ${contentFingerprint}`
  );
}

function pull(overrides = {}) {
  return {
    number: 63,
    state: "open",
    mergeable: true,
    merge_commit_sha: MERGE_SHA,
    changed_files: 0,
    updated_at: PULL_UPDATED_AT,
    title: PULL_TITLE,
    body: PULL_BODY,
    labels: [],
    head: {
      ref: "dev",
      sha: HEAD_SHA,
      repo: { full_name: "example/repo" },
    },
    base: { ref: "master", sha: BASE_SHA },
    ...overrides,
  };
}

function workflowRun(overrides = {}) {
  const id = overrides.id ?? 102;
  const createdAt =
    overrides.created_at ?? "2026-09-02T10:00:00.000Z";
  const validCreatedAt = Number.isFinite(Date.parse(createdAt));
  const runStartedAt =
    overrides.run_started_at ??
    (validCreatedAt
      ? timestampAfter(createdAt, 1_000)
      : "2026-09-02T10:00:01.000Z");
  const updatedAt =
    overrides.updated_at ??
    (validCreatedAt
      ? timestampAfter(createdAt, 300_000)
      : "2026-09-02T10:05:00.000Z");
  return {
    id,
    run_attempt: 1,
    workflow_id: 202,
    path: ".github/workflows/production-build.yml",
    event: "pull_request",
    head_sha: HEAD_SHA,
    head_repository: { full_name: "example/repo" },
    repository: { full_name: "example/repo" },
    status: "completed",
    conclusion: "success",
    created_at: createdAt,
    run_started_at: runStartedAt,
    updated_at: updatedAt,
    html_url: workflowRunUrl(id),
    pull_requests: [
      {
        number: 63,
        head: { sha: HEAD_SHA },
        base: { sha: BASE_SHA },
      },
    ],
    ...overrides,
  };
}

function workflowJob(overrides = {}) {
  return {
    id: 1,
    run_id: 102,
    run_attempt: 1,
    head_sha: HEAD_SHA,
    name: "pr-quality-gates",
    status: "completed",
    conclusion: "success",
    ...overrides,
  };
}

function workflowAuthorization(overrides = {}) {
  return {
    id: "production-build-555555555555-pr-63",
    repository: "example/repo",
    workflowPath: ".github/workflows/production-build.yml",
    trustedBlob: TRUSTED_BLOB,
    authorizedBlob: CHANGED_BLOB,
    pullNumber: 63,
    receiptSha: HEAD_SHA,
    headRepository: "example/repo",
    headRef: "dev",
    baseRef: "master",
    issuedAt: "2026-09-01T12:00:00.000Z",
    expiresAt: "2026-09-04T12:00:00.000Z",
    ...overrides,
  };
}

function coverageAuthorization(overrides = {}) {
  return {
    id: "coverage-pair-777777777777-pr-63",
    repository: "example/repo",
    headRepository: "example/repo",
    pullNumber: 63,
    headRef: "feature/coverage-engine",
    headSha: HEAD_SHA,
    baseRef: "dev",
    baseSha: BASE_SHA,
    enginePath: COVERAGE_ENGINE_PATH,
    trustedEngineBlob: TRUSTED_ENGINE_BLOB,
    authorizedEngineBlob: CHANGED_ENGINE_BLOB,
    harnessPath: COVERAGE_HARNESS_PATH,
    trustedHarnessBlob: TRUSTED_HARNESS_BLOB,
    authorizedHarnessBlob: CHANGED_HARNESS_BLOB,
    allowedPaths: [...COVERAGE_ALLOWED_PATHS],
    expectedTests: 102,
    issuedAt: "2026-09-02T08:00:00.000Z",
    expiresAt: "2026-09-02T11:00:00.000Z",
    receiptSha: BASE_SHA,
    adoptionSha: BASE_SHA,
    ...overrides,
  };
}

function coverageSourcePull(overrides = {}) {
  return pull({
    changed_files: COVERAGE_ALLOWED_PATHS.length,
    head: {
      ref: "feature/coverage-engine",
      sha: HEAD_SHA,
      repo: { full_name: "example/repo" },
    },
    base: { ref: "dev", sha: BASE_SHA },
    ...overrides,
  });
}

function receiptStatus({
  id,
  context,
  state,
  description,
  targetUrl,
  createdAt,
}) {
  return {
    id,
    context,
    state,
    description,
    target_url: targetUrl,
    created_at: createdAt,
    creator: ACTIONS_BOT,
  };
}

function policyRun({ id, pull: relatedPull, event, createdAt }) {
  return {
    id,
    workflow_id: 201,
    path: ".github/workflows/branch-policy.yml",
    event,
    repository: { full_name: "example/repo" },
    pull_requests: [
      {
        number: relatedPull.number,
        head: { sha: relatedPull.head.sha },
        base: { sha: relatedPull.base.sha },
      },
    ],
    html_url: workflowRunUrl(id),
    created_at: createdAt,
    status: "completed",
    conclusion: "success",
  };
}

function coveragePromotionFixture({
  promotionFiles = [
    COVERAGE_ENGINE_PATH,
    COVERAGE_HARNESS_PATH,
    "moderation/src/index.ts",
  ],
  authorizationOverrides = {},
  sourcePullOverrides = {},
  promotionPullOverrides = {},
  branchShaOverrides = {},
  openPulls,
  integrationReceiptStatuses,
  sourceMergeStatuses = [],
  comparisonsByBasehead = {},
} = {}) {
  const authorization = coverageAuthorization(authorizationOverrides);
  const sourcePull = coverageSourcePull({
    state: "closed",
    merged: true,
    merged_at: "2026-09-02T10:15:00.000Z",
    merge_commit_sha: SOURCE_MERGE_COMMIT_SHA,
    ...sourcePullOverrides,
  });
  const promotionPull = pull({
    number: 64,
    changed_files: promotionFiles.length,
    head: {
      ref: "dev",
      sha: PROMOTION_HEAD_SHA,
      repo: { full_name: "example/repo" },
    },
    base: { ref: "master", sha: BASE_SHA },
    merge_commit_sha: PROMOTION_MERGE_SHA,
    ...promotionPullOverrides,
  });
  const sourceRun = workflowRun();
  const promotionRun = workflowRun({
    id: 202,
    head_sha: PROMOTION_HEAD_SHA,
    created_at: "2026-09-02T10:20:00.000Z",
    pull_requests: [
      {
        number: promotionPull.number,
        head: { sha: PROMOTION_HEAD_SHA },
        base: { sha: BASE_SHA },
      },
    ],
  });
  const sourceReceiptDescription =
    publishPrPolicy.coverageReceiptDescription({
      authorization,
      leg: "integration",
      mergeSha: MERGE_SHA,
      run: sourceRun,
      transition: { transitionAt: Date.parse(PULL_UPDATED_AT) },
    });
  const sourceReceiptTarget = workflowRunUrl(301);
  const sourceReceipt =
    integrationReceiptStatuses ??
    [
      receiptStatus({
        id: 501,
        context:
          publishPrPolicy.coverageAuthorizationContext(
            authorization,
            "integration",
          ),
        state: "success",
        description: sourceReceiptDescription,
        targetUrl: sourceReceiptTarget,
        createdAt: "2026-09-02T10:07:00.000Z",
      }),
      receiptStatus({
        id: 500,
        context:
          publishPrPolicy.coverageAuthorizationContext(
            authorization,
            "integration",
          ),
        state: "pending",
        description: sourceReceiptDescription,
        targetUrl: sourceReceiptTarget,
        createdAt: "2026-09-02T10:06:00.000Z",
      }),
    ];
  const promotionReceipt = sourceMergeStatuses;
  return {
    authorization,
    sourcePull,
    promotionPull,
    promotionRun,
    promotionReceipt,
    options: {
      eventName: "workflow_run",
      currentPull: promotionPull,
      run: promotionRun,
      listedRuns: [promotionRun],
      headAssetBlobs: {
        [COVERAGE_ENGINE_PATH]: CHANGED_ENGINE_BLOB,
        [COVERAGE_HARNESS_PATH]: CHANGED_HARNESS_BLOB,
      },
      assetBlobsByRef: {
        [SOURCE_MERGE_COMMIT_SHA]: {
          [COVERAGE_ENGINE_PATH]: CHANGED_ENGINE_BLOB,
          [COVERAGE_HARNESS_PATH]: CHANGED_HARNESS_BLOB,
        },
      },
      changedFiles: promotionFiles,
      pullFilesByNumber: {
        63: COVERAGE_ALLOWED_PATHS,
        64: promotionFiles,
      },
      pullsByNumber: { 63: sourcePull },
      openPulls: openPulls ?? [promotionPull],
      coverageAuthorizations: [authorization],
      commitStatusesByRef: {
        [BASE_SHA]: sourceReceipt,
        [MERGE_SHA]: [
          qualityTransitionStatus({
            context: "trusted-quality-transition/dev",
          }),
        ],
        [PROMOTION_MERGE_SHA]: [
          qualityTransitionStatus({
            id: 910,
            description: transitionDescription({
              number: promotionPull.number,
              binding: promotionRun.id,
              contentFingerprint: sourceFingerprint(
                promotionPull.head.sha,
                promotionPull.base.sha,
              ),
            }),
            target_url: workflowRunUrl(400),
          }),
        ],
        [SOURCE_MERGE_COMMIT_SHA]: promotionReceipt,
      },
      branchShas: {
        master: BASE_SHA,
        dev: PROMOTION_HEAD_SHA,
        ...branchShaOverrides,
      },
      workflowRunsById: {
        100: policyRun({
          id: 100,
          pull: sourcePull,
          event: "pull_request_target",
          createdAt: "2026-09-02T09:00:00.000Z",
        }),
        102: sourceRun,
        301: policyRun({
          id: 301,
          pull: sourcePull,
          event: "workflow_run",
          createdAt: "2026-09-02T10:06:00.000Z",
        }),
        400: policyRun({
          id: 400,
          pull: promotionPull,
          event: "pull_request_target",
          createdAt: "2026-09-02T09:00:00.000Z",
        }),
      },
      comparisonsByBasehead: {
        [`${BASE_SHA}...${MERGE_SHA}`]: {
          status: "ahead",
          mergeBase: BASE_SHA,
        },
        [`${HEAD_SHA}...${MERGE_SHA}`]: {
          status: "ahead",
          mergeBase: HEAD_SHA,
        },
        [`${BASE_SHA}...${PROMOTION_HEAD_SHA}`]: {
          status: "ahead",
          mergeBase: BASE_SHA,
        },
        [`${SOURCE_MERGE_COMMIT_SHA}...${PROMOTION_HEAD_SHA}`]: {
          status: "ahead",
          mergeBase: SOURCE_MERGE_COMMIT_SHA,
        },
        ...comparisonsByBasehead,
      },
    },
  };
}

function qualityTransitionStatus(overrides = {}) {
  return {
    id: 900,
    context: "trusted-quality-transition/master",
    state: "pending",
    description: transitionDescription({ version: 3 }),
    target_url: "https://example.invalid/example/repo/actions/runs/100",
    created_at: TRANSITION_STATUS_CREATED_AT,
    creator: ACTIONS_BOT,
    ...overrides,
  };
}

function issueEvent(overrides = {}) {
  return {
    id: 700,
    event: "labeled",
    label: { name: CLI_MANAGED_LABEL },
    created_at: PULL_UPDATED_AT,
    ...overrides,
  };
}

function workflowInheritanceFixture() {
  const workflowPath = ".github/workflows/production-build.yml";
  const sourceHead = "8".repeat(40);
  const sourceBase = "9".repeat(40);
  const sourcePull = pull({
    number: 64,
    state: "closed",
    merged: true,
    merged_at: "2026-09-02T08:30:00.000Z",
    merge_commit_sha: SOURCE_MERGE_COMMIT_SHA,
    changed_files: 1,
    head: {
      ref: "feature/lean-workflow",
      sha: sourceHead,
      repo: { full_name: "example/repo" },
    },
    base: { ref: "dev", sha: sourceBase },
  });
  const sourceRun = workflowRun({
    id: 401,
    head_sha: sourceHead,
    head_branch: sourcePull.head.ref,
    created_at: "2026-09-02T08:00:00.000Z",
    pull_requests: [{
      number: 64, head: { sha: sourceHead }, base: { sha: sourceBase },
    }],
  });
  const authority = workflowAuthorization({
    id: "inherited-source",
    pullNumber: null,
    headRef: sourcePull.head.ref,
    baseRef: "dev",
    receiptSha: ADVANCED_BASE_SHA,
  });
  return {
    currentPull: pull({
      head: {
        ref: "sync/master-ancestry",
        sha: HEAD_SHA,
        repo: { full_name: "example/repo" },
      },
      base: { ref: "dev", sha: BASE_SHA },
    }),
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [authority],
    branchShas: { master: ADVANCED_BASE_SHA, dev: BASE_SHA },
    commitsByRef: Object.fromEntries([BASE_SHA, HEAD_SHA, MERGE_SHA].map((sha) =>
      [sha, { sha, commit: { tree: { sha: "c".repeat(40) } } }],
    )),
    assetBlobsByRef: {
      [BASE_SHA]: { [workflowPath]: CHANGED_BLOB },
      [sourceBase]: { [workflowPath]: TRUSTED_BLOB },
    },
    pullsByNumber: { 64: sourcePull },
    authorizationStatuses: ["pending", "success"].map((state, index) => ({
      id: 500 + index,
      state,
      context: `trusted-workflow-authorization/${authority.id}`,
      description: `PR #64 ${workflowPath} ${CHANGED_BLOB.slice(0, 12)}`,
      target_url: workflowRunUrl(402),
      creator: ACTIONS_BOT,
      created_at: `2026-09-02T08:0${6 + index}:01.000Z`,
    })),
    workflowRunsByHeadSha: { [sourceHead]: [sourceRun] },
    workflowRunsById: {
      401: sourceRun,
      402: {
        id: 402,
        workflow_id: 201,
        path: ".github/workflows/branch-policy.yml",
        event: "workflow_run",
        head_branch: "master",
        head_sha: ADVANCED_BASE_SHA,
        repository: { full_name: "example/repo" },
        head_repository: { full_name: "example/repo" },
        html_url: workflowRunUrl(402),
        run_attempt: 1,
        status: "completed",
        conclusion: "success",
        created_at: "2026-09-02T08:06:00.000Z",
        updated_at: "2026-09-02T08:08:00.000Z",
        pull_requests: [],
      },
    },
    transitionStatuses: [
      qualityTransitionStatus({ context: "trusted-quality-transition/dev" }),
    ],
  };
}

async function execute({
  currentProtocol = false,
  protocolContexts,
  currentPull = pull(),
  currentPulls,
  eventPull = pull(),
  run = workflowRun(),
  headBlob = TRUSTED_BLOB,
  headAssetBlobs = {},
  trustedAssetBlobs = {},
  assetBlobsByRef = {},
  missingAssetPathsByRef = {},
  changedFiles = [],
  pullFilesByNumber = {},
  pullsByNumber = {},
  openPullPages,
  openPulls,
  eventName = "workflow_dispatch",
  eventAction = "edited",
  listedRuns,
  workflowRunsByHeadSha = {},
  listedTotalCount,
  workflowAuthorizations,
  coverageAuthorizations,
  authorizationNow = NOW,
  authorizationStatuses = [],
  transitionStatuses = [qualityTransitionStatus()],
  commitStatusesByRef = {},
  commitStatusPagesByRef = {},
  comparisonStatus = "identical",
  comparisonsByBasehead = {},
  branchShas = {
    master: BASE_SHA,
    dev: currentPull.base.ref === "dev" ? currentPull.base.sha : HEAD_SHA,
  },
  commitsByRef = {},
  statusSink,
  policyRunOverrides = {},
  policyRunOverridesById = {},
  branchWorkflowOverrides = {},
  qualityWorkflowOverrides = {},
  workflowRunsById = {},
  workflowJobsByRunId = {},
  workflowJobPagesByRunId = {},
  workflowJobListCalls,
  getRepository,
  eventLabelName,
  contextRunId = 101,
  issueEvents = [issueEvent()],
  issueEventPages,
  issueEventError,
  issueEventListCalls,
  pullFileListCalls,
  assetReadCalls,
  staleTransitionStatusReads = false,
  transitionStatusCreatedAt = NOW,
  workflowRunListCalls,
  statusRead,
  beforeStatusWrite,
  statusWriteResponse,
  controlSha,
  checkRuns = [],
  classifyOnly = false,
  confirmOnly = false,
  expectedKey,
  receiptIO,
} = {}) {
  const statuses = statusSink || [];
  const messages = [];
  const transitionStatusReadSnapshot = transitionStatuses.slice();
  let pullGetCount = 0;
  let createdStatusId = Math.max(
    10_000,
    ...authorizationStatuses.map(({ id }) => id || 0),
    ...transitionStatuses.map(({ id }) => id || 0),
    ...Object.values(commitStatusesByRef)
      .flat()
      .map(({ id }) => id || 0),
  );
  let createdStatusSecond = 0;
  let receiptElapsed = 0;
  const github = {
    rest: {
      issues: {
        listEvents: async ({
          owner,
          repo,
          issue_number: issueNumber,
          per_page: perPage,
          page,
        }) => {
          assert.equal(owner, "example");
          assert.equal(repo, "repo");
          assert.equal(issueNumber, 63);
          assert.equal(perPage, 100);
          issueEventListCalls?.push({ page, perPage });
          if (issueEventError) {
            throw issueEventError;
          }
          const events = issueEventPages
            ? page <= issueEventPages.length
              ? issueEventPages[page - 1]
              : []
            : issueEvents.slice((page - 1) * perPage, page * perPage);
          return { data: events };
        },
      },
      pulls: {
        get: async ({ pull_number: pullNumber }) => {
          if (pullsByNumber[pullNumber]) {
            return { data: pullsByNumber[pullNumber] };
          }
          const data = currentPulls
            ? currentPulls[
                Math.min(pullGetCount, currentPulls.length - 1)
              ]
            : currentPull;
          pullGetCount += 1;
          return { data };
        },
        list: async ({ page, per_page: perPage }) => {
          const values = openPullPages
            ? page <= openPullPages.length
              ? openPullPages[page - 1]
              : []
            : (openPulls ?? [currentPull]).slice(
                (page - 1) * perPage,
                page * perPage,
              );
          return { data: values };
        },
        listFiles: async ({
          pull_number: pullNumber,
          page,
          per_page: perPage,
        }) => {
          pullFileListCalls?.push({ page, perPage });
          const inventory =
            pullFilesByNumber[pullNumber] ?? changedFiles;
          return {
            data: inventory
              .slice((page - 1) * perPage, page * perPage)
              .map((file) =>
                typeof file === "string"
                  ? { filename: file, status: "modified" }
                  : file,
              ),
          };
        },
      },
      repos: {
        getBranch: async ({ branch }) => ({ data: {
          name: branch, protected: true, protection: {
            enabled: true, required_status_checks: {
              contexts: protocolContexts ? protocolContexts(branch)
                : branch === "dev" ? ["publish-current-pr-snapshot", "pr-quality-gates"]
                  : ["branch-policy/master", "pr-quality-gates/master"], checks: [],
            },
          },
        } }),
        get: getRepository ?? (async () => ({ data: { default_branch: "master" } })),
        getCommit: async ({ ref }) => ({
          data: commitsByRef[ref] ?? { sha: branchShas[ref] },
        }),
        getContent: async ({ path: filePath, ref }) => {
          assetReadCalls?.push({ path: filePath, ref });
          if (missingAssetPathsByRef[ref]?.includes(filePath)) {
            const error = new Error("Not Found");
            error.status = 404;
            throw error;
          }
          const trustedBlobs = {
            ".github/workflows/production-build.yml": TRUSTED_BLOB,
            [COVERAGE_ENGINE_PATH]: TRUSTED_ENGINE_BLOB,
            [COVERAGE_HARNESS_PATH]: TRUSTED_HARNESS_BLOB,
            [COVERAGE_REVIEW_PATH]: TRUSTED_REVIEW_BLOB,
            [COVERAGE_INVOCATION_PATH]: TRUSTED_INVOCATION_BLOB,
            ...trustedAssetBlobs,
          };
          const headBlobs = {
            ".github/workflows/production-build.yml": headBlob,
            ...headAssetBlobs,
          };
          const explicit = assetBlobsByRef[ref]?.[filePath];
          const sha =
            explicit ??
            ([BASE_SHA, "master"].includes(ref)
              ? trustedBlobs[filePath]
              : (headBlobs[filePath] ?? trustedBlobs[filePath]));
          assert.match(sha, /^[0-9a-f]{40}$/);
          return {
            data: {
              type: "file",
              sha,
            },
          };
        },
        createCommitStatus: async (status) => {
          statuses.push(status);
          await beforeStatusWrite?.(status);
          createdStatusId += 1;
          createdStatusSecond += 1;
          const storedStatus = {
            ...status,
            id: createdStatusId,
            description: status.description ?? null,
            target_url: status.target_url ?? null,
            created_at:
              `2026-09-02T11:00:${String(createdStatusSecond).padStart(2, "0")}.000Z`,
            creator: ACTIONS_BOT,
          };
          if (
            Object.prototype.hasOwnProperty.call(
              commitStatusesByRef,
              status.sha,
            )
          ) {
            commitStatusesByRef[status.sha].unshift(storedStatus);
          }
          if (
            status.context.startsWith("trusted-workflow-authorization/") ||
            status.context.startsWith("trusted-coverage-integration/") ||
            status.context.startsWith("trusted-coverage-promotion/")
          ) {
            authorizationStatuses.unshift(storedStatus);
          }
          if (
            status.sha === MERGE_SHA &&
            status.context.startsWith("trusted-quality-transition/")
          ) {
            transitionStatuses.unshift({
              ...storedStatus,
              created_at: transitionStatusCreatedAt,
            });
          }
          return {
            status: 201,
            data: statusWriteResponse
              ? await statusWriteResponse(storedStatus)
              : storedStatus,
          };
        },
        listCommitStatusesForRef: async ({ ref, page, request }) => {
          const explicitPages = commitStatusPagesByRef[ref];
          if (explicitPages) {
            return {
              data:
                page <= explicitPages.length
                  ? explicitPages[page - 1]
                  : [],
            };
          }
          const inventory = commitStatusesByRef[ref] ??
            (ref === MERGE_SHA
              ? staleTransitionStatusReads
                ? transitionStatusReadSnapshot
                : transitionStatuses
              : authorizationStatuses);
          const data = inventory.slice((page - 1) * 100, page * 100);
          return {
            data: statusRead
              ? await statusRead({ ref, page, request, data, statuses })
              : data,
          };
        },
        compareCommitsWithBasehead: async ({ basehead }) => {
          const [base] = basehead.split("...");
          assert.match(base, /^[0-9a-f]{40}$/);
          const explicit = comparisonsByBasehead[basehead];
          if (explicit) {
            return {
              data: {
                status: explicit.status,
                merge_base_commit: { sha: explicit.mergeBase },
              },
            };
          }
          const isMergeSnapshotLineage =
            basehead === `${BASE_SHA}...${MERGE_SHA}` ||
            basehead === `${HEAD_SHA}...${MERGE_SHA}`;
          const mergeBase =
            basehead === `${HEAD_SHA}...${BASE_SHA}`
              ? BASE_SHA
              : base;
          return {
            data: {
              status: isMergeSnapshotLineage
                ? "ahead"
                : comparisonStatus,
              merge_base_commit: { sha: mergeBase },
            },
          };
        },
      },
      checks: {
        listForRef: async ({ ref, filter, per_page: perPage, page }) => {
          assert.equal(ref, currentPull.head.sha);
          assert.equal(filter, "all");
          return {
            data: {
              total_count: checkRuns.length,
              check_runs: checkRuns.slice((page - 1) * perPage, page * perPage),
            },
          };
        },
      },
      actions: {
        getWorkflow: async ({ workflow_id: workflowId }) => ({
          data:
            workflowId === "branch-policy.yml"
              ? {
                  id: 201,
                  path: ".github/workflows/branch-policy.yml",
                  ...branchWorkflowOverrides,
                }
              : {
                  id: 202,
                  path: ".github/workflows/production-build.yml",
                  ...qualityWorkflowOverrides,
                },
        }),
        getWorkflowRun: async ({ run_id: runId }) => {
          const relatedTransition = transitionStatuses.find(
            ({ target_url: targetUrl }) =>
              targetUrl === workflowRunUrl(runId),
          );
          const transitionAt = relatedTransition
            ? Number(relatedTransition.description?.split("|")[3])
            : Number.NaN;
          return {
            data:
              workflowRunsById[runId] ?? {
            id: runId,
            workflow_id: 201,
            path: ".github/workflows/branch-policy.yml",
            event: "pull_request_target",
            repository: { full_name: "example/repo" },
            pull_requests: [
              {
                number: 63,
                head: { sha: HEAD_SHA },
                base: { sha: BASE_SHA },
              },
            ],
            html_url:
              `https://example.invalid/example/repo/actions/runs/${runId}`,
            created_at: Number.isSafeInteger(transitionAt)
              ? new Date(transitionAt).toISOString()
              : "2026-09-02T09:00:00.000Z",
            status: "completed",
            conclusion: "success",
            ...policyRunOverrides,
            ...(policyRunOverridesById[runId] || {}),
          },
          };
        },
        listWorkflowRuns: async ({ page, per_page: perPage, head_sha: headSha }) => {
          workflowRunListCalls?.push({ page, perPage });
          const runs = workflowRunsByHeadSha[headSha] ?? listedRuns ?? [run];
          return {
            data: {
              total_count: listedTotalCount ?? runs.length,
              workflow_runs: runs.slice(
                (page - 1) * perPage,
                page * perPage,
              ),
            },
          };
        },
        listJobsForWorkflowRunAttempt: async ({
          run_id: runId,
          attempt_number: attemptNumber,
          page,
          per_page: perPage,
        }) => {
          workflowJobListCalls?.push({
            runId,
            attemptNumber,
            page,
            perPage,
          });
          const explicitPages = workflowJobPagesByRunId[runId];
          if (explicitPages) {
            return {
              data:
                page <= explicitPages.length
                  ? explicitPages[page - 1]
                  : explicitPages[explicitPages.length - 1],
            };
          }
          const jobs = workflowJobsByRunId[runId] ?? [
            workflowJob({
              run_id: runId,
              run_attempt: attemptNumber,
              head_sha:
                workflowRunsById[runId]?.head_sha ??
                (runId === run.id ? run.head_sha : HEAD_SHA),
            }),
          ];
          return {
            data: {
              total_count: jobs.length,
              jobs: jobs.slice(
                (page - 1) * perPage,
                page * perPage,
              ),
            },
          };
        },
      },
    },
  };
  const core = {
    info: (message) => messages.push(message),
    setFailed: (message) => messages.push(`FAILED: ${message}`),
  };
  // Mirror actions/github-script: repo is a prototype getter, not an own property.
  class ActionsContext {
    get repo() {
      return { owner: "example", repo: "repo" };
    }
  }
  const context = Object.assign(new ActionsContext(), {
    eventName,
    payload:
      eventName === "workflow_run"
        ? { workflow_run: run }
        : eventName === "workflow_dispatch"
          ? { inputs: { pr_number: "63" } }
          : {
              action: eventAction,
              pull_request: eventPull,
              ...((eventAction === "labeled" ||
                eventAction === "unlabeled") && {
                label: { name: eventLabelName ?? CLI_MANAGED_LABEL },
              }),
            },
    runId: contextRunId,
    serverUrl: "https://example.invalid",
  });

  const policyArguments = {
    github,
    context,
    core,
    authorizationNow,
    receiptIO: receiptIO ?? {
      now: () => receiptElapsed,
      wait: async (milliseconds) => { receiptElapsed += milliseconds; },
    },
  };
  if (workflowAuthorizations !== undefined) {
    policyArguments.workflowAuthorizations = workflowAuthorizations;
  }
  if (coverageAuthorizations !== undefined) {
    policyArguments.coverageAuthorizations = coverageAuthorizations;
  }
  if (controlSha !== undefined) policyArguments.controlSha = controlSha;
  let policyResult;
  if (classifyOnly) {
    policyResult = await publishPrPolicy.classifyReportedLabelFailure(policyArguments);
  } else if (confirmOnly) {
    policyResult = await publishPrPolicy.confirmReportedLabelFailure({
      ...policyArguments,
      expectedKey,
    });
  } else {
    policyResult = await (currentProtocol ? publishPrPolicy : publishPrPolicy.publishLegacy)(policyArguments);
  }
  return { statuses, messages, policyResult };
}

async function testReceiptReadback() {
  const scenarios = [
    () => {
      const ledger = [];
      const authorization = workflowAuthorization();
      return {
        ledger,
        initialScans: 1,
        resumable: true,
        anchor: HEAD_SHA,
        context: `trusted-workflow-authorization/${authorization.id}`,
        options: {
          eventName: "workflow_run",
          headBlob: CHANGED_BLOB,
          workflowAuthorizations: [authorization],
          authorizationStatuses: ledger,
        },
      };
    },
    () => {
      const ledger = [];
      const authorization = coverageAuthorization();
      return {
        ledger,
        initialScans: 2,
        anchor: BASE_SHA,
        context: publishPrPolicy.coverageAuthorizationContext(
          authorization,
          "integration",
        ),
        options: {
          eventName: "workflow_run",
          currentPull: coverageSourcePull(),
          headAssetBlobs: {
            [COVERAGE_ENGINE_PATH]: CHANGED_ENGINE_BLOB,
            [COVERAGE_HARNESS_PATH]: CHANGED_HARNESS_BLOB,
          },
          changedFiles: COVERAGE_ALLOWED_PATHS,
          coverageAuthorizations: [authorization],
          authorizationStatuses: ledger,
          transitionStatuses: [
            qualityTransitionStatus({ context: "trusted-quality-transition/dev" }),
          ],
        },
      };
    },
    () => {
      const fixture = coveragePromotionFixture();
      return {
        ledger: fixture.promotionReceipt,
        initialScans: 2,
        initialReceiptAnchor: BASE_SHA,
        anchor: SOURCE_MERGE_COMMIT_SHA,
        context: publishPrPolicy.coverageAuthorizationContext(
          fixture.authorization,
          "promotion",
        ),
        options: fixture.options,
      };
    },
  ];
  const receiptWrites = (result, fixture) =>
    result.statuses.filter(({ context }) => context === fixture.context);
  const qualityWrites = (result) =>
    result.statuses.filter(({ context }) => context.startsWith("pr-quality-gates/"));
  const assertFailure = (result) => {
    assert(qualityWrites(result).length > 0, result.messages.join("\n"));
    assert(
      qualityWrites(result).every(({ state }) => state !== "success"),
      result.messages.join("\n"),
    );
  };
  const assertSuccess = (result, fixture) => {
    assert(qualityWrites(result).length > 0, result.messages.join("\n"));
    assert(
      qualityWrites(result).every(({ state }) => state === "success"),
      result.messages.join("\n"),
    );
    assert.deepEqual(
      receiptWrites(result, fixture).map(({ state }) => state),
      ["pending", "success"],
    );
  };
  const unrelated = Array.from({ length: 100 }, (_, index) => ({
    id: index + 1,
    context: `unrelated-${index}`,
    state: "success",
    description: null,
    target_url: null,
    created_at: NOW,
    creator: ACTIONS_BOT,
  }));

  for (const makeFixture of scenarios) {
    const delayed = makeFixture();
    const reads = [0, 0, 0];
    const delayedResult = await execute({
      ...delayed.options,
      statusRead: ({ ref, request, data, statuses }) => {
        if (ref !== delayed.anchor) return data;
        const phase = delayed.ledger.length;
        if (request) reads[phase] += 1;
        assert(!statuses.some(
          ({ context, state }) =>
            context.startsWith("pr-quality-gates/") && state === "success",
        ));
        if (phase && reads[phase] < 5) {
          return phase === 2 && reads[phase] % 2
            ? data.filter(({ state }) =>
                state === (reads[phase] === 1 ? "success" : "pending"))
            : [];
        }
        return data;
      },
    });
    assertSuccess(delayedResult, delayed);

    const initialDeadline = makeFixture();
    let initialElapsed = 0;
    let firstReceiptSignal;
    let observedInitialReceipt = false;
    const initialDeadlineResult = await execute({
      ...initialDeadline.options,
      receiptIO: { now: () => initialElapsed },
      statusRead: ({ ref, request, data }) => {
        if (
          !observedInitialReceipt &&
          ref === (initialDeadline.initialReceiptAnchor ?? initialDeadline.anchor)
        ) {
          observedInitialReceipt = true;
          firstReceiptSignal = request?.signal;
          initialElapsed += 31_000;
        }
        return data;
      },
    });
    assert(observedInitialReceipt);
    assertFailure(initialDeadlineResult);
    assert(firstReceiptSignal instanceof AbortSignal);
    assert.equal(initialDeadline.ledger.length, 0);
    assert.equal(receiptWrites(initialDeadlineResult, initialDeadline).length, 0);
    assert(initialDeadlineResult.messages.some(
      (message) => message.includes("deadline exhausted"),
    ));
    assert.deepEqual(reads, [delayed.initialScans, 5, 5]);

    const initialCancellation = makeFixture();
    let cancellationElapsed = 0;
    let initialReceiptReads = 0;
    let initialAborted = false;
    const requestTimeouts = [];
    const keepAlive = setTimeout(() => {}, 1_000);
    let initialCancellationResult;
    try {
      initialCancellationResult = await execute({
        ...initialCancellation.options,
        receiptIO: {
          now: () => cancellationElapsed,
          signal: (milliseconds) => {
            requestTimeouts.push(milliseconds);
            return AbortSignal.timeout(milliseconds);
          },
        },
        statusRead: async ({ request, data }) => {
          if (!request) return data;
          initialReceiptReads += 1;
          if (initialReceiptReads === 1) {
            cancellationElapsed = 29_980;
            return data;
          }
          await new Promise((resolve, reject) => {
            const abort = () => {
              initialAborted = request.signal.aborted;
              cancellationElapsed = 30_000;
              reject(request.signal.reason);
            };
            if (request.signal.aborted) abort();
            else request.signal.addEventListener("abort", abort, { once: true });
          });
          assert.fail("initial receipt scan must be cancelled");
        },
      });
    } finally {
      clearTimeout(keepAlive);
    }
    assertFailure(initialCancellationResult);
    assert.equal(initialAborted, true);
    assert.deepEqual(requestTimeouts, [5_000, 20]);
    assert.equal(initialCancellation.ledger.length, initialCancellation.initialScans === 1 ? 1 : 0);

    for (const hiddenPhase of [1, 2]) {
      const hidden = makeFixture();
      let hiddenReads = 0;
      const result = await execute({
        ...hidden.options,
        statusRead: ({ ref, request, data }) => {
          if (ref === hidden.anchor && request && hidden.ledger.length === hiddenPhase) {
            hiddenReads += 1;
            return [];
          }
          return data;
        },
      });
      assertFailure(result);
      assert.equal(hiddenReads, 5);
      assert.equal(hidden.ledger.length, hiddenPhase);
      assert.equal(receiptWrites(result, hidden).length, hiddenPhase);
      const replay = await execute(hidden.options);
      if (hidden.resumable && hiddenPhase === 2) {
        assert(
          qualityWrites(replay).every(({ state }) => state === "success"),
          replay.messages.join("\n"),
        );
      } else {
        assertFailure(replay);
      }
      assert.equal(receiptWrites(replay, hidden).length, 0);
      assert.equal(hidden.ledger.length, hiddenPhase);
    }

    const paginated = makeFixture();
    const pages = [];
    const paginatedResult = await execute({
      ...paginated.options,
      statusRead: ({ ref, page, request, data }) => {
        if (ref !== paginated.anchor || !request) return data;
        pages.push([paginated.ledger.length, page]);
        return [...unrelated, ...paginated.ledger]
          .slice((page - 1) * 100, page * 100);
      },
    });
    assertSuccess(paginatedResult, paginated);
    assert.deepEqual(pages, [
      ...Array.from({ length: paginated.initialScans }, () => [[0, 1], [0, 2]]).flat(),
      [1, 1], [1, 2], [2, 1], [2, 2],
    ]);

    for (const failedPhase of [0, 1]) {
      const interrupted = makeFixture();
      const attemptedPages = [];
      let failures = 0;
      const result = await execute({
        ...interrupted.options,
        statusRead: ({ ref, page, request, data }) => {
          if (ref !== interrupted.anchor || !request) return data;
          if (interrupted.ledger.length === failedPhase) {
            attemptedPages.push(page);
            if (page === 2 && failures === 0) {
              failures += 1;
              throw Object.assign(new Error("interrupted inventory"), { status: 503 });
            }
          }
          return [...unrelated, ...interrupted.ledger]
            .slice((page - 1) * 100, page * 100);
        },
      });
      if (failedPhase === 0) {
        assertFailure(result);
        assert.equal(interrupted.ledger.length, 0);
        assert.deepEqual(attemptedPages, [1, 2]);
      } else {
        assertSuccess(result, interrupted);
        assert.deepEqual(attemptedPages, [1, 2, 1, 2]);
      }
    }

    const malformedPage = makeFixture();
    const malformedResult = await execute({
      ...malformedPage.options,
      statusRead: ({ ref, page, request, data }) => {
        if (ref !== malformedPage.anchor || !request || malformedPage.ledger.length !== 1) {
          return data;
        }
        return page === 1 ? unrelated : [{ id: "invalid" }];
      },
    });
    assertFailure(malformedResult);
    assert.equal(malformedPage.ledger.length, 1);

    for (const mutate of [
      (row) => ({ ...row, id: row.id + 100 }),
      (row) => ({ ...row, state: "failure" }),
      (row) => ({ ...row, description: "different claim" }),
      (row) => ({ ...row, target_url: workflowRunUrl(999) }),
      (row) => ({ ...row, created_at: "2026-09-02T11:30:00.000Z" }),
      (row) => ({ ...row, creator: { id: 42, login: "other", type: "User" } }),
      (row) => ({ ...row, created_at: "malformed" }),
    ]) {
      const conflict = makeFixture();
      let observations = 0;
      const result = await execute({
        ...conflict.options,
        statusRead: ({ ref, request, data }) => {
          if (ref !== conflict.anchor || !request || conflict.ledger.length !== 1) {
            return data;
          }
          observations += 1;
          return [mutate(data[0])];
        },
      });
      assertFailure(result);
      assert.equal(observations, 1);
      assert.equal(receiptWrites(result, conflict).length, 1);
    }

    const duplicate = makeFixture();
    const duplicateResult = await execute({
      ...duplicate.options,
      statusRead: ({ ref, request, data }) =>
        ref === duplicate.anchor && request && duplicate.ledger.length === 1
          ? [data[0], data[0]]
          : data,
    });
    assertFailure(duplicateResult);
    assert(duplicateResult.messages.some((message) => message.includes("duplicate IDs")));

    const earlyConflict = makeFixture();
    const conflictPages = [];
    const earlyConflictResult = await execute({
      ...earlyConflict.options,
      statusRead: ({ ref, page, request, data }) => {
        if (ref !== earlyConflict.anchor || !request || earlyConflict.ledger.length !== 1) {
          return data;
        }
        conflictPages.push(page);
        if (page === 1) {
          return [...unrelated.slice(0, 99), { ...data[0], id: 999 }];
        }
        throw Object.assign(new Error("later page unavailable"), { status: 503 });
      },
    });
    assertFailure(earlyConflictResult);
    assert.deepEqual(conflictPages, [1]);

    for (const fault of [
      { status: 408 }, { status: 429 }, { status: 500 },
      { status: 502 }, { status: 503 }, { status: 504 },
      { code: "ECONNRESET" }, { code: "ETIMEDOUT" },
      { name: "AbortError" }, { name: "TimeoutError" },
    ]) {
      const transient = makeFixture();
      let failures = 0;
      const result = await execute({
        ...transient.options,
        statusRead: ({ ref, request, data }) => {
          if (ref === transient.anchor && request && transient.ledger.length === 1 && failures < 2) {
            failures += 1;
            throw Object.assign(new Error("transient receipt read"), fault);
          }
          return data;
        },
      });
      assertSuccess(result, transient);
      assert.equal(failures, 2);
    }

    for (const status of [401, 403, 404, 422, 501]) {
      const forbidden = makeFixture();
      let failures = 0;
      const result = await execute({
        ...forbidden.options,
        statusRead: ({ ref, request, data }) => {
          if (ref === forbidden.anchor && request && forbidden.ledger.length === 1) {
            failures += 1;
            throw Object.assign(new Error(`receipt GET ${status}`), {
              status,
              code: "ECONNRESET",
            });
          }
          return data;
        },
      });
      assertFailure(result);
      assert.equal(failures, 1);
      assert.equal(receiptWrites(result, forbidden).length, 1);
      assert(result.messages.some((message) => message.includes(`receipt GET ${status}`)));
    }

    const failedEntry = makeFixture();
    let entryReads = 0;
    const entryResult = await execute({
      ...failedEntry.options,
      statusRead: ({ ref, request, data }) => {
        if (ref === failedEntry.anchor && request) {
          entryReads += 1;
          throw Object.assign(new Error("entry read failed"), { status: 503 });
        }
        return data;
      },
    });
    assertFailure(entryResult);
    assert.equal(entryReads, 1);
    assert.equal(receiptWrites(entryResult, failedEntry).length, 0);

    for (const phase of ["pending", "success"]) {
      for (const response of [
        () => { throw Object.assign(new Error("lost POST response"), { code: "ECONNRESET" }); },
        () => null,
        (row) => ({ ...row, id: 0 }),
        (row) => ({ ...row, creator: { ...ACTIONS_BOT, id: 42 } }),
        (row) => ({ ...row, state: phase === "pending" ? "success" : "pending" }),
        (row) => ({ ...row, created_at: "invalid" }),
        (row) => ({ ...row, created_at: "2026-09-02T10:00:00.000Z" }),
        (row) => ({ ...row, target_url: workflowRunUrl(999) }),
      ]) {
        const ambiguous = makeFixture();
        const result = await execute({
          ...ambiguous.options,
          statusWriteResponse: (row) =>
            row.context === ambiguous.context && row.state === phase ? response(row) : row,
        });
        assertFailure(result);
        const writes = phase === "pending" ? 1 : 2;
        assert.equal(ambiguous.ledger.length, writes);
        assert.equal(receiptWrites(result, ambiguous).length, writes);
        const replay = await execute(ambiguous.options);
        if (ambiguous.resumable && phase === "success") {
          assert(
            qualityWrites(replay).every(({ state }) => state === "success"),
            replay.messages.join("\n"),
          );
        } else {
          assertFailure(replay);
        }
        assert.equal(receiptWrites(replay, ambiguous).length, 0);
      }
    }

    const rejected = makeFixture();
    const rejectedResult = await execute({
      ...rejected.options,
      beforeStatusWrite: (row) => {
        if (row.context === rejected.context) {
          throw Object.assign(new Error("receipt POST rejected"), { status: 403 });
        }
      },
    });
    assertFailure(rejectedResult);
    assert.equal(rejected.ledger.length, 0);
    assert.equal(receiptWrites(rejectedResult, rejected).length, 1);
  }

  const deadline = scenarios[0]();
  let elapsed = 0;
  let requestLimit;
  const limits = [];
  const deadlineResult = await execute({
    ...deadline.options,
    receiptIO: {
      now: () => elapsed,
      wait: async (milliseconds) => { elapsed += milliseconds; },
      signal: (milliseconds) => {
        requestLimit = milliseconds;
        limits.push(milliseconds);
        return AbortSignal.timeout(milliseconds);
      },
    },
    statusRead: ({ ref, request, data }) => {
      if (ref === deadline.anchor && request && deadline.ledger.length === 1) {
        elapsed += requestLimit;
        return [];
      }
      return data;
    },
  });
  assertFailure(deadlineResult);
  assert.equal(elapsed, 30_000);
  assert.equal(limits.at(-1), 2_000);
  assert.equal(deadline.ledger.length, 1);
  assert(deadlineResult.messages.some((message) => message.includes("deadline exhausted")));

  const sharedDeadline = scenarios[0]();
  elapsed = 0;
  const sharedReads = [0, 0, 0];
  let advancedDuringRevalidation = false;
  const sharedResult = await execute({
    ...sharedDeadline.options,
    receiptIO: {
      now: () => elapsed,
      wait: async (milliseconds) => { elapsed += milliseconds; },
    },
    statusRead: ({ ref, request, data }) => {
      const phase = sharedDeadline.ledger.length;
      if (phase === 1 && ref === MERGE_SHA && !advancedDuringRevalidation) {
        elapsed += 15_000;
        advancedDuringRevalidation = true;
      }
      if (ref === sharedDeadline.anchor && request) {
        sharedReads[phase] += 1;
        if (phase && sharedReads[phase] < 5) return [];
      }
      return data;
    },
  });
  assertSuccess(sharedResult, sharedDeadline);
  assert.equal(sharedDeadline.ledger.length, 2);
  assert.deepEqual(sharedReads, [1, 5, 5]);

  const cancelled = scenarios[0]();
  elapsed = 0;
  let aborted = false;
  const keepAlive = setTimeout(() => {}, 1_000);
  let cancelledResult;
  try {
    cancelledResult = await execute({
      ...cancelled.options,
      receiptIO: { now: () => elapsed },
      statusRead: async ({ ref, request, data }) => {
        if (ref !== cancelled.anchor || !request) return data;
        if (cancelled.ledger.length === 0) {
          elapsed = 29_980;
          return data;
        }
        if (cancelled.ledger.length !== 1) return data;
        await new Promise((resolve, reject) => {
          const abort = () => {
            aborted = request.signal.aborted;
            elapsed = 30_000;
            reject(request.signal.reason);
          };
          if (request.signal.aborted) abort();
          else request.signal.addEventListener("abort", abort, { once: true });
        });
        assert.fail("cancelled receipt GET cannot complete");
      },
    });
  } finally {
    clearTimeout(keepAlive);
  }
  assertFailure(cancelledResult);
  assert.equal(aborted, true);
  assert.equal(cancelled.ledger.length, 1);

  for (const retryAfter of ["3", "30", "invalid"]) {
    const limited = scenarios[0]();
    const waits = [];
    elapsed = 0;
    let failures = 0;
    const result = await execute({
      ...limited.options,
      receiptIO: {
        now: () => elapsed,
        wait: async (milliseconds) => { waits.push(milliseconds); elapsed += milliseconds; },
      },
      statusRead: ({ ref, request, data }) => {
        if (ref === limited.anchor && request && limited.ledger.length === 1 && failures === 0) {
          failures += 1;
          throw Object.assign(new Error("rate limited"), {
            status: 429,
            response: { headers: { "retry-after": retryAfter } },
          });
        }
        return data;
      },
    });
    if (retryAfter === "3") {
      assertSuccess(result, limited);
      assert.deepEqual(waits, [3_000]);
    } else {
      assertFailure(result);
      assert.deepEqual(waits, []);
    }
  }

  const expiry = "2026-09-02T12:00:10.000Z";
  for (const expiredPhase of [0, 1, 2]) {
    const expiring = scenarios[0]();
    let clock = NOW;
    let claiming = false;
    expiring.options.workflowAuthorizations[0].expiresAt = expiry;
    const result = await execute({
      ...expiring.options,
      authorizationNow: () => clock,
      statusRead: ({ ref, request, data }) => {
        if (ref === expiring.anchor && request) {
          claiming = true;
          if (expiredPhase === 2 && expiring.ledger.length === 2) clock = expiry;
        }
        if (claiming && ref === MERGE_SHA && expiring.ledger.length === expiredPhase) {
          clock = expiry;
        }
        return data;
      },
    });
    assertFailure(result);
    assert.equal(expiring.ledger.length, expiredPhase);
  }

  const betweenTargets = scenarios[0]();
  betweenTargets.options.workflowAuthorizations[0].expiresAt = expiry;
  let clock = NOW;
  const published = [];
  await assert.rejects(execute({
    ...betweenTargets.options,
    authorizationNow: () => clock,
    statusSink: published,
    statusWriteResponse: (row) => {
      if (row.context.startsWith("pr-quality-gates/") && row.state === "success") clock = expiry;
      return row;
    },
  }), /workflow authorization is stale or expired/);
  assert.equal(betweenTargets.ledger.length, 2);
  for (const sha of [HEAD_SHA, MERGE_SHA]) {
    assert.equal(published.filter(
      (row) => row.sha === sha && row.context.startsWith("pr-quality-gates/"),
    ).at(-1).state, "pending");
  }

  const metadataOnly = scenarios[0]();
  let metadataChanged = false;
  const metadataPull = pull();
  const metadataResult = await execute({
    ...metadataOnly.options,
    currentPull: metadataPull,
    statusRead: ({ ref, request, data }) => {
      if (
        ref === metadataOnly.anchor &&
        request &&
        metadataOnly.ledger.length === 1 &&
        !metadataChanged
      ) {
        metadataChanged = true;
        metadataPull.title = "Updated title";
        metadataPull.body = "Updated evidence";
      }
      return data;
    },
  });
  assert(metadataChanged);
  assertSuccess(metadataResult, metadataOnly);

  for (const phase of [1, 2]) {
    for (const field of ["head", "base", "merge", "labels", "run", "transition", "workflow", "control"]) {
      const drift = scenarios[0]();
      const currentPull = pull();
      const run = workflowRun();
      const transitions = [
        qualityTransitionStatus({
          description: transitionDescription({ version: 4 }),
        }),
      ];
      const branches = { master: BASE_SHA, dev: HEAD_SHA };
      const blobs = {};
      const statuses = [];
      let changed = false;
      const execution = execute({
        ...drift.options,
        currentPull,
        run,
        listedRuns: [run],
        transitionStatuses: transitions,
        branchShas: branches,
        assetBlobsByRef: blobs,
        statusSink: statuses,
        statusRead: ({ ref, request, data }) => {
          if (ref === drift.anchor && request && drift.ledger.length === phase && !changed) {
            changed = true;
            if (field === "head") currentPull.head.sha = ADVANCED_BASE_SHA;
            if (field === "base") currentPull.base.sha = ADVANCED_BASE_SHA;
            if (field === "merge") currentPull.merge_commit_sha = ADVANCED_BASE_SHA;
            if (field === "labels") {
              currentPull.labels = [{ name: CLI_MANAGED_LABEL }];
              currentPull.updated_at = timestampAfter(
                PULL_UPDATED_AT,
                1000,
              );
            }
            if (field === "run") run.conclusion = "failure";
            if (field === "transition") transitions[0].description = transitionDescription({ binding: 103 });
            if (field === "workflow") blobs.master = { ".github/workflows/production-build.yml": CHANGED_BLOB };
            if (field === "control") branches.master = ADVANCED_BASE_SHA;
          }
          return data;
        },
      });
      if (["head", "base", "merge"].includes(field)) {
        await assert.rejects(execution, /changed|snapshot|expected=/);
      } else if (field === "labels") {
        assertSuccess(await execution, drift);
      } else {
        assertFailure(await execution);
      }
      assert(changed);
      if (field === "labels") {
        assert(
          drift.ledger.length >= phase && drift.ledger.length <= phase + 1,
          `${field} metadata refresh at ${phase}`,
        );
      } else {
        assert.equal(drift.ledger.length, phase, `${field} drift at ${phase}`);
      }
      if (field !== "labels") {
        assert(!statuses.some(
          ({ context, state }) => context.startsWith("pr-quality-gates/") && state === "success",
        ));
      }
    }
  }

  for (const phase of [1, 2]) {
    const legacyDrift = scenarios[0]();
    const currentPull = pull();
    const statuses = [];
    let restored = false;
    await assert.rejects(execute({
      ...legacyDrift.options,
      currentPull,
      statusSink: statuses,
      statusRead: ({ ref, request, data }) => {
        if (
          ref === legacyDrift.anchor &&
          request &&
          legacyDrift.ledger.length === phase &&
          !restored
        ) {
          restored = true;
          currentPull.labels = [{ name: CLI_MANAGED_LABEL }];
          currentPull.labels = [];
          currentPull.updated_at = timestampAfter(PULL_UPDATED_AT, 1_000);
        }
        return data;
      },
    }), /legacy label snapshot changed/);
    assert(restored);
    assert.equal(legacyDrift.ledger.length, phase);
    assert(!statuses.some(
      (row) => row.context.startsWith("pr-quality-gates/") &&
        row.state === "success",
    ));
  }

  const changedIntegration = scenarios[2]();
  const changedIntegrationResult = await execute({
    ...changedIntegration.options,
    statusRead: ({ ref, request, data }) => {
      if (ref === changedIntegration.anchor && request && changedIntegration.ledger.length === 1) {
        changedIntegration.options.commitStatusesByRef[BASE_SHA][0].target_url =
          workflowRunUrl(999);
      }
      return data;
    },
  });
  assertFailure(changedIntegrationResult);
  assert.equal(changedIntegration.ledger.length, 1);

  const policyAdvance = scenarios[0]();
  const advancingBranches = { master: BASE_SHA, dev: HEAD_SHA };
  const policyAdvanceResult = await execute({
    ...policyAdvance.options,
    branchShas: advancingBranches,
    statusRead: ({ ref, data }) => {
      if (ref === MERGE_SHA && policyAdvance.ledger.length === 1) {
        advancingBranches.master = ADVANCED_BASE_SHA;
      }
      return data;
    },
  });
  assertFailure(policyAdvanceResult);
  assert.equal(policyAdvance.ledger.length, 1);

  const failedInvalidation = scenarios[0]();
  failedInvalidation.options.workflowAuthorizations[0].expiresAt = expiry;
  clock = NOW;
  await assert.rejects(execute({
    ...failedInvalidation.options,
    authorizationNow: () => clock,
    statusWriteResponse: (row) => {
      if (row.context.startsWith("pr-quality-gates/") && row.state === "success") clock = expiry;
      return row;
    },
    beforeStatusWrite: (row) => {
      if (clock === expiry && row.context.startsWith("branch-policy/")) {
        throw new Error("snapshot invalidation unavailable");
      }
    },
  }), /snapshot invalidation unavailable/);
  assert.equal(failedInvalidation.ledger.length, 2);
}

async function main() {
  require("./test-source-input-selection.js")();
  await require("./test-quality-attestation.js")();
  require("./test-pr-source-snapshot.js");
  await require("./test-source-quality.js")();
  await require("./test-consume-source-quality.js")();
  await require("./test-publish-full-quality.js")();
  for (const base of ["dev", "master"]) {
    const currentPull = pull();
    currentPull.base.ref = base;
    currentPull.head.ref = base === "dev" ? "feature" : "dev";
    const published = await execute({
      currentProtocol: true, currentPull,
      transitionStatuses: [qualityTransitionStatus({ context: `trusted-quality-transition/${base}` })],
    });
    assert.equal(published.statuses.filter((row) => row.context === `pr-quality-gates/${base}`).at(-1)?.state,
      "success", published.messages.join("\n"));
    const output = execFileSync("bash", [
      path.resolve(__dirname, "../../infra/azure/agents/test-pr-validation-stan.sh"),
    ], {
      encoding: "utf8", timeout: 30_000, maxBuffer: 1024 * 1024,
      env: {
        ...process.env, STUB_PROTOCOL: base === "dev" ? "legacy-dev" : "legacy",
        STUB_BASE_REF: base, STUB_HEAD_REF: currentPull.head.ref,
        STUB_BRANCH_EVENT: "workflow_dispatch", STUB_BRANCH_UPSTREAM_ID: "63",
        STUB_PUBLISHED_STATUSES: JSON.stringify(published.statuses),
      },
    });
    assert.match(output, /published_status_compatibility=PASS/);
    const completion = await execute({
      currentProtocol: true, currentPull, eventName: "workflow_run",
      transitionStatuses: [qualityTransitionStatus({ context: `trusted-quality-transition/${base}` })],
    });
    assert.equal(completion.statuses.filter((row) => row.context === `pr-quality-gates/${base}`).at(-1)?.state,
      "success", completion.messages.join("\n"));
  }
  for (const readFails of [false, true]) {
    const statuses = [];
    let published = false;
    await assert.rejects(execute({
      currentProtocol: true, statusSink: statuses,
      beforeStatusWrite: () => { published = true; },
      protocolContexts: () => {
        if (published && readFails) throw new Error("Protection read failed");
        return ["branch-policy/master", published ? "source-quality-v2/master" : "pr-quality-gates/master"];
      },
    }), /protocol changed|Protection read failed/);
    for (const sha of [HEAD_SHA, MERGE_SHA]) {
      for (const name of ["branch-policy/master", "pr-quality-gates/master", "source-quality-v2/master"]) {
        assert.equal(statuses.filter((row) => row.sha === sha && row.context === name).at(-1)?.state, "failure");
      }
    }
  }
  for (const readFails of [false, true]) {
    const current = pull();
    const earlier = structuredClone(current);
    earlier.head.sha = "a".repeat(40);
    earlier.merge_commit_sha = "b".repeat(40);
    const statuses = [];
    let protocolReads = 0;
    await assert.rejects(execute({
      currentProtocol: true, statusSink: statuses, currentPulls: [earlier, current],
      protocolContexts: () => {
        if (++protocolReads > 1 && readFails) throw new Error("Protection read failed");
        return ["branch-policy/master", protocolReads > 1 ? "source-quality-v2/master" : "pr-quality-gates/master"];
      },
    }), /changed during policy evaluation/);
    assert.equal(statuses.length, 0, "legacy publication must stay bound to the router snapshot");
  }
  await testReceiptReadback();
  function assertNoQualitySuccess(result) {
    assert.equal(
      result.statuses.some(
        ({ context, state }) =>
          context.startsWith("pr-quality-gates/") && state === "success",
      ),
      false,
    );
  }

  function assertQualitySuccess(result) {
    const states = result.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state);
    assert(states.length > 0);
    assert(
      states.every((state) => state === "success"),
      result.messages.join("\n"),
    );
  }

  function assertQualityFailure(result) {
    const states = result.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state);
    assert(states.length > 0);
    assert(
      states.every((state) => state === "failure"),
      `expected only quality failures, received: ${states.join(", ")}`,
    );
  }

  let repositoryReads = 0;
  const recovered = await execute({
    getRepository: async () => {
      if (++repositoryReads === 2) {
        throw Object.assign(new Error("service unavailable"), { status: 503 });
      }
      return { data: { default_branch: "master" } };
    },
  });
  assertQualitySuccess(recovered);
  assert.equal(repositoryReads, 3);
  let deniedReads = 0;
  await assert.rejects(execute({
    getRepository: async () => {
      deniedReads += 1;
      throw Object.assign(new Error("forbidden"), { status: 403 });
    },
  }), /forbidden/);
  assert.equal(deniedReads, 1);

  const allowed = await execute();
  assert.deepEqual(recovered.statuses, allowed.statuses);
  assert.deepEqual(
    allowed.statuses.map(({ context, state, sha }) => ({
      context,
      state,
      sha,
    })),
    [
      { context: "branch-policy/master", state: "success", sha: HEAD_SHA },
      { context: "branch-policy/master", state: "success", sha: MERGE_SHA },
      { context: "pr-quality-gates/master", state: "success", sha: HEAD_SHA },
      {
        context: "pr-quality-gates/master",
        state: "success",
        sha: MERGE_SHA,
      },
    ],
  );

  for (const nativeRelations of ["retained", "removed"]) {
    const fixture = workflowInheritanceFixture();
    if (nativeRelations === "removed") {
      fixture.workflowRunsById[401].pull_requests = [];
    }
    const result = await execute(fixture);
    const quality = result.statuses.filter(({ context }) =>
      context === "pr-quality-gates/dev",
    );
    assert(quality.length > 0);
    assert(quality.every(({ state }) => state === "success"), result.messages.join("\n"));
    assert.equal(fixture.authorizationStatuses.length, 2);
    assert(!result.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ), "inheritance must not claim a new receipt");
  }
  for (const [name, mutate] of [
    ["content change", (f) => { f.currentPull.changed_files = 1; }],
    ["tree drift", (f) => { f.commitsByRef[HEAD_SHA].commit.tree.sha = "d".repeat(40); }],
    ["base advance", (f) => { f.branchShas.dev = ADVANCED_BASE_SHA; }],
    ["base workflow drift", (f) => {
      f.assetBlobsByRef[BASE_SHA][".github/workflows/production-build.yml"] = TRUSTED_BLOB;
    }],
    ["merge workflow drift", (f) => {
      f.assetBlobsByRef[MERGE_SHA] = { ".github/workflows/production-build.yml": TRUSTED_BLOB };
    }],
    ["missing completed receipt", (f) => { f.authorizationStatuses.pop(); }],
    ["forged receipt", (f) => { f.authorizationStatuses[0].creator = { id: 1, login: "other", type: "User" }; }],
    ["unmerged source", (f) => { f.pullsByNumber[64].merged = false; }],
    ["wrong source branch", (f) => { f.pullsByNumber[64].head.ref = "feature/other"; }],
    ["source not integrated", (f) => {
      f.comparisonsByBasehead = {
        [`${SOURCE_MERGE_COMMIT_SHA}...${BASE_SHA}`]: { status: "diverged", mergeBase: BASE_SHA },
      };
    }],
    ["untrusted receipt publisher", (f) => { f.workflowRunsById[402].path = ".github/workflows/other.yml"; }],
    ["failed receipt publisher", (f) => { f.workflowRunsById[402].conclusion = "failure"; }],
    ["failed source quality", (f) => { f.workflowRunsById[401].conclusion = "failure"; }],
    ["source rerun", (f) => { f.workflowRunsById[401].run_attempt = 2; }],
    ["contradictory historical relation", (f) => { f.workflowRunsById[401].pull_requests[0].base.sha = HEAD_SHA; }],
    ["ambiguous source quality", (f) => {
      const run = f.workflowRunsById[401];
      f.workflowRunsByHeadSha[run.head_sha].push({
        ...run, id: 403, html_url: workflowRunUrl(403),
      });
    }],
    ["skipped source aggregate", (f) => {
      f.workflowJobsByRunId = { 401: [workflowJob({
        run_id: 401, head_sha: f.workflowRunsById[401].head_sha, conclusion: "skipped",
      })] };
    }],
    ["expired source authority", (f) => { f.authorizationNow = "2026-09-05T12:00:00.000Z"; }],
  ]) {
    const fixture = workflowInheritanceFixture();
    mutate(fixture);
    const result = await execute(fixture);
    assertNoQualitySuccess(result);
    assert(result.statuses.some(({ context, state }) =>
      context === "pr-quality-gates/dev" && state === "failure",
    ), `${name}: ${result.messages.join("\n")}`);
    assert(!result.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ), `${name}: must not write source receipts`);
  }
  const inheritedCurrentFailure = await execute({
    ...workflowInheritanceFixture(),
    run: workflowRun({ conclusion: "failure" }),
  });
  assertNoQualitySuccess(inheritedCurrentFailure);
  for (const phase of ["before-success", "after-success"]) {
    const fixture = workflowInheritanceFixture();
    let now = NOW;
    let changed = false;
    const statuses = [];
    await assert.rejects(execute({
      ...fixture,
      statusSink: statuses,
      authorizationNow: () => now,
      beforeStatusWrite: (status) => {
        const target = phase === "before-success" ? "branch-policy/dev" : "pr-quality-gates/dev";
        if (!changed && status.context === target && status.state === "success") {
          changed = true;
          now = "2026-09-05T12:00:00.000Z";
        }
      },
    }), /inherited workflow authority changed/);
    assert.equal(statuses.filter(({ context }) => context === "pr-quality-gates/dev").at(-1).state, "pending");
    assert.equal(fixture.authorizationStatuses.length, 2);
  }
  const slowInheritance = workflowInheritanceFixture();
  let inheritanceReads = 0;
  let inheritanceClock = NOW;
  await assert.rejects(execute({
    ...slowInheritance,
    authorizationNow: () => inheritanceClock,
    statusRead: ({ ref, data }) => {
      if (ref === ADVANCED_BASE_SHA && ++inheritanceReads === 2) {
        inheritanceClock = "2026-09-05T12:00:00.000Z";
      }
      return data;
    },
  }), /stale or expired/);

  const editedTransition = await execute({
    eventName: "pull_request_target",
    listedRuns: [workflowRun()],
  });
  assert.deepEqual(
    editedTransition.statuses
      .filter(
        ({ context }) =>
          !context.startsWith("trusted-quality-transition/"),
      )
      .map(({ context, state }) => ({
        context,
        state,
      })),
    [
      { context: "branch-policy/master", state: "success" },
      { context: "branch-policy/master", state: "success" },
      { context: "pr-quality-gates/master", state: "success" },
      { context: "pr-quality-gates/master", state: "success" },
    ],
  );
  assert.deepEqual(
    editedTransition.statuses
      .filter(({ context }) =>
        context.startsWith("trusted-quality-transition/"),
      )
      .map(({ state }) => state),
    [],
  );

  const managedLabels = [{ name: CLI_MANAGED_LABEL }];
  const managedLabelsFingerprint =
    publishPrPolicy.labelsFingerprint([CLI_MANAGED_LABEL]);
  const contextLabels = [
    { name: "feature:live-betting" },
    { name: "session:live-betting-2026-09-04" },
  ];
  assert.equal(
    publishPrPolicy.labelsFingerprint(contextLabels.map(({ name }) => name)),
    PULL_LABELS_FINGERPRINT,
  );
  assert.equal(
    publishPrPolicy.labelsFingerprint([
      CLI_MANAGED_LABEL,
      ...contextLabels.map(({ name }) => name),
    ]),
    managedLabelsFingerprint,
  );
  assert.notEqual(
    publishPrPolicy.labelsFingerprint(["feature:Live-Betting"]),
    PULL_LABELS_FINGERPRINT,
  );
  const featureHead = {
    ref: "feature/marker-recovery",
    sha: HEAD_SHA,
    repo: { full_name: "example/repo" },
  };
  const devBase = { ref: "dev", sha: BASE_SHA };
  const openedEventPull = pull({
    labels: [],
    head: featureHead,
    base: devBase,
  });
  const openedRacePull = pull({
    updated_at: "2026-09-02T09:00:02.000Z",
    labels: managedLabels,
    head: featureHead,
    base: devBase,
  });
  const directRaceTransitions = [];
  const directRace = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: openedEventPull,
    currentPull: openedRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: directRaceTransitions,
  });
  assertNoQualitySuccess(directRace);
  assert.equal(
    directRaceTransitions[0].description,
    transitionDescription({
      action: "opened",
      binding: 102,
    }),
  );
  assert(
    directRace.statuses
      .filter(({ context }) =>
        context.startsWith("trusted-quality-transition/"),
      )
      .every(({ sha }) => sha === MERGE_SHA),
  );
  const contextRacePull = pull({
    updated_at: "2026-09-02T09:00:02.000Z",
    labels: [...managedLabels, ...contextLabels],
    head: featureHead,
    base: devBase,
  });
  const contextRaceTransitions = [];
  const contextRace = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: openedEventPull,
    currentPull: contextRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: contextRaceTransitions,
  });
  assertNoQualitySuccess(contextRace);
  assert.equal(
    contextRaceTransitions[0].description,
    transitionDescription({
      action: "opened",
      binding: 102,
    }),
  );
  const queuedOpeningTransitions = [];
  const queuedOpening = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: pull({
      labels: managedLabels,
      head: featureHead,
      base: devBase,
      merge_commit_sha: null,
    }),
    currentPull: pull({
      labels: [...managedLabels, ...contextLabels],
      head: featureHead,
      base: devBase,
      updated_at: timestampAfter(PULL_UPDATED_AT, 17_000),
    }),
    listedRuns: [
      workflowRun({ created_at: timestampAfter(PULL_UPDATED_AT, 1_000) }),
    ],
    transitionStatuses: queuedOpeningTransitions,
  });
  assertNoQualitySuccess(queuedOpening);
  assert.equal(
    queuedOpeningTransitions[0].description,
    transitionDescription({ action: "opened", binding: 102 }),
  );

  for (const [version, restoreLabels] of [
    [3, false], [4, false], [3, true], [4, true],
  ]) {
    const publishingPull = pull();
    const publishedStatuses = [];
    let changedDuringPublication = false;
    const publication = execute({
      currentPull: publishingPull,
      transitionStatuses: [
        qualityTransitionStatus({
          description: transitionDescription({ version }),
        }),
      ],
      statusSink: publishedStatuses,
      statusWriteResponse: (row) => {
        if (
          !changedDuringPublication &&
          row.context.startsWith("pr-quality-gates/") &&
          row.state === "success"
        ) {
          changedDuringPublication = true;
          publishingPull.labels = managedLabels;
          if (restoreLabels) publishingPull.labels = [];
          publishingPull.updated_at = timestampAfter(PULL_UPDATED_AT, 20_000);
        }
        return row;
      },
    });
    if (version === 3) {
      await assert.rejects(publication, /legacy label snapshot changed/);
      for (const sha of [HEAD_SHA, MERGE_SHA]) {
        assert.equal(
          publishedStatuses.filter(
            (row) => row.sha === sha &&
              row.context.startsWith("pr-quality-gates/"),
          ).at(-1).state,
          "pending",
        );
      }
    } else {
      assertQualitySuccess(await publication);
    }
    assert(changedDuringPublication);
  }

  const contextOpeningLabelConfirmation = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: contextRacePull,
    currentPull: contextRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: contextRaceTransitions,
  });
  assert.deepEqual(
    contextOpeningLabelConfirmation.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  const cancelledLabelTransitions = [];
  await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: openedEventPull,
    currentPull: contextRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: cancelledLabelTransitions,
  });
  const cancelledLabelLedgerCalls = [];
  const cancelledLabelRecovery = await execute({
    eventName: "workflow_run",
    currentPull: contextRacePull,
    run: workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: cancelledLabelTransitions,
    issueEvents: [
      issueEvent({
        id: 701,
        created_at: "2026-09-02T09:00:01.000Z",
      }),
      issueEvent({
        id: 702,
        label: { name: "session:live-betting-2026-09-04" },
        created_at: "2026-09-02T09:00:02.000Z",
      }),
      issueEvent({
        id: 703,
        label: { name: "feature:live-betting" },
        created_at: "2026-09-02T09:00:03.000Z",
      }),
    ],
    issueEventListCalls: cancelledLabelLedgerCalls,
  });
  assert.deepEqual(
    cancelledLabelRecovery.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  assert.equal(cancelledLabelLedgerCalls.length, 0);
  assert(
    cancelledLabelTransitions.some(
      ({ description }) => transitionBinding(description) === "102",
    ),
  );
  const unavailableLedgerTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      description: transitionDescription({
        action: "opened",
        binding: null,
      }),
    }),
  ];
  const metadataNeutralRunCalls = [];
  const metadataNeutralLedgerCalls = [];
  const metadataNeutralRecovery = await execute({
    eventName: "workflow_run",
    currentPull: contextRacePull,
    transitionStatuses: unavailableLedgerTransitions,
    issueEventError: new Error("forbidden"),
    workflowRunListCalls: metadataNeutralRunCalls,
    issueEventListCalls: metadataNeutralLedgerCalls,
  });
  assert.deepEqual(
    metadataNeutralRecovery.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  assert(metadataNeutralRunCalls.length > 0);
  assert.equal(metadataNeutralLedgerCalls.length, 0);
  assert.equal(
    unavailableLedgerTransitions.some(
      ({ description }) => transitionBinding(description) === "x",
    ),
    false,
  );
  const lateLedgerTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      created_at: "2026-09-02T09:00:01.000Z",
      description: transitionDescription({
        action: "opened",
        binding: "u",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
  ];
  const lateLedgerRunCalls = [];
  const lateLedgerRecovery = await execute({
    eventName: "workflow_run",
    currentPull: contextRacePull,
    transitionStatuses: lateLedgerTransitions,
    issueEvents: [
      issueEvent({
        created_at: "2026-09-02T09:00:02.000Z",
      }),
    ],
    workflowRunListCalls: lateLedgerRunCalls,
  });
  assertQualityFailure(lateLedgerRecovery);
  assert.equal(lateLedgerRunCalls.length, 0);
  assert.equal(
    lateLedgerTransitions.filter(
      ({ description }) => transitionBinding(description) === "x",
    ).length,
    1,
  );
  const directRaceTransitionCount = directRaceTransitions.length;
  const directPreLabelManual = await execute({
    currentPull: openedRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: directRaceTransitions,
    issueEvents: [],
  });
  assertQualitySuccess(directPreLabelManual);
  assert.equal(directRaceTransitions.length, directRaceTransitionCount);
  assert.equal(
    transitionBinding(directRaceTransitions[0].description),
    "102",
  );

  const directPreLabelCompletion = await execute({
    eventName: "workflow_run",
    currentPull: openedRacePull,
    run: workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: directRaceTransitions,
    issueEvents: [],
  });
  assertQualitySuccess(directPreLabelCompletion);
  assert.equal(directRaceTransitions.length, directRaceTransitionCount);

  const directPreLabelAuthorizationStatuses = [];
  const directPreLabelAuthorizedCompletion = await execute({
    eventName: "workflow_run",
    currentPull: openedRacePull,
    run: workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({
        headRef: "feature/marker-recovery",
        baseRef: "dev",
      }),
    ],
    authorizationStatuses: directPreLabelAuthorizationStatuses,
    transitionStatuses: directRaceTransitions,
    issueEvents: [],
  });
  assertQualitySuccess(directPreLabelAuthorizedCompletion);
  assert(directPreLabelAuthorizationStatuses.length > 0);
  assert.equal(directRaceTransitions.length, directRaceTransitionCount);

  const directPreLabelOpenedReplay = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: openedEventPull,
    currentPull: openedRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: directRaceTransitions,
    issueEvents: [],
  });
  assertQualitySuccess(directPreLabelOpenedReplay);
  assert.equal(directRaceTransitions.length, directRaceTransitionCount);

  const directOpeningLabelConfirmation = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: openedRacePull,
    currentPull: openedRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: directRaceTransitions,
  });
  assert.deepEqual(
    directOpeningLabelConfirmation.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  assert.equal(directRaceTransitions.length, directRaceTransitionCount);
  assert.equal(
    transitionBinding(directRaceTransitions[0].description),
    "102",
  );
  const contextAddedPull = pull({
    updated_at: "2026-09-02T09:00:03.000Z",
    labels: [...managedLabels, ...contextLabels],
    head: featureHead,
    base: devBase,
  });
  const directContextLabelCount = directRaceTransitions.length;
  const directContextLabelRefresh = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: "feature:live-betting",
    eventPull: contextAddedPull,
    currentPull: contextAddedPull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: directRaceTransitions,
    issueEventError: new Error(
      "informational labels must not inspect the managed-label ledger",
    ),
  });
  assert.deepEqual(
    directContextLabelRefresh.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  assert.equal(directRaceTransitions.length, directContextLabelCount);
  const directRaceCompletion = await execute({
    eventName: "workflow_run",
    currentPull: contextAddedPull,
    run: workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: directRaceTransitions,
  });
  assert.deepEqual(
    directRaceCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  const confirmedDirectTransitionCount = directRaceTransitions.length;
  const directLabelReplay = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: openedRacePull,
    currentPull: openedRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: directRaceTransitions,
  });
  assert.deepEqual(
    directLabelReplay.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  assert.equal(
    directRaceTransitions.length,
    confirmedDirectTransitionCount,
  );

  const delayedConfirmedOpeningPull = pull({
    updated_at: timestampAfter(PULL_UPDATED_AT, 86_400_000),
    labels: managedLabels,
    head: featureHead,
    base: devBase,
  });
  const confirmedOpeningTombstoneCount = () =>
    directRaceTransitions.filter(
      ({ description }) =>
        transitionBinding(description) === "x",
    ).length;
  const delayedConfirmedOpenedReplay = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: openedEventPull,
    currentPull: delayedConfirmedOpeningPull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: directRaceTransitions,
  });
  assert.deepEqual(
    delayedConfirmedOpenedReplay.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  assert.equal(confirmedOpeningTombstoneCount(), 0);
  assert.equal(
    transitionBinding(directRaceTransitions[0].description),
    "102",
  );
  for (const eventName of ["workflow_dispatch", "workflow_run"]) {
    const confirmedRefresh = await execute({
      eventName,
      currentPull: delayedConfirmedOpeningPull,
      run: workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
      ],
      transitionStatuses: directRaceTransitions,
    });
    assert.deepEqual(
      confirmedRefresh.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["success"],
    );
    assert.equal(confirmedOpeningTombstoneCount(), 0);
    assert.equal(
      transitionBinding(directRaceTransitions[0].description),
      "102",
    );
  }

  const directProofOnlyTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      created_at: "2026-09-02T09:00:03.000Z",
      description: transitionDescription({
        action: "opened",
        binding: "u",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
  ];
  const directProofOnly = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: openedRacePull,
    currentPull: openedRacePull,
    listedRuns: [],
    transitionStatuses: directProofOnlyTransitions,
  });
  assertNoQualitySuccess(directProofOnly);
  assert.equal(
    transitionBinding(directProofOnlyTransitions[0].description),
    "p",
  );
  assert.equal(directProofOnlyTransitions.length, 2);

  const featureAuthorization = workflowAuthorization({
    headRef: "feature/marker-recovery",
    baseRef: "dev",
  });
  const directProofReplayCount = directProofOnlyTransitions.length;
  const directProofReplayReceipts = [];
  const directProofReplayRunCalls = [];
  const directProofReplay = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: openedRacePull,
    currentPull: openedRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
    ],
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [featureAuthorization],
    authorizationStatuses: directProofReplayReceipts,
    transitionStatuses: directProofOnlyTransitions,
    workflowRunListCalls: directProofReplayRunCalls,
  });
  assertNoQualitySuccess(directProofReplay);
  assert.equal(directProofOnlyTransitions.length, directProofReplayCount);
  assert.equal(directProofReplayRunCalls.length, 0);
  assert.equal(directProofReplayReceipts.length, 0);
  assert.equal(
    transitionBinding(directProofOnlyTransitions[0].description),
    "p",
  );

  for (const eventName of ["workflow_dispatch", "workflow_run"]) {
    const delayedBindingTransitions = directProofOnlyTransitions.map(
      (status) => ({ ...status }),
    );
    const delayedBindingRun = workflowRun({
      created_at: "2026-09-02T09:10:00.000Z",
    });
    const delayedBinding = await execute({
      eventName,
      currentPull: openedRacePull,
      run: delayedBindingRun,
      listedRuns: [delayedBindingRun],
      transitionStatuses: delayedBindingTransitions,
    });
    assert.deepEqual(
      delayedBinding.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["success"],
    );
    assert.equal(
      transitionBinding(delayedBindingTransitions[0].description),
      "102",
    );
  }

  const authorizedDirectTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      created_at: "2026-09-02T09:00:03.000Z",
      description: transitionDescription({
        action: "opened",
        binding: "u",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
  ];
  const authorizedDirectReceipts = [];
  const authorizedDirectLabel = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: openedRacePull,
    currentPull: openedRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
    ],
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [featureAuthorization],
    authorizationStatuses: authorizedDirectReceipts,
    transitionStatuses: authorizedDirectTransitions,
  });
  assertNoQualitySuccess(authorizedDirectLabel);
  assert.equal(authorizedDirectReceipts.length, 0);
  assert.equal(
    transitionBinding(authorizedDirectTransitions[0].description),
    "102",
  );
  assert.equal(
    transitionBinding(authorizedDirectTransitions[1].description),
    "p",
  );
  const authorizedDirectCompletion = await execute({
    eventName: "workflow_run",
    currentPull: openedRacePull,
    run: workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
    ],
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [featureAuthorization],
    authorizationStatuses: authorizedDirectReceipts,
    transitionStatuses: authorizedDirectTransitions,
  });
  assert.deepEqual(
    authorizedDirectCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  assert.equal(authorizedDirectReceipts.length, 2);

  for (const [eventAction, eventPull, currentPull] of [
    [
      "opened",
      openedEventPull,
      pull({
        updated_at: "2026-09-02T09:00:02.000Z",
        labels: managedLabels,
        head: { ...featureHead, sha: "3".repeat(40) },
        base: devBase,
      }),
    ],
    [
      "opened",
      openedEventPull,
      pull({
        updated_at: "2026-09-02T09:00:02.000Z",
        labels: managedLabels,
        head: featureHead,
        base: { ...devBase, sha: "4".repeat(40) },
      }),
    ],
    [
      "opened",
      openedEventPull,
      pull({
        updated_at: "2026-09-02T09:00:02.000Z",
        labels: managedLabels,
        head: {
          ...featureHead,
          repo: { full_name: "other/repo" },
        },
        base: devBase,
      }),
    ],
  ]) {
    await assert.rejects(
      execute({
        eventName: "pull_request_target",
        eventAction,
        eventPull,
        currentPull,
        transitionStatuses: [],
      }),
      /Pull request changed during policy evaluation/,
    );
  }
  const editedWithLabelMetadata = await execute({
    eventName: "pull_request_target",
    eventAction: "edited",
    eventPull: openedEventPull,
    currentPull: openedRacePull,
    transitionStatuses: [],
  });
  assertNoQualitySuccess(editedWithLabelMetadata);
  assert(
    editedWithLabelMetadata.statuses
      .filter(({ context }) => context.startsWith("trusted-quality-transition/"))
      .every(({ description }) => description.startsWith("v4|")),
  );

  const inverseTransitions = [];
  const initialOpened = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: openedEventPull,
    currentPull: openedEventPull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: inverseTransitions,
    contextRunId: 111,
  });
  assertNoQualitySuccess(initialOpened);
  const inverseLabeled = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: openedRacePull,
    currentPull: openedRacePull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: inverseTransitions,
    contextRunId: 112,
  });
  assert.equal(
    inverseTransitions[0].description,
    transitionDescription({
      version: 4,
      action: "opened",
      binding: 102,
    }),
  );
  assert.equal(
    inverseTransitions[0].target_url,
    "https://example.invalid/example/repo/actions/runs/111",
  );
  assert.deepEqual(
    inverseLabeled.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );

  const backwardsOpeningPull = pull({
    updated_at: timestampAfter(PULL_UPDATED_AT, -1),
    labels: managedLabels,
    head: featureHead,
    base: devBase,
  });
  const backwardsOpeningTransitions = [];
  const backwardsOpening = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: openedEventPull,
    currentPull: backwardsOpeningPull,
    transitionStatuses: backwardsOpeningTransitions,
  });
  assertNoQualitySuccess(backwardsOpening);
  assert(
    backwardsOpeningTransitions[0].description.startsWith("v4|"),
  );
  assert.equal(backwardsOpeningTransitions.length, 2);

  const staleDirectTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      description: transitionDescription({
        action: "opened",
        binding: null,
        contentFingerprint: PULL_CONTENT_FINGERPRINT,
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
  ];
  const staleDirectLabel = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: backwardsOpeningPull,
    currentPull: backwardsOpeningPull,
    transitionStatuses: staleDirectTransitions,
  });
  assertNoQualitySuccess(staleDirectLabel);
  assert.equal(staleDirectTransitions.length, 1);
  assert.equal(
    staleDirectTransitions[0].description,
    transitionDescription({
      action: "opened",
      binding: null,
      contentFingerprint: PULL_CONTENT_FINGERPRINT,
      labelsFingerprint: managedLabelsFingerprint,
    }),
  );

  const staleInverseTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      description: transitionDescription({
        action: "opened",
        binding: null,
        contentFingerprint: PULL_CONTENT_FINGERPRINT,
      }),
    }),
  ];
  const staleInverseLabel = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: backwardsOpeningPull,
    currentPull: backwardsOpeningPull,
    transitionStatuses: staleInverseTransitions,
  });
  assertNoQualitySuccess(staleInverseLabel);
  assert.equal(staleInverseTransitions.length, 1);
  assert.equal(
    staleInverseTransitions[0].description,
    transitionDescription({
      action: "opened",
      binding: null,
      contentFingerprint: PULL_CONTENT_FINGERPRINT,
    }),
  );

  for (const offset of [0, 1, 299_999, 300_000, 300_001]) {
    const labelTimestamp = timestampAfter(PULL_UPDATED_AT, offset);
    const boundaryPull = pull({
      updated_at: labelTimestamp,
      labels: managedLabels,
      head: featureHead,
      base: devBase,
    });
    const boundaryTransitions = [];
    const openedBoundary = await execute({
      eventName: "pull_request_target",
      eventAction: "opened",
      eventPull: openedEventPull,
      currentPull: boundaryPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
      ],
      transitionStatuses: boundaryTransitions,
    });
    assertNoQualitySuccess(openedBoundary);

    assert(
      boundaryTransitions.some(
        ({ description }) => description.startsWith("v4|"),
      ),
    );
    const directBoundaryConfirmation = await execute({
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: boundaryPull,
      currentPull: boundaryPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
      ],
      transitionStatuses: boundaryTransitions,
    });
    const qualityStates = directBoundaryConfirmation.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state);
    assert(qualityStates.length > 0);
    assert(qualityStates.every((state) => state === "success"));
  }

  for (const { offset, reconciles } of [
    { offset: 0, reconciles: true },
    { offset: 1, reconciles: true },
    { offset: 299_999, reconciles: true },
    { offset: 300_000, reconciles: true },
    { offset: 300_001, reconciles: false },
  ]) {
    const labelTimestamp = timestampAfter(PULL_UPDATED_AT, offset);
    const boundaryPull = pull({
      updated_at: labelTimestamp,
      labels: managedLabels,
      head: featureHead,
      base: devBase,
    });
    const boundaryTransitions = [
      qualityTransitionStatus({
        context: "trusted-quality-transition/dev",
        created_at: "2026-09-02T09:00:01.000Z",
        description: transitionDescription({
          action: "opened",
          binding: 102,
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
        }),
      }),
    ];
    const inverseBoundary = await execute({
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: boundaryPull,
      currentPull: boundaryPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
      ],
      transitionStatuses: boundaryTransitions,
    });

    if (reconciles) {
      assert.equal(
        boundaryTransitions[0].description,
        transitionDescription({
          action: "opened",
          binding: 102,
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
          labelsFingerprint: managedLabelsFingerprint,
        }),
      );
      const qualityStates = inverseBoundary.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state);
      assert(qualityStates.length > 0);
      assert(qualityStates.every((state) => state === "success"));
    } else {
      assert.equal(
        boundaryTransitions[0].description,
        transitionDescription({
          action: "opened",
          binding: "x",
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
          labelsFingerprint: managedLabelsFingerprint,
        }),
        `inverse opening offset ${offset} must tombstone`,
      );
      assertNoQualitySuccess(inverseBoundary);
    }
  }

  const wholeSecondTimestamp = "2026-09-02T09:00:00Z";
  const wholeSecondOpenedPull = pull({
    updated_at: wholeSecondTimestamp,
    labels: [],
    head: featureHead,
    base: devBase,
  });
  const wholeSecondManagedPull = pull({
    updated_at: wholeSecondTimestamp,
    labels: managedLabels,
    head: featureHead,
    base: devBase,
  });
  const wholeSecondDirectTransitions = [];
  const wholeSecondOpened = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: wholeSecondOpenedPull,
    currentPull: wholeSecondManagedPull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: wholeSecondDirectTransitions,
    contextRunId: 121,
  });
  assertNoQualitySuccess(wholeSecondOpened);
  assert(
    wholeSecondDirectTransitions.some(
      ({ description }) => description.startsWith("v4|"),
    ),
  );
  assert.equal(
    transitionBinding(wholeSecondDirectTransitions[0].description),
    "102",
  );
  const wholeSecondDirectCount = wholeSecondDirectTransitions.length;
  const wholeSecondDirect = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: wholeSecondManagedPull,
    currentPull: wholeSecondManagedPull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: wholeSecondDirectTransitions,
    contextRunId: 122,
  });
  const wholeSecondDirectStates = wholeSecondDirect.statuses
    .filter(({ context }) => context.startsWith("pr-quality-gates/"))
    .map(({ state }) => state);
  assert(wholeSecondDirectStates.length > 0);
  assert(wholeSecondDirectStates.every((state) => state === "success"));
  assert.equal(
    wholeSecondDirectTransitions.length,
    wholeSecondDirectCount,
  );

  const wholeSecondInverseTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      created_at: wholeSecondTimestamp,
      description: transitionDescription({
        action: "opened",
        timestamp: wholeSecondTimestamp,
        binding: 102,
        contentFingerprint: PULL_CONTENT_FINGERPRINT,
      }),
    }),
  ];
  const wholeSecondInverse = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: wholeSecondManagedPull,
    currentPull: wholeSecondManagedPull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    transitionStatuses: wholeSecondInverseTransitions,
    transitionStatusCreatedAt: wholeSecondTimestamp,
  });
  const wholeSecondInverseStates = wholeSecondInverse.statuses
    .filter(({ context }) => context.startsWith("pr-quality-gates/"))
    .map(({ state }) => state);
  assert(wholeSecondInverseStates.length > 0);
  assert(wholeSecondInverseStates.every((state) => state === "success"));
  assert.equal(
    wholeSecondInverseTransitions[0].description,
    transitionDescription({
      action: "opened",
      timestamp: wholeSecondTimestamp,
      binding: 102,
      contentFingerprint: PULL_CONTENT_FINGERPRINT,
      labelsFingerprint: managedLabelsFingerprint,
    }),
  );
  const wholeSecondInverseCount = wholeSecondInverseTransitions.length;
  const wholeSecondInverseReplayReceipts = [];
  const wholeSecondInverseReplay = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: wholeSecondManagedPull,
    currentPull: wholeSecondManagedPull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    workflowAuthorizations: [
      workflowAuthorization({
        headRef: "feature/marker-recovery",
        baseRef: "dev",
      }),
    ],
    authorizationStatuses: wholeSecondInverseReplayReceipts,
    transitionStatuses: wholeSecondInverseTransitions,
    transitionStatusCreatedAt: wholeSecondTimestamp,
  });
  assert.deepEqual(
    wholeSecondInverseReplay.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  assert.equal(
    wholeSecondInverseTransitions.length,
    wholeSecondInverseCount,
  );
  assert.equal(
    wholeSecondInverseTransitions.some(
      ({ description }) => transitionBinding(description) === "x",
    ),
    false,
  );
  assert.equal(wholeSecondInverseReplayReceipts.length, 0);

  const wholeSecondInversePendingTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      created_at: wholeSecondTimestamp,
      description: transitionDescription({
        action: "opened",
        timestamp: wholeSecondTimestamp,
        binding: null,
        contentFingerprint: PULL_CONTENT_FINGERPRINT,
      }),
    }),
  ];
  const wholeSecondInversePending = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: wholeSecondManagedPull,
    currentPull: wholeSecondManagedPull,
    listedRuns: [],
    transitionStatuses: wholeSecondInversePendingTransitions,
    transitionStatusCreatedAt: wholeSecondTimestamp,
  });
  assertNoQualitySuccess(wholeSecondInversePending);
  assert.equal(
    transitionBinding(
      wholeSecondInversePendingTransitions[0].description,
    ),
    "p",
  );
  assert.equal(
    transitionLabelsFingerprint(
      wholeSecondInversePendingTransitions[0].description,
    ),
    managedLabelsFingerprint,
  );
  const wholeSecondInversePendingCount =
    wholeSecondInversePendingTransitions.length;
  const wholeSecondInversePendingReplayCalls = [];
  const wholeSecondInversePendingReplayReceipts = [];
  const wholeSecondInversePendingReplay = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: wholeSecondManagedPull,
    currentPull: wholeSecondManagedPull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
    ],
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({
        headRef: "feature/marker-recovery",
        baseRef: "dev",
      }),
    ],
    authorizationStatuses: wholeSecondInversePendingReplayReceipts,
    transitionStatuses: wholeSecondInversePendingTransitions,
    transitionStatusCreatedAt: wholeSecondTimestamp,
    workflowRunListCalls: wholeSecondInversePendingReplayCalls,
  });
  assertNoQualitySuccess(wholeSecondInversePendingReplay);
  assert.equal(
    wholeSecondInversePendingTransitions.length,
    wholeSecondInversePendingCount,
  );
  assert.equal(
    wholeSecondInversePendingTransitions.some(
      ({ description }) => transitionBinding(description) === "x",
    ),
    false,
  );
  assert.equal(wholeSecondInversePendingReplayCalls.length, 0);
  assert.equal(wholeSecondInversePendingReplayReceipts.length, 0);

  for (const binding of [null, 102]) {
    const laterMarkerReplayTransitions = [
      qualityTransitionStatus({
        id: 901,
        context: "trusted-quality-transition/dev",
        created_at: timestampAfter(wholeSecondTimestamp, 1_000),
        description: transitionDescription({
          action: "opened",
          timestamp: wholeSecondTimestamp,
          binding,
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
      qualityTransitionStatus({
        id: 900,
        context: "trusted-quality-transition/dev",
        created_at: wholeSecondTimestamp,
        description: transitionDescription({
          action: "opened",
          timestamp: wholeSecondTimestamp,
          binding,
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
        }),
      }),
    ];
    const laterMarkerReplayReceipts = [];
    const laterMarkerReplay = await execute({
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: wholeSecondManagedPull,
      currentPull: wholeSecondManagedPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
      ],
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [
        workflowAuthorization({
          headRef: "feature/marker-recovery",
          baseRef: "dev",
        }),
      ],
      authorizationStatuses: laterMarkerReplayReceipts,
      transitionStatuses: laterMarkerReplayTransitions,
    });
    assertNoQualitySuccess(laterMarkerReplay);
    assert.equal(
      laterMarkerReplayTransitions.some(
        ({ description }) => transitionBinding(description) === "x",
      ),
      false,
    );
    assert.equal(laterMarkerReplayTransitions.length, 2);
    assert.equal(laterMarkerReplayReceipts.length, 0);
  }

  for (const binding of [null, 102]) {
    for (const offset of [1, 300_000]) {
      const laterReAddPull = pull({
        updated_at: timestampAfter(wholeSecondTimestamp, offset),
        labels: managedLabels,
        head: featureHead,
        base: devBase,
      });
      const laterReAddTransitions = [
        qualityTransitionStatus({
          id: 901,
          context: "trusted-quality-transition/dev",
          created_at: wholeSecondTimestamp,
          description: transitionDescription({
            action: "opened",
            timestamp: wholeSecondTimestamp,
            binding,
            contentFingerprint: PULL_CONTENT_FINGERPRINT,
            labelsFingerprint: managedLabelsFingerprint,
          }),
        }),
        qualityTransitionStatus({
          id: 900,
          context: "trusted-quality-transition/dev",
          created_at: wholeSecondTimestamp,
          description: transitionDescription({
            action: "opened",
            timestamp: wholeSecondTimestamp,
            binding,
            contentFingerprint: PULL_CONTENT_FINGERPRINT,
          }),
        }),
      ];
      const laterReAddCalls = [];
      const laterReAddReceipts = [];
      for (let replay = 0; replay < 2; replay += 1) {
        const laterReAdd = await execute({
          eventName: "pull_request_target",
          eventAction: "labeled",
          eventLabelName: CLI_MANAGED_LABEL,
          eventPull: laterReAddPull,
          currentPull: laterReAddPull,
          listedRuns: [
            workflowRun({
              created_at: timestampAfter(wholeSecondTimestamp, 300_001),
            }),
          ],
          headBlob: CHANGED_BLOB,
          workflowAuthorizations: [
            workflowAuthorization({
              headRef: "feature/marker-recovery",
              baseRef: "dev",
            }),
          ],
          authorizationStatuses: laterReAddReceipts,
          transitionStatuses: laterReAddTransitions,
          workflowRunListCalls: laterReAddCalls,
        });
        assertNoQualitySuccess(laterReAdd);
      }
      assert.equal(
        laterReAddTransitions.filter(
          ({ description }) => transitionBinding(description) === "x",
        ).length,
        1,
        `inverse ${binding === null ? "p" : "run"} re-add at ${offset} ms must tombstone once`,
      );
      assert.equal(laterReAddCalls.length, 0);
      assert.equal(laterReAddReceipts.length, 0);
    }
  }

  const recoveredOpeningTransitions = ({ ancestry, binding }) => {
    const confirmed = qualityTransitionStatus({
      id: 901,
      context: "trusted-quality-transition/dev",
      created_at: wholeSecondTimestamp,
      description: transitionDescription({
        action: "opened",
        timestamp: wholeSecondTimestamp,
        binding,
        contentFingerprint: PULL_CONTENT_FINGERPRINT,
        labelsFingerprint: managedLabelsFingerprint,
      }),
    });
    const predecessor =
      ancestry === "direct"
        ? qualityTransitionStatus({
            id: 900,
            context: "trusted-quality-transition/dev",
            created_at: timestampAfter(wholeSecondTimestamp, 1_000),
            description: transitionDescription({
              action: "opened",
              timestamp: wholeSecondTimestamp,
              binding: "u",
              contentFingerprint: PULL_CONTENT_FINGERPRINT,
              labelsFingerprint: managedLabelsFingerprint,
            }),
          })
        : qualityTransitionStatus({
            id: 900,
            context: "trusted-quality-transition/dev",
            created_at: wholeSecondTimestamp,
            description: transitionDescription({
              action: "opened",
              timestamp: wholeSecondTimestamp,
              binding,
              contentFingerprint: PULL_CONTENT_FINGERPRINT,
            }),
          });
    return [confirmed, predecessor];
  };
  const sameSecondManagedLabelChurn = [
    issueEvent({ id: 701, created_at: wholeSecondTimestamp }),
    issueEvent({
      id: 702,
      event: "unlabeled",
      created_at: wholeSecondTimestamp,
    }),
    issueEvent({ id: 703, created_at: wholeSecondTimestamp }),
  ];

  for (const ancestry of ["direct", "inverse"]) {
    const firstProofTransitions =
      ancestry === "direct"
        ? [
            qualityTransitionStatus({
              context: "trusted-quality-transition/dev",
              created_at: timestampAfter(wholeSecondTimestamp, 1_000),
              description: transitionDescription({
                action: "opened",
                timestamp: wholeSecondTimestamp,
                binding: "u",
                contentFingerprint: PULL_CONTENT_FINGERPRINT,
                labelsFingerprint: managedLabelsFingerprint,
              }),
            }),
          ]
        : [
            qualityTransitionStatus({
              context: "trusted-quality-transition/dev",
              created_at: wholeSecondTimestamp,
              description: transitionDescription({
                action: "opened",
                timestamp: wholeSecondTimestamp,
                binding: null,
                contentFingerprint: PULL_CONTENT_FINGERPRINT,
              }),
            }),
          ];
    const firstProofCalls = [];
    const firstProofRunCalls = [];
    const firstProofReceipts = [];
    const firstProof = await execute({
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: wholeSecondManagedPull,
      currentPull: wholeSecondManagedPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
      ],
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [
        workflowAuthorization({
          headRef: "feature/marker-recovery",
          baseRef: "dev",
        }),
      ],
      authorizationStatuses: firstProofReceipts,
      transitionStatuses: firstProofTransitions,
      workflowRunListCalls: firstProofRunCalls,
      issueEvents: sameSecondManagedLabelChurn,
      issueEventListCalls: firstProofCalls,
    });
    assertQualityFailure(firstProof);
    assert.equal(
      firstProofTransitions.filter(
        ({ description }) => transitionBinding(description) === "x",
      ).length,
      1,
    );
    assert.equal(firstProofCalls.length, 1);
    assert.equal(firstProofRunCalls.length, 0);
    assert.equal(firstProofReceipts.length, 0);
  }

  for (const { ancestry, binding, eventName } of [
    { ancestry: "direct", binding: null, eventName: "workflow_run" },
    { ancestry: "direct", binding: 102, eventName: "workflow_dispatch" },
    { ancestry: "inverse", binding: null, eventName: "workflow_dispatch" },
    { ancestry: "inverse", binding: 102, eventName: "workflow_run" },
    {
      ancestry: "inverse",
      binding: 102,
      eventName: "pull_request_target",
    },
  ]) {
    const churnTransitions = recoveredOpeningTransitions({
      ancestry,
      binding,
    });
    const churnReceipts = [];
    const churnRunCalls = [];
    const churnLedgerCalls = [];
    const churnEvent =
      eventName === "pull_request_target"
        ? {
            eventName,
            eventAction: "opened",
            eventPull: wholeSecondOpenedPull,
          }
        : { eventName };
    const churn = await execute({
      ...churnEvent,
      currentPull: wholeSecondManagedPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
      ],
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [
        workflowAuthorization({
          headRef: "feature/marker-recovery",
          baseRef: "dev",
        }),
      ],
      authorizationStatuses: churnReceipts,
      transitionStatuses: churnTransitions,
      workflowRunListCalls: churnRunCalls,
      issueEvents: sameSecondManagedLabelChurn,
      issueEventListCalls: churnLedgerCalls,
    });
    assertQualityFailure(churn);
    const churnTombstoneCount = () =>
      churnTransitions.filter(
        ({ description }) => transitionBinding(description) === "x",
      ).length;
    assert.equal(churnTombstoneCount(), 1);
    assert.equal(churnLedgerCalls.length, 1);
    assert.equal(churnRunCalls.length, 0);
    assert.equal(churnReceipts.length, 0);

    const repeatedChurn = await execute({
      ...churnEvent,
      currentPull: wholeSecondManagedPull,
      transitionStatuses: churnTransitions,
      issueEvents: sameSecondManagedLabelChurn,
      issueEventListCalls: churnLedgerCalls,
    });
    assertNoQualitySuccess(repeatedChurn);
    assert.equal(churnTombstoneCount(), 1);
    assert.equal(churnLedgerCalls.length, 1);
  }

  const statusLagTransitions = recoveredOpeningTransitions({
    ancestry: "inverse",
    binding: 102,
  });
  const statusLagReceipts = [];
  const statusLag = await execute({
    eventName: "workflow_run",
    currentPull: wholeSecondManagedPull,
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({
        headRef: "feature/marker-recovery",
        baseRef: "dev",
      }),
    ],
    authorizationStatuses: statusLagReceipts,
    transitionStatuses: statusLagTransitions,
    issueEvents: sameSecondManagedLabelChurn,
    staleTransitionStatusReads: true,
  });
  assertQualityFailure(statusLag);
  assert.equal(
    statusLagTransitions.filter(
      ({ description }) => transitionBinding(description) === "x",
    ).length,
    1,
  );
  assert.equal(statusLagReceipts.length, 0);

  const unrelatedLedgerEvents = [
    issueEvent({ id: 711, event: "assigned", label: undefined }),
    issueEvent({
      id: 712,
      event: "labeled",
      label: { name: "reviewed" },
    }),
    issueEvent({ id: 713 }),
  ];
  const pagedPositiveEvents = [
    Array.from({ length: 100 }, (_, index) =>
      issueEvent({
        id: 800 + index,
        event: "assigned",
        label: undefined,
      }),
    ),
    [issueEvent({ id: 900 })],
  ];
  for (const { issueEvents, issueEventPages, expectedCalls } of [
    { issueEvents: unrelatedLedgerEvents, expectedCalls: 1 },
    { issueEventPages: pagedPositiveEvents, expectedCalls: 2 },
  ]) {
    const positiveTransitions = recoveredOpeningTransitions({
      ancestry: "inverse",
      binding: null,
    });
    const positiveLedgerCalls = [];
    const positive = await execute({
      eventName: "workflow_run",
      currentPull: wholeSecondManagedPull,
      transitionStatuses: positiveTransitions,
      issueEvents,
      issueEventPages,
      issueEventListCalls: positiveLedgerCalls,
    });
    assert.deepEqual(
      positive.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["success"],
    );
    assert.equal(positiveLedgerCalls.length, expectedCalls);
    assert.equal(
      positiveTransitions.some(
        ({ description }) => transitionBinding(description) === "x",
      ),
      false,
    );
  }

  const inconclusiveLedgerCases = [
    {
      name: "api error",
      options: { issueEventError: new Error("forbidden") },
      expectedCalls: 1,
    },
    {
      name: "malformed page",
      options: { issueEventPages: [null] },
      expectedCalls: 1,
    },
    {
      name: "oversized page",
      options: {
        issueEventPages: [
          Array.from({ length: 101 }, (_, index) =>
            issueEvent({
              id: 2_100 + index,
              event: "assigned",
              label: undefined,
            }),
          ),
        ],
      },
      expectedCalls: 1,
    },
    {
      name: "malformed event",
      options: { issueEvents: [issueEvent({ event: null })] },
      expectedCalls: 1,
    },
    {
      name: "malformed label",
      options: { issueEvents: [issueEvent({ label: { name: "" } })] },
      expectedCalls: 1,
    },
    {
      name: "malformed timestamp",
      options: { issueEvents: [issueEvent({ created_at: "invalid" })] },
      expectedCalls: 1,
    },
    {
      name: "duplicate event id",
      options: {
        issueEvents: [
          issueEvent({ id: 721 }),
          issueEvent({
            id: 721,
            event: "assigned",
            label: undefined,
          }),
        ],
      },
      expectedCalls: 1,
    },
    {
      name: "missing proof",
      options: { issueEvents: [] },
      expectedCalls: 1,
    },
    {
      name: "incomplete pagination",
      options: {
        issueEventPages: Array.from({ length: 10 }, (_, page) =>
          Array.from({ length: 100 }, (_, index) =>
            issueEvent({
              id: 1_000 + page * 100 + index,
              event: "assigned",
              label: undefined,
            }),
          ),
        ),
      },
      expectedCalls: 10,
    },
  ];
  for (const { name, options, expectedCalls } of inconclusiveLedgerCases) {
    const inconclusiveTransitions = recoveredOpeningTransitions({
      ancestry: "inverse",
      binding: null,
    });
    const inconclusiveLedgerCalls = [];
    const inconclusiveRunCalls = [];
    const inconclusiveReceipts = [];
    const inconclusive = await execute({
      eventName: "workflow_run",
      currentPull: wholeSecondManagedPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:00:01.000Z" }),
      ],
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [
        workflowAuthorization({
          headRef: "feature/marker-recovery",
          baseRef: "dev",
        }),
      ],
      authorizationStatuses: inconclusiveReceipts,
      transitionStatuses: inconclusiveTransitions,
      workflowRunListCalls: inconclusiveRunCalls,
      issueEventListCalls: inconclusiveLedgerCalls,
      ...options,
    });
    assertQualityFailure(inconclusive);
    assert.equal(
      inconclusiveTransitions.some(
        ({ description }) => transitionBinding(description) === "x",
      ),
      false,
      `${name} must remain retriable`,
    );
    assert.equal(inconclusiveLedgerCalls.length, expectedCalls);
    assert.equal(inconclusiveRunCalls.length, 0);
    assert.equal(inconclusiveReceipts.length, 0);

    const retry = await execute({
      eventName: "workflow_run",
      currentPull: wholeSecondManagedPull,
      transitionStatuses: inconclusiveTransitions,
    });
    assert.deepEqual(
      retry.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["success"],
      `${name} must allow a later complete proof`,
    );
  }

  const earlyDriftPage = [
    issueEvent({
      id: 730,
      event: "unlabeled",
      created_at: wholeSecondTimestamp,
    }),
    ...Array.from({ length: 99 }, (_, index) =>
      issueEvent({
        id: 731 + index,
        event: "assigned",
        label: undefined,
      }),
    ),
  ];
  const earlyDriftTransitions = recoveredOpeningTransitions({
    ancestry: "direct",
    binding: null,
  });
  const earlyDriftCalls = [];
  const earlyDriftRunCalls = [];
  const earlyDriftReceipts = [];
  const earlyDrift = await execute({
    eventName: "workflow_run",
    currentPull: wholeSecondManagedPull,
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({
        headRef: "feature/marker-recovery",
        baseRef: "dev",
      }),
    ],
    authorizationStatuses: earlyDriftReceipts,
    transitionStatuses: earlyDriftTransitions,
    workflowRunListCalls: earlyDriftRunCalls,
    issueEventPages: [earlyDriftPage],
    issueEventListCalls: earlyDriftCalls,
  });
  assertQualityFailure(earlyDrift);
  assert.equal(earlyDriftCalls.length, 1);
  assert.equal(
    earlyDriftTransitions.filter(
      ({ description }) => transitionBinding(description) === "x",
    ).length,
    1,
  );
  assert.equal(earlyDriftRunCalls.length, 0);
  assert.equal(earlyDriftReceipts.length, 0);

  for (const { name, options, expectedCalls } of [
    {
      name: "second managed label on a full page",
      options: {
        issueEventPages: [
          [
            issueEvent({ id: 830 }),
            issueEvent({ id: 831 }),
            ...earlyDriftPage.slice(2),
          ],
        ],
      },
      expectedCalls: 1,
    },
    {
      name: "managed label outside the opening window on a full page",
      options: {
        issueEventPages: [
          [
            issueEvent({
              id: 830,
              created_at: timestampAfter(
                wholeSecondTimestamp,
                300_001,
              ),
            }),
            ...earlyDriftPage.slice(1),
          ],
        ],
      },
      expectedCalls: 1,
    },
    {
      name: "second managed label",
      options: {
        issueEvents: [
          issueEvent({ id: 740 }),
          issueEvent({ id: 741 }),
        ],
      },
      expectedCalls: 1,
    },
    {
      name: "managed label outside the opening window",
      options: {
        issueEvents: [
          issueEvent({
            id: 742,
            created_at: timestampAfter(
              wholeSecondTimestamp,
              300_001,
            ),
          }),
        ],
      },
      expectedCalls: 1,
    },
    {
      name: "managed removal on the second page",
      options: {
        issueEventPages: [
          pagedPositiveEvents[0],
          [
            issueEvent({
              id: 743,
              event: "unlabeled",
              created_at: wholeSecondTimestamp,
            }),
          ],
        ],
      },
      expectedCalls: 2,
    },
  ]) {
    const provenDriftTransitions = recoveredOpeningTransitions({
      ancestry: "inverse",
      binding: null,
    });
    const provenDriftCalls = [];
    const provenDriftRunCalls = [];
    const provenDriftReceipts = [];
    const provenDrift = await execute({
      eventName: "workflow_run",
      currentPull: wholeSecondManagedPull,
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [
        workflowAuthorization({
          headRef: "feature/marker-recovery",
          baseRef: "dev",
        }),
      ],
      authorizationStatuses: provenDriftReceipts,
      transitionStatuses: provenDriftTransitions,
      workflowRunListCalls: provenDriftRunCalls,
      issueEventListCalls: provenDriftCalls,
      ...options,
    });
    assertQualityFailure(provenDrift);
    assert.equal(
      provenDriftTransitions.filter(
        ({ description }) => transitionBinding(description) === "x",
      ).length,
      1,
      `${name} must tombstone`,
    );
    assert.equal(provenDriftCalls.length, expectedCalls);
    assert.equal(provenDriftRunCalls.length, 0);
    assert.equal(provenDriftReceipts.length, 0);
  }

  const ordinaryLedgerCalls = [];
  await execute({ issueEventListCalls: ordinaryLedgerCalls });
  assert.equal(ordinaryLedgerCalls.length, 0);
  const staleLedgerCalls = [];
  await execute({
    currentPull: wholeSecondManagedPull,
    transitionStatuses: [
      qualityTransitionStatus({
        context: "trusted-quality-transition/dev",
        description: transitionDescription({
          action: "opened",
          timestamp: wholeSecondTimestamp,
          binding: "x",
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
    ],
    issueEventListCalls: staleLedgerCalls,
  });
  assert.equal(staleLedgerCalls.length, 0);
  const legacyLedgerCalls = [];
  await execute({
    currentPull: wholeSecondManagedPull,
    transitionStatuses: [
      qualityTransitionStatus({
        context: "trusted-quality-transition/dev",
        description: transitionDescription({
          version: 2,
          action: "opened",
          timestamp: wholeSecondTimestamp,
          binding: null,
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
    ],
    issueEventListCalls: legacyLedgerCalls,
  });
  assert.equal(legacyLedgerCalls.length, 0);

  const staleOpenedReplayTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      created_at: "2026-09-02T09:00:01.000Z",
      description: transitionDescription({
        action: "opened",
        timestamp: wholeSecondTimestamp,
        binding: null,
      }),
    }),
  ];
  const staleOpenedReplay = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: wholeSecondOpenedPull,
    currentPull: pull({
      updated_at: timestampAfter(wholeSecondTimestamp, 300_001),
      labels: managedLabels,
      head: featureHead,
      base: devBase,
    }),
    transitionStatuses: staleOpenedReplayTransitions,
    staleTransitionStatusReads: true,
  });
  assertNoQualitySuccess(staleOpenedReplay);
  assert.equal(
    staleOpenedReplayTransitions.filter(
      ({ description }) => transitionBinding(description) === "x",
    ).length,
    0,
  );

  const staleUnconfirmedTransitions = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      created_at: wholeSecondTimestamp,
      description: transitionDescription({
        action: "opened",
        timestamp: wholeSecondTimestamp,
        binding: "u",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
  ];
  const staleUnconfirmed = await execute({
    eventName: "pull_request_target",
    eventAction: "unlabeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: pull({
      updated_at: wholeSecondTimestamp,
      labels: [],
      head: featureHead,
      base: devBase,
    }),
    currentPull: pull({
      updated_at: wholeSecondTimestamp,
      labels: [],
      head: featureHead,
      base: devBase,
    }),
    transitionStatuses: staleUnconfirmedTransitions,
    issueEvents: [issueEvent()],
    staleTransitionStatusReads: true,
  });
  assertQualityFailure(staleUnconfirmed);
  assert.equal(
    staleUnconfirmedTransitions.filter(
      ({ description }) => transitionBinding(description) === "x",
    ).length,
    1,
  );

  const staleLabelDriftTransitions = [
    qualityTransitionStatus({
      description: transitionDescription({
        action: "synchronize",
        binding: 102,
      }),
    }),
  ];
  const staleLabelDriftReceipts = [];
  const staleLabelDrift = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: "reviewed",
    eventPull: pull({ labels: [{ name: "reviewed" }] }),
    currentPull: pull(),
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    authorizationStatuses: staleLabelDriftReceipts,
    transitionStatuses: staleLabelDriftTransitions,
    staleTransitionStatusReads: true,
  });
  assertNoQualitySuccess(staleLabelDrift);
  assert.equal(
    staleLabelDriftTransitions.filter(
      ({ description }) => transitionBinding(description) === "x",
    ).length,
    0,
  );
  assert.equal(staleLabelDriftReceipts.length, 0);

  const inWindowLabelTimestamp = timestampAfter(PULL_UPDATED_AT, 2_000);
  const inWindowLabeledPull = pull({
    updated_at: inWindowLabelTimestamp,
    labels: managedLabels,
    head: featureHead,
    base: devBase,
  });
  for (const { markerOffset, reconciles } of [
    { markerOffset: -1, reconciles: false },
    { markerOffset: 0, reconciles: false },
    { markerOffset: 1, reconciles: true },
  ]) {
    const directTimingTransitions = [
      qualityTransitionStatus({
        context: "trusted-quality-transition/dev",
        created_at: timestampAfter(
          inWindowLabelTimestamp,
          markerOffset,
        ),
        description: transitionDescription({
          action: "opened",
          binding: "u",
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
    ];
    const directTiming = await execute({
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: inWindowLabeledPull,
      currentPull: inWindowLabeledPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
      ],
      transitionStatuses: directTimingTransitions,
    });

    if (reconciles) {
      const qualityStates = directTiming.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state);
      assert(qualityStates.length > 0);
      assert(qualityStates.every((state) => state === "success"));
      assert.equal(
        transitionBinding(directTimingTransitions[0].description),
        "102",
      );
    } else {
      assert.equal(
        transitionBinding(directTimingTransitions[0].description),
        "x",
      );
      assertNoQualitySuccess(directTiming);
    }
  }

  const earliestLineageDescription = transitionDescription({
    action: "opened",
    binding: "u",
    contentFingerprint: PULL_CONTENT_FINGERPRINT,
    labelsFingerprint: managedLabelsFingerprint,
  });
  const earliestLineageTransitions = [
    qualityTransitionStatus({
      id: 899,
      context: "trusted-quality-transition/dev",
      created_at: timestampAfter(inWindowLabelTimestamp, -1),
      description: earliestLineageDescription,
    }),
    qualityTransitionStatus({
      id: 900,
      context: "trusted-quality-transition/dev",
      created_at: timestampAfter(inWindowLabelTimestamp, 1),
      description: earliestLineageDescription,
    }),
  ];
  const earliestLineage = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: inWindowLabeledPull,
    currentPull: inWindowLabeledPull,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
    ],
    transitionStatuses: earliestLineageTransitions,
  });
  assertNoQualitySuccess(earliestLineage);
  assert.equal(
    transitionBinding(earliestLineageTransitions[0].description),
    "x",
  );

  for (const { markerCreatedAt, authorizationNow } of [
    {
      markerCreatedAt: "2026-09-02T09:00:00.000Z",
      authorizationNow: NOW,
    },
    {
      markerCreatedAt: "2026-09-05T12:00:00.000Z",
      authorizationNow: "2026-09-06T12:00:00.000Z",
    },
  ]) {
    const inverseTimingTransitions = [
      qualityTransitionStatus({
        context: "trusted-quality-transition/dev",
        created_at: markerCreatedAt,
        description: transitionDescription({
          action: "opened",
          binding: 102,
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
        }),
      }),
    ];
    const inverseTiming = await execute({
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: inWindowLabeledPull,
      currentPull: inWindowLabeledPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
      ],
      transitionStatuses: inverseTimingTransitions,
      authorizationNow,
    });
    const qualityStates = inverseTiming.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state);
    assert(qualityStates.length > 0);
    assert(qualityStates.every((state) => state === "success"));
    assert.equal(
      inverseTimingTransitions[0].description,
      transitionDescription({
        action: "opened",
        binding: 102,
        contentFingerprint: PULL_CONTENT_FINGERPRINT,
        labelsFingerprint: managedLabelsFingerprint,
      }),
    );
  }

  const lateLabelTimestamp = timestampAfter(PULL_UPDATED_AT, 86_400_000);
  const lateLabeledPull = pull({
    updated_at: lateLabelTimestamp,
    labels: managedLabels,
    head: featureHead,
    base: devBase,
  });
  for (const markerLabelsFingerprint of [
    managedLabelsFingerprint,
    PULL_LABELS_FINGERPRINT,
  ]) {
    const lateLineageTransitions = [
      qualityTransitionStatus({
        context: "trusted-quality-transition/dev",
        created_at: timestampAfter(lateLabelTimestamp, 1_000),
        description: transitionDescription({
          action: "opened",
          binding: 102,
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
          labelsFingerprint: markerLabelsFingerprint,
        }),
      }),
    ];
    const lateLineage = await execute({
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: lateLabeledPull,
      currentPull: lateLabeledPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-04T09:00:00.000Z" }),
      ],
      transitionStatuses: lateLineageTransitions,
    });
    assertNoQualitySuccess(lateLineage);
    assert.equal(
      lateLineageTransitions[0].description,
      transitionDescription({
        action: "opened",
        binding: "x",
        contentFingerprint: PULL_CONTENT_FINGERPRINT,
        labelsFingerprint: managedLabelsFingerprint,
      }),
    );
  }

  const lateOpenedTransitions = [];
  for (let replay = 0; replay < 2; replay += 1) {
    const lateOpenedReplay = await execute({
      eventName: "pull_request_target",
      eventAction: "opened",
      eventPull: openedEventPull,
      currentPull: lateLabeledPull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-04T09:00:00.000Z" }),
      ],
      transitionStatuses: lateOpenedTransitions,
    });
    if (replay === 0) {
      assertNoQualitySuccess(lateOpenedReplay);
      assert.equal(lateOpenedTransitions.length, 2);
      assert(
        lateOpenedTransitions.some(
          ({ description }) => transitionBinding(description) === "102",
        ),
      );
    } else {
      assertQualitySuccess(lateOpenedReplay);
    }
  }

  const matchingOpenedReplayTransitions = [
    qualityTransitionStatus({
      description: transitionDescription({
        action: "opened",
        binding: null,
      }),
    }),
  ];
  const matchingOpenedReplayReceipts = [];
  const matchingOpenedReplayRunCalls = [];
  const matchingOpenedReplay = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    eventPull: pull(),
    currentPull: pull(),
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T10:00:00.000Z" }),
    ],
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    authorizationStatuses: matchingOpenedReplayReceipts,
    transitionStatuses: matchingOpenedReplayTransitions,
    workflowRunListCalls: matchingOpenedReplayRunCalls,
  });
  assert.deepEqual(
    matchingOpenedReplay.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["pending", "pending"],
  );
  assert(
    matchingOpenedReplay.messages.some((message) =>
      message.includes("no bound quality run yet"),
    ),
  );
  assert.equal(
    matchingOpenedReplayTransitions.length,
    1,
    JSON.stringify(matchingOpenedReplayTransitions),
  );
  assert.equal(
    transitionBinding(matchingOpenedReplayTransitions[0].description),
    "p",
  );
  assert.equal(matchingOpenedReplayRunCalls.length, 0);
  assert.equal(matchingOpenedReplayReceipts.length, 0);

  for (const binding of ["u", null, 102]) {
    const lateExistingTransitions = [
      qualityTransitionStatus({
        context: "trusted-quality-transition/dev",
        created_at: "2026-09-02T09:00:01.000Z",
        description: transitionDescription({
          action: "opened",
          binding,
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
          labelsFingerprint:
            binding === "u"
              ? managedLabelsFingerprint
              : PULL_LABELS_FINGERPRINT,
        }),
      }),
    ];
    const lateExistingReceipts = [];
    const lateExistingRunCalls = [];
    for (let replay = 0; replay < 2; replay += 1) {
      const lateExistingReplay = await execute({
        eventName: "pull_request_target",
        eventAction: "opened",
        eventPull: openedEventPull,
        currentPull: lateLabeledPull,
        listedRuns: [
          workflowRun({ created_at: "2026-09-04T09:00:00.000Z" }),
        ],
        workflowAuthorizations: [workflowAuthorization()],
        authorizationStatuses: lateExistingReceipts,
        transitionStatuses: lateExistingTransitions,
        workflowRunListCalls: lateExistingRunCalls,
      });
      assertNoQualitySuccess(lateExistingReplay);
    }
    const tombstoneCount = () =>
      lateExistingTransitions.filter(
        ({ description }) =>
          transitionBinding(description) === "x",
      ).length;
    assert.equal(tombstoneCount(), 1);
    assert.equal(lateExistingRunCalls.length, 0);
    assert.equal(lateExistingReceipts.length, 0);

    const lateManualRefresh = await execute({
      currentPull: lateLabeledPull,
      workflowAuthorizations: [workflowAuthorization()],
      authorizationStatuses: lateExistingReceipts,
      transitionStatuses: lateExistingTransitions,
      workflowRunListCalls: lateExistingRunCalls,
    });
    assertNoQualitySuccess(lateManualRefresh);
    const lateWorkflowRefresh = await execute({
      eventName: "workflow_run",
      currentPull: lateLabeledPull,
      run: workflowRun({ created_at: "2026-09-04T09:00:00.000Z" }),
      listedRuns: [
        workflowRun({ created_at: "2026-09-04T09:00:00.000Z" }),
      ],
      workflowAuthorizations: [workflowAuthorization()],
      authorizationStatuses: lateExistingReceipts,
      transitionStatuses: lateExistingTransitions,
      workflowRunListCalls: lateExistingRunCalls,
    });
    assertNoQualitySuccess(lateWorkflowRefresh);
    assert.equal(tombstoneCount(), 1);
    assert.equal(lateExistingRunCalls.length, 0);
    assert.equal(lateExistingReceipts.length, 0);
  }

  for (const markerLabelsFingerprint of [
    PULL_LABELS_FINGERPRINT,
    managedLabelsFingerprint,
  ]) {
    const staleOpeningTransitions = [
      qualityTransitionStatus({
        created_at: "2026-09-02T09:00:02.000Z",
        description: transitionDescription({
          action: "opened",
          binding: 102,
          labelsFingerprint: markerLabelsFingerprint,
        }),
      }),
    ];
    const delayedInitialLabelPull = pull({
      updated_at: "2026-09-02T09:00:01.000Z",
      labels: managedLabels,
    });
    const restoredManagedPull = pull({
      updated_at: "2026-09-02T09:00:04.000Z",
      labels: managedLabels,
    });
    const staleOpeningConfirmation = await execute({
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: delayedInitialLabelPull,
      currentPull: restoredManagedPull,
      transitionStatuses: staleOpeningTransitions,
    });
    assertNoQualitySuccess(staleOpeningConfirmation);
    assert.equal(
      staleOpeningTransitions[0].description,
      transitionDescription({
        action: "opened",
        binding: "x",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    );
    const staleOpeningTombstoneCount = staleOpeningTransitions.length;
    for (const recovery of [
      {
        eventName: "workflow_dispatch",
        currentPull: restoredManagedPull,
      },
      {
        eventName: "workflow_run",
        currentPull: restoredManagedPull,
      },
    ]) {
      const result = await execute({
        ...recovery,
        transitionStatuses: staleOpeningTransitions,
      });
      assertNoQualitySuccess(result);
      assert.equal(
        staleOpeningTransitions.length,
        staleOpeningTombstoneCount,
      );
    }
  }

  const extraLabels = [
    { name: CLI_MANAGED_LABEL },
    { name: "reviewed" },
  ];
  const extraLabelsFingerprint = publishPrPolicy.labelsFingerprint([
    CLI_MANAGED_LABEL,
    "reviewed",
  ]);
  for (const staleLabelEvent of [
    {
      eventAction: "labeled",
      eventLabelName: "reviewed",
      eventPull: pull({
        updated_at: "2026-09-02T11:00:00.000Z",
        labels: extraLabels,
      }),
    },
    {
      eventAction: "unlabeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: pull({
        updated_at: "2026-09-02T11:00:00.000Z",
        labels: [],
      }),
    },
  ]) {
    const rapidRestoreTransitions = [
      qualityTransitionStatus({
        description: transitionDescription({
          action: "opened",
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
    ];
    const rapidRestorePull = pull({
      updated_at: "2026-09-02T11:00:01.000Z",
      labels: managedLabels,
    });
    const rapidRestore = await execute({
      eventName: "pull_request_target",
      ...staleLabelEvent,
      currentPull: rapidRestorePull,
      transitionStatuses: rapidRestoreTransitions,
    });
    assertNoQualitySuccess(rapidRestore);
    assert.equal(
      rapidRestoreTransitions[0].description,
      transitionDescription({
        action: "opened",
        binding: "x",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    );
    const rapidRestoreRefresh = await execute({
      currentPull: rapidRestorePull,
      transitionStatuses: rapidRestoreTransitions,
    });
    assertNoQualitySuccess(rapidRestoreRefresh);
    const rapidRestoreCompletion = await execute({
      eventName: "workflow_run",
      currentPull: rapidRestorePull,
      transitionStatuses: rapidRestoreTransitions,
    });
    assertNoQualitySuccess(rapidRestoreCompletion);
  }

  for (const deliverRemovalAfterReAdd of [false, true]) {
    const reAddFirstTransitions = [
      qualityTransitionStatus({
        created_at: "2026-09-02T10:00:00.000Z",
        description: transitionDescription({
          action: "opened",
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
    ];
    const reAddedPull = pull({
      updated_at: "2026-09-02T11:00:00.000Z",
      labels: managedLabels,
    });
    const reAddFirst = await execute({
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: reAddedPull,
      currentPull: reAddedPull,
      transitionStatuses: reAddFirstTransitions,
    });
    assertNoQualitySuccess(reAddFirst);
    assert.equal(
      reAddFirstTransitions[0].description,
      transitionDescription({
        action: "opened",
        binding: "x",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    );
    const reAddTombstoneCount = reAddFirstTransitions.length;
    if (deliverRemovalAfterReAdd) {
      const delayedRemoval = await execute({
        eventName: "pull_request_target",
        eventAction: "unlabeled",
        eventLabelName: CLI_MANAGED_LABEL,
        eventPull: pull({
          updated_at: "2026-09-02T10:59:59.000Z",
          labels: [],
        }),
        currentPull: reAddedPull,
        transitionStatuses: reAddFirstTransitions,
      });
      assertNoQualitySuccess(delayedRemoval);
      assert.equal(
        reAddFirstTransitions.length,
        reAddTombstoneCount,
      );
    }
    for (const recovery of [
      {
        eventName: "workflow_dispatch",
        currentPull: reAddedPull,
      },
      {
        eventName: "workflow_run",
        currentPull: reAddedPull,
      },
    ]) {
      const result = await execute({
        ...recovery,
        transitionStatuses: reAddFirstTransitions,
      });
      assertNoQualitySuccess(result);
      assert.equal(
        reAddFirstTransitions.length,
        reAddTombstoneCount,
      );
    }
  }

  const reAddBeforeBindingTransitions = [
    qualityTransitionStatus({
      id: 901,
      created_at: "2026-09-02T12:00:00.000Z",
      description: transitionDescription({
        action: "opened",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
    qualityTransitionStatus({
      id: 900,
      created_at: "2026-09-02T10:00:00.000Z",
      description: transitionDescription({
        action: "opened",
        binding: null,
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
  ];
  const reAddBeforeBinding = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: pull({
      updated_at: "2026-09-02T11:00:00.000Z",
      labels: managedLabels,
    }),
    currentPull: pull({
      updated_at: "2026-09-02T11:00:00.000Z",
      labels: managedLabels,
    }),
    transitionStatuses: reAddBeforeBindingTransitions,
  });
  assertNoQualitySuccess(reAddBeforeBinding);
  assert.equal(
    reAddBeforeBindingTransitions[0].description,
    transitionDescription({
      action: "opened",
      binding: "x",
      labelsFingerprint: managedLabelsFingerprint,
    }),
  );

  const equalMarkerTimeTransitions = [
    qualityTransitionStatus({
      created_at: "2026-09-02T11:00:00.000Z",
      description: transitionDescription({
        action: "opened",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
  ];
  const equalMarkerTimeReAdd = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: CLI_MANAGED_LABEL,
    eventPull: pull({
      updated_at: "2026-09-02T11:00:00.000Z",
      labels: managedLabels,
    }),
    currentPull: pull({
      updated_at: "2026-09-02T11:00:00.000Z",
      labels: managedLabels,
    }),
    transitionStatuses: equalMarkerTimeTransitions,
  });
  assertNoQualitySuccess(equalMarkerTimeReAdd);
  assert.equal(
    equalMarkerTimeTransitions[0].description,
    transitionDescription({
      action: "opened",
      binding: "x",
      labelsFingerprint: managedLabelsFingerprint,
    }),
  );

  const laterLineageTransitions = [
    qualityTransitionStatus({
      created_at: "2026-09-02T11:00:00.000Z",
      description: transitionDescription({
        action: "edited",
        timestamp: "2026-09-02T11:00:00.000Z",
        binding: 103,
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
  ];
  const olderLabelEvent = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: "reviewed",
    eventPull: pull({
      updated_at: "2026-09-02T10:00:00.000Z",
      labels: extraLabels,
    }),
    currentPull: pull({
      updated_at: "2026-09-02T12:00:00.000Z",
      labels: managedLabels,
    }),
    listedRuns: [
      workflowRun({
        id: 103,
        created_at: "2026-09-02T12:00:00.000Z",
        html_url: workflowRunUrl(103),
      }),
    ],
    transitionStatuses: laterLineageTransitions,
  });
  assert.deepEqual(
    olderLabelEvent.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.equal(laterLineageTransitions.length, 1);

  const tombstoneTransitions = [
    qualityTransitionStatus({
      description: transitionDescription({
        action: "opened",
        labelsFingerprint: managedLabelsFingerprint,
      }),
    }),
  ];
  const labelDriftPull = pull({
    updated_at: "2026-09-02T11:00:00.000Z",
    labels: extraLabels,
  });
  const labelDrift = await execute({
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: "reviewed",
    eventPull: labelDriftPull,
    currentPull: labelDriftPull,
    transitionStatuses: tombstoneTransitions,
  });
  assertNoQualitySuccess(labelDrift);
  assert.equal(
    tombstoneTransitions[0].description,
    transitionDescription({
      action: "opened",
      binding: "x",
      labelsFingerprint: extraLabelsFingerprint,
    }),
  );
  assert.equal(
    tombstoneTransitions[0].target_url,
    "https://example.invalid/example/repo/actions/runs/100",
  );
  const tombstoneCount = tombstoneTransitions.length;
  const restoredLabelPull = pull({
    updated_at: "2026-09-02T11:00:01.000Z",
    labels: managedLabels,
  });
  for (const recovery of [
    {
      eventName: "pull_request_target",
      eventAction: "unlabeled",
      eventLabelName: "reviewed",
      eventPull: restoredLabelPull,
      currentPull: restoredLabelPull,
    },
    {
      eventName: "pull_request_target",
      eventAction: "edited",
      eventPull: restoredLabelPull,
      currentPull: restoredLabelPull,
    },
    {
      eventName: "workflow_dispatch",
      currentPull: restoredLabelPull,
    },
    {
      eventName: "workflow_run",
      currentPull: restoredLabelPull,
    },
  ]) {
    const staleRecovery = await execute({
      ...recovery,
      transitionStatuses: tombstoneTransitions,
    });
    assertNoQualitySuccess(staleRecovery);
    assert.equal(tombstoneTransitions.length, tombstoneCount);
  }
  const laterReopenPull = pull({
    updated_at: "2026-09-02T11:00:02.000Z",
    labels: managedLabels,
  });
  await execute({
    eventName: "pull_request_target",
    eventAction: "reopened",
    eventPull: laterReopenPull,
    currentPull: laterReopenPull,
    transitionStatuses: tombstoneTransitions,
    contextRunId: 113,
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T12:00:00.000Z" }),
    ],
  });
  assert.equal(
    tombstoneTransitions[0].description,
    transitionDescription({
      action: "reopened",
      timestamp: laterReopenPull.updated_at,
    }),
  );
  const postTombstoneCompletion = await execute({
    eventName: "workflow_run",
    currentPull: laterReopenPull,
    transitionStatuses: tombstoneTransitions,
    run: workflowRun({ created_at: "2026-09-02T12:00:00.000Z" }),
    listedRuns: [
      workflowRun({ created_at: "2026-09-02T12:00:00.000Z" }),
    ],
  });
  assert.deepEqual(
    postTombstoneCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );

  const equalCutoffTombstones = [
    qualityTransitionStatus({
      description: transitionDescription({
        action: "opened",
        binding: "x",
      }),
    }),
  ];
  const equalCutoffProducingEvent = await execute({
    eventName: "pull_request_target",
    eventAction: "edited",
    transitionStatuses: equalCutoffTombstones,
  });
  assertNoQualitySuccess(equalCutoffProducingEvent);
  assert.equal(equalCutoffTombstones.length, 1);
  const equalCutoffCompletion = await execute({
    eventName: "workflow_run",
    transitionStatuses: equalCutoffTombstones,
  });
  assertNoQualitySuccess(equalCutoffCompletion);

  for (const noBootstrap of [
    {
      eventName: "workflow_dispatch",
      currentPull: pull(),
    },
    {
      eventName: "pull_request_target",
      eventAction: "labeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: pull({ labels: managedLabels }),
      currentPull: pull({ labels: managedLabels }),
    },
    {
      eventName: "pull_request_target",
      eventAction: "unlabeled",
      eventLabelName: CLI_MANAGED_LABEL,
      eventPull: pull(),
      currentPull: pull(),
    },
  ]) {
    const absentTransitions = [];
    const result = await execute({
      ...noBootstrap,
      transitionStatuses: absentTransitions,
    });
    assertNoQualitySuccess(result);
    assert.equal(absentTransitions.length, 0);
  }

  const legacyTransition = await execute({
    transitionStatuses: [
      qualityTransitionStatus({
        description: legacyTransitionDescription(),
      }),
    ],
  });
  assertNoQualitySuccess(legacyTransition);
  assert(
    legacyTransition.messages.some((message) =>
      message.includes("legacy quality transition markers"),
    ),
  );

  const sameCutoffLegacyTransitions = [
    qualityTransitionStatus({
      description: legacyTransitionDescription({ action: "opened" }),
    }),
  ];
  const sameCutoffLegacyReplay = await execute({
    eventName: "pull_request_target",
    eventAction: "opened",
    transitionStatuses: sameCutoffLegacyTransitions,
  });
  assertNoQualitySuccess(sameCutoffLegacyReplay);
  assert.equal(sameCutoffLegacyTransitions.length, 1);
  assert.equal(
    sameCutoffLegacyTransitions[0].description,
    legacyTransitionDescription({ action: "opened" }),
  );

  for (const binding of [null, 102, "x"]) {
    const versionTwo = await execute({
      listedRuns: [],
      transitionStatuses: [
        qualityTransitionStatus({
          description: transitionDescription({
            version: 2,
            binding,
          }),
        }),
      ],
    });
    assert.deepEqual(
      versionTwo.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["pending", "pending"],
    );
    assert(
      versionTwo.messages.some((message) =>
        message.includes("legacy quality transition markers"),
      ),
    );
  }

  const sameCutoffVersionTwoConflict = await execute({
    currentPull: openedRacePull,
    listedRuns: [],
    transitionStatuses: [
      qualityTransitionStatus({
        id: 902,
        context: "trusted-quality-transition/dev",
        target_url: workflowRunUrl(101),
        description: transitionDescription({
          action: "opened",
          binding: null,
          contentFingerprint: "a".repeat(32),
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
      qualityTransitionStatus({
        id: 901,
        context: "trusted-quality-transition/dev",
        description: transitionDescription({
          version: 2,
          action: "edited",
          binding: null,
        }),
      }),
    ],
  });
  assertNoQualitySuccess(sameCutoffVersionTwoConflict);
  assert(
    sameCutoffVersionTwoConflict.messages.some((message) =>
      message.includes("legacy quality transition markers"),
    ),
  );

  for (const binding of [null, 102, "x"]) {
    const versionTwoTransitions = [
      qualityTransitionStatus({
        description: transitionDescription({
          version: 2,
          binding,
        }),
      }),
    ];
    const laterOpenedPull = pull({
      updated_at: "2026-09-02T11:00:00.000Z",
    });
    const laterOpened = await execute({
      eventName: "pull_request_target",
      eventAction: "opened",
      eventPull: laterOpenedPull,
      currentPull: laterOpenedPull,
      transitionStatuses: versionTwoTransitions,
    });
    assertNoQualitySuccess(laterOpened);
    assert.equal(versionTwoTransitions.length, 1);
  }

  const versionTwoRecoveryTransitions = [
    qualityTransitionStatus({
      description: transitionDescription({
        version: 2,
        binding: 102,
      }),
    }),
  ];
  const laterReopenedPull = pull({
    updated_at: "2026-09-02T11:00:00.000Z",
  });
  const laterVersionThreeTransition = await execute({
    eventName: "pull_request_target",
    eventAction: "reopened",
    eventPull: laterReopenedPull,
    currentPull: laterReopenedPull,
    listedRuns: [
      workflowRun({
        created_at: "2026-09-02T12:00:00.000Z",
      }),
    ],
    transitionStatuses: versionTwoRecoveryTransitions,
  });
  assertNoQualitySuccess(laterVersionThreeTransition);
  assert.match(versionTwoRecoveryTransitions[0].description, /^v4\|/);
  assert.equal(
    transitionBinding(versionTwoRecoveryTransitions[0].description),
    "102",
  );
  const versionThreeRecoveryCompletion = await execute({
    eventName: "workflow_run",
    currentPull: laterReopenedPull,
    run: workflowRun({
      created_at: "2026-09-02T12:00:00.000Z",
    }),
    listedRuns: [
      workflowRun({
        created_at: "2026-09-02T12:00:00.000Z",
      }),
    ],
    transitionStatuses: versionTwoRecoveryTransitions,
  });
  assert.deepEqual(
    versionThreeRecoveryCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );

  const semanticStates = [
    {
      id: 999,
      binding: "u",
    },
    {
      id: 901,
      binding: null,
    },
    {
      id: 902,
      binding: 102,
    },
  ];
  for (const orderedStates of permutations(semanticStates)) {
    const semanticResolution = await execute({
      currentPull: openedRacePull,
      listedRuns: [
        workflowRun({ created_at: "2026-09-02T09:10:00.000Z" }),
      ],
      transitionStatuses: orderedStates.map(({ id, binding }) =>
        qualityTransitionStatus({
          id,
          context: "trusted-quality-transition/dev",
          description: transitionDescription({
            action: "opened",
            binding,
            labelsFingerprint: managedLabelsFingerprint,
          }),
        }),
      ),
    });
    assert.deepEqual(
      semanticResolution.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["success"],
    );
  }

  for (const orderedStates of permutations(semanticStates.slice(0, 2))) {
    const pendingResolution = await execute({
      currentPull: openedRacePull,
      listedRuns: [],
      transitionStatuses: orderedStates.map(({ id, binding }) =>
        qualityTransitionStatus({
          id,
          context: "trusted-quality-transition/dev",
          description: transitionDescription({
            action: "opened",
            binding,
            labelsFingerprint: managedLabelsFingerprint,
          }),
        }),
      ),
    });
    assertNoQualitySuccess(pendingResolution);
    assert(
      pendingResolution.messages.some((message) =>
        message.includes("no bound quality run yet"),
      ),
    );
  }

  const tombstonedSemanticStates = [
    ...semanticStates,
    {
      id: 904,
      binding: "x",
    },
  ];
  for (const orderedStates of permutations(tombstonedSemanticStates)) {
    const tombstoneResolution = await execute({
      currentPull: openedRacePull,
      transitionStatuses: orderedStates.map(({ id, binding }) =>
        qualityTransitionStatus({
          id,
          context: "trusted-quality-transition/dev",
          description: transitionDescription({
            action: "opened",
            binding,
            labelsFingerprint: managedLabelsFingerprint,
          }),
        }),
      ),
    });
    assertNoQualitySuccess(tombstoneResolution);
    assert(
      tombstoneResolution.messages.some((message) =>
        message.includes("permanently stale"),
      ),
    );
  }

  const conflictingRunBindings = await execute({
    currentPull: openedRacePull,
    transitionStatuses: [102, 103].map((binding) =>
      qualityTransitionStatus({
        id: 800 + binding,
        context: "trusted-quality-transition/dev",
        description: transitionDescription({
          action: "opened",
          binding,
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
    ),
  });
  assertNoQualitySuccess(conflictingRunBindings);
  assert(
    conflictingRunBindings.messages.some((message) =>
      message.includes("quality transition marker run bindings conflict"),
    ),
  );

  for (const conflictTransitions of [
    [
      qualityTransitionStatus({
        id: 901,
        description: transitionDescription({ action: "edited" }),
      }),
      qualityTransitionStatus({
        id: 902,
        description: transitionDescription({ action: "reopened" }),
      }),
    ],
    [
      qualityTransitionStatus({
        id: 901,
        description: transitionDescription(),
      }),
      qualityTransitionStatus({
        id: 902,
        description: transitionDescription({
          contentFingerprint: "a".repeat(32),
        }),
      }),
    ],
    [
      qualityTransitionStatus({
        id: 901,
        target_url: workflowRunUrl(100),
      }),
      qualityTransitionStatus({
        id: 902,
        target_url: workflowRunUrl(101),
      }),
    ],
    [
      qualityTransitionStatus({
        id: 901,
        description: transitionDescription(),
      }),
      qualityTransitionStatus({
        id: 902,
        description: transitionDescription({
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
    ],
    [
      qualityTransitionStatus({
        id: 901,
        description: transitionDescription({
          action: "opened",
          binding: null,
        }),
      }),
      qualityTransitionStatus({
        id: 902,
        description: transitionDescription({
          action: "opened",
          binding: null,
          labelsFingerprint: extraLabelsFingerprint,
        }),
      }),
    ],
    [
      qualityTransitionStatus({
        id: 901,
        description: transitionDescription({
          action: "opened",
          binding: 102,
        }),
      }),
      qualityTransitionStatus({
        id: 902,
        description: transitionDescription({
          action: "opened",
          binding: null,
          labelsFingerprint: managedLabelsFingerprint,
        }),
      }),
    ],
  ]) {
    const conflictingLineage = await execute({
      transitionStatuses: conflictTransitions,
    });
    assertNoQualitySuccess(conflictingLineage);
    assert(
      conflictingLineage.messages.some((message) =>
        message.includes("quality transition marker"),
      ),
    );
  }

  const sourceIdentityDriftTransitions = [
    qualityTransitionStatus({
      description: transitionDescription({
        binding: null,
      }),
    }),
  ];
  const sourceIdentityDrift = await execute({
    currentPull: pull({
      head: {
        ref: "dev",
        sha: ADVANCED_BASE_SHA,
        repo: { full_name: "example/repo" },
      },
    }),
    branchShas: {
      master: BASE_SHA,
      dev: ADVANCED_BASE_SHA,
    },
    listedRuns: [],
    transitionStatuses: sourceIdentityDriftTransitions,
  });
  assertNoQualitySuccess(sourceIdentityDrift);
  assert.equal(
    transitionBinding(sourceIdentityDriftTransitions[0].description),
    "p",
  );

  for (const binding of [null, 103]) {
    const absentCandidateTransitions = [
      qualityTransitionStatus({
        description: transitionDescription({ binding }),
      }),
    ];
    const authorizationStatuses = [];
    const absentCandidate = await execute({
      eventName: "workflow_run",
      run: workflowRun({
        id: 103,
        html_url: workflowRunUrl(103),
      }),
      listedRuns: [
        workflowRun({
          id: 102,
          html_url: workflowRunUrl(102),
        }),
      ],
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization()],
      authorizationStatuses,
      transitionStatuses: absentCandidateTransitions,
    });
    assertNoQualitySuccess(absentCandidate);
    assert.equal(absentCandidateTransitions.length, 1);
    assert.equal(authorizationStatuses.length, 0);
  }

  for (const binding of [null, 102]) {
    for (const [candidateOverrides, listedOverrides] of [
      [
        {
          run_attempt: 1,
          status: "completed",
          conclusion: "failure",
        },
        {
          run_attempt: 2,
          status: "completed",
          conclusion: "success",
        },
      ],
      [{ run_attempt: 1 }, { run_attempt: 2 }],
      [
        { status: "completed", conclusion: "failure" },
        { status: "completed", conclusion: "success" },
      ],
      [{ workflow_id: 203 }, {}],
      [{ path: ".github/workflows/other.yml" }, {}],
      [{ event: "workflow_dispatch" }, {}],
      [{ head_sha: "9".repeat(40) }, {}],
      [{ head_repository: { full_name: "other/repo" } }, {}],
      [
        {},
        {
          pull_requests: [
            {
              number: 63,
              head: { sha: "9".repeat(40) },
              base: { sha: BASE_SHA },
            },
          ],
        },
      ],
      [{ created_at: "2026-09-02T10:00:01.000Z" }, {}],
    ]) {
      const candidateDisagreementTransitions = [
        qualityTransitionStatus({
          description: transitionDescription({ binding }),
        }),
      ];
      const candidateDisagreementAuthorizations = [];
      const candidateDisagreement = await execute({
        eventName: "workflow_run",
        run: workflowRun(candidateOverrides),
        listedRuns: [workflowRun(listedOverrides)],
        headBlob: CHANGED_BLOB,
        workflowAuthorizations: [workflowAuthorization()],
        authorizationStatuses: candidateDisagreementAuthorizations,
        transitionStatuses: candidateDisagreementTransitions,
      });
      assertNoQualitySuccess(candidateDisagreement);
      assert.equal(candidateDisagreementTransitions.length, 1);
      assert.equal(candidateDisagreementAuthorizations.length, 0);
    }
  }

  const malformedCompletionAuthorizations = [];
  const malformedCompletionStatuses = [];
  const malformedCompletionRunLists = [];
  await assert.rejects(
    execute({
      eventName: "workflow_run",
      run: workflowRun({
        id: 103,
        run_attempt: 0,
        html_url: workflowRunUrl(103),
        pull_requests: [
          {
            number: 0,
            head: { sha: HEAD_SHA },
            base: { sha: BASE_SHA },
          },
        ],
      }),
      listedRuns: [workflowRun()],
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization()],
      authorizationStatuses: malformedCompletionAuthorizations,
      statusSink: malformedCompletionStatuses,
      workflowRunListCalls: malformedCompletionRunLists,
    }),
    /quality workflow run inventory entry is malformed/,
  );
  assert.equal(malformedCompletionAuthorizations.length, 0);
  assert.equal(malformedCompletionStatuses.length, 0);
  assert.equal(malformedCompletionRunLists.length, 0);

  const matchingCompletionAuthorizations = [];
  const matchingCompletion = await execute({
    eventName: "workflow_run",
    run: workflowRun({ run_attempt: 2 }),
    listedRuns: [workflowRun({ run_attempt: 2 })],
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    authorizationStatuses: matchingCompletionAuthorizations,
  });
  assert.deepEqual(
    matchingCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.equal(matchingCompletionAuthorizations.length, 2);

  const maxDescription = publishPrPolicy.qualityTransitionDescription(
    {
      number: Number.MAX_SAFE_INTEGER,
      contentFingerprint: "a".repeat(32),
      labelsFingerprint: "b".repeat(32),
    },
    "synchronize",
    Number.MAX_SAFE_INTEGER,
    Number.MAX_SAFE_INTEGER,
  );
  assert.equal(maxDescription.length, 65);
  assert.equal(Buffer.byteLength(maxDescription, "utf8"), 65);
  assert.throws(
    () =>
      publishPrPolicy.qualityTransitionDescription(
        {
          number: 63,
          contentFingerprint: PULL_CONTENT_FINGERPRINT,
          labelsFingerprint: PULL_LABELS_FINGERPRINT,
        },
        "synchronize",
        PULL_UPDATED_AT,
        0,
      ),
    /binding is invalid/,
  );
  assert.throws(
    () =>
      publishPrPolicy.pullIdentity(
        pull({ labels: [{ name: "duplicate" }, { name: "duplicate" }] }),
      ),
    /duplicate names/,
  );
  assert.throws(
    () => publishPrPolicy.pullIdentity(pull({ labels: [{}] })),
    /labels are malformed/,
  );

  const duplicateTransitionStatuses = [qualityTransitionStatus()];
  const duplicateTransition = await execute({
    eventName: "pull_request_target",
    eventAction: "edited",
    transitionStatuses: duplicateTransitionStatuses,
  });
  assert.deepEqual(
    duplicateTransition.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.equal(duplicateTransitionStatuses.length, 1);
  assert.equal(
    duplicateTransition.statuses.some(({ context }) =>
      context.startsWith("trusted-quality-transition/"),
    ),
    false,
  );

  const invalidPull = pull({
    head: {
      ref: "feature/not-dev",
      sha: HEAD_SHA,
      repo: { full_name: "example/repo" },
    },
  });
  const invalid = await execute({
    currentPull: invalidPull,
    eventPull: invalidPull,
    run: workflowRun(),
  });
  assert.equal(invalid.statuses[0].state, "failure");
  assertNoQualitySuccess(invalid);
  assert(invalid.messages.some((message) => message.startsWith("FAILED:")));

  const invalidWorkflowRun = await execute({
    eventName: "workflow_run",
    currentPull: invalidPull,
  });
  assertNoQualitySuccess(invalidWorkflowRun);

  const invalidAuthorized = await execute({
    currentPull: invalidPull,
    eventPull: invalidPull,
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({ headRef: "feature/not-dev" }),
    ],
  });
  assertNoQualitySuccess(invalidAuthorized);
  assert.equal(
    invalidAuthorized.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ),
    false,
  );

  const invalidAuthorizedWorkflowRun = await execute({
    eventName: "workflow_run",
    currentPull: invalidPull,
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({ headRef: "feature/not-dev" }),
    ],
  });
  assertNoQualitySuccess(invalidAuthorizedWorkflowRun);
  assert.equal(
    invalidAuthorizedWorkflowRun.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ),
    false,
  );

  const changedWorkflow = await execute({ headBlob: CHANGED_BLOB });
  assert.equal(changedWorkflow.statuses[2].state, "failure");
  assert.equal(changedWorkflow.statuses[3].state, "failure");

  const expectedWorkflowAuthorization = {
    id: "node24-production-build-pr-637-v1",
    repository: "vasilyevstan/betstan",
    headRepository: "vasilyevstan/betstan",
    workflowPath: ".github/workflows/production-build.yml",
    trustedBlob: "0967ec4afc6664f43a84ccf3813de4594fd4da94",
    authorizedBlob: "1e3118276cc4746e824303245339c25de4411c15",
    pullNumber: 637,
    headRef: "fix/actions-node24",
    baseRef: "dev",
    issuedAt: "2026-09-17T01:04:52.000Z",
    expiresAt: "2026-09-18T01:04:52.000Z",
    receiptSha: "5393127d0f5ce048781dc48f265acc04ddbf4de0",
  };
  const expectedPromotionWorkflowAuthorization = {
    id: "node24-production-build-promotion-636-v1",
    repository: "vasilyevstan/betstan",
    headRepository: "vasilyevstan/betstan",
    workflowPath: ".github/workflows/production-build.yml",
    trustedBlob: "0967ec4afc6664f43a84ccf3813de4594fd4da94",
    authorizedBlob: "1e3118276cc4746e824303245339c25de4411c15",
    pullNumber: 636,
    headRef: "dev",
    baseRef: "master",
    issuedAt: "2026-09-17T01:04:52.000Z",
    expiresAt: "2026-09-18T01:04:52.000Z",
    receiptSha: "88245cd48429e8e314531792be358e5e218312f2",
  };
  const historicalNode24WorkflowAuthorizations = [
    {
      id: "node24-production-build-pr-637-v2",
      repository: "vasilyevstan/betstan",
      headRepository: "vasilyevstan/betstan",
      workflowPath: ".github/workflows/production-build.yml",
      trustedBlob: "0967ec4afc6664f43a84ccf3813de4594fd4da94",
      authorizedBlob: "1e3118276cc4746e824303245339c25de4411c15",
      pullNumber: 637,
      headRef: "fix/actions-node24",
      baseRef: "dev",
      issuedAt: "2026-09-18T03:28:46.000Z",
      expiresAt: "2026-09-19T03:28:46.000Z",
      receiptSha: "3252064e9566dcb19cd8b9724064b8bc2ee6e1a0",
    },
    {
      id: "node24-production-build-promotion-636-v2",
      repository: "vasilyevstan/betstan",
      headRepository: "vasilyevstan/betstan",
      workflowPath: ".github/workflows/production-build.yml",
      trustedBlob: "0967ec4afc6664f43a84ccf3813de4594fd4da94",
      authorizedBlob: "1e3118276cc4746e824303245339c25de4411c15",
      pullNumber: 636,
      headRef: "dev",
      baseRef: "master",
      issuedAt: "2026-09-18T03:28:46.000Z",
      expiresAt: "2026-09-19T03:28:46.000Z",
      receiptSha: "ccd0beaaeb306ef48b86fcb7566dfa8c1e7bd2b1",
    },
  ];
  const retiredLeanDeliveryWorkflowAuthorizations = [
    {
      id: "lean-delivery-production-build-source-reapply-v1",
      repository: "vasilyevstan/betstan",
      headRepository: "vasilyevstan/betstan",
      workflowPath: ".github/workflows/production-build.yml",
      trustedBlob: "1e3118276cc4746e824303245339c25de4411c15",
      authorizedBlob: "7f036e038c780d929417ea7e9f6227bdf9d5fb89",
      pullNumber: null,
      headRef: "ci/lean-production-build-reapply",
      baseRef: "dev",
      issuedAt: "2026-11-04T21:28:21.000Z",
      expiresAt: "2026-11-06T21:28:21.000Z",
      receiptSha: "07fedd21c7965a4a49df05b5b838b2ae176b3b81",
    },
    {
      id: "lean-delivery-production-build-promotion-selector-v3",
      repository: "vasilyevstan/betstan",
      headRepository: "vasilyevstan/betstan",
      workflowPath: ".github/workflows/production-build.yml",
      trustedBlob: "1e3118276cc4746e824303245339c25de4411c15",
      authorizedBlob: "7f036e038c780d929417ea7e9f6227bdf9d5fb89",
      pullNumber: null,
      headRef: "dev",
      baseRef: "master",
      issuedAt: "2026-11-04T16:00:00.000Z",
      expiresAt: "2026-11-11T16:00:00.000Z",
      receiptSha: "a1b9ec456eb2241f85294f0d3963d5fdfaebe827",
    },
  ];
  const retiredNativeDispatchWorkflowAuthorizations = [
    {
      id: "native-dispatch-production-build-source-20261105-v1",
      repository: "vasilyevstan/betstan",
      headRepository: "vasilyevstan/betstan",
      workflowPath: ".github/workflows/production-build.yml",
      trustedBlob: "7f036e038c780d929417ea7e9f6227bdf9d5fb89",
      authorizedBlob: "8d9f264ea75645a7eb2571bfdfa3d771d4f61c84",
      pullNumber: null,
      headRef: "ci/native-dispatch-adoption",
      baseRef: "dev",
      issuedAt: "2026-11-05T11:32:54.000Z",
      expiresAt: "2026-11-11T11:32:54.000Z",
      receiptSha: "d007b67d1206034b61ccb6cc7063d9ac3f00bacb",
    },
    {
      id: "native-dispatch-production-build-promotion-20261105-v1",
      repository: "vasilyevstan/betstan",
      headRepository: "vasilyevstan/betstan",
      workflowPath: ".github/workflows/production-build.yml",
      trustedBlob: "7f036e038c780d929417ea7e9f6227bdf9d5fb89",
      authorizedBlob: "8d9f264ea75645a7eb2571bfdfa3d771d4f61c84",
      pullNumber: null,
      headRef: "dev",
      baseRef: "master",
      issuedAt: "2026-11-05T11:32:54.000Z",
      expiresAt: "2026-11-11T11:32:54.000Z",
      receiptSha: "d007b67d1206034b61ccb6cc7063d9ac3f00bacb",
    },
  ];
  const configuredWorkflowAuthorizationTime = "2026-12-15T18:54:01.000Z";
  const scheduling = {
    repository: "vasilyevstan/betstan",
    headRepository: "vasilyevstan/betstan",
    workflowPath: ".github/workflows/production-build.yml",
    trustedBlob: "f293998b1990d1896442595924963d1aa47d6fe8",
    authorizedBlob: "44e57da361650a3c4200bdc87ec35137610801df",
    pullNumber: null,
    issuedAt: "2026-12-15T18:54:00.000Z",
    expiresAt: "2026-12-17T18:54:00.000Z",
    receiptSha: "bf6075d29580aed9f9bb5f0a999e58f4e3f19456",
  };
  const configured = publishPrPolicy.trustedWorkflowBlobAuthorizations;
  assert.deepEqual(configured, [
    {
      ...scheduling,
      id: "delivery-scheduling-source-20261215-v1",
      headRef: "perf/delivery-reliability",
      baseRef: "dev",
    },
    {
      ...scheduling,
      id: "delivery-scheduling-promotion-20261215-v1",
      headRef: "dev",
      baseRef: "master",
    },
  ]);
  for (const authorization of configured) {
    const lookup = {
      authorizations: configured,
      repository: scheduling.repository,
      workflowPath: scheduling.workflowPath,
      trustedBlob: scheduling.trustedBlob,
      authorizedBlob: scheduling.authorizedBlob,
      pull: {
        number: 999, state: "open", headRepository: scheduling.headRepository,
        headRef: authorization.headRef, baseRef: authorization.baseRef,
      },
      now: configuredWorkflowAuthorizationTime,
    };
    assert.deepEqual(publishPrPolicy.findWorkflowAuthorization(lookup), authorization);
    for (const mismatch of [
      { authorizedBlob: "0".repeat(40) },
      { pull: { ...lookup.pull, state: "closed" } },
      { pull: { ...lookup.pull, headRef: "perf/other" } },
    ]) assert.equal(publishPrPolicy.findWorkflowAuthorization({ ...lookup, ...mismatch }), null);
    assert.throws(() => publishPrPolicy.findWorkflowAuthorization({
      ...lookup, now: authorization.expiresAt,
    }), /stale or expired/);
  }
  for (const authorization of retiredNativeDispatchWorkflowAuthorizations) {
    const lookup = {
      authorizations: retiredNativeDispatchWorkflowAuthorizations,
      repository: authorization.repository, workflowPath: authorization.workflowPath,
      trustedBlob: authorization.trustedBlob, authorizedBlob: authorization.authorizedBlob,
      pull: { number: 999, state: "open", headRepository: authorization.headRepository,
        headRef: authorization.headRef, baseRef: authorization.baseRef },
      now: "2026-11-05T11:33:00.000Z",
    };
    assert.equal(publishPrPolicy.findWorkflowAuthorization({
      ...lookup, authorizations: publishPrPolicy.trustedWorkflowBlobAuthorizations,
      now: configuredWorkflowAuthorizationTime,
    }), null, "adoption must retain no live production-caller authorization");
    assert.deepEqual(publishPrPolicy.findWorkflowAuthorization(lookup), authorization);
    for (const mismatch of [
      { authorizedBlob: "0".repeat(40) }, { trustedBlob: "0".repeat(40) },
      { repository: "another/repository" },
      { pull: { ...lookup.pull, state: "closed" } },
      { pull: { ...lookup.pull, headRepository: "another/repository" } },
      { pull: { ...lookup.pull, headRef: `${authorization.headRef}-other` } },
      { pull: { ...lookup.pull, baseRef: authorization.baseRef === "dev" ? "master" : "dev" } },
    ]) assert.equal(publishPrPolicy.findWorkflowAuthorization({ ...lookup, ...mismatch }), null);
    for (const now of ["2026-11-05T11:32:53.999Z", authorization.expiresAt]) {
      assert.throws(() => publishPrPolicy.findWorkflowAuthorization({ ...lookup, now }), /stale or expired/);
    }
  }
  for (const authorization of retiredLeanDeliveryWorkflowAuthorizations) {
    assert.deepEqual(
      publishPrPolicy.findWorkflowAuthorization({
        authorizations: publishPrPolicy.trustedWorkflowBlobAuthorizations,
        repository: authorization.repository,
        workflowPath: authorization.workflowPath,
        trustedBlob: authorization.trustedBlob,
        authorizedBlob: authorization.authorizedBlob,
        pull: {
          number: 999,
          state: "open",
          headRepository: authorization.headRepository,
          headRef: authorization.headRef,
          baseRef: authorization.baseRef,
        },
        now: configuredWorkflowAuthorizationTime,
      }),
      null,
    );
    assert.equal(
      publishPrPolicy.findWorkflowAuthorization({
        authorizations: publishPrPolicy.trustedWorkflowBlobAuthorizations,
        repository: authorization.repository,
        workflowPath: authorization.workflowPath,
        trustedBlob: authorization.trustedBlob,
        authorizedBlob: authorization.authorizedBlob,
        pull: {
          number: 999,
          state: "closed",
          headRepository: authorization.headRepository,
          headRef: authorization.headRef,
          baseRef: authorization.baseRef,
        },
        now: configuredWorkflowAuthorizationTime,
      }),
      null,
    );
  }
  assert.equal(
    publishPrPolicy.findWorkflowAuthorization({
      authorizations: publishPrPolicy.trustedWorkflowBlobAuthorizations,
      repository: "vasilyevstan/betstan",
      workflowPath: ".github/workflows/production-build.yml",
      trustedBlob: "1e3118276cc4746e824303245339c25de4411c15",
      authorizedBlob: "7f036e038c780d929417ea7e9f6227bdf9d5fb89",
      pull: {
        number: 956,
        state: "open",
        headRepository: "vasilyevstan/betstan",
        headRef: "ci/lean-production-build-blob",
        baseRef: "dev",
      },
      now: configuredWorkflowAuthorizationTime,
    }),
    null,
  );
  for (const authorization of historicalNode24WorkflowAuthorizations) {
    const lookup = {
      authorizations: historicalNode24WorkflowAuthorizations,
      repository: authorization.repository,
      workflowPath: authorization.workflowPath,
      trustedBlob: authorization.trustedBlob,
      authorizedBlob: authorization.authorizedBlob,
      pull: {
        number: authorization.pullNumber,
        headRepository: authorization.headRepository,
        headRef: authorization.headRef,
        baseRef: authorization.baseRef,
      },
      now: "2026-09-18T04:28:46.000Z",
    };
    assert.deepEqual(
      publishPrPolicy.findWorkflowAuthorization(lookup),
      authorization,
    );
    for (const mismatch of [
      { repository: "another/repository" },
      { workflowPath: ".github/workflows/production-deploy.yml" },
      { trustedBlob: "0".repeat(40) },
      { authorizedBlob: "0".repeat(40) },
      { pull: { ...lookup.pull, number: 638 } },
      { pull: { ...lookup.pull, headRepository: "another/repository" } },
      {
        pull: {
          ...lookup.pull,
          headRef: `${authorization.headRef}-unapproved`,
        },
      },
      {
        pull: {
          ...lookup.pull,
          baseRef: authorization.baseRef === "dev" ? "master" : "dev",
        },
      },
    ]) {
      assert.equal(
        publishPrPolicy.findWorkflowAuthorization({ ...lookup, ...mismatch }),
        null,
      );
    }
    for (const now of [
      "2026-09-18T03:28:45.999Z",
      "2026-09-19T03:28:46.000Z",
    ]) {
      assert.throws(
        () => publishPrPolicy.findWorkflowAuthorization({ ...lookup, now }),
        /workflow authorization is stale or expired/,
      );
    }
  }
  for (const retired of [
    expectedWorkflowAuthorization,
    expectedPromotionWorkflowAuthorization,
    ...historicalNode24WorkflowAuthorizations,
  ]) {
    assert.equal(
      publishPrPolicy.trustedWorkflowBlobAuthorizations.some(
        ({ id }) => id === retired.id,
      ),
      false,
    );
    assert.equal(
      publishPrPolicy.findWorkflowAuthorization({
        authorizations: publishPrPolicy.trustedWorkflowBlobAuthorizations,
        repository: retired.repository,
        workflowPath: retired.workflowPath,
        trustedBlob: retired.trustedBlob,
        authorizedBlob: retired.authorizedBlob,
        pull: {
          number: retired.pullNumber,
          headRepository: retired.headRepository,
          headRef: retired.headRef,
          baseRef: retired.baseRef,
        },
        now: configuredWorkflowAuthorizationTime,
      }),
      null,
    );
  }
  assert.equal(
    Object.isFrozen(publishPrPolicy.trustedWorkflowBlobAuthorizations),
    true,
  );
  const publisherSource = fs.readFileSync(
    path.join(__dirname, "publish-pr-policy.js"),
    "utf8",
  );
  assert.equal(
    publisherSource.includes(`const TRUSTED_WORKFLOW_BLOB_AUTHORIZATIONS = Object.freeze([
  {
    id: "node24-production-build-pr-637-v1",
    repository: "vasilyevstan/betstan",
    headRepository: "vasilyevstan/betstan",
    workflowPath: ".github/workflows/production-build.yml",
    trustedBlob: "0967ec4afc6664f43a84ccf3813de4594fd4da94",
    authorizedBlob: "1e3118276cc4746e824303245339c25de4411c15",
    pullNumber: 637,
    headRef: "fix/actions-node24",
    baseRef: "dev",
    issuedAt: "2026-09-17T01:04:52.000Z",
    expiresAt: "2026-09-18T01:04:52.000Z",
    receiptSha: "5393127d0f5ce048781dc48f265acc04ddbf4de0",
  },
  {
    id: "node24-production-build-promotion-636-v1",
    repository: "vasilyevstan/betstan",
    headRepository: "vasilyevstan/betstan",
    workflowPath: ".github/workflows/production-build.yml",
    trustedBlob: "0967ec4afc6664f43a84ccf3813de4594fd4da94",
    authorizedBlob: "1e3118276cc4746e824303245339c25de4411c15",
    pullNumber: 636,
    headRef: "dev",
    baseRef: "master",
    issuedAt: "2026-09-17T01:04:52.000Z",
    expiresAt: "2026-09-18T01:04:52.000Z",
    receiptSha: "88245cd48429e8e314531792be358e5e218312f2",
  },
]);`),
    false,
  );
  assert(
    !publisherSource.includes(
      'id: "lean-delivery-production-build-source-reapply-v1"',
    ),
  );
  assert(
    !publisherSource.includes(
      'id: "lean-delivery-production-build-promotion-selector-v3"',
    ),
  );
  assert(
    !publisherSource.includes(
      'id: "lean-delivery-production-build-source-selector-v3"',
    ),
  );
  assert(
    !publisherSource.includes(
      'id: "lean-delivery-production-build-source-selector-v2"',
    ),
  );
  assert(
    !publisherSource.includes(
      'id: "lean-delivery-production-build-promotion-selector-v2"',
    ),
  );
  assert.deepEqual(
    publishPrPolicy.trustedCoverageAssetAuthorizations,
    [],
  );
  assert.equal(
    Object.isFrozen(publishPrPolicy.trustedCoverageAssetAuthorizations),
    true,
  );
  assert.match(
    publisherSource,
    /const TRUSTED_COVERAGE_ASSET_AUTHORIZATIONS_JSON = String\.raw`\[\]`;/,
  );

  const unchangedCoveragePathCalls = [];
  const unchangedCoverageAssetReads = [];
  const unchangedCoverage = await execute({
    pullFileListCalls: unchangedCoveragePathCalls,
    assetReadCalls: unchangedCoverageAssetReads,
  });
  assert.equal(
    unchangedCoverage.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .every(({ state }) => state === "success"),
    true,
  );
  assert.deepEqual(unchangedCoveragePathCalls, []);
  assert.equal(
    unchangedCoverageAssetReads.some(({ path: filePath }) =>
      [COVERAGE_REVIEW_PATH, COVERAGE_INVOCATION_PATH].includes(
        filePath,
      ),
    ),
    false,
  );

  for (const [filePath, changedBlob] of [
    [COVERAGE_REVIEW_PATH, CHANGED_REVIEW_BLOB],
    [COVERAGE_INVOCATION_PATH, CHANGED_INVOCATION_BLOB],
  ]) {
    const validatorOnlyAssetReads = [];
    const validatorOnlyCorrection = await execute({
      headAssetBlobs: { [filePath]: changedBlob },
      assetReadCalls: validatorOnlyAssetReads,
    });
    assert.equal(
      validatorOnlyCorrection.statuses
        .filter(({ context }) =>
          context.startsWith("pr-quality-gates/"),
        )
        .every(({ state }) => state === "success"),
      true,
    );
    assert.equal(
      validatorOnlyAssetReads.some(({ path: readPath }) =>
        [COVERAGE_REVIEW_PATH, COVERAGE_INVOCATION_PATH].includes(
          readPath,
        ),
      ),
      false,
    );
  }

  const oldHeadAssetReads = [];
  const oldHeadWithoutValidators = await execute({
    assetReadCalls: oldHeadAssetReads,
    missingAssetPathsByRef: {
      [HEAD_SHA]: [COVERAGE_REVIEW_PATH, COVERAGE_INVOCATION_PATH],
    },
  });
  assert.equal(
    oldHeadWithoutValidators.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .every(({ state }) => state === "success"),
    true,
  );
  assert.equal(
    oldHeadAssetReads.some(({ path: filePath }) =>
      [COVERAGE_REVIEW_PATH, COVERAGE_INVOCATION_PATH].includes(
        filePath,
      ),
    ),
    false,
  );

  for (const headAssetBlobs of [
    { [COVERAGE_ENGINE_PATH]: CHANGED_ENGINE_BLOB },
    { [COVERAGE_HARNESS_PATH]: CHANGED_HARNESS_BLOB },
  ]) {
    const mixedCoveragePair = await execute({ headAssetBlobs });
    assertQualityFailure(mixedCoveragePair);
    assert(
      mixedCoveragePair.statuses.some(({ description }) =>
        description.includes("incomplete coverage pair"),
      ),
    );
  }

  const changedCoveragePair = {
    [COVERAGE_ENGINE_PATH]: CHANGED_ENGINE_BLOB,
    [COVERAGE_HARNESS_PATH]: CHANGED_HARNESS_BLOB,
  };
  const sourcePull = coverageSourcePull();
  const sourceTransitionStatuses = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
    }),
  ];
  for (const [
    ref,
    filePath,
    expectedReason,
  ] of [
    [
      "master",
      COVERAGE_REVIEW_PATH,
      "coverage-review-is-not-in-default",
    ],
    [
      BASE_SHA,
      COVERAGE_REVIEW_PATH,
      "coverage-review-is-not-in-base",
    ],
    [
      HEAD_SHA,
      COVERAGE_REVIEW_PATH,
      "coverage-review-is-not-in-head",
    ],
    [
      MERGE_SHA,
      COVERAGE_REVIEW_PATH,
      "coverage-review-is-not-in-merge-snapshot",
    ],
    [
      "master",
      COVERAGE_INVOCATION_PATH,
      "coverage-invocation-is-not-in-default",
    ],
    [
      BASE_SHA,
      COVERAGE_INVOCATION_PATH,
      "coverage-invocation-is-not-in-base",
    ],
    [
      HEAD_SHA,
      COVERAGE_INVOCATION_PATH,
      "coverage-invocation-is-not-in-head",
    ],
    [
      MERGE_SHA,
      COVERAGE_INVOCATION_PATH,
      "coverage-invocation-is-not-in-merge-snapshot",
    ],
  ]) {
    const pullFileReads = [];
    const missingValidator = await execute({
      currentPull: sourcePull,
      headAssetBlobs: changedCoveragePair,
      changedFiles: COVERAGE_ALLOWED_PATHS,
      missingAssetPathsByRef: { [ref]: [filePath] },
      pullFileListCalls: pullFileReads,
      transitionStatuses: sourceTransitionStatuses,
    });
    assertQualityFailure(missingValidator);
    assert(
      missingValidator.messages.some((message) =>
        message.includes(`reason=${expectedReason}`),
      ),
    );
    assert.deepEqual(pullFileReads, []);
  }

  for (const [
    ref,
    filePath,
    changedBlob,
    expectedReason,
  ] of [
    [
      BASE_SHA,
      COVERAGE_REVIEW_PATH,
      CHANGED_REVIEW_BLOB,
      "coverage-review-base-differs-from-default",
    ],
    [
      HEAD_SHA,
      COVERAGE_REVIEW_PATH,
      CHANGED_REVIEW_BLOB,
      "coverage-review-head-differs-from-default",
    ],
    [
      MERGE_SHA,
      COVERAGE_REVIEW_PATH,
      CHANGED_REVIEW_BLOB,
      "coverage-review-differs-from-default",
    ],
    [
      BASE_SHA,
      COVERAGE_INVOCATION_PATH,
      CHANGED_INVOCATION_BLOB,
      "coverage-invocation-base-differs-from-default",
    ],
    [
      HEAD_SHA,
      COVERAGE_INVOCATION_PATH,
      CHANGED_INVOCATION_BLOB,
      "coverage-invocation-head-differs-from-default",
    ],
    [
      MERGE_SHA,
      COVERAGE_INVOCATION_PATH,
      CHANGED_INVOCATION_BLOB,
      "coverage-invocation-differs-from-default",
    ],
  ]) {
    const pullFileReads = [];
    const validatorDrift = await execute({
      currentPull: sourcePull,
      headAssetBlobs: changedCoveragePair,
      changedFiles: COVERAGE_ALLOWED_PATHS,
      assetBlobsByRef: {
        [ref]: { [filePath]: changedBlob },
      },
      pullFileListCalls: pullFileReads,
      transitionStatuses: sourceTransitionStatuses,
    });
    assertQualityFailure(validatorDrift);
    assert(
      validatorDrift.messages.some((message) =>
        message.includes(`reason=${expectedReason}`),
      ),
    );
    assert.deepEqual(pullFileReads, []);
  }

  const activationAssetReads = [];
  const unknownCoveragePair = await execute({
    currentPull: sourcePull,
    headAssetBlobs: changedCoveragePair,
    changedFiles: COVERAGE_ALLOWED_PATHS,
    transitionStatuses: sourceTransitionStatuses,
    assetReadCalls: activationAssetReads,
  });
  assertQualityFailure(unknownCoveragePair);
  for (const filePath of [
    COVERAGE_REVIEW_PATH,
    COVERAGE_INVOCATION_PATH,
  ]) {
    assert.deepEqual(
      activationAssetReads
        .filter(({ path: readPath }) => readPath === filePath)
        .map(({ ref }) => ref)
        .sort(),
      ["master", BASE_SHA, HEAD_SHA, MERGE_SHA].sort(),
    );
  }

  const coverageManualRefresh = await execute({
    currentPull: sourcePull,
    headAssetBlobs: changedCoveragePair,
    changedFiles: COVERAGE_ALLOWED_PATHS,
    coverageAuthorizations: [coverageAuthorization()],
    transitionStatuses: sourceTransitionStatuses,
  });
  assert.deepEqual(
    coverageManualRefresh.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["pending"],
  );
  assert.equal(
    coverageManualRefresh.statuses.some(({ context }) =>
      context.startsWith("trusted-coverage-integration/"),
    ),
    false,
  );
  assert(
    coverageManualRefresh.messages.some((message) =>
      message.includes(
        "coverage integration authorization may be consumed only by the selected run's workflow_run",
      ),
    ),
  );

  const coverageAuthorizationStatuses = [];
  const exactCoverageCompletion = await execute({
    eventName: "workflow_run",
    currentPull: sourcePull,
    headAssetBlobs: changedCoveragePair,
    changedFiles: COVERAGE_ALLOWED_PATHS,
    coverageAuthorizations: [coverageAuthorization()],
    authorizationStatuses: coverageAuthorizationStatuses,
    transitionStatuses: sourceTransitionStatuses,
  });
  assert.deepEqual(
    exactCoverageCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success"],
  );
  assert.deepEqual(
    exactCoverageCompletion.statuses
      .filter(({ context }) =>
        context.startsWith("trusted-coverage-integration/"),
      )
      .map(({ state }) => state),
    ["pending", "success"],
  );

  const advancedBasePull = coverageSourcePull({
    base: { ref: "dev", sha: ADVANCED_BASE_SHA },
  });
  const advancedBaseRun = workflowRun({
    pull_requests: [
      {
        number: advancedBasePull.number,
        head: { sha: HEAD_SHA },
        base: { sha: ADVANCED_BASE_SHA },
      },
    ],
  });
  const advancedBaseTransitionStatuses = [
    qualityTransitionStatus({
      context: "trusted-quality-transition/dev",
      description: transitionDescription({
        contentFingerprint: sourceFingerprint(HEAD_SHA, ADVANCED_BASE_SHA),
      }),
    }),
  ];
  const advancedBaseCompletion = await execute({
    eventName: "workflow_run",
    currentPull: advancedBasePull,
    run: advancedBaseRun,
    listedRuns: [advancedBaseRun],
    headAssetBlobs: changedCoveragePair,
    assetBlobsByRef: {
      [ADVANCED_BASE_SHA]: {
        [COVERAGE_ENGINE_PATH]: TRUSTED_ENGINE_BLOB,
        [COVERAGE_HARNESS_PATH]: TRUSTED_HARNESS_BLOB,
        [COVERAGE_REVIEW_PATH]: TRUSTED_REVIEW_BLOB,
        [COVERAGE_INVOCATION_PATH]: TRUSTED_INVOCATION_BLOB,
      },
    },
    changedFiles: COVERAGE_ALLOWED_PATHS,
    coverageAuthorizations: [coverageAuthorization()],
    transitionStatuses: advancedBaseTransitionStatuses,
    policyRunOverrides: {
      pull_requests: [
        {
          number: advancedBasePull.number,
          head: { sha: HEAD_SHA },
          base: { sha: ADVANCED_BASE_SHA },
        },
      ],
    },
    comparisonsByBasehead: {
      [`${HEAD_SHA}...${ADVANCED_BASE_SHA}`]: {
        status: "diverged",
        mergeBase: BASE_SHA,
      },
      [`${ADVANCED_BASE_SHA}...${MERGE_SHA}`]: {
        status: "ahead",
        mergeBase: ADVANCED_BASE_SHA,
      },
      [`${HEAD_SHA}...${MERGE_SHA}`]: {
        status: "ahead",
        mergeBase: HEAD_SHA,
      },
    },
  });
  assert.deepEqual(
    advancedBaseCompletion.statuses
      .filter(({ context }) =>
        context.startsWith("trusted-coverage-integration/"),
      )
      .map(({ state }) => state),
    ["pending", "success"],
  );

  const paginatedJobs = [
    ...Array.from({ length: 100 }, (_, index) =>
      workflowJob({
        id: index + 1,
        name: `fixture-job-${index + 1}`,
      }),
    ),
    workflowJob({ id: 101 }),
  ];
  const paginatedJobCalls = [];
  const paginatedJobReceipts = [];
  const paginatedJobCompletion = await execute({
    eventName: "workflow_run",
    currentPull: sourcePull,
    headAssetBlobs: changedCoveragePair,
    changedFiles: COVERAGE_ALLOWED_PATHS,
    coverageAuthorizations: [coverageAuthorization()],
    authorizationStatuses: paginatedJobReceipts,
    transitionStatuses: sourceTransitionStatuses,
    workflowJobsByRunId: { 102: paginatedJobs },
    workflowJobListCalls: paginatedJobCalls,
  });
  assert(
    paginatedJobCompletion.statuses.some(
      ({ context, state }) =>
        context.startsWith("trusted-coverage-integration/") &&
        state === "success",
    ),
  );
  assert.equal(paginatedJobReceipts.length, 2);
  assert(
    paginatedJobCalls.some(
      ({ page, perPage }) => page === 2 && perPage === 100,
    ),
  );

  const laggingJob = workflowJob({ id: 101, status: "in_progress" });
  const rereads = [];
  const settled = await execute({
    eventName: "workflow_run",
    workflowJobListCalls: rereads,
    workflowJobsByRunId: {
      get 102() {
        return rereads.length <= 3 ? [...paginatedJobs.slice(0, 100), laggingJob] : paginatedJobs;
      },
    },
  });
  assertQualitySuccess(settled);
  assert.deepEqual(rereads.map(({ page }) => page), [1, 2, 3, 1, 2, 3]);
  assert(rereads.every(({ runId, attemptNumber }) => runId === 102 && attemptNumber === 1));
  const stuck = [];
  assertQualityFailure(await execute({
    eventName: "workflow_run",
    workflowJobListCalls: stuck,
    workflowJobsByRunId: { 102: [laggingJob] },
  }));
  assert.equal(stuck.filter(({ page }) => page === 1).length, 3);
  const laggingChild = { ...laggingJob, name: "child" };
  for (const invalid of [
    [{ ...laggingJob, run_attempt: 2 }],
    [workflowJob({ conclusion: "failure" })],
    [workflowJob({ conclusion: "skipped" })],
    [workflowJob(), workflowJob({ id: 2 })],
    [laggingChild],
    [laggingChild, workflowJob({ head_sha: BASE_SHA })],
    [laggingChild, workflowJob({ conclusion: "failure" })],
    [laggingChild, workflowJob({ id: laggingChild.id })],
  ]) {
    const pages = [];
    const receipts = [];
    assertQualityFailure(await execute({
      eventName: "workflow_run",
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization()],
      authorizationStatuses: receipts,
      workflowJobListCalls: pages,
      workflowJobsByRunId: {
        get 102() {
          if (pages.length === 2) {
            throw Object.assign(new Error("trailing page unavailable"), { status: 503 });
          }
          return pages.length === 1 ? invalid : [workflowJob()];
        },
      },
    }));
    assert.equal(receipts.length, 0);
    assert.equal(pages.length, 1);
  }
  for (const replacement of [
    workflowJob({ id: 999 }),
    workflowJob({ id: laggingJob.id, name: "other", conclusion: "failure" }),
  ]) {
    const receipts = [];
    const pages = [];
    const children = paginatedJobs.slice(0, 100);
    assertQualityFailure(await execute({
      eventName: "workflow_run",
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization()],
      authorizationStatuses: receipts,
      workflowJobListCalls: pages,
      workflowJobsByRunId: {
        get 102() {
          if (pages.length <= 3) return [laggingJob, ...children];
          if (pages.length === 4) return [replacement, ...children];
          if (pages.length === 5) {
            throw Object.assign(new Error("next page unavailable"), { status: 503 });
          }
          return paginatedJobs;
        },
      },
    }));
    assert.equal(receipts.length, 0);
    assert.deepEqual(pages.map(({ page }) => page), [1, 2, 3, 1]);
  }

  const jobInventoryFailures = [
    {
      workflowJobsByRunId: {
        102: [
          workflowJob({ id: 1 }),
          workflowJob({
            id: 2,
            status: "completed",
            conclusion: "failure",
          }),
        ],
      },
    },
    {
      workflowJobsByRunId: {
        102: [
          workflowJob({ id: 1 }),
          workflowJob({ id: 1, name: "duplicate-id" }),
        ],
      },
    },
    {
      workflowJobsByRunId: {
        102: [workflowJob({ run_id: 999 })],
      },
    },
    {
      workflowJobsByRunId: {
        102: [workflowJob({ run_attempt: 2 })],
      },
    },
    {
      workflowJobsByRunId: {
        102: [workflowJob({ id: null })],
      },
    },
    {
      workflowJobPagesByRunId: {
        102: [
          {
            total_count: 101,
            jobs: paginatedJobs.slice(0, 99),
          },
        ],
      },
    },
    {
      workflowJobPagesByRunId: {
        102: [
          {
            total_count: 101,
            jobs: paginatedJobs.slice(0, 100),
          },
          {
            total_count: 102,
            jobs: paginatedJobs.slice(100),
          },
        ],
      },
    },
  ];
  for (const jobInventoryFailure of jobInventoryFailures) {
    const failedReceipts = [];
    const result = await execute({
      eventName: "workflow_run",
      currentPull: sourcePull,
      headAssetBlobs: changedCoveragePair,
      changedFiles: COVERAGE_ALLOWED_PATHS,
      coverageAuthorizations: [coverageAuthorization()],
      authorizationStatuses: failedReceipts,
      transitionStatuses: sourceTransitionStatuses,
      ...jobInventoryFailure,
    });
    assertQualityFailure(result);
    assert.equal(failedReceipts.length, 0);
  }

  const provenanceFailures = [
    {
      transitionStatuses: [
        qualityTransitionStatus({
          context: "trusted-quality-transition/dev",
          created_at: "2026-02-30T09:30:00.000Z",
        }),
      ],
    },
    {
      transitionStatuses: [
        qualityTransitionStatus({
          context: "trusted-quality-transition/dev",
          created_at: "2026-09-02T08:59:59.000Z",
        }),
      ],
    },
    {
      policyRunOverrides: {
        created_at: "2026-09-02T08:59:59.000Z",
      },
    },
    {
      transitionStatuses: [
        qualityTransitionStatus({
          context: "trusted-quality-transition/dev",
          created_at: "2026-09-02T09:00:00.000Z",
        }),
      ],
      policyRunOverrides: {
        created_at: "2026-09-02T09:00:01.000Z",
      },
    },
    {
      transitionStatuses: [
        qualityTransitionStatus({
          context: "trusted-quality-transition/dev",
        }),
        {
          id: 999,
          context: "unrelated-status",
          state: "success",
          description: null,
          target_url: null,
          created_at: "not-a-timestamp",
          creator: ACTIONS_BOT,
        },
      ],
    },
  ];
  for (const provenanceFailure of provenanceFailures) {
    const failedReceipts = [];
    const result = await execute({
      eventName: "workflow_run",
      currentPull: sourcePull,
      headAssetBlobs: changedCoveragePair,
      changedFiles: COVERAGE_ALLOWED_PATHS,
      coverageAuthorizations: [coverageAuthorization()],
      authorizationStatuses: failedReceipts,
      transitionStatuses: sourceTransitionStatuses,
      ...provenanceFailure,
    });
    assertQualityFailure(result);
    assert.equal(failedReceipts.length, 0);
  }
  const wrongRepositoryStatuses = [];
  const wrongRepositoryReceipts = [];
  await assert.rejects(
    execute({
      eventName: "workflow_run",
      currentPull: sourcePull,
      run: workflowRun({
        repository: { full_name: "other/repo" },
      }),
      listedRuns: [
        workflowRun({
          repository: { full_name: "other/repo" },
        }),
      ],
      headAssetBlobs: changedCoveragePair,
      changedFiles: COVERAGE_ALLOWED_PATHS,
      coverageAuthorizations: [coverageAuthorization()],
      authorizationStatuses: wrongRepositoryReceipts,
      transitionStatuses: sourceTransitionStatuses,
      statusSink: wrongRepositoryStatuses,
    }),
    /quality workflow run inventory entry is malformed/,
  );
  assert.equal(wrongRepositoryStatuses.length, 0);
  assert.equal(wrongRepositoryReceipts.length, 0);

  const repeatedCoverageCompletion = await execute({
    eventName: "workflow_run",
    currentPull: sourcePull,
    headAssetBlobs: changedCoveragePair,
    changedFiles: COVERAGE_ALLOWED_PATHS,
    coverageAuthorizations: [coverageAuthorization()],
    authorizationStatuses: coverageAuthorizationStatuses,
    transitionStatuses: sourceTransitionStatuses,
  });
  assertQualityFailure(repeatedCoverageCompletion);
  assert(
    repeatedCoverageCompletion.messages.some((message) =>
      message.includes("coverage integration authorization receipt") &&
      message.includes("already started"),
    ),
  );

  const extraCoveragePath = await execute({
    currentPull: coverageSourcePull({
      changed_files: COVERAGE_ALLOWED_PATHS.length + 1,
    }),
    headAssetBlobs: changedCoveragePair,
    changedFiles: [...COVERAGE_ALLOWED_PATHS, "unexpected.txt"],
    coverageAuthorizations: [coverageAuthorization()],
    transitionStatuses: sourceTransitionStatuses,
  });
  assertQualityFailure(extraCoveragePath);

  for (const override of [
    { repository: "other/repo" },
    { headRepository: "other/repo" },
    { pullNumber: 64 },
    { pullNumber: Number.MAX_SAFE_INTEGER + 1 },
    { headRef: "other-branch" },
    { headSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" },
    { headRef: "dev" },
    { baseRef: "master" },
    { baseSha: "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" },
    { id: `a${"b".repeat(64)}` },
    { expectedTests: 0 },
    { expectedTests: 1 },
    { expectedTests: 101 },
    { expectedTests: 103 },
    { expectedTests: 10_000 },
    { issuedAt: "2026-09-02T08:00:00Z" },
    { expiresAt: "2026-09-02T08:00:00.000Z" },
    {
      expiresAt: "2026-09-09T08:00:00.001Z",
    },
  ]) {
    const invalidCoverageAuthorization = await execute({
      currentPull: sourcePull,
      headAssetBlobs: changedCoveragePair,
      changedFiles: COVERAGE_ALLOWED_PATHS,
      coverageAuthorizations: [coverageAuthorization(override)],
      transitionStatuses: sourceTransitionStatuses,
    });
    assertQualityFailure(invalidCoverageAuthorization);
  }

  const invalidCoverageAdoption = await execute({
    currentPull: sourcePull,
    headAssetBlobs: changedCoveragePair,
    changedFiles: COVERAGE_ALLOWED_PATHS,
    coverageAuthorizations: [coverageAuthorization()],
    comparisonStatus: "diverged",
    transitionStatuses: sourceTransitionStatuses,
  });
  assertQualityFailure(invalidCoverageAdoption);

  const duplicateCoverageAuthorization = coverageAuthorization();
  const duplicateCoverageResult = await execute({
    currentPull: sourcePull,
    headAssetBlobs: changedCoveragePair,
    changedFiles: COVERAGE_ALLOWED_PATHS,
    coverageAuthorizations: [
      duplicateCoverageAuthorization,
      { ...duplicateCoverageAuthorization },
    ],
    transitionStatuses: sourceTransitionStatuses,
  });
  assertQualityFailure(duplicateCoverageResult);
  assert(
    duplicateCoverageResult.messages.some((message) =>
      message.includes("duplicate coverage authorization id"),
    ),
  );

  const afterExpiryCompletion = await execute({
    eventName: "workflow_run",
    currentPull: sourcePull,
    headAssetBlobs: changedCoveragePair,
    changedFiles: COVERAGE_ALLOWED_PATHS,
    coverageAuthorizations: [coverageAuthorization()],
    authorizationNow: "2026-09-04T12:00:00.000Z",
    transitionStatuses: sourceTransitionStatuses,
  });
  assert.deepEqual(
    afterExpiryCompletion.statuses
      .filter(({ context }) =>
        context.startsWith("trusted-coverage-integration/"),
      )
      .map(({ state }) => state),
    ["pending", "success"],
  );

  const runAtExpiry = workflowRun({
    created_at: coverageAuthorization().expiresAt,
  });
  const expiryBoundary = await execute({
    eventName: "workflow_run",
    currentPull: sourcePull,
    run: runAtExpiry,
    listedRuns: [runAtExpiry],
    headAssetBlobs: changedCoveragePair,
    changedFiles: COVERAGE_ALLOWED_PATHS,
    coverageAuthorizations: [coverageAuthorization()],
    transitionStatuses: [
      qualityTransitionStatus({
        context: "trusted-quality-transition/dev",
        description: transitionDescription({ binding: runAtExpiry.id }),
      }),
    ],
  });
  assertQualityFailure(expiryBoundary);

  const fingerprint = publishPrPolicy.coverageAuthorizationFingerprint(
    coverageAuthorization(),
  );
  assert.match(fingerprint, /^[0-9a-f]{40}$/);
  assert.equal(
    publishPrPolicy.coverageAuthorizationFingerprint({
      ...coverageAuthorization(),
    }),
    fingerprint,
  );
  assert.notEqual(
    publishPrPolicy.coverageAuthorizationFingerprint(
      coverageAuthorization({ receiptSha: HEAD_SHA }),
    ),
    fingerprint,
  );

  const promotionFixture = coveragePromotionFixture();
  const exactPromotion = await execute(promotionFixture.options);
  assert.deepEqual(
    exactPromotion.statuses
      .filter(({ context }) =>
        context.startsWith("trusted-coverage-promotion/"),
      )
      .map(({ state }) => state),
    ["pending", "success"],
  );
  assert.equal(promotionFixture.promotionReceipt.length, 2);
  assert(
    promotionFixture.promotionReceipt.every(
      ({ description }) =>
        description.startsWith(`v1|p|${fingerprint}|`) &&
        description.includes(`|${promotionFixture.promotionRun.id}|1|`),
    ),
  );

  const oversizedStatusPage = coveragePromotionFixture();
  const sourceReceiptStatuses =
    oversizedStatusPage.options.commitStatusesByRef[BASE_SHA];
  oversizedStatusPage.options.commitStatusPagesByRef = {
    [BASE_SHA]: [
      [
        ...Array.from({ length: 99 }, (_, index) => ({
          id: 10_000 + index,
          context: `unrelated-status-${index}`,
          state: "success",
          description: null,
          target_url: null,
          created_at: "2026-09-02T10:00:00.000Z",
          creator: ACTIONS_BOT,
        })),
        ...sourceReceiptStatuses,
      ],
      [],
    ],
  };
  const oversizedStatusResult = await execute(
    oversizedStatusPage.options,
  );
  assertQualityFailure(oversizedStatusResult);
  assert.equal(oversizedStatusPage.promotionReceipt.length, 0);
  assert(
    oversizedStatusResult.messages.some((message) =>
      message.includes("authorization receipt response is malformed"),
    ),
  );

  const unsafeStatusIdentity = coveragePromotionFixture();
  unsafeStatusIdentity.options.commitStatusesByRef[BASE_SHA][0].id =
    Number.MAX_SAFE_INTEGER + 1;
  const unsafeStatusResult = await execute(
    unsafeStatusIdentity.options,
  );
  assertQualityFailure(unsafeStatusResult);
  assert.equal(unsafeStatusIdentity.promotionReceipt.length, 0);
  assert(
    unsafeStatusResult.messages.some((message) =>
      message.includes("commit status entry is malformed"),
    ),
  );

  for (const receiptPolicyRunCase of [
    {
      name: "mismatched run response ID",
      mutate: (fixture) => {
        fixture.options.workflowRunsById[301].id = 302;
      },
    },
    {
      name: "Boolean run workflow ID",
      mutate: (fixture) => {
        fixture.options.workflowRunsById[301].workflow_id = true;
      },
    },
    {
      name: "unsafe run workflow ID",
      mutate: (fixture) => {
        fixture.options.workflowRunsById[301].workflow_id =
          Number.MAX_SAFE_INTEGER + 1;
      },
    },
    {
      name: "Boolean relation PR number",
      mutate: (fixture) => {
        fixture.options.workflowRunsById[301]
          .pull_requests[0].number = true;
      },
    },
    {
      name: "unsafe relation PR number",
      mutate: (fixture) => {
        fixture.options.workflowRunsById[301]
          .pull_requests[0].number = Number.MAX_SAFE_INTEGER + 1;
      },
    },
  ]) {
    const invalidReceiptPolicyRun = coveragePromotionFixture();
    receiptPolicyRunCase.mutate(invalidReceiptPolicyRun);
    const result = await execute(invalidReceiptPolicyRun.options);
    assertQualityFailure(result);
    assert.equal(invalidReceiptPolicyRun.promotionReceipt.length, 0);
    assert(
      result.messages.some((message) =>
        message.includes(
          "coverage authorization receipt does not originate from trusted branch-policy",
        ),
      ),
      receiptPolicyRunCase.name,
    );
  }

  const promotionReplay = await execute(promotionFixture.options);
  assertQualityFailure(promotionReplay);
  assert(
    promotionReplay.messages.some((message) =>
      message.includes(
        "coverage promotion authorization receipt was already started",
      ),
    ),
  );

  for (const promotionFiles of [
    [
      COVERAGE_ENGINE_PATH,
      COVERAGE_HARNESS_PATH,
      ".github/workflows/branch-policy.yml",
    ],
    [
      COVERAGE_ENGINE_PATH,
      {
        filename: COVERAGE_HARNESS_PATH,
        previous_filename: "moderation/src/legacy.ts",
        status: "renamed",
      },
    ],
  ]) {
    const restrictedDrift = coveragePromotionFixture({
      promotionFiles,
    });
    const result = await execute(restrictedDrift.options);
    assertQualityFailure(result);
    assert.equal(restrictedDrift.promotionReceipt.length, 0);
  }

  const staleLiveTip = coveragePromotionFixture({
    branchShaOverrides: { dev: HEAD_SHA },
  });
  assertQualityFailure(await execute(staleLiveTip.options));
  assert.equal(staleLiveTip.promotionReceipt.length, 0);

  const earlierPromotion = pull({
    number: 62,
    head: {
      ref: "dev",
      sha: PROMOTION_HEAD_SHA,
      repo: { full_name: "example/repo" },
    },
    base: { ref: "master", sha: BASE_SHA },
  });
  const serializedPromotion = coveragePromotionFixture({
    openPulls: [earlierPromotion],
  });
  assertQualityFailure(await execute(serializedPromotion.options));
  assert.equal(serializedPromotion.promotionReceipt.length, 0);

  const unmergedSource = coveragePromotionFixture({
    sourcePullOverrides: {
      state: "open",
      merged: false,
      merged_at: null,
    },
  });
  assertQualityFailure(await execute(unmergedSource.options));
  assert.equal(unmergedSource.promotionReceipt.length, 0);

  const pendingOnlyIntegration = coveragePromotionFixture();
  pendingOnlyIntegration.options.commitStatusesByRef[BASE_SHA].splice(1);
  assertQualityFailure(await execute(pendingOnlyIntegration.options));
  assert.equal(pendingOnlyIntegration.promotionReceipt.length, 0);

  const wrongSourceAncestry = coveragePromotionFixture({
    comparisonsByBasehead: {
      [`${SOURCE_MERGE_COMMIT_SHA}...${PROMOTION_HEAD_SHA}`]: {
        status: "diverged",
        mergeBase: BASE_SHA,
      },
    },
  });
  assertQualityFailure(await execute(wrongSourceAncestry.options));
  assert.equal(wrongSourceAncestry.promotionReceipt.length, 0);

  const aggregatePromotionFiles = [
    COVERAGE_ENGINE_PATH,
    COVERAGE_HARNESS_PATH,
    ...Array.from(
      { length: 205 },
      (_, index) => `moderation/src/aggregate-${index}.ts`,
    ),
  ];
  const aggregatePromotion = coveragePromotionFixture({
    promotionFiles: aggregatePromotionFiles,
  });
  const aggregatePromotionCalls = [];
  const aggregatePromotionJobCalls = [];
  aggregatePromotion.options.pullFileListCalls =
    aggregatePromotionCalls;
  aggregatePromotion.options.workflowJobsByRunId = {
    102: paginatedJobs,
  };
  aggregatePromotion.options.workflowJobListCalls =
    aggregatePromotionJobCalls;
  const aggregatePromotionResult = await execute(
    aggregatePromotion.options,
  );
  assert(
    aggregatePromotionResult.statuses.some(
      ({ context, state }) =>
        context.startsWith("trusted-coverage-promotion/") &&
        state === "success",
    ),
  );
  assert(
    aggregatePromotionCalls.some(
      ({ page, perPage }) => page === 3 && perPage === 100,
    ),
  );
  assert(
    aggregatePromotionJobCalls.some(
      ({ runId, page, perPage }) =>
        runId === 102 && page === 2 && perPage === 100,
    ),
  );

  const manualAuthorizedRefresh = await execute({
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
  });
  assert.deepEqual(
    manualAuthorizedRefresh.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["pending", "pending"],
  );
  assert.equal(
    manualAuthorizedRefresh.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ),
    false,
  );
  assert(
    manualAuthorizedRefresh.messages.some((message) =>
      message.includes(
        "workflow authorization may be consumed only by the selected run's workflow_run",
      ),
    ),
  );

  const editedAuthorizedWorkflow = await execute({
    eventName: "pull_request_target",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    transitionStatuses: [],
  });
  assert.deepEqual(
    editedAuthorizedWorkflow.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["pending", "pending"],
  );
  assert.equal(
    editedAuthorizedWorkflow.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ),
    false,
  );

  const preAuthorizationRefresh = await execute({
    headBlob: CHANGED_BLOB,
    run: workflowRun({
      id: 101,
      created_at: "2026-08-31T12:00:00.000Z",
    }),
    workflowAuthorizations: [workflowAuthorization()],
  });
  assert.deepEqual(
    preAuthorizationRefresh.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["pending", "pending"],
  );
  assert.equal(
    preAuthorizationRefresh.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ),
    false,
  );

  const equalAuthorizationTimestamp = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({ issuedAt: "2026-09-02T10:00:00.000Z" }),
    ],
  });
  assert.deepEqual(
    equalAuthorizationTimestamp.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["pending", "pending"],
  );
  assert.equal(
    equalAuthorizationTimestamp.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ),
    false,
  );

  const issuedAt = "2026-09-02T10:00:00.000Z";
  for (const createdAt of [
    "2026-09-02T09:59:59.000Z",
    issuedAt,
  ]) {
    const unboundAuthorizedTransitions = [
      qualityTransitionStatus({
        description: transitionDescription({ binding: null }),
      }),
    ];
    const unboundAuthorized = await execute({
      headBlob: CHANGED_BLOB,
      listedRuns: [
        workflowRun({
          created_at: createdAt,
        }),
      ],
      workflowAuthorizations: [
        workflowAuthorization({ issuedAt }),
      ],
      transitionStatuses: unboundAuthorizedTransitions,
    });
    assertNoQualitySuccess(unboundAuthorized);
    assert.equal(
      unboundAuthorizedTransitions[0].description,
      transitionDescription({ binding: null }),
    );
  }

  const delayedAuthorizedTransitions = [
    qualityTransitionStatus({
      description: transitionDescription({ binding: null }),
    }),
  ];
  const delayedAuthorizationStatuses = [];
  const preAuthorizationRun = workflowRun({
    id: 102,
    created_at: "2026-09-02T09:59:59.000Z",
    html_url: workflowRunUrl(102),
  });
  const postAuthorizationRun = workflowRun({
    id: 103,
    created_at: "2026-09-02T10:00:01.000Z",
    html_url: workflowRunUrl(103),
  });
  const beforeDelayedCompletion = await execute({
    headBlob: CHANGED_BLOB,
    listedRuns: [preAuthorizationRun],
    workflowAuthorizations: [
      workflowAuthorization({ issuedAt }),
    ],
    authorizationStatuses: delayedAuthorizationStatuses,
    transitionStatuses: delayedAuthorizedTransitions,
  });
  assertNoQualitySuccess(beforeDelayedCompletion);
  assert.equal(
    delayedAuthorizedTransitions[0].description,
    transitionDescription({ binding: null }),
  );
  const delayedAuthorizedCompletion = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    run: postAuthorizationRun,
    listedRuns: [preAuthorizationRun, postAuthorizationRun],
    workflowAuthorizations: [
      workflowAuthorization({ issuedAt }),
    ],
    authorizationStatuses: delayedAuthorizationStatuses,
    transitionStatuses: delayedAuthorizedTransitions,
  });
  assert.deepEqual(
    delayedAuthorizedCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.equal(
    delayedAuthorizedTransitions[0].description,
    transitionDescription({ binding: 103 }),
  );
  assert.deepEqual(
    delayedAuthorizationStatuses
      .filter(({ context }) =>
        context.startsWith("trusted-workflow-authorization/"),
      )
      .map(({ state }) => state),
    ["success", "pending"],
  );

  const immediateAuthorizedTransitions = [];
  const immediateAuthorized = await execute({
    eventName: "pull_request_target",
    eventAction: "edited",
    headBlob: CHANGED_BLOB,
    listedRuns: [preAuthorizationRun, postAuthorizationRun],
    workflowAuthorizations: [
      workflowAuthorization({ issuedAt }),
    ],
    transitionStatuses: immediateAuthorizedTransitions,
  });
  assertNoQualitySuccess(immediateAuthorized);
  assert.equal(immediateAuthorizedTransitions.length, 0);

  const exactAuthorizedCompletion = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
  });
  assert.deepEqual(
    exactAuthorizedCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.deepEqual(
    exactAuthorizedCompletion.statuses
      .filter(({ context }) =>
        context.startsWith("trusted-workflow-authorization/"),
      )
      .map(({ state }) => state),
    ["pending", "success"],
  );

  const preIssueSelectorCompletion = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({
        pullNumber: null,
        issuedAt: "2026-09-02T09:30:00.000Z",
      }),
    ],
  });
  assertNoQualitySuccess(preIssueSelectorCompletion);
  assert.equal(
    preIssueSelectorCompletion.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ),
    false,
  );

  const selectorAuthorizationStatuses = [];
  const exactSelectorCompletion = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({
        pullNumber: null,
        issuedAt: "2026-09-02T08:30:00.000Z",
      }),
    ],
    authorizationStatuses: selectorAuthorizationStatuses,
  });
  assert.deepEqual(
    exactSelectorCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.deepEqual(
    selectorAuthorizationStatuses
      .filter(({ context }) =>
        context.startsWith("trusted-workflow-authorization/"),
      )
      .map(({ state }) => state),
    ["success", "pending"],
  );

  const ambiguousSelectorStatuses = [];
  const ambiguousSelectorCompletion = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({
        pullNumber: null,
        issuedAt: "2026-09-02T08:30:00.000Z",
      }),
    ],
    openPulls: [
      pull(),
      pull({ number: 64 }),
    ],
    authorizationStatuses: ambiguousSelectorStatuses,
  });
  assertQualityFailure(ambiguousSelectorCompletion);
  assert.equal(ambiguousSelectorStatuses.length, 0);

  const changingSelectorPulls = [pull()];
  const changingSelectorStatuses = [];
  const changingSelectorCompletion = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      workflowAuthorization({
        pullNumber: null,
        issuedAt: "2026-09-02T08:30:00.000Z",
      }),
    ],
    openPulls: changingSelectorPulls,
    authorizationStatuses: changingSelectorStatuses,
    beforeStatusWrite: (status) => {
      if (
        status.context.startsWith("trusted-workflow-authorization/") &&
        status.state === "pending"
      ) {
        changingSelectorPulls.push(pull({ number: 64 }));
      }
    },
  });
  assertQualityFailure(changingSelectorCompletion);
  assert.deepEqual(
    changingSelectorStatuses
      .filter(({ context }) =>
        context.startsWith("trusted-workflow-authorization/"),
      )
      .map(({ state }) => state),
    ["pending"],
  );

  const postReceiptSelectorPulls = [pull()];
  const postReceiptSelectorStatuses = [];
  const postReceiptPublishedStatuses = [];
  let selectorQualitySuccessWrites = 0;
  await assert.rejects(
    execute({
      eventName: "workflow_run",
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [
        workflowAuthorization({
          pullNumber: null,
          issuedAt: "2026-09-02T08:30:00.000Z",
        }),
      ],
      openPulls: postReceiptSelectorPulls,
      authorizationStatuses: postReceiptSelectorStatuses,
      statusSink: postReceiptPublishedStatuses,
      beforeStatusWrite: (status) => {
        if (
          status.context.startsWith("pr-quality-gates/") &&
          status.state === "success"
        ) {
          selectorQualitySuccessWrites += 1;
          if (selectorQualitySuccessWrites === 2) {
            postReceiptSelectorPulls.push(pull({ number: 64 }));
          }
        }
      },
    }),
    /workflow selector authorization does not match exactly one open pull request/,
  );
  assert.deepEqual(
    postReceiptSelectorStatuses
      .filter(({ context }) =>
        context.startsWith("trusted-workflow-authorization/"),
      )
      .map(({ state }) => state),
    ["success", "pending"],
  );
  const postReceiptLatestStates = new Map();
  for (const status of postReceiptPublishedStatuses) {
    if (status.context.startsWith("pr-quality-gates/")) {
      postReceiptLatestStates.set(
        `${status.sha}:${status.context}`,
        status.state,
      );
    }
  }
  assert.deepEqual(
    [...postReceiptLatestStates.values()],
    ["pending", "pending"],
  );

  const mismatchedAuthorizations = [
    { repository: "other/repo" },
    { workflowPath: ".github/workflows/other.yml" },
    { trustedBlob: "6666666666666666666666666666666666666666" },
    { authorizedBlob: "7777777777777777777777777777777777777777" },
    { pullNumber: 64 },
    { headRepository: "other/repo" },
    { headRef: "other-branch" },
    { baseRef: "dev" },
  ];
  for (const override of mismatchedAuthorizations) {
    const result = await execute({
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization(override)],
    });
    assert.equal(result.statuses[2].state, "failure");
    assert.equal(result.statuses[3].state, "failure");
  }

  for (const override of [
    { headRef: "*" },
    { issuedAt: "2026-09-03T12:00:00.000Z" },
    {
      issuedAt: "2026-08-20T12:00:00.000Z",
      expiresAt: "2026-09-03T12:00:00.000Z",
    },
    { expiresAt: "2026-09-02T12:00:00.000Z" },
  ]) {
    const result = await execute({
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization(override)],
    });
    assert.equal(result.statuses[2].state, "failure");
    assert(
      result.messages.some((message) =>
        message.includes("workflow authorization"),
      ),
    );
  }

  const duplicateAuthorization = workflowAuthorization();
  const duplicateResult = await execute({
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [
      duplicateAuthorization,
      { ...duplicateAuthorization },
    ],
  });
  assert.equal(duplicateResult.statuses[2].state, "failure");
  assert(
    duplicateResult.messages.some((message) =>
      message.includes("duplicate workflow authorization id"),
    ),
  );

  const durableStatuses = [];
  const firstConsumption = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    authorizationStatuses: durableStatuses,
  });
  assert(
    firstConsumption.statuses.some(
      ({ context, state }) =>
        context ===
          "trusted-workflow-authorization/production-build-555555555555-pr-63" &&
        state === "success",
    ),
  );
  const resumedConsumption = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    authorizationStatuses: durableStatuses,
    contextRunId: 101,
  });
  assert.deepEqual(
    resumedConsumption.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.deepEqual(
    durableStatuses
      .filter(({ context }) =>
        context.startsWith("trusted-workflow-authorization/"),
      )
      .map(({ state }) => state),
    ["success", "pending"],
  );
  const secondConsumption = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    authorizationStatuses: durableStatuses,
    contextRunId: 102,
  });
  assert.deepEqual(
    secondConsumption.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["failure", "failure"],
  );
  assert(
    secondConsumption.messages.some((message) =>
      message.includes("already started"),
    ),
  );

  const pendingStatuses = [];
  const pendingEvaluation = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    authorizationStatuses: pendingStatuses,
    run: workflowRun({ status: "in_progress", conclusion: null }),
  });
  assert.equal(pendingStatuses.length, 0);
  assert.deepEqual(
    pendingEvaluation.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["pending", "pending"],
    pendingEvaluation.messages.join("\n"),
  );

  for (const status of [
    "in_progress",
    "pending",
    "queued",
    "requested",
    "waiting",
  ]) {
    const nonterminalReceipts = [];
    const nonterminalRun = workflowRun({
      status,
      conclusion: null,
    });
    const nonterminalEvaluation = await execute({
      eventName: "workflow_run",
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization()],
      authorizationStatuses: nonterminalReceipts,
      run: nonterminalRun,
      listedRuns: [nonterminalRun],
    });
    assert.deepEqual(
      nonterminalEvaluation.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["pending", "pending"],
    );
    assert.equal(nonterminalReceipts.length, 0);
  }

  for (const conclusion of [
    "action_required",
    "cancelled",
    "failure",
    "neutral",
    "skipped",
    "stale",
    "startup_failure",
    "timed_out",
  ]) {
    const unsuccessfulReceipts = [];
    const unsuccessfulRun = workflowRun({
      status: "completed",
      conclusion,
    });
    const unsuccessfulEvaluation = await execute({
      eventName: "workflow_run",
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization()],
      authorizationStatuses: unsuccessfulReceipts,
      run: unsuccessfulRun,
      listedRuns: [unsuccessfulRun],
    });
    assert.deepEqual(
      unsuccessfulEvaluation.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["failure", "failure"],
    );
    assert.equal(unsuccessfulReceipts.length, 0);
  }

  const contentUpdatedPull = pull({
    title: "Updated pull request",
    updated_at: "2026-09-02T11:00:00.000Z",
  });
  const titleOnlyRefresh = await execute({
    currentPull: contentUpdatedPull,
  });
  assert.deepEqual(
    titleOnlyRefresh.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );

  const divergedReceipt = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    comparisonStatus: "diverged",
  });
  assert.deepEqual(
    divergedReceipt.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["failure", "failure"],
  );

  const validUnrelatedStatus = (id) => ({
    id,
    context: `unrelated-status-${id}`,
    state: "success",
    description: null,
    target_url: null,
    created_at: "2026-09-02T10:00:00.000Z",
    creator: ACTIONS_BOT,
  });
  const unrelatedStatuses = [validUnrelatedStatus(1)];
  const unrelatedStatusConsumption = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    workflowAuthorizations: [workflowAuthorization()],
    authorizationStatuses: unrelatedStatuses,
  });
  assert.deepEqual(
    unrelatedStatusConsumption.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );

  for (const malformedStatuses of [
    [{}],
    [
      {
        ...validUnrelatedStatus(1),
        context: null,
      },
    ],
    [
      ...Array.from({ length: 100 }, (_, index) =>
        validUnrelatedStatus(index + 1),
      ),
      {
        ...validUnrelatedStatus(101),
        state: "unknown",
      },
    ],
  ]) {
    const malformedInventory = await execute({
      eventName: "workflow_run",
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization()],
      authorizationStatuses: malformedStatuses,
    });
    assert.equal(
      malformedInventory.statuses.some(({ context }) =>
        context.startsWith("trusted-workflow-authorization/"),
      ),
      false,
    );
    assert.deepEqual(
      malformedInventory.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["failure", "failure"],
    );
    assert(
      malformedInventory.messages.some((message) =>
        message.includes("commit status entry is malformed"),
      ),
    );
  }

  const qualityCompletion = await execute({ eventName: "workflow_run" });
  assert.deepEqual(
    qualityCompletion.statuses.map(({ context, state, sha }) => ({
      context,
      state,
      sha,
    })),
    [
      {
        context: "pr-quality-gates/master",
        state: "success",
        sha: HEAD_SHA,
      },
      {
        context: "pr-quality-gates/master",
        state: "success",
        sha: MERGE_SHA,
      },
    ],
  );

  const failedExactCompletion = await execute({
    eventName: "workflow_run",
    run: workflowRun({
      id: 103,
      conclusion: "failure",
      html_url: workflowRunUrl(103),
    }),
    listedRuns: [
      workflowRun({
        id: 102,
        html_url: workflowRunUrl(102),
      }),
      workflowRun({
        id: 103,
        conclusion: "failure",
        html_url: workflowRunUrl(103),
      }),
    ],
    transitionStatuses: [
      qualityTransitionStatus({
        description: transitionDescription({ binding: 103 }),
      }),
    ],
  });
  assert.deepEqual(
    failedExactCompletion.statuses.map(({ state }) => state),
    ["failure", "failure"],
  );

  for (const candidateState of [
    { status: "in_progress", conclusion: null },
    { status: "completed", conclusion: "failure" },
  ]) {
    const mismatchedCompletion = await execute({
      eventName: "workflow_run",
      run: workflowRun({
        id: 103,
        ...candidateState,
        html_url: workflowRunUrl(103),
      }),
      listedRuns: [
        workflowRun({
          id: 102,
          html_url: workflowRunUrl(102),
        }),
        workflowRun({
          id: 103,
          ...candidateState,
          html_url: workflowRunUrl(103),
        }),
      ],
    });
    assert.deepEqual(
      mismatchedCompletion.statuses.map(({ state }) => state),
      ["pending", "pending"],
    );
  }

  const supersededCompletion = await execute({
    eventName: "workflow_run",
    run: workflowRun({
      id: 102,
      html_url: workflowRunUrl(102),
    }),
    listedRuns: [
      workflowRun({
        id: 103,
        status: "in_progress",
        conclusion: null,
        created_at: "2026-09-02T11:00:00.000Z",
        html_url: workflowRunUrl(103),
      }),
    ],
    transitionStatuses: [
      qualityTransitionStatus({
        description: transitionDescription({ binding: 103 }),
      }),
    ],
  });
  assert.deepEqual(
    supersededCompletion.statuses.map(({ state }) => state),
    ["pending", "pending"],
  );

  for (const eventName of ["workflow_dispatch", "pull_request_target"]) {
    for (const newerRunState of [
      { status: "in_progress", conclusion: null },
      { status: "completed", conclusion: "failure" },
    ]) {
      const staleMarkerRefresh = await execute({
        eventName,
        eventAction: "ready_for_review",
        headBlob: CHANGED_BLOB,
        listedRuns: [
          workflowRun({
            id: 102,
            html_url: workflowRunUrl(102),
          }),
          workflowRun({
            id: 103,
            ...newerRunState,
            created_at: "2026-09-02T11:00:00.000Z",
            html_url: workflowRunUrl(103),
          }),
        ],
        workflowAuthorizations: [workflowAuthorization()],
      });
      assertNoQualitySuccess(staleMarkerRefresh);
      assert.deepEqual(
        staleMarkerRefresh.statuses
          .filter(({ context }) =>
            context.startsWith("pr-quality-gates/"),
          )
          .map(({ state }) => state),
        ["pending", "pending"],
      );
      assert.equal(
        staleMarkerRefresh.statuses.some(({ context }) =>
          context.startsWith("trusted-workflow-authorization/"),
        ),
        false,
      );
    }
  }

  const registrationGapCompletion = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    run: workflowRun({
      id: 101,
      created_at: "2026-09-02T08:00:00.000Z",
      html_url: workflowRunUrl(101),
    }),
    listedRuns: [
      workflowRun({
        id: 101,
        created_at: "2026-09-02T08:00:00.000Z",
        html_url: workflowRunUrl(101),
      }),
    ],
    workflowAuthorizations: [
      workflowAuthorization({
        issuedAt: "2026-09-01T12:00:00.000Z",
      }),
    ],
    transitionStatuses: [
      qualityTransitionStatus({
        description: transitionDescription({ binding: 103 }),
      }),
    ],
  });
  assert.deepEqual(
    registrationGapCompletion.statuses.map(({ state }) => state),
    ["pending", "pending"],
  );
  assert.equal(
    registrationGapCompletion.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ),
    false,
  );

  const readyPull = pull({
    updated_at: "2026-09-02T11:00:00.000Z",
  });
  const readyForReview = await execute({
    eventName: "pull_request_target",
    eventAction: "ready_for_review",
    currentPull: readyPull,
    eventPull: readyPull,
  });
  assert.deepEqual(
    readyForReview.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.equal(
    readyForReview.statuses.some(({ context }) =>
      context.startsWith("trusted-quality-transition/"),
    ),
    false,
  );

  const metadataRefresh = await execute({
    currentPull: readyPull,
  });
  assert.deepEqual(
    metadataRefresh.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );

  const missingTransition = await execute({
    transitionStatuses: [],
  });
  assert.deepEqual(
    missingTransition.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["pending", "pending"],
  );

  const forgedTransitionCreator = await execute({
    transitionStatuses: [
      qualityTransitionStatus({
        creator: { id: 1, login: "example", type: "User" },
      }),
    ],
  });
  assert.deepEqual(
    forgedTransitionCreator.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["failure", "failure"],
  );
  assert(
    forgedTransitionCreator.messages.some((message) =>
      message.includes("quality transition marker is malformed"),
    ),
  );

  for (const description of [
    transitionDescription().replace("|102", "|z"),
    transitionDescription({ version: 3 }).replace(
      PULL_CONTENT_FINGERPRINT,
      "a".repeat(31),
    ),
    transitionDescription({ number: Number.MAX_SAFE_INTEGER }),
  ]) {
    const malformedTransition = await execute({
      transitionStatuses: [
        qualityTransitionStatus({ description }),
      ],
    });
    assertNoQualitySuccess(malformedTransition);
    assert(
      malformedTransition.messages.some((message) =>
        message.includes("quality transition"),
      ),
    );
  }

  const malformedTransitionCreatedAt = await execute({
    transitionStatuses: [
      qualityTransitionStatus({ created_at: "not-a-timestamp" }),
    ],
  });
  assertNoQualitySuccess(malformedTransitionCreatedAt);
  assert(
    malformedTransitionCreatedAt.messages.some((message) =>
      message.includes("commit status entry is malformed"),
    ),
  );

  for (const invalidPullUpdatedAt of [
    "2026-02-30T09:00:00.000Z",
    "2026-09-02T09:00:00.000+00:00",
    "2026-09-02T09:00:00.0000Z",
  ]) {
    const malformedPull = pull({ updated_at: invalidPullUpdatedAt });
    const producingStatuses = [];
    const producingReceipts = [];
    await assert.rejects(
      execute({
        eventName: "pull_request_target",
        currentPull: malformedPull,
        eventPull: malformedPull,
        statusSink: producingStatuses,
        authorizationStatuses: producingReceipts,
      }),
      /pull request updated_at timestamp is malformed/,
    );
    assert.equal(producingStatuses.length, 0);
    assert.equal(producingReceipts.length, 0);

    const recoveryStatuses = [];
    const recoveryReceipts = [];
    await assert.rejects(
      execute({
        eventName: "workflow_run",
        currentPull: malformedPull,
        statusSink: recoveryStatuses,
        authorizationStatuses: recoveryReceipts,
      }),
      /pull request updated_at timestamp is malformed/,
    );
    assert.equal(recoveryStatuses.length, 0);
    assert.equal(recoveryReceipts.length, 0);
  }

  const wrongTransitionWorkflow = await execute({
    policyRunOverrides: {
      workflow_id: 999,
      path: ".github/workflows/other.yml",
    },
  });
  assert.deepEqual(
    wrongTransitionWorkflow.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["failure", "failure"],
  );
  assert(
    wrongTransitionWorkflow.messages.some((message) =>
      message.includes(
        "quality transition marker does not originate from branch-policy",
      ),
    ),
  );

  const wrongTransitionPull = await execute({
    policyRunOverrides: {
      pull_requests: [
        {
          number: 64,
          head: { sha: HEAD_SHA },
          base: { sha: BASE_SHA },
        },
      ],
    },
  });
  assert.deepEqual(
    wrongTransitionPull.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["failure", "failure"],
  );

  const olderTransitionMarker = qualityTransitionStatus({
    id: 901,
    target_url: workflowRunUrl(100),
    created_at: "2026-09-02T09:30:00.000Z",
    description: transitionDescription({
      action: "opened",
      timestamp: "2026-09-02T09:00:00.000Z",
    }),
  });
  const newerTransitionMarker = qualityTransitionStatus({
    id: 902,
    target_url: workflowRunUrl(101),
    created_at: "2026-09-02T09:31:00.000Z",
    description: transitionDescription({
      action: "edited",
      timestamp: "2026-09-02T09:01:00.000Z",
    }),
  });
  for (const invalidOlderPolicyRun of [
    {
      workflow_id: 999,
      path: ".github/workflows/other.yml",
    },
    {
      repository: { full_name: "other/repo" },
    },
    {
      pull_requests: [
        {
          number: 64,
          head: { sha: HEAD_SHA },
          base: { sha: BASE_SHA },
        },
      ],
    },
    {
      event: "workflow_dispatch",
    },
    {
      html_url: workflowRunUrl(999),
    },
  ]) {
    const invalidHistoricalMarker = await execute({
      transitionStatuses: [
        newerTransitionMarker,
        olderTransitionMarker,
      ],
      policyRunOverridesById: {
        100: invalidOlderPolicyRun,
      },
    });
    assertNoQualitySuccess(invalidHistoricalMarker);
    assert(
      invalidHistoricalMarker.messages.some((message) =>
        message.includes(
          "quality transition marker does not originate from branch-policy",
        ),
      ),
    );
    const laterPull = pull({
      updated_at: "2026-09-02T09:02:00.000Z",
    });
    const invalidHistoryDuringCreation = await execute({
      eventName: "pull_request_target",
      currentPull: laterPull,
      eventPull: laterPull,
      transitionStatuses: [newerTransitionMarker, olderTransitionMarker],
      policyRunOverridesById: {
        100: invalidOlderPolicyRun,
      },
    });
    assertNoQualitySuccess(invalidHistoryDuringCreation);
    assert(
      invalidHistoryDuringCreation.messages.some((message) =>
        message.includes(
          "quality transition marker does not originate from branch-policy",
        ),
      ),
    );
  }

  for (const unresolvedHistoricalRun of [
    { status: "in_progress", conclusion: null },
    { conclusion: "neutral" },
    { conclusion: "skipped" },
    { conclusion: "unknown" },
  ]) {
    const unresolvedHistory = await execute({
      transitionStatuses: [newerTransitionMarker, olderTransitionMarker],
      policyRunOverridesById: { 100: unresolvedHistoricalRun },
    });
    assertNoQualitySuccess(unresolvedHistory);
  }

  const malformedNewestMarker = await execute({
    transitionStatuses: [
      qualityTransitionStatus({
        id: 902,
        target_url: workflowRunUrl(101),
        created_at: "2026-09-02T09:31:00.000Z",
        description: "malformed-newest-marker",
      }),
      olderTransitionMarker,
    ],
  });
  assertNoQualitySuccess(malformedNewestMarker);
  assert(
    malformedNewestMarker.messages.some((message) =>
      message.includes("quality transition marker"),
    ),
  );

  const recoveredTransition = await execute({
    transitionStatuses: [
      qualityTransitionStatus({
        description: transitionDescription({ binding: null }),
      }),
    ],
  });
  assert.deepEqual(
    recoveredTransition.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.deepEqual(
    recoveredTransition.statuses
      .filter(({ context }) =>
        context.startsWith("trusted-quality-transition/"),
      )
      .map(({ state }) => state),
    ["pending", "pending"],
  );

  const recoveredByCompletion = await execute({
    eventName: "workflow_run",
    transitionStatuses: [
      qualityTransitionStatus({
        description: transitionDescription({ binding: null }),
      }),
    ],
  });
  assert.deepEqual(
    recoveredByCompletion.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["success", "success"],
  );
  assert.deepEqual(
    recoveredByCompletion.statuses
      .filter(({ context }) =>
        context.startsWith("trusted-quality-transition/"),
      )
      .map(({ state }) => state),
    ["pending", "pending"],
  );

  const unboundTransition = await execute({
    listedRuns: [workflowRun({ created_at: PULL_UPDATED_AT })],
    transitionStatuses: [
      qualityTransitionStatus({
        description: transitionDescription({ binding: null }),
      }),
    ],
  });
  assert.deepEqual(
    unboundTransition.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["pending", "pending"],
  );

  const incompleteRunInventory = await execute({
    listedRuns: [workflowRun()],
    listedTotalCount: 2,
  });
  assert.deepEqual(
    incompleteRunInventory.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["failure", "failure"],
  );
  assert(
    incompleteRunInventory.messages.some((message) =>
      message.includes("quality workflow run inventory is incomplete"),
    ),
  );

  const unsafeRunId = Number.MAX_SAFE_INTEGER + 1;
  for (const malformedRun of [
    { id: 103 },
    workflowRun({
      id: unsafeRunId,
      html_url: workflowRunUrl(unsafeRunId),
    }),
    workflowRun({
      id: 103,
      workflow_id: "202",
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      run_attempt: 0,
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      path: 42,
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      head_repository: { full_name: "malformed" },
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      pull_requests: [
        {
          number: 63,
          head: {},
          base: { sha: BASE_SHA },
        },
      ],
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      created_at: "not-a-timestamp",
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      status: "unknown",
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      conclusion: {},
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      status: "queued",
      conclusion: "success",
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      status: "in_progress",
      conclusion: "failure",
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      status: "completed",
      conclusion: null,
      html_url: workflowRunUrl(103),
    }),
    workflowRun({
      id: 103,
      html_url: workflowRunUrl(104),
    }),
  ]) {
    const malformedRunInventory = await execute({
      listedRuns: [workflowRun(), malformedRun],
    });
    assertNoQualitySuccess(malformedRunInventory);
    assert(
      malformedRunInventory.messages.some((message) =>
        message.includes("quality workflow run inventory is malformed"),
      ),
    );
  }

  for (const validNonmatchingState of [
    { status: "queued", conclusion: null },
    { status: "in_progress", conclusion: null },
    { status: "completed", conclusion: "failure" },
    { status: "completed", conclusion: "success" },
  ]) {
    const validNonmatchingRunInventory = await execute({
      listedRuns: [
        workflowRun(),
        workflowRun({
          id: 103,
          path: ".github/workflows/other.yml",
          ...validNonmatchingState,
          html_url: workflowRunUrl(103),
        }),
      ],
    });
    assert.deepEqual(
      validNonmatchingRunInventory.statuses
        .filter(({ context }) => context.startsWith("pr-quality-gates/"))
        .map(({ state }) => state),
      ["success", "success"],
    );
  }

  const unrelatedRuns = Array.from({ length: 100 }, (_, index) =>
    workflowRun({
      id: 200 + index,
      head_sha: "9999999999999999999999999999999999999999",
      html_url: workflowRunUrl(200 + index),
    }),
  );
  const pagedSupersedingRun = workflowRun({
    id: 500,
    status: "in_progress",
    conclusion: null,
    created_at: "2026-09-02T11:00:00.000Z",
    html_url: workflowRunUrl(500),
  });
  const pagedSupersededCompletion = await execute({
    eventName: "workflow_run",
    headBlob: CHANGED_BLOB,
    run: workflowRun({
      id: 102,
      html_url: workflowRunUrl(102),
    }),
    listedRuns: [...unrelatedRuns, pagedSupersedingRun],
    workflowAuthorizations: [workflowAuthorization()],
    transitionStatuses: [
      qualityTransitionStatus({
        description: transitionDescription({ binding: 500 }),
      }),
    ],
  });
  assert.deepEqual(
    pagedSupersededCompletion.statuses.map(({ state }) => state),
    ["pending", "pending"],
  );
  assert.equal(
    pagedSupersededCompletion.statuses.some(({ context }) =>
      context.startsWith("trusted-workflow-authorization/"),
    ),
    false,
  );

  const duplicateRunInventory = await execute({
    listedRuns: [workflowRun(), workflowRun()],
  });
  assert.deepEqual(
    duplicateRunInventory.statuses
      .filter(({ context }) => context.startsWith("pr-quality-gates/"))
      .map(({ state }) => state),
    ["failure", "failure"],
  );
  assert(
    duplicateRunInventory.messages.some((message) =>
      message.includes("quality workflow run inventory contains duplicate IDs"),
    ),
  );

  const equalSecondRun = await execute({
    eventName: "workflow_run",
    run: workflowRun({
      created_at: PULL_UPDATED_AT,
    }),
  });
  assert.deepEqual(
    equalSecondRun.statuses.map(({ state }) => state),
    ["pending", "pending"],
  );

  await assert.rejects(
    execute({
      eventName: "workflow_run",
      run: workflowRun({
        pull_requests: [
          {
            number: 63,
            head: { sha: HEAD_SHA },
            base: { sha: BASE_SHA },
          },
          {
            number: 64,
            head: { sha: HEAD_SHA },
            base: { sha: BASE_SHA },
          },
        ],
      }),
    }),
    /exactly one pull request relation/,
  );

  const multipleRelationRun = workflowRun({
    pull_requests: [
      {
        number: 63,
        head: { sha: HEAD_SHA },
        base: { sha: BASE_SHA },
      },
      {
        number: 64,
        head: { sha: HEAD_SHA },
        base: { sha: BASE_SHA },
      },
    ],
  });
  for (const eventName of ["pull_request_target", "workflow_dispatch"]) {
    const refreshed = await execute({
      eventName,
      run: multipleRelationRun,
      headBlob: CHANGED_BLOB,
      workflowAuthorizations: [workflowAuthorization()],
    });
    assertNoQualitySuccess(refreshed);
    assert.equal(
      refreshed.statuses.some(({ context }) =>
        context.startsWith("trusted-workflow-authorization/"),
      ),
      false,
    );
  }

  const changedDuringPublication = pull({
    updated_at: "2026-09-02T11:00:00.000Z",
  });
  const prePublicationStatuses = [];
  const prePublicationMetadataDrift = await execute({
    currentPulls: [pull(), changedDuringPublication],
    transitionStatuses: [
      qualityTransitionStatus({ description: transitionDescription({ version: 4 }) }),
    ],
    statusSink: prePublicationStatuses,
  });
  assertQualitySuccess(prePublicationMetadataDrift);
  assert.equal(prePublicationStatuses.length, 4);

  const postPublicationStatuses = [];
  const postPublicationMetadataDrift = await execute({
    currentPulls: [pull(), pull(), changedDuringPublication],
    transitionStatuses: [
      qualityTransitionStatus({ description: transitionDescription({ version: 4 }) }),
    ],
    statusSink: postPublicationStatuses,
  });
  assertQualitySuccess(postPublicationMetadataDrift);
  const latestStates = new Map();
  for (const status of postPublicationStatuses) {
    latestStates.set(`${status.sha}:${status.context}`, status.state);
  }
  assert.equal(latestStates.size, 4);
  assert(
    [...latestStates.values()].every((state) => state === "success"),
  );

  for (const { binding, conclusion } of [
    { binding: null, conclusion: "failure" },
    { binding: 102, conclusion: "cancelled" },
    { binding: 102, conclusion: "timed_out" },
  ]) {
    const partialMarkers = [];
    const failedPolicyRunId = 401;
    const freshPolicyRunId = 402;
    const oldRun = workflowRun({
      created_at: timestampAfter(PULL_UPDATED_AT, 1_000),
    });
    const movedPull = pull({
      updated_at: timestampAfter(PULL_UPDATED_AT, 60_000),
    });
    const metadataDriftEvent = await execute({
      eventName: "pull_request_target",
      eventAction: "synchronize",
      currentPulls: [pull(), pull(), movedPull],
      contextRunId: failedPolicyRunId,
      transitionStatuses: partialMarkers,
      transitionStatusCreatedAt: timestampAfter(PULL_UPDATED_AT, 4_000),
      listedRuns: binding === null ? [] : [oldRun],
    });
    assertNoQualitySuccess(metadataDriftEvent);
    assert(
      partialMarkers.some(
        ({ description }) =>
          transitionBinding(description) === String(binding ?? "p"),
      ),
      "the failed publication must leave its pending or bound marker",
    );
    const failedOrigin = {
      [failedPolicyRunId]: { conclusion },
    };
    assertQualityFailure(
      await execute({
        currentPull: movedPull,
        transitionStatuses: partialMarkers.slice(),
        policyRunOverridesById: failedOrigin,
      }),
    );
    for (const { eventName, eventAction, updatedAt } of [
      {
        eventName: "pull_request_target",
        eventAction: "opened",
        updatedAt: timestampAfter(PULL_UPDATED_AT, 120_000),
      },
      {
        eventName: "pull_request_target",
        eventAction: "edited",
        updatedAt: timestampAfter(PULL_UPDATED_AT, 120_000),
      },
      {
        eventName: "pull_request_target",
        eventAction: "labeled",
        updatedAt: timestampAfter(PULL_UPDATED_AT, 120_000),
      },
    ]) {
      const nonRecoveringMarkers = partialMarkers.slice();
      const eventSnapshot = pull({ updated_at: updatedAt });
      const nonRecoveringEvent = await execute({
        eventName,
        eventAction,
        eventPull: eventSnapshot,
        currentPull: eventSnapshot,
        contextRunId: freshPolicyRunId,
        transitionStatuses: nonRecoveringMarkers,
        policyRunOverridesById: failedOrigin,
      });
      assertNoQualitySuccess(nonRecoveringEvent);
      assert(
        nonRecoveringMarkers.every(
          ({ target_url: targetUrl }) =>
            targetUrl !== workflowRunUrl(freshPolicyRunId),
        ),
        "replayed, equal-cutoff, or non-producing events cannot recover",
      );
    }

    for (const eventAction of ["synchronize", "reopened"]) {
      const freshPull = pull({
        updated_at: timestampAfter(PULL_UPDATED_AT, 120_000),
      });
      const freshRun = workflowRun({
        id: 203,
        created_at: timestampAfter(freshPull.updated_at, 1_000),
      });
      const runningFreshRun = {
        ...freshRun,
        status: "in_progress",
        conclusion: null,
      };
      const markers = partialMarkers.slice();
      const freshTransition = await execute({
        eventName: "pull_request_target",
        eventAction,
        eventPull: freshPull,
        currentPull: freshPull,
        contextRunId: freshPolicyRunId,
        transitionStatuses: markers,
        transitionStatusCreatedAt: timestampAfter(freshPull.updated_at, 2_000),
        policyRunOverridesById: failedOrigin,
        listedRuns: [oldRun, runningFreshRun],
      });
      assertNoQualitySuccess(freshTransition);
      const freshMarkers = markers.filter(
        ({ target_url: targetUrl }) =>
          targetUrl === workflowRunUrl(freshPolicyRunId),
      );
      assert.equal(
        freshMarkers.length,
        2,
        `${conclusion}/${eventAction} must establish its own pending and bound lineage`,
      );
      assert.deepEqual(
        freshMarkers.map(({ description }) => transitionBinding(description)),
        ["203", "p"],
      );

      const completionOptions = {
        eventName: "workflow_run",
        currentPull: freshPull,
        transitionStatuses: markers,
        policyRunOverridesById: failedOrigin,
      };
      const delayedOldCompletion = await execute({
        ...completionOptions,
        run: oldRun,
        listedRuns: [oldRun, runningFreshRun],
      });
      assertNoQualitySuccess(delayedOldCompletion);

      const freshCompletion = await execute({
        ...completionOptions,
        run: freshRun,
        listedRuns: [oldRun, freshRun],
      });
      assert.deepEqual(
        freshCompletion.statuses
          .filter(({ context }) => context.startsWith("pr-quality-gates/"))
          .map(({ state, target_url: targetUrl }) => [state, targetUrl]),
        [
          ["success", workflowRunUrl(freshRun.id)],
          ["success", workflowRunUrl(freshRun.id)],
        ],
        freshCompletion.messages.join("\n"),
      );

      const failedCurrentOrigin = await execute({
        ...completionOptions,
        run: freshRun,
        listedRuns: [freshRun],
        policyRunOverridesById: {
          ...failedOrigin,
          [freshPolicyRunId]: { conclusion },
        },
      });
      assertNoQualitySuccess(failedCurrentOrigin);
    }
  }

  const staleEvent = pull({
    head: {
      ref: "dev",
      sha: "3333333333333333333333333333333333333333",
      repo: { full_name: "example/repo" },
    },
  });
  await assert.rejects(
    execute({ eventName: "pull_request_target", eventPull: staleEvent }),
    /Pull request changed during policy evaluation/,
  );

  const branchPolicy = fs.readFileSync(
    path.join(__dirname, "../workflows/branch-policy.yml"),
    "utf8",
  );
  const dedupPull = pull({
    head: {
      ref: "feature/deduplicate-policy-report",
      sha: HEAD_SHA,
      repo: { full_name: "example/repo" },
    },
    base: { ref: "dev", sha: BASE_SHA },
  });
  const failedQualityRun = workflowRun({
    id: 102,
    conclusion: "failure",
  });
  const dedupTransition = qualityTransitionStatus({
    context: "trusted-quality-transition/dev",
    description: transitionDescription({ version: 4 }),
    target_url: workflowRunUrl(501),
  });
  const statusLedger = { [MERGE_SHA]: [dedupTransition] };
  const firstFailure = await execute({
    currentPull: dedupPull,
    eventPull: dedupPull,
    eventName: "pull_request_target",
    eventAction: "edited",
    run: failedQualityRun,
    listedRuns: [failedQualityRun],
    workflowRunsByHeadSha: { [HEAD_SHA]: [failedQualityRun] },
    workflowRunsById: {
      501: policyRun({
        id: 501,
        pull: dedupPull,
        event: "pull_request_target",
        createdAt: "2026-09-02T09:15:00.000Z",
      }),
    },
    transitionStatuses: [dedupTransition],
    commitStatusesByRef: statusLedger,
    branchShas: { master: BASE_SHA, dev: BASE_SHA },
    controlSha: BASE_SHA,
  });
  assert.match(firstFailure.policyResult?.reportKey ?? "", /^[0-9a-f]{32}$/);
  assert(firstFailure.statuses.some(({ context, state }) =>
    context === "pr-quality-gates/dev" && state === "failure",
  ));

  const repeatPull = pull({
    ...dedupPull,
    updated_at: "2026-09-02T11:00:00.000Z",
    labels: [{ name: "session:deduplicate-policy-report" }],
  });
  const priorPublisherRun = {
    id: 701,
    workflow_id: 201,
    path: ".github/workflows/branch-policy.yml",
    event: "pull_request_target",
    display_title: "branch-policy PR 63",
    repository: { full_name: "example/repo" },
    pull_requests: [{
      number: 63,
      head: { sha: HEAD_SHA },
      base: { sha: BASE_SHA },
    }],
    head_sha: HEAD_SHA,
    run_attempt: 1,
    check_suite_id: 9001,
    html_url: workflowRunUrl(701),
    created_at: "2026-09-02T11:01:00.000Z",
    status: "completed",
    conclusion: "failure",
  };
  const priorJob = {
    id: 800,
    run_id: priorPublisherRun.id,
    run_attempt: priorPublisherRun.run_attempt,
    head_sha: HEAD_SHA,
    name: "publish-current-pr-snapshot",
    status: "completed",
    conclusion: "failure",
    steps: [
      { name: "Publish PR-bound policy and quality statuses", conclusion: "failure" },
      {
        name: `Record exact quality failure evidence ${firstFailure.policyResult.reportKey}`,
        conclusion: "success",
      },
    ],
  };
  const priorClassifierJob = {
    id: 799,
    run_id: priorPublisherRun.id,
    run_attempt: priorPublisherRun.run_attempt,
    head_sha: HEAD_SHA,
    name: "classify-previous-source-failure",
    status: "completed",
    conclusion: "success",
    steps: [],
  };
  const priorCheck = {
    id: priorJob.id,
    name: "publish-current-pr-snapshot",
    head_sha: HEAD_SHA,
    app: { id: 15368, slug: "github-actions" },
    status: "completed",
    conclusion: "failure",
    details_url: `${workflowRunUrl(priorPublisherRun.id)}/job/${priorJob.id}`,
    check_suite: { id: priorPublisherRun.check_suite_id },
  };
  const repeatOptions = {
    currentPull: repeatPull,
    eventPull: repeatPull,
    eventName: "pull_request_target",
    eventAction: "labeled",
    eventLabelName: "session:deduplicate-policy-report",
    run: failedQualityRun,
    listedRuns: [failedQualityRun],
    workflowRunsByHeadSha: { [HEAD_SHA]: [failedQualityRun] },
    workflowRunsById: {
      501: {
        ...policyRun({
          id: 501,
          pull: repeatPull,
          event: "pull_request_target",
          createdAt: "2026-09-02T09:15:00.000Z",
        }),
      },
      [priorPublisherRun.id]: priorPublisherRun,
    },
    workflowJobsByRunId: { [priorPublisherRun.id]: [priorJob, priorClassifierJob] },
    transitionStatuses: [dedupTransition],
    commitStatusesByRef: statusLedger,
    branchShas: { master: BASE_SHA, dev: BASE_SHA },
    controlSha: BASE_SHA,
    checkRuns: [priorCheck],
  };
  const exactRepeat = await execute({ ...repeatOptions, classifyOnly: true });
  assert.equal(exactRepeat.policyResult?.key, firstFailure.policyResult.reportKey);
  assert.equal(exactRepeat.statuses.length, 0, "classification must not publish commit statuses");
  assert.equal(exactRepeat.policyResult.publisherUrl, priorPublisherRun.html_url);
  assert.equal(exactRepeat.policyResult.producerUrl, failedQualityRun.html_url);
  const chainedRepeat = await execute({ ...repeatOptions, classifyOnly: true });
  assert.equal(chainedRepeat.policyResult?.key, firstFailure.policyResult.reportKey);
  const confirmedRepeat = await execute({
    ...repeatOptions,
    confirmOnly: true,
    expectedKey: firstFailure.policyResult.reportKey,
  });
  assert.equal(confirmedRepeat.policyResult?.key, firstFailure.policyResult.reportKey);

  const staleStatusLedger = {
    [MERGE_SHA]: [{
      id: 9999,
      context: "pr-quality-gates/dev",
      state: "failure",
      description: "PR #63 quality workflow did not succeed",
      target_url: failedQualityRun.html_url,
      created_at: "2026-09-02T11:02:00.000Z",
      creator: ACTIONS_BOT,
    }, ...statusLedger[MERGE_SHA]],
  };
  const changedStatus = await execute({
    ...repeatOptions,
    classifyOnly: true,
    commitStatusesByRef: staleStatusLedger,
  });
  assert.equal(changedStatus.policyResult, null, "changed scoped status must not be deduplicated");
  const staleConfirmation = await execute({
    ...repeatOptions,
    confirmOnly: true,
    expectedKey: firstFailure.policyResult.reportKey,
    commitStatusesByRef: staleStatusLedger,
  });
  assert.equal(staleConfirmation.policyResult, null, "reporting boundary must revalidate scoped statuses");
  const changedAttempt = await execute({
    ...repeatOptions,
    classifyOnly: true,
    workflowRunsByHeadSha: {
      [HEAD_SHA]: [{
        ...failedQualityRun,
        run_attempt: 2,
        run_started_at: "2026-09-02T10:00:02.000Z",
        updated_at: "2026-09-02T10:05:01.000Z",
      }],
    },
  });
  assert.equal(changedAttempt.policyResult, null, "different producer attempt must not be deduplicated");
  const newerCheck = await execute({
    ...repeatOptions,
    classifyOnly: true,
    checkRuns: [
      priorCheck,
      {
        ...priorCheck,
        id: 801,
        status: "completed",
        conclusion: "success",
        details_url: `${workflowRunUrl(702)}/job/801`,
        check_suite: { id: 9002 },
      },
    ],
  });
  assert.equal(newerCheck.policyResult, null, "a newer same-name check invalidates the first failure");
  const failedClassifierJob = await execute({
    ...repeatOptions,
    classifyOnly: true,
    workflowJobsByRunId: {
      [priorPublisherRun.id]: [
        priorJob,
        { ...priorClassifierJob, conclusion: "failure" },
      ],
    },
  });
  assert.equal(failedClassifierJob.policyResult, null, "an auxiliary classifier failure is not suppressed");

  assert.match(
    branchPolicy,
    /concurrency:\s*\n\s*group: trusted-branch-policy-publisher-\$\{\{ github\.event\.workflow_run\.pull_requests\[0\]\.number && format\('source-quality PR \{0\}', github\.event\.workflow_run\.pull_requests\[0\]\.number\) \|\| github\.event\.workflow_run\.display_title \|\| format\('source-quality PR \{0\}', github\.event\.pull_request\.number \|\| inputs\.pr_number\) \}\}\s*\n\s*cancel-in-progress: false/,
  );
  assert.match(
    branchPolicy,
    /types:\s*\[opened, synchronize, reopened, edited, ready_for_review, labeled, unlabeled\]/,
  );
  assert.match(branchPolicy, /needs\.classify-previous-source-failure\.outputs\.report_key/);
  assert.match(branchPolicy, /'Previously reported source failure'/);
  assert.match(branchPolicy, /confirmReportedLabelFailure/);
  assert.match(branchPolicy, /refusing to publish under the non-required check name/);
  assert.match(branchPolicy, /checks: read/);
  assert.match(branchPolicy, /id: publish/);
  assert.match(branchPolicy, /steps\.confirm-repeat\.outputs\.reported/);
  assert.match(
    branchPolicy,
    /permissions:\s*\n\s*actions: read\s*\n\s*attestations: read\s*\n\s*contents: read\s*\n\s*issues: read\s*\n\s*pull-requests: read\s*\n\s*statuses: write/,
  );
  assert.doesNotMatch(branchPolicy, /issues: write/);
  const qualityTriggerActions = publisherSource.match(
    /const QUALITY_TRIGGER_ACTIONS = new Set\(\[([\s\S]*?)\]\);/,
  );
  assert(qualityTriggerActions);
  assert.doesNotMatch(qualityTriggerActions[1], /edited|labeled|unlabeled/);

  console.log("publish_pr_policy_tests=PASS");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
