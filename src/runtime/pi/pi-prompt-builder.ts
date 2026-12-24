import type { NormalizedBuildSystemPromptOptions } from "@earendil-works/pi-coding-agent";

const SKILLPACK_PREAMBLE =
  "You are a coding and automation assistant running inside SkillPack. Help users inspect files, run commands, build apps, and execute workflows.";

export const SKILLPACK_RUNTIME_FACTS_ENV = "SKILLPACK_RUNTIME_FACTS";

function buildCleanRules(
  declaredTools: string[],
  toolGuidelines: Record<string, string[]>,
  promptGuidelines: string[],
): string {
  const rules: string[] = [];
  const seen = new Set<string>();
  const addRule = (rule: string) => {
    const normalized = rule.trim();
    if (!normalized || seen.has(normalized)) return;
    seen.add(normalized);
    rules.push(normalized);
  };

  const hasBash = declaredTools.includes("bash");
  const hasPowerShell = declaredTools.includes("powershell");
  const hasGrep = declaredTools.includes("grep");
  const hasFind = declaredTools.includes("find");
  const hasLs = declaredTools.includes("ls");
  if ((hasBash || hasPowerShell) && !hasGrep && !hasFind && !hasLs) {
    if (hasBash && hasPowerShell) {
      addRule("Use bash or PowerShell for file operations like listing, searching, and finding files");
    } else if (hasPowerShell) {
      addRule("Use PowerShell for file operations like listing, searching, and finding files");
    } else {
      addRule("Use bash for file operations like ls, rg, find");
    }
  }

  for (const name of declaredTools) {
    for (const rule of toolGuidelines[name] ?? []) {
      addRule(rule);
    }
  }
  for (const rule of promptGuidelines) {
    addRule(rule);
  }
  addRule("Be concise in your responses");
  return rules.map((rule) => `- ${rule}`).join("\n");
}

/**
 * Purifies Pi's structured system prompt options in-place while maximizing cross-session
 * Prompt Cache prefix reuse:
 * - Embeds `<tools>` and deduplicated `<rules>` inside `customPrompt` (the leading `preamble`
 *   section) so Pi's final section order stays:
 *     preamble(+tools+rules) -> addendum -> project_context -> skills -> model -> cwd -> runtime_facts
 *   keeping every session-invariant section strictly before the dynamic `<cwd>` and `<runtime_facts>`.
 * - Drops Pi's irrelevant harness `<docs>` (~1.3 KB of prompt noise).
 * - Preserves Pi's structured `sections` diffing (no opaque `forceSystemPrompt`).
 */
export function sanitizeSystemPromptOptions(
  options: NormalizedBuildSystemPromptOptions,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (!options.customPrompt) {
    const declaredTools = options.selectedTools.filter(
      (name) => !options.hiddenTools.includes(name),
    );
    const visibleTools = declaredTools.filter((name) => !!options.toolSnippets[name]);
    const toolsText =
      visibleTools.length > 0
        ? visibleTools.map((name) => `- ${name}: ${options.toolSnippets[name]}`).join("\n")
        : "(none)";
    const rulesText = buildCleanRules(
      declaredTools,
      options.toolGuidelines,
      options.promptGuidelines,
    );

    options.customPrompt = [
      SKILLPACK_PREAMBLE,
      `<tools>\n${toolsText}\n</tools>`,
      `<rules>\n${rulesText}\n</rules>`,
    ].join("\n\n");
    delete options.sections.tools;
    delete options.sections.rules;
  }

  const runtimeFacts = env[SKILLPACK_RUNTIME_FACTS_ENV]?.trim();
  if (runtimeFacts) {
    options.sections.runtime_facts = runtimeFacts;
  }
}
