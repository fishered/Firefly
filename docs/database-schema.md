# Firefly 数据库结构

当前 schema 版本为 `12`。以下脚本用于空库全量初始化，也可由 `initialize-if-empty` 模式重复执行：

```text
stores/jdbc/src/main/resources/com/firefly/store/jdbc/schema/h2.sql
scripts/postgresql/init.sql
stores/jdbc/src/main/resources/com/firefly/store/jdbc/schema/mysql.sql
```

`scripts/postgresql/init.sql` 是 PostgreSQL 全新安装的唯一权威脚本。Gradle 构建 `stores:jdbc` 时会将
同一文件打包为 `com/firefly/store/jdbc/schema/postgresql.sql`，供 `JdbcSchema` 加载，不维护第二份副本。
后续任何 PostgreSQL schema 变更都必须同时更新该全量脚本和对应版本的增量脚本；构建测试会校验仓库脚本
与 JAR 资源完全一致，并限制全量脚本只能包含 Firefly 必需对象和种子数据。

## 表结构

| 表 | 职责 |
|---|---|
| `firefly_schema_version` | 记录已安装的 schema 版本 |
| `firefly_cluster_metadata` | 保存所有节点必须一致的集群级不变量，例如 Scheduler 分片数 |
| `firefly_node` | Server 节点、角色、注册时间、心跳和在线状态 |
| `firefly_shard_lease` | Scheduler 分片所有权、租约和 fencing token |
| `firefly_executor` | 可持久化的逻辑执行器定义 |
| `firefly_job_group` | 任务组、默认执行器绑定、元数据和启停状态 |
| `firefly_job` | 任务定义、调度游标、分发策略和持久化 shard id |
| `firefly_execution` | 一次执行 attempt 的父记录、逻辑 root、重试 CAS、不可变 `timeout_at` 和聚合状态 |
| `firefly_execution_target` | 单播、广播或分片产生的目标子执行、ACK 和结果 |
| `firefly_dispatch_outbox` | 与任务游标同事务写入的可靠派发队列、角色路由、不可变任务快照、认领租约、ACK 超时和重试状态 |
| `firefly_executor_instance_location` | Executor 实例所在 Gateway、session fencing、内部地址和短租约 |
| `firefly_audit_log` | Admin 变更的持久化审计记录 |
| `firefly_job_history` | 任务创建、启停和删除的变更历史 |
| `firefly_dependency_wait` | 依赖门控等待次数、下次检查时间和跨节点恢复状态 |
| `firefly_dependency_gate` | 每个业务触发时间的有界依赖门控、claim、释放和过期状态 |
| `firefly_trigger_inbox` | 外部事件幂等状态、目标任务、失败原因和处理时间 |
| `firefly_trigger_nonce` | HMAC 请求 nonce 及过期时间，用于跨重启防重放 |
| `firefly_user` | Admin 控制台账号、PBKDF2 密码摘要、角色、启停状态和乐观锁版本 |
| `firefly_integration_key` | 系统 Integration Key 的 PBKDF2 摘要、轮换版本和更新时间，不保存明文 |
| `firefly_tenant_policy` | 版本化租户权重、启停和五类资源上限 |
| `firefly_tenant_usage` | 跨节点权威并发、CPU、内存、backlog 与触发窗口用量 |
| `firefly_tenant_reservation` | 幂等准入 reservation、资源单位和恢复租约 |
| `firefly_dispatch_fairness_state` | 跨节点、跨 claim 批次持久化的租户虚拟完成时间和全局公平时钟 |
| `firefly_tenant_capacity_sample` | 5 分钟容量桶、policy/runtime 版本范围、五类资源峰值、触顶和拒绝计数 |
| `firefly_tenant_capacity_flush` | source/bucket flush 幂等键；与样本合并处于同一事务 |

Scheduler 不单独建表。它是 `firefly_node.roles` 中的节点职责，实际调度所有权由 `firefly_shard_lease.owner_node_id` 指向节点。

`firefly_executor_idempotency` 不属于调度中心 schema。它应创建在业务服务自己的数据库中，由 Executor JDBC 幂等 Store 管理业务消费 claim；对应的三种方言脚本位于 `clients/executor-netty` 模块。

## 初始化模式

全新 PostgreSQL 数据库可以在仓库根目录执行：

```powershell
psql -v ON_ERROR_STOP=1 --dbname=firefly --file=scripts/postgresql/init.sql
```

该脚本只创建 Firefly 管理的表、索引和必要种子数据，不创建数据库、登录角色、权限或示例任务。
数据库、角色和授权由部署人员预先管理。脚本固定初始化 `scheduler.shard-count=32`；需要其他分片数时，
应改用 Server/JdbcSchema 初始化流程并在所有节点配置相同值。

使用外部脚本完成初始化后，生产节点建议只验证 schema：

```properties
firefly.jdbc.schema.mode=validate
```

已有数据库不要重新执行全量脚本来代替升级。Server 的初始化流程会读取 `firefly_schema_version`，并按版本
执行 `stores/jdbc/src/main/resources/com/firefly/store/jdbc/schema/migrations/postgresql/v*.sql` 增量脚本。

```properties
firefly.jdbc.schema.mode=initialize-if-empty
```

该模式会执行幂等建表、补齐历史版本新增列、按集群配置的分片数为旧任务回填 `shard_id`、为可恢复的旧 Outbox 回填任务快照，并依次安装 v13-v22 feature migration 和查询索引；MySQL 还执行 v23 时间范围修复，然后验证表、列、集群不变量和 `firefly_schema_version`。这些 feature migration 保持 schema 兼容版本 `12`；v20 新增租户治理和派发公平状态表，v21 新增容量样本与 flush 去重表，v22 新增 Execution 诊断事件表。外部迁移模式须先执行对应方言的 v22 SQL，MySQL 还须执行 v23 SQL；未执行 v23 时新节点会拒绝启动。生产环境由外部迁移系统管理时可以使用：

```properties
firefly.jdbc.schema.mode=validate
```

`validate` 只检查，不修改数据库。完成外部迁移后，`firefly_schema_version` 必须包含版本 `12`。

`firefly_user` 保存人类管理员账号，不保存 Executor/Starter 的客户端凭据。密码使用带随机盐的
PBKDF2-HMAC-SHA256 摘要；创建、改密、角色调整、启停和删除由 `/api/users` 管理，并使用 `version`
做 CAS。全量初始化 SQL 在用户名不存在时创建默认账号 `admin/admin`，并设置
`password_change_required=true` 强制首次登录修改密码；重复执行初始化不会覆盖已有密码。

`firefly_integration_key` 是集群共享的单例凭据，只保存带随机盐的 PBKDF2 摘要。Admin 通过
`GET /api/integration-key` 查看配置状态，通过 `POST /api/integration-key` 生成或轮换；明文只在轮换响应
中出现一次。Gateway 注册和 Starter 启动任务同步读取同一数据库摘要，因此所有 API/Gateway 节点
使用一致的凭据状态。

PostgreSQL 和 MySQL 初始化会先获取数据库级迁移锁，避免多个节点并发执行 DDL。PostgreSQL 使用 advisory lock，MySQL 使用 `GET_LOCK`。

Scheduler 分片数通过 `firefly.scheduler.shard-count` 配置，默认 `32`，合法范围 `1..4096`。首次由 `JdbcSchema` 初始化时会把请求值写入 `firefly_cluster_metadata.scheduler.shard-count`；后续 `initialize`、`validate` 和 `schema.mode=none` 都会校验该值。迁移锁获取后还会重新读取一次，避免两个不同配置的节点并发初始化空库时后启动者覆盖集群契约。

直接执行全量 SQL 脚本时元数据默认写入 `32`。需要自定义分片数时，应通过 `SchemaTool` 或 Server 初始化模式执行，并在所有节点上配置相同值。修改已有集群的分片数必须使用显式维护流程；不能只修改节点配置后滚动重启。

`JdbcReshardTool` 提供两种维护模式：

- `reshard`：全停机重分片，要求所有 Firefly 节点为 `OFFLINE`。
- `expand-online`：受控在线扩容，只允许增加分片数。带 `SCHEDULER`、`STANDBY` 或 `API` 角色的节点必须排空并变为 `OFFLINE`；仅承担 `GATEWAY`/`EXECUTOR` 角色的数据面节点可以保持 `ONLINE`。

两种模式都会拒绝活动 execution 和未完成 Outbox，并在一个事务中重算全部 `firefly_job.shard_id`、更新 `scheduler.shard-count` 与 `jobs.revision`、删除旧 shard lease。`expand-online` 不是所有角色无感热切换，也不支持在线缩容；完整操作顺序见 [deployment.md](deployment.md#受控在线分片扩容)。

## 运行状态写入

- 默认每 1 秒协调节点和续租，5 秒未更新视为离线，shard lease 默认 10 秒；三个值可配置并在启动时校验 `nodeTimeout < leaseDuration`。
- JDBC 心跳、在线窗口、shard lease 和 Outbox claim 以数据库时间为权威，避免节点时钟漂移参与所有权判断。
- shard lease 有效期 10 秒，续租或接管时使用 fencing token 防止旧节点推进任务。
- `firefly_executor_instance_location` 保存 Executor 实例所在 Gateway、连接会话 fencing、内部转发地址和短租约。注册、断连立即写入，心跳只续短租约；普通业务执行状态仍由 execution/outbox 表承载。
- `firefly_audit_log` 持久化 Admin 变更审计，记录操作者、角色、资源、结果、变更前后内容和时间。
- `firefly_job_history` 保存任务创建、启停和删除历史，供 `GET /api/jobs/{jobId}/history` 查询。
- execution 和 target 使用事务内单向状态迁移；终态不会被迟到 ACK、重复结果或 timeout 扫描覆盖。父记录按 `ALL_SUCCESS`、`ANY_SUCCESS`、`QUORUM` 在父行锁内聚合。
- Scheduler 使用一个本地数据库事务完成 `next_fire_time` CAS、execution 和 outbox 插入。Outbox 保存本次任务的不可变快照，并以 `LOCAL` 或 `REMOTE` 限定领取角色。
- 远程 Outbox 在 ACK 前保持 `SENT`，10 秒未确认会重新派发，最多尝试 5 次；重投不会回退已 ACK 或已完成目标。PostgreSQL/MySQL 领取使用 `FOR UPDATE SKIP LOCKED`，并按角色使用复合索引。
- LOCAL Outbox 在 Handler 完成前保持 `SENT`；维护任务只由 shard 0 owner 执行。
- execution/Outbox 使用 `root_execution_id + run_attempt` 串联业务重试；`retry_scheduled` 保证同一个失败 attempt 只创建一次后继。
- attempt 在实际开始派发时用数据库时间固化 `timeout_at`，重试 backoff 不消耗运行超时；后续修改或删除任务不会改变既有 attempt 的截止时间。完成历史默认保留 30 天并批量清理。
- `ALL_SUCCESS`/`ANY_SUCCESS` 广播和分片重试会从上一 attempt 的目标记录中排除已成功目标，只重派失败、超时和缺失分片；`QUORUM` 会把上一 attempt 已成功目标复制为新 attempt 的 synthetic carry target，只重派未成功目标，并在父状态聚合时计算跨 attempt 法定多数。父状态聚合以 `expected_targets` 校验所有预期目标是否已经产生。

## 运行参数

以下参数可通过 properties、环境变量或 CLI 覆盖：

```properties
firefly.dispatch.outbox.poll-interval=PT0.2S
firefly.dispatch.outbox.claim-batch-size=50
firefly.dispatch.outbox.claim-duration=PT15S
firefly.dispatch.outbox.remote-ack-timeout=PT10S
firefly.dispatch.outbox.max-attempts=5
firefly.dispatch.outbox.max-retry-backoff=PT30S
firefly.scheduler.max-due-records-per-tick=10000
firefly.scheduler.max-idle-wakeup=PT0.5S
firefly.scheduler.batch-size=200
firefly.execution.maintenance.interval=PT5S
firefly.execution.maintenance.retention=P30D
firefly.jdbc.clock.sync-interval=PT30S
firefly.jdbc.clock.drift-warning-threshold=PT1S
```

`firefly.scheduler.batch-size` 控制一次 JDBC 调度事务中推进并写入 execution/outbox 的任务数。
默认值 200 已在 PostgreSQL 16 的 50,000 个同刻到期任务压测中验证；应结合 JDBC 连接池、
数据库 WAL 能力和 lease 时长调整，不建议把整批积压任务放进一个超大事务。

`max-attempts` 表示同一 Outbox 记录最多发生的真实投递次数，同时覆盖发送拒绝和 ACK deadline 超时。耗尽后记录进入 `DEAD`，只能通过显式运维重放重新进入投递流程。

JDBC 节点会按请求往返中点把数据库时间校准到 JVM Clock。数据库不可用时保留上一次偏移并报警；首次校准失败则拒绝启动，避免使用未知时钟参与调度。
