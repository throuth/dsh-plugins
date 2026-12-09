# thinking-guard

**[中文](README.md) | English**

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) plugin that folds degenerate reasoning loops out of the **model-visible history** while keeping the original session log intact.

> **Keep `dryRun: true` for the first run, watch the logs for a day, then switch to `false`.** The public config already defaults to `true`; setting it to `false` enables folding immediately.

## What it solves

DSH sends historical `reasoning` blocks back to the upstream model. Once the model starts repeating itself, the loop does not stay in one step: the repeated block stays in context and is replayed on every later step and turn.

Compaction does not fix it. The “keep the tail verbatim” policy can preserve the loop, and compaction only runs between steps, not inside one generation.

## What it does

Before each step, it scans unchecked surface nodes. If an assistant message contains a degenerate reasoning block, it replaces that node (and the tool results it triggered) with an equivalent `user/message` explaining the fold.

- The log is append-only; nothing is deleted from disk.
- Model-visible history keeps only the explanation.
- Human-facing transcripts are unchanged; the replacement is model-only.

## Install

This is a standard cordis plugin exporting `name` and `apply`. It only listens to `agent/pre-step` and reads `agent.session` from the payload.

### Host-level (recommended)

Add to the profile `cordis.patch.yml`:

```yaml
- insert:
    - id: thinking-guard
      name: dsh-thinking-guard
      inject: [agents]
```

For a local checkout:

```json
{
  "dependencies": {
    "dsh-thinking-guard": "link:./plugins/dsh-thinking-guard"
  },
  "dsh": {
    "profile": {
      "bundles": ["dsh-thinking-guard"]
    }
  }
}
```

### Preset-level

Add an entry in an agent preset `agent.cordis.yml` and point `name` at the plugin entry. Preset-level only protects sessions using that preset; host-level is usually the better fit because degeneration is a model behavior, not a preset behavior.

## Configuration

All options have code defaults. Keep `dryRun: true` for the first run.

| Option | Default | Meaning |
|---|---|---|
| `enabled` | `true` | Master switch |
| `minChars` | `400` | Ignore reasoning blocks shorter than this |
| `minRepeats` | `25` | Minimum repeats of one unit |
| `maxUnit` | `30` | Maximum characters for a “repeated unit” |
| `minShare` | `0.20` | Minimum share of the block taken by repeats |
| `tailChars` | `4000` | Only inspect the tail of a reasoning block |
| `foldToolSteps` | `true` | Also fold steps with tool calls |
| `rotationGuard` | `true` | Second detector for short-sentence rotation / English fragments |
| `shortShareMin` | `0.35` | Minimum share of very short segments (≤3 words) |
| `topUnitShareMin` | `0.50` | Minimum combined share of the top 5 segments |
| `maxRun` | `20` | Fold when the longest identical run reaches this; `0` disables |
| `maxRunWarn` | `10` | Log but do not fold at this run length |
| `maxFoldsPerTurn` | `3` | Max folds per turn; `0` = unlimited |
| `maxFoldsPerSweep` | `0` | Max folds per sweep; `2` is a good starting point |
| `dryRun` | `false` | Diagnose only; public config defaults to `true` |
| `debugFile` | unset | Diagnostic log path; unset uses the host logger |
| `includeSubagents` | `true` | Process subagent sessions |

## Tuning

1. Start with `dryRun: true` and inspect the log for a while.
2. Watch `maxFoldsPerTurn` / `maxFoldsPerSweep`: the fold notes themselves can become repetitive samples.
3. Only then set `dryRun` to `false`.

A folding failure never breaks the step: it is caught, logged as a warning, and the request continues.

## Known limitations

- Detection is character-level, not semantic. Paraphrased loops are not caught.
- Chinese and English are both supported; sentences are split with `/[。！？!?\n]+|\.\s+/`.
- **`maxUnit: 30` is too small for English**: 30 Chinese characters is about a sentence, 30 English characters is only a few words. Start around `80` for English.
- **Same pattern, different words** is not caught: `Let me check / Let me look / Let me verify` ten times each will not hit.
- Thresholds were calibrated on real Chinese long-context sessions; English needs its own `dryRun` calibration.
- This is not a context compressor and not a model-quality fix. It only folds loops that already appeared, and only in model-visible history.

## Compatibility

- Developed and tested against DSH `0.2.1-rc.3`.
- Relies on host internals (`agent/pre-step`, surface nodes, `session.header`). These are experimental APIs and may change; run the tests and `dryRun` after upgrading DSH.

## Tests

```bash
node tests/detect.mjs
```

Pure-function tests; no DSH startup and no network required.

## License

MIT
