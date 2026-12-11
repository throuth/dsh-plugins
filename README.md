# DSH Plugins

一组实验性的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) 插件，放在同一个 workspace 里。

英文版见 [README.en.md](README.en.md)。

## 插件

| 插件 | 作用 | 状态 |
|---|---|---|
| [thinking-guard](plugins/thinking-guard/) | 把退化的推理循环从模型可见的历史里折叠掉 | 实验性 |
| [superagent](plugins/superagent/) | 工单状态机、路由看板、注意力漏斗、双评审与预算护栏 | 实验性 |

## 兼容性

- 按 DSH `0.2.1-rc.3` 开发。
- 这些插件依赖宿主内部实现和实验性 API，DSH 升级可能打破它们。升级前先看对应插件的兼容性说明，并跑一遍它的测试。

## 安装

每个插件目录下有自己的 README。典型的本地安装方式是把包 link 进 DSH profile，再加进 `dsh.profile.bundles`。

## 许可证

MIT，见 [LICENSE](LICENSE)。
