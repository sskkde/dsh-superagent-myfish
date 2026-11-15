# dsh-superagent

> **Research prototype for reference only, not an official DeepSeek product.** This code grew out of our team's day-to-day development work, with much of the engineering done by coding agents. Treat it as research code, not production-ready software. It may still contain bugs, and its coding style and engineering practices may be inconsistent. Review and adapt it before using it in your own environment.
>
> We have adapted it for publication, so it is not identical to our internal version or the implementation described in *Exploring Super-agent Design: Towards a More Autonomous Agent System*. Some designs discussed in the article are directions for future development and are not implemented in this prototype.

dsh-superagent is a proactive coding agent for one GitHub repository, packaged as a bundle for [DeepSeek Harness](https://www.deepseek.com/en/harness/). It listens to GitHub and, optionally, Feishu. When someone allowed asks the agent for work, it opens a work item, works on it in its own agent session and directory, and answers in the original conversation, for example with a pull request. A web panel shows what needs a person.

It is also a way of working with an agent: **take as little human attention as possible, and give as much value as possible.** An agent that can act for a whole team can also waste a whole team's attention, so it acts only when asked or when a rule the team wrote allows it, and speaks only when someone must act or can use a result. [docs/000-philosophy.md](docs/000-philosophy.md) explains the principle and what it asks of the operator.

## Setup

Setup has many steps, so an agent does it with you. Ask your coding agent:

> Read SETUP.md in this repository and set up dsh-superagent with me.

It asks one short question at a time, shows the full plan once, and then installs and configures everything. [SETUP.md](SETUP.md) is what it follows.

## R3: task execution and file delivery (2026-11-14, isolated)

R3 adds the execution-and-delivery half of the loop on the same ticket ledger, the same Outbox and the same sessions:

- **Direct execution (BrainDirect)**: a task accepted through the QQ Router's decision tool starts a `direct` Assignment that never launches a Worker. The Brain's task round runs in its own purpose-isolated session with the executor's controlled tool surface (no shell, interpreter, build or network tools) and a durable per-ticket budget: at most two real dispatches and 10 s of tool time, reserved atomically in the Engine's transaction; unknown provider usage is never recorded as 0. A handoff (`Engine.handoffToWorker`) ends the direct owner, starts a delegated Worker Assignment and hands over only the delta — untaken inputs plus the report's unresolved effects, never a re-run.
- **Documents and artifacts** (`src/app/artifacts.ts`): every reported document (and the ledger's mechanical status-only fallback for ends without one) is sealed into a content-addressed archive — bytes first, `ready` second; a crash converges on file evidence without re-running anything. Manifest hashes are canonical JSON (keys sorted, entries by name, refs by id/revision/generation). A single Markdown ships as MD; multiple necessary artifacts ship as a fixed-order ZIP built by a dependency-free mechanical writer with its own CRC-32 and read-back verification. Quotas (≤32 files / 50 MiB per task, 1 GiB archive, both configurable) stop new archives, never deletions, and keep a reserve for the status-only fallback. `inspect` is metadata-only; historical reads (`read_for_execution`) stay closed in R3. Revocation denies durably first, cleans up best-effort and keeps failures visible.
- **One Outbox, two payload kinds**: a file is an `artifact` payload on the same receipt/attempt ledger as text, idempotent by its delivery key. Attempts record `prepared → may_have_submitted → resolved`; `may_have_submitted` is durable immediately before the external submit, so a crash there is conservatively `unknown` and is never auto-retried. Only a trusted file action with a real non-empty `file_id` becomes `file_action_ack` → sent. Only a provable not-submitted failure consumes the bounded retry (two attempts per intent). The delivery target must stay the ticket's verified private task channel.
- **QQ file seam**: the bridge's host-only API gains `sendRouterFile` (capability-protected, router-only enforced) carrying the staged copy of the sealed package; `upload_private_file`/`upload_group_file` results pass their real `file_id` through, and a missing/null file_id or an unexplained backend failure is `unknown` — never a fabricated id, never an automatic resend. File capability is durable KV evidence (`verified_max_file_bytes` etc.), read fresh on every gate.

All of this is verified in isolation (`tests/r3-*.spec.ts`, the isolated host fixture and the crash child's R3 fault points); the real QQ file send remains `NOT_RUN` pending its separate authorization.

## Documentation

Read the numbered documents in order; each builds only on the ones before it.

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [002 Authorization](docs/002-authorization.md)
- [003 Execution](docs/003-execution.md)
- [004 Prompts](docs/004-prompts.md)
- [005 Panel](docs/005-panel.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting
- [007 Architecture](docs/007-architecture.md)
- [008 Cookbook](docs/008-cookbook.md): adding a Source

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE)
