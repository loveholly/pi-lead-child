// @pi-lead-child/engine 的公开 API。其他包只能从这里引用本包。
export * from "./agent-tools/connection-host.js";
export { localRegistry } from "@pi-lead-child/worker";
export { runSshHelper } from "./ssh-transport.js";
export { SSH_PI_VERSION, nodeToolchain, ensureWorker, prepareTunnel, type SshDeployment } from "./ssh-install.js";
export { sshHosts, sshDeployments } from "./ssh-hosts.js";
export * from "./agent-tools/definitions.js";
export * from "./agent-tools/local-attachments.js";
export * from "./agent-tools/task-bridge.js";
export * from "./children/manager.js";
export * from "./coordinator/checkpoints.js";
export * from "./coordinator/continuation-runner.js";
export * from "./coordinator/conversation-cards.js";
export * from "./coordinator/delegated-review.js";
export * from "./coordinator/dispatch.js";
export * from "./coordinator/run-choice.js";
export * from "./coordinator/reviewer-choice.js";
export * from "./coordinator/agent-choice-failure.js";
export * from "./coordinator/change-reviewer.js";
export * from "./coordinator/interventions.js";
export * from "./coordinator/outbound-questions.js";
export * from "./coordinator/parked-requests.js";
export * from "./coordinator/queued-follow-ups.js";
export * from "./coordinator/learning.js";
export * from "./coordinator/review-authority.js";
export { compareReviewFingerprints, type ReviewFingerprintComparison } from "./coordinator/workspace-integrity.js";
export * from "./coordinator/runtime-recovery.js";
export * from "./coordinator/service.js";
export * from "./coordinator/workbench.js";
export * from "./coordinator/workspace-actions.js";
export * from "./coordinator/delivery.js";
export * from "./coordinator/repository-checkout.js";
export * from "./coordinator/workspace-remote.js";
export * from "./coordinator/auto-pull-request.js";
export * from "./coordinator/delivery-snapshot.js";
export * from "./coordinator/delivery-open.js";
export * from "./coordinator/file-opener.js";
export * from "./coordinator/execution-plan.js";
export * from "./coordinator/acceptance-criteria.js";
export * from "./coordinator/review-packet.js";
export * from "./coordinator/review-verdict.js";
export * from "./ticket-actions/index.js";
export * from "./ui-actions/index.js";
export * from "./lead-profile.js";
export * from "./lead-avatar.js";
export * from "./reply-style.js";
export * from "./host-bypass.js";
export * from "./reply-style-extract.js";
export * from "./handbook-propose.js";
export * from "./design-preferences.js";
export * from "./coordinator/workspace.js";
export * from "./coordinator/workspace-policy.js";
export * from "./coordinator/git-facts.js";
export { warmRepositoryIdentity } from "./coordinator/project-resolver.js";
export * from "./pipeline/automatic-review.js";
export * from "./pipeline/delivery-run.js";
export * from "./pipeline/expired-session.js";
export * from "./pipeline/health-recovery.js";
export * from "./pipeline/orchestrator.js";
export * from "./pipeline/outcome-recovery.js";
export * from "./pipeline/outcome-repair.js";
export * from "./pipeline/preflight.js";
export * from "./pipeline/registration-steps.js";
export * from "./pipeline/review-currency.js";
export * from "./pipeline/workspace-tree-hash.js";
export * from "./pipeline/restart-adoption.js";
export * from "./pipeline/run-registration.js";
export * from "./pipeline/run-stop-repair.js";
export * from "./pipeline/scheduler.js";
export * from "./pipeline/watch-runner.js";
export * from "./pipeline/widget-source-runner.js";
export * from "./pipeline/signal-source-runner.js";
export * from "./pipeline/signal-grade.js";
export * from "./pipeline/terminal-handoff.js";
export * from "./pipeline/transient-retry.js";
export * from "./pipeline/watchdog.js";
export * from "./pipeline/run-activity.js";
export * from "./runtime-catalog.js";
export * from "./background-health.js";
export * from "./model-catalog.js";
export {
  SOL_PI_ENTRY_ENV, SOL_PI_FEATURES, solPiSettings, type SolPiFeature, type SolPiRole, type SolPiSettings,
} from "./extension/sol-pi.js";
export {
  SOL_PI_SOURCE, solPiPackage, solPiPinnedCommit, solPiSource, type SolPiPackage, type SolPiPackageOptions,
} from "./extension/sol-pi-package.js";
export {
  MULTI_PASS_ENTRY_ENV, MULTI_PASS_SOURCE, MULTI_PASS_SWITCH_ENV, multiPassActive, multiPassPackage, multiPassPinnedCommit, multiPassSource,
  type MultiPassPackage, type MultiPassPackageOptions,
} from "./extension/multi-pass-package.js";
export * from "./smart-model/index.js";
export * from "./triage-shadow.js";
export * from "./channels/index.js";
export * from "./channels/builtin.js";
export * from "./memory/backend.js";
export * from "./memory/hindsight.js";
export * from "./memory/notes-memory.js";
export * from "./memory/core-memory.js";
export * from "./installs/report.js";
export * from "./installs/local-mcp-review.js";
export * from "./installs/skill-scan.js";
export * from "./installs/skills.js";
export * from "./memory/memory-facts.js";
export { initSandbox, resetSandboxForTests, sandboxedBashOperations } from "./sandbox/bash.js";
export {
  recordSandboxSpawnFailure, resetSandboxHealthForTests, sandboxHealth, type SandboxFault, type SandboxHealth,
} from "./sandbox/health.js";
export { hostBashOperations, type HostBashCall } from "./sandbox/host-bash.js";
export {
  checkHostPermissions, HOST_PERMISSION_SETTINGS_URLS, HOST_PROGRAM_NAME, RESTART_SERVICE_COMMAND, hostPermissionAdvice, hostPermissions, resetHostPermissionsForTests,
  type HostPermissionCheck, type HostPermissionId, type HostPermissionProbes, type HostPermissions, type HostPermissionState,
} from "./host-permissions.js";
export * from "./host-commands/screen.js";
export * from "./standing-approvals/index.js";
export { parseSince, runTelemetryQuery, telemetryResultText, telemetrySummary, TELEMETRY_DEFAULT_LIMIT, TELEMETRY_DEFAULT_SINCE, type TelemetryQueryDeps } from "./telemetry/query.js";
