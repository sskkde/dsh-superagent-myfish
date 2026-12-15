# dsh-superagent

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
