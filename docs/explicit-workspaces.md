# Explicit agent workspaces

`ServerOptions.workspaceDir` and `PackAgentOptions.workspaceDir` optionally select an existing absolute directory for the agent's tools. The server also reads `SKILLPACK_WORKSPACE_DIR` when no option is supplied.

This changes the `cwd` passed to the agent session, including its default shell/file tools. It does not change `rootDir`: configuration, installed skills, session history, attachments and internal settings continue to belong to the managed pack. Two packs can use the same workspace while retaining separate conversations.

An explicit directory must exist, be a directory and allow read/write/traversal. Its real path is used. Invalid explicit directories fail when creating an agent session; they are never created automatically or replaced with an internal workspace. Validation is deferred until execution so the server can still expose persisted history if the work folder has moved.

Without an explicit workspace, the existing `rootDir/data/workspaces/<channelId>` behavior is unchanged. `tests/workspace.test.ts` covers external folder isolation, shared working folders, Unicode/space paths, invalid directories and the legacy fallback.

The host is responsible for choosing skills from the external workspace, enforcing per-session ownership and restricting downloadable output files. Frevana supplies its workspace skills via the existing `SKILLPACK_ADDITIONAL_SKILL_PATHS` mechanism.

## Release 1.3.20

The explicit workspace changes from `codex/agent-chat-test-package` are merged
into `main` for the official `@cremini/skillpack@1.3.20` release. Its
`publishConfig` selects the public npm registry, public access and the `latest`
dist-tag. The separate test package remains available for earlier test builds.

Build and pack from this repository:

```bash
npm run check
node --import tsx --test tests/workspace.test.ts
mkdir -p output/npm
npm pack --pack-destination output/npm
```

Publish the prepared artifact yourself:

```bash
npm publish output/npm/cremini-skillpack-1.3.20.tgz --tag latest --access public --registry=https://registry.npmjs.org/
```

Frevana pins the official package directly, keeping its existing runtime resolution path:

```json
"@cremini/skillpack": "1.3.20"
```

Its lockfile records the prepared tarball's integrity. Publish that exact artifact
before running a fresh `npm ci` in Frevana. A locally cached copy is sufficient
for pre-publication integration checks, but other machines need the registry release.

After publishing, verify:

```bash
npm view @cremini/skillpack@1.3.20 version dist.integrity
npm view @cremini/skillpack dist-tags.latest
```

The full runtime suite currently has one known baseline failure in
`custom provider model config reuses registry metadata except api`; the workspace
tests pass. Generated pack start scripts and Frevana both use the official
`@cremini/skillpack` package.
