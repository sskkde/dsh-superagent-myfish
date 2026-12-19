# dsh-superagent

> **MyFish fork and attribution:** This repository is maintained as [`sskkde/dsh-superagent-myfish`](https://github.com/sskkde/dsh-superagent-myfish), based on the DeepSeek Harness Team's upstream `dsh-superagent`. Upstream attribution is retained and the original MIT `LICENSE` is unchanged.
>
> **MyFish changes:** Adds localized instructions and the `worker-local` prompt for the DSH-my-fish workflow, plus MyFish-specific R1/R2/R3 acceptance tooling. The scripts require `MYFISH_RUNTIME_ROOT` and the matching `MYFISH_R1_R2_PROJECT_ROOT` or `MYFISH_R3_PROJECT_ROOT`; no machine-local path is assumed.
>
> **MyFish installation:** Download the Super-Agent `.tgz` from [sskkde/dsh-my-fish GitHub Releases](https://github.com/sskkde/dsh-my-fish/releases) and install that release archive with DSH; do not use an upstream source/npm install path for MyFish.

Proactive task orchestration and role-routing plugin for [DeepSeek Harness](https://www.deepseek.com/en/harness/) (DSH-my-fish fork). Architecture and layer dependency rules are enforced by `tests/architecture-boundaries.spec.ts`, `tests/class-docs.spec.ts`, and `tests/model-surface.spec.ts`.

## Setup

Ask your coding agent to follow [SETUP.md](SETUP.md), or refer to the operator manual in [docs/006-deployment.md](docs/006-deployment.md).

## Reference Docs

- [000 Philosophy](docs/000-philosophy.md)
- [001 Domain model](docs/001-domain.md)
- [006 Deployment](docs/006-deployment.md): manual setup, configuration, upgrades and troubleshooting

## Development

`pnpm check` runs the typecheck, the tests and the build.

## License

[MIT](LICENSE)
