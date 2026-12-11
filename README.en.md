# DSH Plugins

A small monorepo of experimental [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugins.

Chinese version: [README.md](README.md).

## Plugins

| Plugin | What it does | Status |
|---|---|---|
| [thinking-guard](plugins/thinking-guard/) | Folds degenerate reasoning loops out of the model-visible history | Experimental |
| [superagent](plugins/superagent/) | Ticket state machine, router board, attention funnel, dual review and budget guard | Experimental |

## Compatibility

- Developed against DSH `0.2.1-rc.3`.
- These plugins rely on host internals and experimental APIs. DSH upgrades may break them; read each plugin's compatibility section and run its tests before upgrading.

## Install

Each plugin directory has its own README. A typical local install links the package into a DSH profile and adds it to `dsh.profile.bundles`.

## License

MIT. See [LICENSE](LICENSE).
