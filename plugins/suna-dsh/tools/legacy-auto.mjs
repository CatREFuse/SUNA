#!/usr/bin/env node
import {runLegacyAutoCli} from '../legacy-auto-cli.mjs';
const hints={
 SessionPersistenceCorruptionError:'Official persistence reported a damaged source log. No migration was requested; keep the original bytes and inspect the source archive with supported tools.',
 SessionFormatUnsupportedError:'Official persistence cannot read this source format. Keep it unchanged; this maintenance tool does not upgrade session formats.',
 LEGACY_AUTO_ARGUMENT_REQUIRED:'Specify inspect or migrate plus --book, --home, --runtime, --context and --session. No operation was selected automatically.',
 LEGACY_AUTO_EXPLICIT_TARGET_REQUIRED:'Migration requires the inspected --revision and explicit --to workspace-write/ask.',
 LEGACY_AUTO_HOST_UNVERIFIED:'Cannot verify the same local managed host and conservative-recovery capability. Load the reviewed bridge, then inspect again.',
 LEGACY_AUTO_INTEGRATION_ACTIVE:'Auto is currently registered. Keep the existing session unchanged and use its normal supported restore path.',
 LEGACY_AUTO_TARGET_UNSUPPORTED:'The current official workspace-write preset is not workspace-write/ask. Keep state unchanged.',
 LEGACY_AUTO_HOST_CHANGED:'Host identity or permission catalog changed. Inspect again; do not reuse the earlier revision.',
 LEGACY_AUTO_RESTORATION_PENDING:'An administrator restoration journal exists for this exact session. Resolve it through supported maintenance first.',
 LEGACY_AUTO_FAILURE_NOT_CURRENT:'The current role/conversation has no matching latest restore failure. Do not migrate based on an older report.',
 LEGACY_AUTO_FAILURE_BINDING_UNPROVEN:'Cannot prove the old failure belongs to this current context/session. Supply supported current evidence; do not guess.',
 LEGACY_AUTO_FORMAT_UNVERIFIED:'Only existing intact native v4 Zstandard logs are supported. No writer or format upgrade is requested for this refusal.',
 LEGACY_AUTO_REVISION_CONFLICT:'The session changed after inspection. Inspect again; existing/new events are retained.',
 LEGACY_AUTO_SESSION_BUSY:'The official session writer is owned. Wait for that exact session to become idle, then inspect again.',
 LEGACY_AUTO_POLICY_UNPROVEN:'Only Auto with danger-full-access/ask or workspace-write/ask can map to workspace-write/ask without broadening. Other states stay unchanged.',
 LEGACY_AUTO_COMMIT_UNCERTAIN:'Do not roll back history or restore Auto. Inspect this same session; the guard-first record protects partial writes, and the same revision may be retried only if verified.',
 LEGACY_AUTO_RECOVERY_CONFLICT:'The recovery history or current policy conflicts. Keep all events and use explicit supported maintenance; do not retry a broader lease.',
};
try{console.log(JSON.stringify(await runLegacyAutoCli(process.argv.slice(2))));}
catch(error){const code=error.code??error.name??'LEGACY_AUTO_FAILED';console.error(JSON.stringify({ok:false,code,message:hints[code]??'Maintenance refused or did not complete. Keep the session unchanged and review its binding and current official state.'}));process.exitCode=1;}
