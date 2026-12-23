# Mission Control

A self-hosted orchestrator that turns one engineering goal into reviewed, ready-to-merge diffs. Claude plans, OpenCode and Gemini build in parallel, Gemini reviews, and you approve from a desktop or phone.

## Start

```powershell
bun install; bun run images     # once: builds the sandbox and gateway images
bun run start                   # http://localhost:4600
```

Needs Docker Desktop, plus the `claude`, `opencode` and `agy` CLIs signed in the normal way. A browser on this PC signs in by itself. For a phone on your Tailscale network, open the private link shown under **Models and limits**, or print it with `bun src/server.ts link`.

## How a goal runs

1. **Plan.** The planner explores a throwaway sandbox, sees the baseline check results, and submits a dependency graph. Plans where parallel subtasks touch the same file are rejected back to it.
2. **Build.** Each subtask gets its own container and model. A dependent subtask starts from its dependencies' finished code.
3. **Check.** Build, lint and tests run in the sandbox. A failure goes back verbatim. After `maxRetries` the subtask escalates to a stronger model.
4. **Review.** The reviewer reads the diff with the whole repository at hand and can run code. If it shares the author's model family, a second reviewer from another family must also approve.
5. **Merge.** The patch is applied to the current branch tip, checked again in a *fresh* container, then fast-forwarded. If the branch moved and it no longer fits, it goes back through the loop.

## Isolation

Brains and hands are separate. A **brain** is a vendor CLI on the host using your existing login, with every built-in tool disabled. A **hand** is a container that holds a clone of the repository and nothing else. The only link is a small tool server bound to that one container.

| Threat | What stops it |
|---|---|
| Destructive command | No host mounts, non-root user, no capabilities, process, memory and CPU limits |
| Stolen credentials | None exist in the container. CLI logins are never read, and API keys you add stay in the credential store |
| Data leaving | One internal network per sandbox. No DNS, host, LAN or sibling access. Package mirrors are GET-only, and every request is logged |
| Malicious package | Runs only in that subtask's container |
| Agent-written Git hooks | Host Git runs with hooks disabled. Failed work never enters your repository's object store |

Limits worth knowing:

- Containers share the Docker VM's kernel, so a kernel exploit is outside this model.
- Merged code is trusted code. Once you merge, it runs with your permissions, which is why the diff view lists risky changes first.
- Repository content is sent to whichever model providers you assign.
- Antigravity cannot switch its built-in tools off, so a hook refuses each one by name and the session is stopped if an unknown one appears or any runs.
- Submodules and Git LFS are not supported.

## Failover

Work lives in the container, not in the model process. On a rate limit, crash or stall, the files are checkpointed, the provider is paused, and the next model continues in the same sandbox with the diff, recent actions and last failure. If Mission Control itself stops, running subtasks resume the same way on the next start.

## Configuration

Use **Models and limits** for every repository or just one, or **Models for this goal** for a single run. A model is `provider:model`, optionally `@effort`. The worker list is a pool that subtasks rotate through; every other list is a fallback chain.

Checks are detected from `package.json`, Python and Cargo files, and can be overridden. For Rust, build the larger image and set **Sandbox image** to `uao-worker-rust`:

```powershell
docker build --target rust -t uao-worker-rust -f docker/worker.Dockerfile docker
```

### API keys and custom addresses

The signed-in CLIs need no key. To use another account or provider, open **API keys** and add Claude, Gemini, OpenAI, OpenRouter, or any address that speaks the OpenAI or Claude format, including local servers such as Ollama. The key is checked first, then its models appear in every role.

- Keys are stored in the operating system's credential store. They are never shown again, logged, or put in a sandbox.
- A key is only sent to the address it was entered for. Redirects are refused, and plain http is allowed only for this PC or your private network.
- Use is billed by the provider, and Mission Control has no spending limit of its own. It shows tokens, not cost, for these providers. Set a limit with the provider.
- A local model needs a context window of about 24k tokens or more (for Ollama, set `OLLAMA_CONTEXT_LENGTH`). Slow ones can go quiet for minutes, so raise **Seconds before a stall** or their work is handed to the next model.

Environment: `UAO_PORT` (4600), `UAO_HOME` (`~/.uao`), `UAO_BIND=local` to stay off Tailscale.

## Verify

```powershell
bun test tests                  # unit tests
bun tests/containment.ts        # hostile commands against a real sandbox
bun tests/evidence.ts <run id>  # timeline of any run
```

`proof/` holds the evidence for the six acceptance criteria. Failure drills use the `chaos` field of `POST /api/runs`; see `proof/drill-*.json`.

## Layout

`src/engine.ts` pipeline and scheduling · `src/brains.ts` provider CLIs · `src/api-brain.ts` agent loop for API keys · `src/connections.ts` key storage · `src/sandbox.ts` containers and gateway · `src/git.ts` patches and merging · `src/mcp.ts` tool server · `src/server.ts` HTTP and sign-in · `docker/` images · `ui/` interface

## License

[MIT](LICENSE)
