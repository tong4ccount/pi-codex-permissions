// Ordinary approval gate for a trusted external tool, not a sandbox or grant.
// The caller resolves provider identity and supplies trusted metadata. Never use
// these hints to decide whether to load an extension or bypass a hard denial.
const modes = new Set(['auto', 'writes', 'prompt', 'approve']);

export function evaluateExternalTool({
  enabled = true, hardDeny = false, toolMode, providerMode, annotations = {},
} = {}) {
  if (enabled !== true || hardDeny !== false) return 'deny';
  if ((toolMode !== undefined && !modes.has(toolMode)) ||
      (providerMode !== undefined && !modes.has(providerMode))) return 'deny';

  const mode = toolMode ?? providerMode ?? 'auto';
  if (mode === 'prompt') return 'review';
  if (mode === 'approve') return 'skip-review';

  // Codex 0.180.0: requires_mcp_tool_approval_for_mode. Only explicit
  // booleans may relax a default. Idempotence is not an approval signal.
  const readOnly = annotations?.readOnlyHint === true;
  const destructive = annotations?.destructiveHint !== false;
  const openWorld = annotations?.openWorldHint !== false;
  if (readOnly) return 'skip-review';
  return mode === 'writes' || destructive || openWorld ? 'review' : 'skip-review';
}
