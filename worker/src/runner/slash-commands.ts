// Move a name between these sets to change support. Unknown names (including paths) pass through.
export const SUPPORTED_COMMANDS = new Set(["compact", "clear"]);

// Compared system/init slash_commands and skills from the bundled 2.1.348 executable
// with ANTHROPIC_API_KEY vs CLAUDE_CODE_OAUTH_TOKEN (dummy values, isolated config).
// Only schedule, the bundled cloud scheduled tasks skill, appeared exclusively with OAuth.
export const OAUTH_ONLY_COMMANDS = new Set(["schedule"]);

export const DISABLED_COMMANDS = new Set([
  "__remote-workflow", "agents", "auto-mode-setup", "autocompact", "batch", "claude-api",
  "code-review", "color", "config", "context", "dataviz", "debug", "deep-research", "doctor",
  "effort", "fast", "fewer-permission-prompts", "focus", "goal", "heapdump", "init", "insights",
  "list-agents", "loop", "mcp", "model", "output-style", "plugin-authoring", "recap",
  "reload-plugins", "reload-skills", "rename", "run", "run-skill-generator", "schedule",
  "security-review", "simplify", "team-onboarding", "update-config", "usage", "verify",
  "workflow-authoring", "workflow-launch-exec",
]);

export function disabledCommand(text: string): string | undefined {
  const name = /^\/(\S+)/.exec(text)?.[1];
  return name && DISABLED_COMMANDS.has(name) ? name : undefined;
}
