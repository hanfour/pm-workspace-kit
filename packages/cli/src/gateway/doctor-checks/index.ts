import type { DoctorCheck } from "../doctor";
import { configFileCheck } from "./config-file";
import { slackAppTokenCheck } from "./slack-app-token";
import { slackBotTokenCheck } from "./slack-bot-token";
import { slackBotScopesCheck } from "./slack-bot-scopes";
import { anthropicKeyCheck } from "./anthropic-key";
import { mraWorkspaceCheck } from "./mra-workspace";
import { pkbContentCheck } from "./pkb-content";
import { channelAclCheck } from "./channel-acl";
import { manifestAlignmentCheck } from "./manifest-alignment";
import { secretSourcesCheck } from "./secret-sources";
import { githubTokenCheck } from "./github-token";
import { reviewDoctorCheck } from "./review";
import { audioDoctorCheck } from "./audio";
import { releaseEntryCheck } from "./release-entry";
import { serviceDefinitionCheck } from "../service-control/service-definition";
import { auditLogCheck } from "./audit-log";
import { setupCheck } from "./setup";

export {
  configFileCheck,
  slackAppTokenCheck,
  slackBotTokenCheck,
  slackBotScopesCheck,
  anthropicKeyCheck,
  mraWorkspaceCheck,
  pkbContentCheck,
  channelAclCheck,
  manifestAlignmentCheck,
  secretSourcesCheck,
  githubTokenCheck,
  reviewDoctorCheck,
  audioDoctorCheck,
  releaseEntryCheck,
  serviceDefinitionCheck,
  auditLogCheck,
  setupCheck,
};

// Order matters for output legibility: config-file first (blocks
// everything below if missing), then secret-sources (disk/effective labels
// before the live token checks), then external service checks (Slack,
// Anthropic, mra), then content/policy checks, then the static
// manifest-alignment self-check last.
export const DEFAULT_CHECKS: DoctorCheck[] = [
  configFileCheck,
  secretSourcesCheck,
  slackAppTokenCheck,
  slackBotTokenCheck,
  // Right after the token check: a valid token with the wrong scopes fails
  // silently at runtime, so the two belong side by side in the output.
  slackBotScopesCheck,
  anthropicKeyCheck,
  mraWorkspaceCheck,
  pkbContentCheck,
  channelAclCheck,
  manifestAlignmentCheck,
  githubTokenCheck,
  reviewDoctorCheck,
  audioDoctorCheck,
  // Static, local: is the LaunchAgent insulated from repo builds?
  releaseEntryCheck,
  // Local, read-only (`launchctl print`): does launchd run the plist on disk?
  serviceDefinitionCheck,
  // Everything still waiting on the operator, in one list; warns, never fails.
  setupCheck,
  // Last: reports what this process failed to record, including failures
  // produced by the checks above.
  auditLogCheck,
];
