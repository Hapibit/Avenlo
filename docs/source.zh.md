# Avenlo 源码

[English](source.md) | 中文

[架构](../docs/architecture.zh.md) · [开发指南](../docs/development.zh.md) · [安全说明](../docs/project/SAFETY.zh.md)

这里是 Avenlo 的构建目录。以下命令都在仓库根目录运行。

## 目录导航

| 要做什么 | 从这里开始 |
| --- | --- |
| 启动和打包 | [桌面端](../apps/desktop/) · [浏览器端](../apps/web/) · [命令行](../apps/cli/) |
| 修改搭子、记忆、知识库或语音 | [Avenlo 服务](../packages/avenlo/) · [接口说明](../docs/subsystems/avenlo-services.zh.md) |
| 修改界面或默认配置 | [客户端组件](../packages/client/) · [应用配置](../packages/bundle/web-app/avenlo.patch.yml) · [设计规范](../DESIGN.md) |
| 查看会话循环和工具执行 | [运行时](../packages/core/) · [全部模块](../packages/README.zh.md) |
| 运行检查和性能测试 | [检查脚本](../scripts/) · [基准测试](../benchmarks/BENCHMARK.md) · [回放样本](../snapshots/) |
| 查找平台依赖 | [原生模块](../native/) · [Python SDK](../python/) · [第三方源码](../vendor/) · [依赖补丁](../patches/) |
| 维护文档 | [文档](../docs/) · [站点](../website/) |

<a id="run"></a>

<a id="run-from-source"></a>

## 从源码运行

使用 Node.js `^24.22.3 || >=26.13.1` 和 pnpm `11.28.5`。

```sh
pnpm install --frozen-lockfile
pnpm run build
pnpm run start:desktop
```

浏览器预览用 `pnpm run start:web`。开发时可用 `pnpm run dev:web` 监听修改。提交前查看[项目约定](../AGENTS.md)和[测试指南](../docs/testing.zh.md)。

## 构建文件

[Vitest 专用配置](../config/vitest/) · [贡献指南](../docs/project/CONTRIBUTING.zh.md) · [品牌规范](../docs/project/BRAND_GUIDELINES.zh.md)

根目录的 `tsconfig*`、`vitest*` 和 `pnpm-*` 配置由编译器、测试工具和工作区直接读取。依赖安装在 `node_modules/`，编译结果在各包的 `lib/`、网页的 `apps/web/dist/` 和桌面端的 `apps/desktop/.desktop-build/`。覆盖率报告在 `coverage/`。

Avenlo 使用 DeepSeek Harness 的会话运行时和 Cordis 插件架构。上游项目的引用和许可信息如下。

## 引用

```bibtex
@misc{deepseek-harness2026,
  title={DeepSeek Harness: Everything is a Plugin},
  author={DeepSeek-AI},
  year={2026},
  publisher={GitHub},
  howpublished={\url{https://github.com/deepseek-ai/deepseek-harness}},
}
```

## 许可证

[MIT](../LICENSE)

第三方依赖及其许可证见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
