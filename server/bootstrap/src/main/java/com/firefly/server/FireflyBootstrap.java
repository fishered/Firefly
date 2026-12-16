package com.firefly.server;

import com.google.inject.Guice;
import com.google.inject.Injector;
import com.firefly.catalog.SchedulerCatalog;
import com.firefly.cluster.FireflyNode;
import com.firefly.cluster.NodeRegistry;
import com.firefly.cluster.NodeRole;
import com.firefly.cluster.NodeStatus;
import com.firefly.cluster.ShardManager;
import com.firefly.cluster.SchedulerShardConfig;
import com.firefly.engine.SchedulerEngine;
import com.firefly.engine.JobDispatcher;
import com.firefly.execution.ExecutionRepository;
import com.firefly.executor.netty.NettyExecutorGateway;
import com.firefly.executor.RemoteExecutorTransport;
import com.firefly.plugin.FireflyPlugin;
import com.firefly.plugin.FireflyPluginContext;
import com.firefly.plugin.FireflyPluginDiscovery;
import com.firefly.plugin.FireflyPluginManager;
import com.firefly.api.admin.http.AdminHttpOptions;
import com.firefly.api.admin.http.AdminHttpPlugin;
import com.firefly.api.admin.http.AdminRequestLimits;
import com.firefly.plugin.metrics.PrometheusMetricsOptions;
import com.firefly.plugin.metrics.PrometheusMetricsPlugin;
import com.firefly.plugin.tracing.OpenTelemetryTracingOptions;
import com.firefly.plugin.tracing.OpenTelemetryTracingPlugin;
import com.firefly.registry.JobHandlerRegistry;
import com.firefly.store.JobRepository;
import com.firefly.store.DispatchType;
import com.firefly.store.jdbc.JdbcJobRepository;
import com.firefly.store.jdbc.JdbcNodeRegistry;
import com.firefly.store.jdbc.JdbcSchedulerCatalog;
import com.firefly.store.jdbc.JdbcShardManager;
import com.firefly.store.jdbc.JdbcExecutionRepository;
import com.firefly.store.jdbc.JdbcSchema;
import com.firefly.store.jdbc.JdbcSchemaOptions;
import com.firefly.metrics.SchedulerMetrics;
import com.firefly.batch.BatchRepository;
import com.firefly.schedule.DataReadyCondition;
import com.firefly.schedule.AsyncDataReadyConditionEvaluator;
import com.firefly.schedule.SchedulingConditionEvaluator;

import javax.sql.DataSource;
import java.time.Duration;
import java.time.Instant;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.logging.Logger;

/**
 * Owns server startup sequencing, similar to a lightweight bootstrap layer.
 */
public final class FireflyBootstrap implements AutoCloseable {
    private static final Logger log = Logger.getLogger(FireflyBootstrap.class.getName());

    private final SchedulerEngine engine;
    private final FireflyPluginManager plugins;
    private final RemoteExecutorTransport executorGateway;
    private final SchedulerNodeCoordinator nodeCoordinator;
    private final DispatchOutboxWorker outboxWorker;
    private final ExecutionMaintenanceWorker executionMaintenanceWorker;
    private final TenantCapacitySampler tenantCapacitySampler;
    private final NodeDrainMonitor nodeDrainMonitor;
    private final AutoCloseable runtimeClock;
    private final java.util.concurrent.ExecutorService workerPool;

    private FireflyBootstrap(
            SchedulerEngine engine,
            FireflyPluginManager plugins,
            RemoteExecutorTransport executorGateway,
            SchedulerNodeCoordinator nodeCoordinator,
            DispatchOutboxWorker outboxWorker,
            ExecutionMaintenanceWorker executionMaintenanceWorker,
            TenantCapacitySampler tenantCapacitySampler,
            NodeDrainMonitor nodeDrainMonitor,
            AutoCloseable runtimeClock,
            java.util.concurrent.ExecutorService workerPool
    ) {
        this.engine = engine;
        this.plugins = plugins;
        this.executorGateway = executorGateway;
        this.nodeCoordinator = nodeCoordinator;
        this.outboxWorker = outboxWorker;
        this.executionMaintenanceWorker = executionMaintenanceWorker;
        this.tenantCapacitySampler = tenantCapacitySampler;
        this.nodeDrainMonitor = nodeDrainMonitor;
        this.runtimeClock = runtimeClock;
        this.workerPool = workerPool;
    }

    public static FireflyBootstrap start(ServerOptions options) {
        if (options.runtimeOptions().jwtSecurity().usesDevelopmentCredentials()) {
            log.warning("Firefly is using bundled local-development security credentials; "
                    + "replace them before any non-local deployment");
        }
        try (StartupTransaction startup = new StartupTransaction()) {
            FireflyPluginManager plugins = configuredPlugins(options);
            startup.add("plugins", plugins);

            RuntimeAssembly assembly = schedulerAssembly(options);
            startup.add("runtime clock", assembly.closeable());
            Injector injector = Guice.createInjector(assembly.module());
            JobRepository repository = injector.getInstance(JobRepository.class);
            JobHandlerRegistry handlerRegistry = injector.getInstance(JobHandlerRegistry.class);
            NodeRegistry nodeRegistry = injector.getInstance(NodeRegistry.class);
            SchedulerCatalog schedulerCatalog = injector.getInstance(SchedulerCatalog.class);
            SwitchableRemoteExecutionGateway remoteExecutionGateway =
                    injector.getInstance(SwitchableRemoteExecutionGateway.class);
            SwitchableShardOwnership shardOwnership = injector.getInstance(SwitchableShardOwnership.class);
            ShardManager shardManager = injector.getInstance(ShardManager.class);
            ExecutionRepository executionRepository = injector.getInstance(ExecutionRepository.class);
            JobDispatcher jobDispatcher = injector.getInstance(JobDispatcher.class);
            SchedulerMetrics metrics = injector.getInstance(SchedulerMetrics.class);
            java.time.Clock runtimeClock = injector.getInstance(java.time.Clock.class);
            java.util.concurrent.ExecutorService workerPool =
                    injector.getInstance(java.util.concurrent.ExecutorService.class);
            startup.add("worker pool", workerPool);

            registerNode(nodeRegistry, options, runtimeClock, NodeStatus.STARTING);
            startup.add("node registration", () -> nodeRegistry.markOffline(options.nodeName()));
            java.util.function.BooleanSupplier acceptingNewWork = () -> nodeRegistry.find(options.nodeName())
                    .map(node -> node.status() == NodeStatus.ONLINE)
                    .orElse(false);

            SchedulerNodeCoordinator nodeCoordinator = new SchedulerNodeCoordinator(
                    options.nodeName(), options.nodeRoles().contains(ServerNodeRole.SCHEDULER),
                    nodeRegistry, shardManager, runtimeClock, options.schedulerShards().shardCount(),
                    options.schedulerCoordination(), metrics
            );
            shardOwnership.install(nodeCoordinator);
            nodeCoordinator.start();
            startup.add("node coordinator", nodeCoordinator);

            var capacityConfiguration = options.pluginConfiguration();
            Duration capacityBucketWidth = Duration.parse(capacityConfiguration.property(
                    "firefly.tenant.capacity.bucket-width", "PT5M"));
            var capacityBuffer = new com.firefly.governance.TenantCapacityObservationBuffer(
                    assembly.tenantCapacityStore(), metrics,
                    options.nodeName() + "-" + java.util.UUID.randomUUID(), "1.2.3",
                    capacityBucketWidth,
                    Integer.parseInt(capacityConfiguration.property(
                            "firefly.tenant.capacity.max-pending-buckets", "10000"))
            );
            TenantCapacitySampler tenantCapacitySampler = new TenantCapacitySampler(
                    assembly.tenantQuotaStore(), assembly.tenantCapacityStore(), capacityBuffer,
                    metrics, runtimeClock, () -> nodeCoordinator.ownedShards().containsKey(0),
                    Duration.parse(capacityConfiguration.property(
                            "firefly.tenant.capacity.sample-interval", "PT1M")),
                    Duration.parse(capacityConfiguration.property(
                            "firefly.tenant.capacity.retention", "P7D")),
                    Integer.parseInt(capacityConfiguration.property(
                            "firefly.tenant.capacity.cleanup-batch", "500"))
            );
            tenantCapacitySampler.start();
            startup.add("tenant capacity sampler", tenantCapacitySampler);

            ExecutionMaintenanceWorker executionMaintenanceWorker = null;
            if (options.nodeRoles().contains(ServerNodeRole.SCHEDULER)) {
                executionMaintenanceWorker = new ExecutionMaintenanceWorker(
                        executionRepository, runtimeClock, options.runtimeOptions().executionMaintenance(),
                        () -> nodeCoordinator.ownedShards().containsKey(0), repository,
                        assembly.tenantQuotaStore()
                );
                executionMaintenanceWorker.start();
                startup.add("execution maintenance", executionMaintenanceWorker);
            }
            if (options.demoEnabled()) {
                DemoJobs.register(handlerRegistry, repository);
                log.info("Demo job registered: demo-print-every-5s");
            } else {
                log.info("Demo job disabled");
            }

            RemoteExecutorTransport executorGateway = startExecutorGateway(
                    options, schedulerCatalog, executionRepository, repository, metrics, runtimeClock,
                    injector.getInstance(com.firefly.executor.ExecutorInstanceDirectory.class),
                    assembly.integrationKeyRepository(), acceptingNewWork,
                    injector.getInstance(BatchRepository.class), assembly.tenantQuotaStore()
            );
            if (executorGateway != null) {
                startup.add("executor gateway", executorGateway);
                remoteExecutionGateway.install(executorGateway::dispatch);
                startup.add("remote gateway binding", remoteExecutionGateway::clear);
            }

            NodeDrainMonitor nodeDrainMonitor = new NodeDrainMonitor(
                    options.nodeName(), nodeRegistry, shardManager, repository,
                    executionRepository, executorGateway, runtimeClock
            );
            nodeDrainMonitor.start();
            startup.add("node drain monitor", nodeDrainMonitor);

            var runtimeConfiguration = options.pluginConfiguration();
            com.firefly.trigger.BackfillCoordinator backfillCoordinator =
                    new com.firefly.trigger.BackfillCoordinator(
                            repository, executionRepository, assembly.backfillOperationStore(), runtimeClock,
                            "backfill-" + options.nodeName(),
                            Duration.parse(runtimeConfiguration.property(
                                    "firefly.backfill.worker.claim-lease", "PT30S"
                            ))
                    );
            if (options.nodeRoles().contains(ServerNodeRole.SCHEDULER)) {
                BackfillWorker backfillWorker = new BackfillWorker(
                        backfillCoordinator, metrics, runtimeClock,
                        Duration.parse(runtimeConfiguration.property(
                                "firefly.backfill.worker.interval", "PT0.2S"
                        )),
                        Integer.parseInt(runtimeConfiguration.property(
                                "firefly.backfill.worker.max-operations", "8"
                        )),
                        Integer.parseInt(runtimeConfiguration.property(
                                "firefly.backfill.worker.max-executions-per-operation", "100"
                        ))
                );
                backfillWorker.start();
                startup.add("backfill worker", backfillWorker);
            }

            FireflyPluginContext.Builder pluginContext = FireflyPluginContext.builder()
                    .jobRepository(repository)
                    .jobHandlerRegistry(handlerRegistry)
                    .nodeRegistry(nodeRegistry)
                    .schedulerCatalog(schedulerCatalog)
                    .executionRepository(executionRepository)
                    .schedulerShardCount(options.schedulerShards().shardCount())
                    .schedulerMetrics(metrics)
                    .auditRepository(injector.getInstance(com.firefly.audit.AuditRepository.class))
                    .jobHistoryRepository(injector.getInstance(com.firefly.store.JobHistoryRepository.class))
                    .adminUserRepository(assembly.adminUserRepository())
                    .integrationKeyRepository(assembly.integrationKeyRepository())
                    .triggerInbox(assembly.triggerInbox())
                    .backfillOperationStore(assembly.backfillOperationStore())
                    .backfillCoordinator(backfillCoordinator)
                    .tenantQuotaStore(assembly.tenantQuotaStore())
                    .tenantCapacityStore(assembly.tenantCapacityStore())
                    .pluginStatusProvider(plugins::descriptors)
                    .nodeDrainStatusProvider(nodeDrainMonitor)
                    .configuration(options.pluginConfiguration());
            pluginContext.batchRepository(injector.getInstance(BatchRepository.class));
            if (executorGateway != null) {
                pluginContext.remoteExecutorDispatcher(executorGateway::dispatch);
                pluginContext.executionCancellationDispatcher(executorGateway::cancel);
                pluginContext.executorIsolationDispatcher(executorGateway::isolateDetailed);
                pluginContext.executorRegistry(executorGateway.executorRegistry());
            }
            plugins.start(pluginContext.build());
            startup.add("plugins", plugins);

            DispatchOutboxWorker outboxWorker = startOutboxWorker(
                    options, repository, jobDispatcher, runtimeClock, metrics,
                    executorGateway, acceptingNewWork, assembly.tenantQuotaStore()
            );
            if (outboxWorker != null) startup.add("dispatch outbox", outboxWorker);

            SchedulerEngine engine = null;
            if (options.nodeRoles().contains(ServerNodeRole.SCHEDULER)) {
                engine = injector.getInstance(SchedulerEngine.class);
                engine.start();
                startup.add("scheduler engine", engine::stop);
                log.info("Scheduler role enabled");
            } else {
                log.info("Scheduler role disabled");
            }

            if (!nodeRegistry.markOnline(options.nodeName())) {
                throw new IllegalStateException("failed to publish Firefly node as online: " + options.nodeName());
            }
            log.info("Firefly node ready: " + options.nodeName());

            FireflyBootstrap bootstrap = new FireflyBootstrap(
                    engine, plugins, executorGateway, nodeCoordinator, outboxWorker, executionMaintenanceWorker,
                    tenantCapacitySampler, nodeDrainMonitor, assembly.closeable(), workerPool
            );
            startup.commit();
            log.info("Firefly server started");
            return bootstrap;
        }
    }

    public void await() throws InterruptedException {
        Thread.currentThread().join();
    }

    @Override
    public void close() {
        ShutdownCollector shutdown = new ShutdownCollector();
        shutdown.close("plugins", plugins);
        shutdown.close("node drain monitor", nodeDrainMonitor);
        if (engine != null) shutdown.run("scheduler engine", engine::stop);
        if (outboxWorker != null) shutdown.close("dispatch outbox", outboxWorker);
        if (executionMaintenanceWorker != null) {
            shutdown.close("execution maintenance", executionMaintenanceWorker);
        }
        shutdown.close("tenant capacity sampler", tenantCapacitySampler);
        shutdown.close("node coordinator", nodeCoordinator);
        if (executorGateway != null) shutdown.close("executor gateway", executorGateway);
        shutdown.close("worker pool", workerPool);
        shutdown.close("runtime clock", runtimeClock);
        shutdown.throwIfFailed();
    }

    private static final class ShutdownCollector {
        private RuntimeException failure;

        void run(String name, Runnable action) {
            close(name, () -> action.run());
        }

        void close(String name, AutoCloseable closeable) {
            try {
                closeable.close();
            } catch (Exception e) {
                IllegalStateException wrapped = new IllegalStateException(
                        "failed to close Firefly component: " + name, e
                );
                if (failure == null) failure = wrapped;
                else failure.addSuppressed(wrapped);
            }
        }

        void throwIfFailed() {
            if (failure != null) throw failure;
        }
    }

    private static RuntimeAssembly schedulerAssembly(ServerOptions options) {
        ServerStoreOptions store = options.store();
        int shardCount = options.schedulerShards().shardCount();
        if (!store.jdbcEnabled()) {
            ConditionRuntime conditions = configuredConditionEvaluator(options, java.time.Clock.systemUTC());
            com.firefly.governance.TenantQuotaStore tenantQuotaStore =
                    new com.firefly.governance.InMemoryTenantQuotaStore();
            com.firefly.governance.TenantCapacityStore tenantCapacityStore =
                    new com.firefly.governance.InMemoryTenantCapacityStore();
            log.info("Storage: memory");
            return new RuntimeAssembly(
                    new SchedulerModule(
                            shardCount,
                            options.runtimeOptions().schedulerEngine(),
                            options.runtimeOptions().localWorker(),
                            conditions.evaluator(),
                            tenantQuotaStore
                    ),
                    conditions,
                    new com.firefly.security.InMemoryAdminUserRepository(),
                    new com.firefly.security.InMemoryIntegrationKeyRepository(),
                    new com.firefly.trigger.InMemoryTriggerInbox(),
                    new com.firefly.trigger.InMemoryBackfillOperationStore(),
                    tenantQuotaStore,
                    tenantCapacityStore
            );
        }
        DataSource dataSource = new DriverManagerDataSource(store.jdbcUrl(), store.jdbcUsername(), store.jdbcPassword());
        JdbcSchemaOptions schemaOptions = JdbcSchemaOptions.of(store.jdbcDialect())
                .withSchedulerShardCount(shardCount);
        switch (store.jdbcSchemaMode()) {
            case "initialize-if-empty" -> {
                JdbcSchema.initializeIfEmpty(dataSource, schemaOptions);
                log.info("JDBC schema initialized if empty or validated: dialect=" + store.jdbcDialect());
            }
            case "initialize" -> {
                JdbcSchema.initialize(dataSource, schemaOptions);
                log.info("JDBC schema initialized: dialect=" + store.jdbcDialect());
            }
            case "validate" -> {
                JdbcSchema.validate(dataSource, schemaOptions);
                log.info("JDBC schema validated: dialect=" + store.jdbcDialect());
            }
            case "none" -> {
                JdbcSchema.validateClusterInvariant(dataSource, schemaOptions);
                log.info("JDBC schema migration skipped; cluster invariants validated");
            }
            default -> throw new IllegalStateException("unsupported jdbc schema mode: " + store.jdbcSchemaMode());
        }
        log.info("Storage: jdbc url=" + store.jdbcUrl());
        SchedulerMetrics metrics = new SchedulerMetrics();
        com.firefly.store.jdbc.JdbcDatabaseClock clock = new com.firefly.store.jdbc.JdbcDatabaseClock(
                dataSource, options.runtimeOptions().jdbcClock(), metrics
        );
        ConditionRuntime conditions = configuredConditionEvaluator(options, clock);
        com.firefly.governance.TenantQuotaStore tenantQuotaStore =
                new com.firefly.store.jdbc.JdbcTenantQuotaStore(dataSource);
        com.firefly.governance.TenantCapacityStore tenantCapacityStore =
                new com.firefly.store.jdbc.JdbcTenantCapacityStore(dataSource);
        SchedulerModule module = new SchedulerModule(
                new JdbcJobRepository(dataSource, shardCount),
                new JdbcNodeRegistry(dataSource),
                new JdbcSchedulerCatalog(dataSource, shardCount),
                new JdbcShardManager(dataSource),
                new JdbcExecutionRepository(dataSource), shardCount, clock, metrics,
                options.runtimeOptions().schedulerEngine(),
                new com.firefly.store.jdbc.JdbcAuditRepository(dataSource),
                new com.firefly.store.jdbc.JdbcJobHistoryRepository(dataSource),
                new com.firefly.store.jdbc.JdbcExecutorInstanceDirectory(dataSource),
                options.runtimeOptions().localWorker(),
                new com.firefly.store.jdbc.JdbcBatchRepository(dataSource),
                conditions.evaluator(),
                tenantQuotaStore
        );
        return new RuntimeAssembly(
                module, combinedCloseable(conditions, clock),
                new com.firefly.store.jdbc.JdbcAdminUserRepository(dataSource),
                new com.firefly.store.jdbc.JdbcIntegrationKeyRepository(dataSource),
                new com.firefly.store.jdbc.JdbcTriggerInbox(dataSource),
                new com.firefly.store.jdbc.JdbcBackfillOperationStore(dataSource),
                tenantQuotaStore,
                tenantCapacityStore
        );
    }

    private static ConditionRuntime configuredConditionEvaluator(ServerOptions options, java.time.Clock clock) {
        List<DataReadyCondition> conditions = java.util.ServiceLoader
                .load(DataReadyCondition.class, FireflyBootstrap.class.getClassLoader())
                .stream()
                .map(java.util.ServiceLoader.Provider::get)
                .toList();
        var configuration = options.pluginConfiguration();
        Duration timeout = Duration.parse(configuration.property("firefly.data-ready.timeout", "PT5S"));
        int concurrency = Integer.parseInt(configuration.property("firefly.data-ready.concurrency", "4"));
        AsyncDataReadyConditionEvaluator evaluator = new AsyncDataReadyConditionEvaluator(
                conditions, clock, timeout, concurrency
        );
        return new ConditionRuntime(evaluator);
    }

    private static AutoCloseable combinedCloseable(AutoCloseable first, AutoCloseable second) {
        return () -> {
            Exception failure = null;
            try {
                first.close();
            } catch (Exception exception) {
                failure = exception;
            }
            try {
                second.close();
            } catch (Exception exception) {
                if (failure == null) failure = exception;
                else failure.addSuppressed(exception);
            }
            if (failure != null) throw failure;
        };
    }

    private static void registerNode(
            NodeRegistry nodeRegistry,
            ServerOptions options,
            java.time.Clock clock,
            NodeStatus status
    ) {
        Instant now = clock.instant();
        nodeRegistry.register(new FireflyNode(
                options.nodeName(),
                nodeRoles(options),
                now,
                now,
                status,
                Map.of(
                        "mode", options.nodeMode().name().toLowerCase(),
                        "roles", options.nodeRoles().toString().toLowerCase()
                )
        ));
        log.info("Firefly node: " + options.nodeName()
                + " mode=" + options.nodeMode().name().toLowerCase()
                + " roles=" + options.nodeRoles() + " status=" + status.name().toLowerCase());
    }

    private static Set<NodeRole> nodeRoles(ServerOptions options) {
        Set<NodeRole> roles = new HashSet<>();
        if (options.nodeRoles().contains(ServerNodeRole.SCHEDULER)) {
            roles.add(NodeRole.SCHEDULER);
        }
        if (options.nodeRoles().contains(ServerNodeRole.API)) {
            roles.add(NodeRole.API);
        }
        if (options.nodeRoles().contains(ServerNodeRole.GATEWAY)) {
            roles.add(NodeRole.GATEWAY);
        }
        return Set.copyOf(roles);
    }

    private static FireflyPluginManager configuredPlugins(ServerOptions options) {
        List<FireflyPlugin> plugins = new ArrayList<>();
        if (options.adminHttpEnabled()) {
            com.firefly.security.JwtService jwtService = jwtService(options, java.time.Clock.systemUTC());
            plugins.add(new AdminHttpPlugin(new AdminHttpOptions(
                    options.adminHttpHost(),
                    options.adminHttpPort(),
                    Duration.ofSeconds(30),
                    options.adminApiToken(), adminTokenRoles(options), jwtService,
                    adminRequestLimits(options)
            )));
            log.info("Admin HTTP: http://" + options.adminHttpHost() + ":" + options.adminHttpPort() + "/");
        }
        if (options.prometheusMetricsEnabled()) {
            plugins.add(new PrometheusMetricsPlugin(new PrometheusMetricsOptions(
                    options.prometheusMetricsHost(),
                    options.prometheusMetricsPort(),
                    "/metrics",
                    Duration.ofSeconds(30)
            )));
            log.info("Metrics: http://" + options.prometheusMetricsHost() + ":" + options.prometheusMetricsPort() + "/metrics");
        }
        if (Boolean.parseBoolean(options.pluginConfiguration().property(
                "firefly.tracing.opentelemetry.enabled", "false"))) {
            plugins.add(new OpenTelemetryTracingPlugin(
                    OpenTelemetryTracingOptions.from(options.pluginConfiguration())
            ));
            log.info("OpenTelemetry tracing enabled");
        }

        java.nio.file.Path pluginDirectory = java.nio.file.Path.of(
                options.pluginConfiguration().property("firefly.plugins.directory", "plugins")
        );
        ClassLoader parent = Thread.currentThread().getContextClassLoader();
        if (parent == null) parent = FireflyBootstrap.class.getClassLoader();
        FireflyPluginDiscovery discovery = FireflyPluginDiscovery.discover(pluginDirectory, parent);
        try {
            LinkedHashMap<String, FireflyPlugin> available = new LinkedHashMap<>();
            for (FireflyPlugin plugin : plugins) {
                putPlugin(available, plugin, "built-in");
            }
            for (FireflyPlugin plugin : discovery.plugins()) {
                FireflyPlugin existing = available.get(plugin.id());
                if (existing != null && existing.getClass().equals(plugin.getClass())) continue;
                putPlugin(available, plugin, "classpath or " + pluginDirectory.toAbsolutePath());
            }

            Set<String> builtInIds = plugins.stream().map(FireflyPlugin::id).collect(java.util.stream.Collectors.toSet());
            for (ServerPlugin configured : options.plugins()) {
                if (builtInIds.contains(configured.id())) continue;
                FireflyPlugin plugin = available.get(configured.id());
                if (plugin == null) {
                    throw new IllegalArgumentException("configured Firefly plugin was not found: " + configured.id()
                            + " (classpath or " + pluginDirectory.toAbsolutePath() + ")");
                }
                plugins.add(plugin);
                log.info("External plugin enabled: " + configured.id());
            }
            return new FireflyPluginManager(plugins, discovery);
        } catch (RuntimeException | Error e) {
            discovery.close();
            throw e;
        }
    }

    private static AdminRequestLimits adminRequestLimits(ServerOptions options) {
        var configuration = options.pluginConfiguration();
        AdminRequestLimits defaults = AdminRequestLimits.defaults();
        return new AdminRequestLimits(
                Integer.parseInt(configuration.property(
                        "firefly.admin-http.max-request-body-bytes",
                        Integer.toString(defaults.maxRequestBodyBytes())
                )),
                Integer.parseInt(configuration.property(
                        "firefly.admin-http.max-query-length",
                        Integer.toString(defaults.maxQueryLength())
                )),
                Integer.parseInt(configuration.property(
                        "firefly.admin-http.max-json-nesting-depth",
                        Integer.toString(defaults.maxJsonNestingDepth())
                )),
                Integer.parseInt(configuration.property(
                        "firefly.admin-http.max-json-string-length",
                        Integer.toString(defaults.maxJsonStringLength())
                )),
                Integer.parseInt(configuration.property(
                        "firefly.admin-http.max-batch-size",
                        Integer.toString(defaults.maxBatchSize())
                ))
        );
    }

    private static DispatchOutboxWorker startOutboxWorker(
            ServerOptions options,
            JobRepository repository,
            JobDispatcher jobDispatcher,
            java.time.Clock runtimeClock,
            SchedulerMetrics metrics,
            RemoteExecutorTransport executorGateway,
            java.util.function.BooleanSupplier acceptingNewWork,
            com.firefly.governance.TenantQuotaStore tenantQuotaStore
    ) {
        Set<DispatchType> dispatchTypes = new HashSet<>();
        if (options.nodeRoles().contains(ServerNodeRole.SCHEDULER)) {
            dispatchTypes.add(DispatchType.LOCAL);
        }
        if (options.nodeRoles().contains(ServerNodeRole.GATEWAY)) {
            dispatchTypes.add(DispatchType.REMOTE);
        }
        if (dispatchTypes.isEmpty()) return null;

        DispatchOutboxWorker worker = new DispatchOutboxWorker(
                options.nodeName(), repository, jobDispatcher, runtimeClock, dispatchTypes,
                metrics, options.runtimeOptions().dispatchOutbox(), command ->
                !command.definition().remote()
                        || executorGateway != null && executorGateway.hasRoute(
                        command.definition().destination().executorName()
                )
        );
        worker.configureTenantFairness(
                tenantQuotaStore,
                Duration.parse(options.pluginConfiguration().property(
                        "firefly.tenant.fairness.aging-interval", "PT30S"
                ))
        );
        worker.setClaimAdmission(acceptingNewWork);
        worker.start();
        log.info("Dispatch outbox worker enabled: types=" + dispatchTypes);
        return worker;
    }

    private static void putPlugin(
            Map<String, FireflyPlugin> available,
            FireflyPlugin plugin,
            String source
    ) {
        String id = ServerPlugin.parse(plugin.id()).id();
        FireflyPlugin previous = available.putIfAbsent(id, plugin);
        if (previous != null && previous != plugin) {
            throw new IllegalArgumentException("duplicate Firefly plugin id '" + id + "' from " + source);
        }
    }

    private static java.util.Map<String, com.firefly.api.admin.http.AdminRole> adminTokenRoles(
            ServerOptions options
    ) {
        java.util.Map<String, com.firefly.api.admin.http.AdminRole> roles = new java.util.HashMap<>();
        AdminAuthorizationOptions configured = options.runtimeOptions().adminAuthorization();
        putToken(roles, configured.readerToken(), com.firefly.api.admin.http.AdminRole.READER);
        putToken(roles, configured.operatorToken(), com.firefly.api.admin.http.AdminRole.OPERATOR);
        putToken(roles, configured.adminToken(), com.firefly.api.admin.http.AdminRole.ADMIN);
        return roles;
    }

    private static void putToken(
            java.util.Map<String, com.firefly.api.admin.http.AdminRole> roles,
            String token,
            com.firefly.api.admin.http.AdminRole role
    ) {
        if (token != null && !token.isBlank()) {
            roles.merge(token, role, (left, right) -> left.ordinal() >= right.ordinal() ? left : right);
        }
    }

    private static RemoteExecutorTransport startExecutorGateway(
            ServerOptions options,
            SchedulerCatalog schedulerCatalog,
            ExecutionRepository executionRepository,
            JobRepository jobRepository,
            SchedulerMetrics metrics,
            java.time.Clock runtimeClock,
            com.firefly.executor.ExecutorInstanceDirectory instanceDirectory,
            com.firefly.security.IntegrationKeyRepository integrationKeyRepository,
            java.util.function.BooleanSupplier registrationAdmission,
            BatchRepository batchRepository,
            com.firefly.governance.TenantQuotaStore tenantQuotaStore
    ) {
        if (!options.nettyExecutorGatewayEnabled()) {
            log.info("Netty executor gateway disabled");
            return null;
        }
        NettyExecutorGateway gateway = new NettyExecutorGateway(
                options.nettyExecutorGatewayPort(),
                new com.firefly.executor.InMemoryExecutorRegistry(),
                new com.firefly.executor.netty.NettyExecutorConnectionRegistry(),
                runtimeClock,
                schedulerCatalog,
                options.executorDefinitionAutoCreate(),
                options.nodeName(),
                executionRepository,
                (executionId, acknowledgedAt) -> {
                    jobRepository.acknowledgeDispatch(executionId, acknowledgedAt);
                    executionRepository.findExecution(executionId)
                            .filter(execution -> execution.status().terminal())
                            .ifPresent(execution -> {
                                tenantQuotaStore.release(
                                        com.firefly.governance.TenantReservationKeys.running(executionId),
                                        acknowledgedAt
                                );
                                tenantQuotaStore.release(
                                        com.firefly.governance.TenantReservationKeys.backlog(executionId),
                                        acknowledgedAt
                                );
                            });
                },
                "",
                (executionId, timeout) -> jobRepository.scheduleExecutionRetry(
                        executionId, Instant.now(), timeout
                ),
                metrics,
                options.runtimeOptions().nettyGateway(),
                instanceDirectory
        );
        gateway.setBatchRepository(batchRepository);
        com.firefly.security.IntegrationKeyService integrationKeys =
                new com.firefly.security.IntegrationKeyService(integrationKeyRepository, runtimeClock);
        gateway.setRegistrationAuthenticator((provided, executorName) -> integrationKeys.verify(provided));
        gateway.setRegistrationAdmission(registrationAdmission);
        try {
            gateway.start();
        } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            throw new IllegalStateException("interrupted while starting netty executor gateway", e);
        }
        log.info("Netty executor gateway: 127.0.0.1:" + options.nettyExecutorGatewayPort());
        return gateway;
    }

    private static com.firefly.security.JwtService jwtService(ServerOptions options, java.time.Clock clock) {
        JwtSecurityOptions security = options.runtimeOptions().jwtSecurity();
        if (!security.enabled()) return null;
        return new com.firefly.security.JwtService(
                security.secret(), security.issuer(), security.accessTokenTtl(), clock
        );
    }

    private record RuntimeAssembly(
            SchedulerModule module,
            AutoCloseable closeable,
            com.firefly.security.AdminUserRepository adminUserRepository,
            com.firefly.security.IntegrationKeyRepository integrationKeyRepository,
            com.firefly.trigger.TriggerInbox triggerInbox,
            com.firefly.trigger.BackfillOperationStore backfillOperationStore,
            com.firefly.governance.TenantQuotaStore tenantQuotaStore,
            com.firefly.governance.TenantCapacityStore tenantCapacityStore
    ) {
    }

    private record ConditionRuntime(SchedulingConditionEvaluator evaluator) implements AutoCloseable {
        @Override
        public void close() throws Exception {
            if (evaluator instanceof AutoCloseable closeable) closeable.close();
        }
    }
}
