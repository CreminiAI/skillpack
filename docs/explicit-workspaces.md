# Explicit agent workspaces

`ServerOptions.workspaceDir` and `PackAgentOptions.workspaceDir` optionally select an existing absolute directory for the agent's tools. The server also reads `SKILLPACK_WORKSPACE_DIR` when no option is supplied.

This changes the `cwd` passed to the agent session, including its default shell/file tools. It does not change `rootDir`: configuration, installed skills, session history, attachments and internal settings continue to belong to the managed pack. Two packs can use the same workspace while retaining separate conversations.

An explicit directory must exist, be a directory and allow read/write/traversal. Its real path is used. Invalid explicit directories fail when creating an agent session; they are never created automatically or replaced with an internal workspace. Validation is deferred until execution so the server can still expose persisted history if the work folder has moved.

Without an explicit workspace, the existing `rootDir/data/workspaces/<channelId>` behavior is unchanged. `tests/workspace.test.ts` covers external folder isolation, shared working folders, Unicode/space paths, invalid directories and the legacy fallback.

The host is responsible for choosing skills from the external workspace, enforcing per-session ownership and restricting downloadable output files. Frevana supplies its workspace skills via the existing `SKILLPACK_ADDITIONAL_SKILL_PATHS` mechanism.

## Agent Chat test release

Branch `codex/agent-chat-test-package` publishes the separate package
`@cremini/skillpack-agent-chat@1.3.20-agent-chat.0`. Its `publishConfig` selects the
public npm registry, public access and the `agent-chat` dist-tag.

Build and pack from this repository:

```bash
npm run check
node --import tsx --test tests/workspace.test.ts
mkdir -p output/npm
npm pack --pack-destination output/npm
```

Publish the prepared artifact yourself:

```bash
npm publish output/npm/cremini-skillpack-agent-chat-1.3.20-agent-chat.0.tgz --tag agent-chat --access public --registry=https://registry.npmjs.org/
```

Frevana uses an exact npm alias so its existing runtime resolution path stays valid:

```json
"@cremini/skillpack": "npm:@cremini/skillpack-agent-chat@1.3.20-agent-chat.0"
```

Its lockfile records the prepared tarball's integrity. Publish that exact artifact
before running a fresh `npm ci` in Frevana. A locally cached copy is sufficient
for pre-publication integration checks, but other machines need the registry release.

After publishing, verify:

```bash
npm view @cremini/skillpack-agent-chat@1.3.20-agent-chat.0 version dist.integrity
```

The full runtime suite currently has one known baseline failure in
`custom provider model config reuses registry metadata except api`; the workspace
tests pass. This test package targets the embedded Frevana runtime; generated pack
start scripts retain their existing production package reference.
