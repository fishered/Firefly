# Firefly 文档索引

仓库内文档面向开发、集成和运维场景。面向使用者的快速入门与配置参考仍以
[Firefly 在线文档](https://fishered.github.io/firefly-home/)为入口。

## 架构与开发

| 文档 | 内容 |
| --- | --- |
| [design.md](design.md) | 核心架构、模块边界、运行时不变量和通信边界 |
| [development.md](development.md) | 分支命名、提交粒度、质量门禁和设计约束 |
| [implementation-progress.md](implementation-progress.md) | 当前已经落地的能力 |
| [v1.0.2-roadmap.md](v1.0.2-roadmap.md) | 1.0.2 增量范围、非目标和验收标准 |
| [v1.0.5-roadmap.md](v1.0.5-roadmap.md) | 1.0.5 Remote Adapter 范围、分支栈和验收标准 |
| [v1.2.1-roadmap.md](v1.2.1-roadmap.md) | 1.2.1 配额预演、容量基线、推荐配置和验收门禁 |
| [v1.2.2-usability.md](v1.2.2-usability.md) | 1.2.2 接入、创建、运行、诊断、调整的交互设计与架构边界 |
| [v1.2.3-release.md](v1.2.3-release.md) | 1.2.3 待处理中心与角色界面修复、兼容性和验证边界 |
| [v1.2.4-release.md](v1.2.4-release.md) | 1.2.4 待处理中心逐页追查、兼容性和验证边界 |
| [v1.2.5-roadmap.md](v1.2.5-roadmap.md) | 1.2.5 可信诊断、容器与数据库验收、真实用户计时和告警查询决策 |
| [v1.2.5-release.md](v1.2.5-release.md) | 1.2.5 发布候选说明与当前门槛状态 |
| [v1.2.5-field-verification.md](v1.2.5-field-verification.md) | 1.2.5 发布后 PostgreSQL/MySQL 现场复核与 MySQL 缺陷 |
| [v1.2.6-release.md](v1.2.6-release.md) | 1.2.6 MySQL 派发修复、迁移与验收边界 |
| [inbox-pagination.md](inbox-pagination.md) | 待处理中心独立游标、逐页读取和部分数据边界 |

## 核心能力

| 文档 | 内容 |
| --- | --- |
| [scheduler-center.md](scheduler-center.md) | 调度模型、任务、执行器与状态推进 |
| [multi-tenant-governance.md](multi-tenant-governance.md) | 1.2.0 租户配额、公平调度、准入、指标和 HA 语义 |
| [capacity-planning.md](capacity-planning.md) | 1.2.1 配额预演、容量基线、确定性推荐、采集和报告 |
| [netty-executor.md](netty-executor.md) | Executor 协议、接入和业务幂等 |
| [plugins.md](plugins.md) | 插件 SPI、加载方式和内置插件 |
| [timezone.md](timezone.md) | 时区和 DST 语义 |
| [examples.md](examples.md) | Embedded 与 Netty Executor 示例 |

## 存储与运行

| 文档 | 内容 |
| --- | --- |
| [database-schema.md](database-schema.md) | 数据库结构、迁移和 SchemaTool |
| [jdbc-store.md](jdbc-store.md) | JDBC Store 的方言与初始化边界 |
| [ha-cluster.md](ha-cluster.md) | 节点、分片租约、fencing 和故障恢复 |
| [deployment.md](deployment.md) | Docker、节点角色和生产部署 |
| [upgrade-v1.1.7.md](upgrade-v1.1.7.md) | 从 1.1.6 原地升级到 1.1.7 |
| [upgrade-v1.2.0.md](upgrade-v1.2.0.md) | 从 1.1.7 滚动升级到 1.2.0 |
| [upgrade-v1.2.1.md](upgrade-v1.2.1.md) | 从 1.2.0 滚动升级到 1.2.1 |
| [integration.md](integration.md) | Java、Spring Boot 与远程 Executor 集成 |
| [remote-adapter.md](remote-adapter.md) | 非 Spring Java 服务的 Remote Adapter 接入与配置 |
| [maven-central-publishing.md](maven-central-publishing.md) | Maven Central 发布流程 |

## 文档维护

- 一个主题只保留一个权威说明；其他文档使用链接引用，不复制整段内容。
- 阶段性完成情况只写入 `implementation-progress.md`，版本内计划只写入对应 roadmap。
- 代码、配置或协议发生变化时，在同一功能分支同步更新对应文档。
- 不提交由现有 UI 重复生成且没有构建或评审用途的 HTML、截图和设计导出物。
