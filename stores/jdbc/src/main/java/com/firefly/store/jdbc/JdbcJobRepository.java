package com.firefly.store.jdbc;

import com.firefly.domain.ConcurrencyPolicy;
import com.firefly.cluster.ShardHasher;
import com.firefly.cluster.SchedulerShardConfig;
import com.firefly.domain.CronSchedule;
import com.firefly.domain.FixedRateSchedule;
import com.firefly.domain.ExecutorCompletionPolicy;
import com.firefly.domain.ExecutorDispatchMode;
import com.firefly.domain.ExecutorRoutingStrategy;
import com.firefly.domain.JobDefinition;
import com.firefly.domain.MisfirePolicy;
import com.firefly.domain.Schedule;
import com.firefly.store.DueJobBatch;
import com.firefly.store.DispatchOutboxRecord;
import com.firefly.store.DispatchOutboxStatus;
import com.firefly.store.DispatchType;
import com.firefly.store.JobRepository;
import com.firefly.store.ScheduledJobRecord;
import com.firefly.store.SchedulingAdvance;

import javax.sql.DataSource;
import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.ResultSet;
import java.sql.SQLException;
import java.sql.Statement;
import java.sql.Timestamp;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import com.firefly.engine.ExecutionCommand;
import com.firefly.tracing.TraceCarrier;
import com.firefly.schedule.DependencyGraphValidator;
import com.firefly.schedule.JobDependency;

/**
 * JDBC-backed job repository for persisted job definitions and runtime cursors.
 */
public final class JdbcJobRepository implements JobRepository, com.firefly.store.JobCatalog,
        com.firefly.store.SchedulingStore, com.firefly.store.DispatchOutboxStore,
        com.firefly.store.ExecutionRetryStore {
    private static final String SCHEDULE_CRON = "CRON";
    private static final String SCHEDULE_FIXED_RATE = "FIXED_RATE";
    private static final String FAIRNESS_GLOBAL_KEY = "__global__";
    private static final String FAIRNESS_TENANT_PREFIX = "tenant:";

    private final DataSource dataSource;
    private final JdbcTimeSource timeSource;
    private final int schedulerShardCount;
    private static boolean constraint(SQLException e) {
        String state = e.getSQLState();
        return "23505".equals(state) || "23000".equals(state);
    }

    public JdbcJobRepository(DataSource dataSource) {
        this(dataSource, JdbcTimeSource.database(), SchedulerShardConfig.DEFAULT_SHARD_COUNT);
    }

    public JdbcJobRepository(DataSource dataSource, int schedulerShardCount) {
        this(dataSource, JdbcTimeSource.database(), schedulerShardCount);
    }

    JdbcJobRepository(DataSource dataSource, JdbcTimeSource timeSource) {
        this(dataSource, timeSource, SchedulerShardConfig.DEFAULT_SHARD_COUNT);
    }

    JdbcJobRepository(DataSource dataSource, JdbcTimeSource timeSource, int schedulerShardCount) {
        this.dataSource = Objects.requireNonNull(dataSource, "dataSource");
        this.timeSource = Objects.requireNonNull(timeSource, "timeSource");
        this.schedulerShardCount = new SchedulerShardConfig(schedulerShardCount).shardCount();
    }

    @Override
    public void save(JobDefinition definition, Instant initialNextFireTime) {
        Objects.requireNonNull(definition, "definition");
        Objects.requireNonNull(initialNextFireTime, "initialNextFireTime");
        java.util.List<JobDependency> dependencies = new java.util.ArrayList<>();
        list().forEach(record -> dependencies.addAll(record.definition().dependencies()));
        dependencies.addAll(definition.dependencies());
        new DependencyGraphValidator().validate(dependencies);
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try {
                int updated = updateJob(connection, definition, initialNextFireTime, null);
                if (updated == 0) insertJob(connection, definition, initialNextFireTime);
                bumpConfigurationVersion(connection);
                connection.commit();
            } catch (SQLException | RuntimeException e) {
                connection.rollback();
                throw e;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to save firefly job", e);
        }
    }

    @Override
    public boolean saveIfVersion(JobDefinition definition, Instant nextFireTime, long expectedVersion) {
        Objects.requireNonNull(definition, "definition");
        Objects.requireNonNull(nextFireTime, "nextFireTime");
        if (expectedVersion < 1) throw new IllegalArgumentException("expectedVersion must be positive");
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try {
                int updated = updateJob(connection, definition, nextFireTime, expectedVersion);
                if (updated == 0) { connection.rollback(); return false; }
                bumpConfigurationVersion(connection);
                connection.commit();
                return true;
            } catch (SQLException | RuntimeException e) {
                connection.rollback();
                throw e;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to update versioned firefly job", e);
        }
    }

    @Override
    public Optional<ScheduledJobRecord> find(String jobId) {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     select *
                     from firefly_job
                     where job_id = ?
                     """)) {
            statement.setString(1, jobId);
            try (ResultSet resultSet = statement.executeQuery()) {
                if (!resultSet.next()) {
                    return Optional.empty();
                }
                return Optional.of(mapRecord(resultSet));
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to find firefly job", e);
        }
    }

    @Override
    public String dependencyStatus(String prerequisiteJobId, Instant businessTime) {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement(
                     "select status from firefly_execution where job_id=? and scheduled_fire_time=? " +
                             "order by run_attempt desc, created_at desc limit 1")) {
            statement.setString(1, prerequisiteJobId);
            statement.setTimestamp(2, Timestamp.from(businessTime));
            try (ResultSet result = statement.executeQuery()) {
                if (!result.next()) return "PENDING";
                return result.getString(1);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to read dependency status", e);
        }
    }

    @Override
    public int dependencyWaitAttempts(String jobId, Instant businessTime) {
        try (Connection c = dataSource.getConnection(); PreparedStatement p = c.prepareStatement(
                "select wait_attempts from firefly_dependency_wait where job_id=? and business_time=?")) {
            p.setString(1, jobId); p.setTimestamp(2, Timestamp.from(businessTime));
            try (ResultSet r = p.executeQuery()) { return r.next() ? r.getInt(1) : 0; }
        } catch (SQLException e) { throw new JdbcException("failed to read dependency wait state", e); }
    }

    @Override
    public void recordDependencyWait(String jobId, Instant businessTime, int attempts, Instant nextCheckAt) {
        String sql = "merge into firefly_dependency_wait (job_id,business_time,wait_attempts,next_check_at,updated_at) key(job_id,business_time) values(?,?,?,?,?)";
        try (Connection c = dataSource.getConnection()) {
            JdbcDialect dialect = JdbcDialect.resolve(c, JdbcSchemaOptions.auto());
            String merge = switch (dialect) {
                case POSTGRESQL -> "insert into firefly_dependency_wait(job_id,business_time,wait_attempts,next_check_at,updated_at) values(?,?,?,?,?) on conflict(job_id,business_time) do update set wait_attempts=excluded.wait_attempts,next_check_at=excluded.next_check_at,updated_at=excluded.updated_at";
                case MYSQL -> "insert into firefly_dependency_wait(job_id,business_time,wait_attempts,next_check_at,updated_at) values(?,?,?,?,?) on duplicate key update wait_attempts=values(wait_attempts),next_check_at=values(next_check_at),updated_at=values(updated_at)";
                case H2 -> sql;
            };
            try (PreparedStatement p = c.prepareStatement(merge)) {
                p.setString(1, jobId); p.setTimestamp(2, Timestamp.from(businessTime)); p.setInt(3, attempts);
                p.setTimestamp(4, Timestamp.from(nextCheckAt)); p.setTimestamp(5, Timestamp.from(Instant.now())); p.executeUpdate();
            }
        } catch (SQLException e) { throw new JdbcException("failed to persist dependency wait state", e); }
    }

    @Override
    public void clearDependencyWait(String jobId, Instant businessTime) {
        try (Connection c = dataSource.getConnection(); PreparedStatement p = c.prepareStatement(
                "delete from firefly_dependency_wait where job_id=? and business_time=?")) {
            p.setString(1, jobId); p.setTimestamp(2, Timestamp.from(businessTime)); p.executeUpdate();
        } catch (SQLException e) { throw new JdbcException("failed to clear dependency wait state", e); }
    }

    @Override public com.firefly.schedule.ConditionStatus conditionStatus(String jobId, Instant businessTime) {
        try (Connection c=dataSource.getConnection(); PreparedStatement p=c.prepareStatement("select status from firefly_condition_state where job_id=? and business_time=?")) {
            p.setString(1,jobId); p.setTimestamp(2,Timestamp.from(businessTime));
            try(ResultSet r=p.executeQuery()){ return r.next()?com.firefly.schedule.ConditionStatus.valueOf(r.getString(1)):com.firefly.schedule.ConditionStatus.ALLOWED; }
        } catch(SQLException e){ throw new JdbcException("failed to read condition state",e); }
    }
    @Override public void setConditionStatus(String jobId, Instant businessTime, com.firefly.schedule.ConditionStatus status, String reason) {
        try(Connection c=dataSource.getConnection()) {
            JdbcDialect d=JdbcDialect.resolve(c,JdbcSchemaOptions.auto());
            String sql=switch(d){case POSTGRESQL->"insert into firefly_condition_state(job_id,business_time,status,reason,updated_at) values(?,?,?,?,?) on conflict(job_id,business_time) do update set status=excluded.status,reason=excluded.reason,updated_at=excluded.updated_at";case MYSQL->"insert into firefly_condition_state(job_id,business_time,status,reason,updated_at) values(?,?,?,?,?) on duplicate key update status=values(status),reason=values(reason),updated_at=values(updated_at)";case H2->"merge into firefly_condition_state(job_id,business_time,status,reason,updated_at) key(job_id,business_time) values(?,?,?,?,?)";};
            try(PreparedStatement p=c.prepareStatement(sql)){p.setString(1,jobId);p.setTimestamp(2,Timestamp.from(businessTime));p.setString(3,status.name());p.setString(4,reason==null?"":reason);p.setTimestamp(5,Timestamp.from(Instant.now()));p.executeUpdate();}
        } catch(SQLException e){ throw new JdbcException("failed to persist condition state",e); }
    }

    @Override public boolean openDependencyGate(com.firefly.schedule.DependencyGate gate) {
        String sql="insert into firefly_dependency_gate(gate_id,job_id,business_time,next_check_at,deadline_at,wait_attempts,status,reason,updated_at) values(?,?,?,?,?,?,?,?,?)";
        try(Connection c=dataSource.getConnection();PreparedStatement p=c.prepareStatement(sql)){p.setString(1,gate.gateId());p.setString(2,gate.jobId());p.setTimestamp(3,Timestamp.from(gate.businessTime()));p.setTimestamp(4,Timestamp.from(gate.nextCheckAt()));p.setTimestamp(5,Timestamp.from(gate.deadlineAt()));p.setInt(6,gate.waitAttempts());p.setString(7,gate.status().name());p.setString(8,gate.reason());p.setTimestamp(9,Timestamp.from(Instant.now()));p.executeUpdate();return true;}catch(SQLException e){if(constraint(e))return false;throw new JdbcException("failed to open dependency gate",e);}
    }
    @Override public List<com.firefly.schedule.DependencyGate> dueDependencyGates(Instant now,int limit){List<com.firefly.schedule.DependencyGate> out=new ArrayList<>();String q="select gate_id,job_id,business_time,next_check_at,deadline_at,wait_attempts,status,reason from firefly_dependency_gate where status in ('WAITING','CLAIMED') and next_check_at<=? order by next_check_at,gate_id limit ?";try(Connection c=dataSource.getConnection();PreparedStatement p=c.prepareStatement(q)){p.setTimestamp(1,Timestamp.from(now));p.setInt(2,limit);try(ResultSet r=p.executeQuery()){while(r.next())out.add(new com.firefly.schedule.DependencyGate(r.getString(1),r.getString(2),r.getTimestamp(3).toInstant(),r.getTimestamp(4).toInstant(),r.getTimestamp(5).toInstant(),r.getInt(6),com.firefly.schedule.DependencyGateStatus.valueOf(r.getString(7)),r.getString(8)));}}catch(SQLException e){throw new JdbcException("failed to read dependency gates",e);}return List.copyOf(out);}
    @Override public boolean claimDependencyGate(String gateId,int expectedAttempts,String owner,Instant claimUntil){String q="update firefly_dependency_gate set status='CLAIMED',reason=?,next_check_at=?,updated_at=? where gate_id=? and wait_attempts=? and status in ('WAITING','CLAIMED') and next_check_at<=?";try(Connection c=dataSource.getConnection();PreparedStatement p=c.prepareStatement(q)){p.setString(1,owner);p.setTimestamp(2,Timestamp.from(claimUntil));p.setTimestamp(3,Timestamp.from(Instant.now()));p.setString(4,gateId);p.setInt(5,expectedAttempts);p.setTimestamp(6,Timestamp.from(Instant.now()));return p.executeUpdate()==1;}catch(SQLException e){throw new JdbcException("failed to claim dependency gate",e);}}
    @Override public boolean updateDependencyGate(com.firefly.schedule.DependencyGate gate){String q="update firefly_dependency_gate set next_check_at=?,deadline_at=?,wait_attempts=?,status=?,reason=?,updated_at=? where gate_id=? and status in ('WAITING','CLAIMED')";try(Connection c=dataSource.getConnection();PreparedStatement p=c.prepareStatement(q)){p.setTimestamp(1,Timestamp.from(gate.nextCheckAt()));p.setTimestamp(2,Timestamp.from(gate.deadlineAt()));p.setInt(3,gate.waitAttempts());p.setString(4,gate.status().name());p.setString(5,gate.reason());p.setTimestamp(6,Timestamp.from(Instant.now()));p.setString(7,gate.gateId());return p.executeUpdate()==1;}catch(SQLException e){throw new JdbcException("failed to update dependency gate",e);}}

    @Override
    public Optional<com.firefly.schedule.CalendarDefinition> findCalendar(String calendarId) {
        return new JdbcCalendarRepository(dataSource).find(calendarId);
    }

    @Override
    public void saveCalendar(com.firefly.schedule.CalendarDefinition calendar) {
        new JdbcCalendarRepository(dataSource).save(calendar);
    }

    @Override
    public List<com.firefly.schedule.CalendarDefinition> listCalendars() {
        return new JdbcCalendarRepository(dataSource).list();
    }

    @Override
    public DueJobBatch findDueBatch(Instant now, int softLimit, int hardLimit, Set<String> excludedJobIds) {
        return findDueBatch(now, softLimit, hardLimit, excludedJobIds, null);
    }

    @Override
    public DueJobBatch findDueBatchForShards(
            Instant now,
            int softLimit,
            int hardLimit,
            Set<String> excludedJobIds,
            Set<Integer> shardIds,
            int shardCount
    ) {
        if (shardCount != schedulerShardCount) {
            throw new IllegalArgumentException("unsupported scheduler shard count: " + shardCount);
        }
        return findDueBatch(now, softLimit, hardLimit, excludedJobIds, Set.copyOf(shardIds));
    }

    private DueJobBatch findDueBatch(
            Instant now,
            int softLimit,
            int hardLimit,
            Set<String> excludedJobIds,
            Set<Integer> shardIds
    ) {
        if (softLimit <= 0 || hardLimit <= 0) {
            return DueJobBatch.empty();
        }
        if (shardIds != null && shardIds.isEmpty()) {
            return DueJobBatch.empty();
        }
        Set<String> excluded = Set.copyOf(Objects.requireNonNull(excludedJobIds, "excludedJobIds"));
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement(dueSql(excluded, shardIds))) {
            statement.setTimestamp(1, Timestamp.from(now));
            int index = 2;
            for (String excludedJobId : excluded) {
                statement.setString(index++, excludedJobId);
            }
            if (shardIds != null) {
                for (Integer shardId : shardIds.stream().sorted().toList()) {
                    statement.setInt(index++, shardId);
                }
            }
            statement.setMaxRows(hardLimit + 1);
            return mapDueBatch(statement, hardLimit);
        } catch (SQLException e) {
            throw new JdbcException("failed to find due firefly jobs", e);
        }
    }

    @Override
    public boolean updateNextFireTime(String jobId, Instant expectedCurrentNextFireTime, Instant nextFireTime) {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     update firefly_job
                     set next_fire_time = ?, version = version + 1
                     where job_id = ?
                       and next_fire_time = ?
                     """)) {
            /**
             * This is the repository-level CAS boundary. A scheduler only advances
             * the cursor it actually observed, which prevents duplicate progress
             * when several owners race or a stale owner comes back after failover.
             */
            statement.setTimestamp(1, Timestamp.from(nextFireTime));
            statement.setString(2, jobId);
            statement.setTimestamp(3, Timestamp.from(expectedCurrentNextFireTime));
            return statement.executeUpdate() > 0;
        } catch (SQLException e) {
            throw new JdbcException("failed to update firefly job next fire time", e);
        }
    }

    @Override
    public boolean updateNextFireTimeWithLease(
            String jobId,
            Instant expectedCurrentNextFireTime,
            Instant nextFireTime,
            String ownerNodeId,
            long fencingToken
    ) {
        try (Connection connection = dataSource.getConnection()) {
            Instant databaseNow = timeSource.now(connection);
            try (PreparedStatement statement = connection.prepareStatement("""
                      update firefly_job job
                      set next_fire_time = ?, version = version + 1
                      where job.job_id = ?
                        and job.next_fire_time = ?
                        and job.next_fire_time <= ?
                        and exists (
                            select 1 from firefly_shard_lease lease
                            where lease.shard_id = job.shard_id
                              and lease.owner_node_id = ?
                              and lease.fencing_token = ?
                              and lease.lease_until >= ?
                        )
                      """)) {
                statement.setTimestamp(1, Timestamp.from(nextFireTime));
                statement.setString(2, jobId);
                statement.setTimestamp(3, Timestamp.from(expectedCurrentNextFireTime));
                statement.setTimestamp(4, Timestamp.from(databaseNow));
                statement.setString(5, ownerNodeId);
                statement.setLong(6, fencingToken);
                statement.setTimestamp(7, Timestamp.from(databaseNow));
                return statement.executeUpdate() > 0;
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to update firefly job with shard lease", e);
        }
    }

    @Override
    public boolean advanceAndEnqueue(
            String jobId,
            Instant expectedCurrentNextFireTime,
            Instant nextFireTime,
            List<ExecutionCommand> commands
    ) {
        if (commands.isEmpty()) {
            return updateNextFireTime(jobId, expectedCurrentNextFireTime, nextFireTime);
        }
        ExecutionCommand owner = commands.getFirst();
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try {
                Instant databaseNow = timeSource.now(connection);
                int updated;
                try (PreparedStatement statement = connection.prepareStatement("""
                        update firefly_job job set next_fire_time=?, version=version+1
                        where job.job_id=? and job.next_fire_time=?
                          and job.next_fire_time <= ? and exists (
                          select 1 from firefly_shard_lease lease
                          where lease.shard_id=job.shard_id and lease.owner_node_id=?
                            and lease.fencing_token=? and lease.lease_until>=?)
                        """)) {
                    statement.setTimestamp(1, Timestamp.from(nextFireTime));
                    statement.setString(2, jobId);
                    statement.setTimestamp(3, Timestamp.from(expectedCurrentNextFireTime));
                    statement.setTimestamp(4, Timestamp.from(databaseNow));
                    statement.setString(5, owner.ownerNodeId());
                    statement.setLong(6, owner.fencingToken());
                    statement.setTimestamp(7, Timestamp.from(databaseNow));
                    updated = statement.executeUpdate();
                }
                if (updated == 0) {
                    connection.rollback();
                    return false;
                }
                if (owner.definition().concurrencyPolicy() == ConcurrencyPolicy.FORBID
                        && hasActiveExecution(connection, jobId)) {
                    connection.commit();
                    return true;
                }
                for (ExecutionCommand command : commands) {
                    insertPlannedExecution(connection, command, databaseNow);
                    insertOutbox(connection, command);
                }
                connection.commit();
                return true;
            } catch (SQLException | RuntimeException e) {
                connection.rollback();
                throw e;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to atomically advance job and enqueue dispatch", e);
        }
    }

    @Override
    public List<Boolean> advanceAndEnqueueBatch(List<SchedulingAdvance> advances) {
        if (advances.isEmpty()) return List.of();
        if (advances.stream().anyMatch(advance -> advance.commands().isEmpty())) {
            return advances.stream().map(advance -> advanceAndEnqueue(
                    advance.jobId(), advance.expectedCurrentNextFireTime(),
                    advance.nextFireTime(), advance.commands()
            )).toList();
        }
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try {
                Instant databaseNow = timeSource.now(connection);
                int[] updateCounts;
                try (PreparedStatement update = connection.prepareStatement("""
                        update firefly_job job set next_fire_time=?, version=version+1
                        where job.job_id=? and job.next_fire_time=?
                          and job.next_fire_time <= ? and exists (
                          select 1 from firefly_shard_lease lease
                          where lease.shard_id=job.shard_id and lease.owner_node_id=?
                            and lease.fencing_token=? and lease.lease_until>=?)
                        """)) {
                    for (SchedulingAdvance advance : advances) {
                        bindAdvanceUpdate(update, advance, databaseNow);
                        update.addBatch();
                    }
                    updateCounts = update.executeBatch();
                }

                List<Boolean> results = new ArrayList<>(advances.size());
                Set<String> activeForbidJobs = activeForbidJobIds(connection, advances, updateCounts);
                try (PreparedStatement execution = connection.prepareStatement("""
                        insert into firefly_execution
                        (execution_id, root_execution_id, run_attempt, retry_scheduled, job_id,
                         scheduled_fire_time, dispatch_time, dispatch_mode, completion_policy,
                         status, expected_targets, accepted_targets, owner_node_id, fencing_token,
                         timeout_at, created_at, updated_at)
                        values (?, ?, ?, false, ?, ?, ?, ?, ?, 'DISPATCHING', ?, 0, ?, ?, ?, ?, ?)
                        """);
                     PreparedStatement outbox = connection.prepareStatement("""
                        insert into firefly_dispatch_outbox
                        (outbox_id, execution_id, root_execution_id, run_attempt, job_id,
                         scheduled_fire_time, dispatch_time, status, attempt,
                         available_at, owner_node_id, fencing_token, dispatch_type, snapshot_payload,
                         tenant_id, queue_priority, last_error, created_at, updated_at)
                        values (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
                        """)) {
                    for (int index = 0; index < advances.size(); index++) {
                        boolean updated = updateCounts[index] == 1
                                || updateCounts[index] == Statement.SUCCESS_NO_INFO;
                        results.add(updated);
                        if (!updated || activeForbidJobs.contains(advances.get(index).jobId())) continue;
                        for (ExecutionCommand command : advances.get(index).commands()) {
                            bindPlannedExecution(execution, command, databaseNow, databaseNow);
                            execution.addBatch();
                            bindOutbox(outbox, command, databaseNow, databaseNow);
                            outbox.addBatch();
                        }
                    }
                    execution.executeBatch();
                    outbox.executeBatch();
                }
                for (int index = 0; index < advances.size(); index++) {
                    if (!results.get(index) || activeForbidJobs.contains(advances.get(index).jobId())) continue;
                    for (ExecutionCommand command : advances.get(index).commands()) {
                        JdbcDiagnosticEvents.outbox(connection, command.executionId(), "OUTBOX", "PENDING",
                                databaseNow, "dispatch enqueued");
                    }
                }
                connection.commit();
                return List.copyOf(results);
            } catch (SQLException | RuntimeException e) {
                connection.rollback();
                throw e;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to atomically advance and enqueue scheduler batch", e);
        }
    }

    private Set<String> activeForbidJobIds(
            Connection connection,
            List<SchedulingAdvance> advances,
            int[] updateCounts
    ) throws SQLException {
        List<String> candidates = new ArrayList<>();
        for (int index = 0; index < advances.size(); index++) {
            SchedulingAdvance advance = advances.get(index);
            boolean updated = updateCounts[index] == 1 || updateCounts[index] == Statement.SUCCESS_NO_INFO;
            if (updated && advance.commands().getFirst().definition().concurrencyPolicy() == ConcurrencyPolicy.FORBID) {
                candidates.add(advance.jobId());
            }
        }
        if (candidates.isEmpty()) return Set.of();
        String placeholders = String.join(",", java.util.Collections.nCopies(candidates.size(), "?"));
        try (PreparedStatement statement = connection.prepareStatement("""
                select distinct job_id from firefly_execution
                where status in ('DISPATCHING','DISPATCHED','RUNNING') and job_id in (%s)
                """.formatted(placeholders))) {
            for (int index = 0; index < candidates.size(); index++) {
                statement.setString(index + 1, candidates.get(index));
            }
            java.util.HashSet<String> active = new java.util.HashSet<>();
            try (ResultSet resultSet = statement.executeQuery()) {
                while (resultSet.next()) active.add(resultSet.getString(1));
            }
            return Set.copyOf(active);
        }
    }

    private void bindAdvanceUpdate(
            PreparedStatement statement,
            SchedulingAdvance advance,
            Instant databaseNow
    ) throws SQLException {
        ExecutionCommand owner = advance.commands().getFirst();
        statement.setTimestamp(1, Timestamp.from(advance.nextFireTime()));
        statement.setString(2, advance.jobId());
        statement.setTimestamp(3, Timestamp.from(advance.expectedCurrentNextFireTime()));
        statement.setTimestamp(4, Timestamp.from(databaseNow));
        statement.setString(5, owner.ownerNodeId());
        statement.setLong(6, owner.fencingToken());
        statement.setTimestamp(7, Timestamp.from(databaseNow));
    }

    private boolean hasActiveExecution(Connection connection, String jobId) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("""
                select 1 from firefly_execution
                where job_id=? and status in ('DISPATCHING','DISPATCHED','RUNNING')
                """)) {
            statement.setString(1, jobId);
            statement.setMaxRows(1);
            try (ResultSet resultSet = statement.executeQuery()) {
                return resultSet.next();
            }
        }
    }

    @Override
    public List<DispatchOutboxRecord> claimDispatches(
            String claimant,
            Instant now,
            int limit,
            Duration claimDuration
    ) {
        return claimDispatches(
                claimant, now, limit, claimDuration, java.util.EnumSet.allOf(DispatchType.class)
        );
    }

    @Override
    public List<DispatchOutboxRecord> claimDispatches(
            String claimant,
            Instant now,
            int limit,
            Duration claimDuration,
            Set<DispatchType> dispatchTypes
    ) {
        if (dispatchTypes.isEmpty()) return List.of();
        record Candidate(String id, String rootId, int runAttempt,
                         Instant fireTime, Instant dispatchTime, String owner, long token,
                         int attempt, DispatchType dispatchType, String snapshot) {}
        String typePlaceholders = String.join(",", java.util.Collections.nCopies(dispatchTypes.size(), "?"));
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try {
                Instant databaseNow = timeSource.now(connection);
                JdbcDialect dialect = JdbcDialect.resolve(connection, JdbcSchemaOptions.auto());
                String lockClause = dialect == JdbcDialect.H2 ? "for update" : "for update skip locked";
                List<Candidate> candidates = new ArrayList<>();
                try (PreparedStatement select = connection.prepareStatement("""
                        select outbox_id, root_execution_id, run_attempt, scheduled_fire_time, dispatch_time,
                               owner_node_id, fencing_token, attempt, dispatch_type, snapshot_payload
                        from firefly_dispatch_outbox
                        where dispatch_type in (%s) and exists (
                            select 1 from firefly_execution execution
                            where execution.execution_id=firefly_dispatch_outbox.execution_id
                              and execution.status in ('DISPATCHING','DISPATCHED','RUNNING')
                              and execution.timeout_at > ?
                        ) and available_at <= ? and (
                            status in ('PENDING','RETRY')
                            or status='SENT' and ack_deadline <= ?
                            or status='CLAIMED' and claim_until <= ?)
                        order by available_at, outbox_id
                        %s
                        """.formatted(typePlaceholders, lockClause))) {
                    int selectIndex = 1;
                    for (DispatchType dispatchType : dispatchTypes) {
                        select.setString(selectIndex++, dispatchType.name());
                    }
                    select.setTimestamp(selectIndex++, Timestamp.from(databaseNow));
                    select.setTimestamp(selectIndex++, Timestamp.from(databaseNow));
                    select.setTimestamp(selectIndex++, Timestamp.from(databaseNow));
                    select.setTimestamp(selectIndex, Timestamp.from(databaseNow));
                    select.setMaxRows(limit);
                    try (ResultSet resultSet = select.executeQuery()) {
                        while (resultSet.next()) candidates.add(new Candidate(
                                resultSet.getString("outbox_id"),
                                resultSet.getString("root_execution_id"), resultSet.getInt("run_attempt"),
                                resultSet.getTimestamp("scheduled_fire_time").toInstant(),
                                resultSet.getTimestamp("dispatch_time").toInstant(),
                                resultSet.getString("owner_node_id"), resultSet.getLong("fencing_token"),
                                resultSet.getInt("attempt"),
                                DispatchType.valueOf(resultSet.getString("dispatch_type")),
                                resultSet.getString("snapshot_payload")
                        ));
                    }
                }
                List<DispatchOutboxRecord> claimed = new ArrayList<>();
                for (Candidate candidate : candidates) {
                    try (PreparedStatement update = connection.prepareStatement("""
                            update firefly_dispatch_outbox
                            set status='CLAIMED', attempt=attempt+1, claim_owner=?, claim_until=?, updated_at=?
                            where outbox_id=? and available_at <= ? and (
                              status in ('PENDING','RETRY')
                              or status='SENT' and ack_deadline <= ?
                              or status='CLAIMED' and claim_until <= ?)
                            """)) {
                        update.setString(1, claimant);
                        update.setTimestamp(2, Timestamp.from(databaseNow.plus(claimDuration)));
                        update.setTimestamp(3, Timestamp.from(databaseNow));
                        update.setString(4, candidate.id());
                        update.setTimestamp(5, Timestamp.from(databaseNow));
                        update.setTimestamp(6, Timestamp.from(databaseNow));
                        update.setTimestamp(7, Timestamp.from(databaseNow));
                        if (update.executeUpdate() == 0) continue;
                    }
                    JobDefinition definition = decodeJobSnapshot(candidate.snapshot());
                    JdbcDiagnosticEvents.outbox(connection, candidate.id(), "OUTBOX", "CLAIMED",
                            databaseNow, "attempt " + (candidate.attempt() + 1));
                    claimed.add(new DispatchOutboxRecord(
                            candidate.id(),
                            new ExecutionCommand(candidate.id(), candidate.rootId(), candidate.runAttempt(),
                                    definition, candidate.fireTime(), candidate.dispatchTime(),
                                candidate.owner(), candidate.token(), decodeTraceCarrier(candidate.snapshot())),
                            candidate.dispatchType(), DispatchOutboxStatus.CLAIMED, candidate.attempt() + 1,
                            databaseNow, claimant, databaseNow.plus(claimDuration), null, ""
                    ));
                }
                connection.commit();
                return List.copyOf(claimed);
            } catch (SQLException | RuntimeException e) {
                connection.rollback();
                throw e;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to claim dispatch outbox", e);
        }
    }

    @Override
    public List<DispatchOutboxRecord> claimFairDispatches(
            String claimant,
            Instant now,
            int limit,
            Duration claimDuration,
            Set<DispatchType> dispatchTypes,
            com.firefly.store.DispatchFairnessPolicy fairness
    ) {
        if (limit < 1 || dispatchTypes.isEmpty()) return List.of();
        record FairCandidate(String id, String rootId, int runAttempt,
                             Instant fireTime, Instant dispatchTime, Instant availableAt,
                             String owner, long token, int attempt, DispatchType dispatchType,
                             String snapshot, String tenantId, int priority) { }
        String typePlaceholders = String.join(",", java.util.Collections.nCopies(dispatchTypes.size(), "?"));
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try {
                Instant databaseNow = timeSource.now(connection);
                long fairnessVirtualTime = lockOrCreateFairnessState(
                        connection, FAIRNESS_GLOBAL_KEY, 0, databaseNow
                );
                int perTenantCandidates = (int) Math.min(10_000L, (long) limit * 8L);
                List<FairCandidate> candidates = new ArrayList<>();
                try (PreparedStatement select = connection.prepareStatement("""
                        select outbox_id, root_execution_id, run_attempt, scheduled_fire_time, dispatch_time,
                               available_at, owner_node_id, fencing_token, attempt, dispatch_type,
                               snapshot_payload, tenant_id, queue_priority
                        from (
                            select outbox.outbox_id, outbox.root_execution_id, outbox.run_attempt,
                                   outbox.scheduled_fire_time, outbox.dispatch_time, outbox.available_at,
                                   outbox.owner_node_id, outbox.fencing_token, outbox.attempt,
                                   outbox.dispatch_type, outbox.snapshot_payload, outbox.tenant_id,
                                   outbox.queue_priority,
                                   row_number() over (
                                       partition by outbox.tenant_id
                                       order by outbox.available_at, outbox.outbox_id
                                   ) as tenant_rank
                            from firefly_dispatch_outbox outbox
                            where outbox.dispatch_type in (%s) and exists (
                                select 1 from firefly_execution execution
                                where execution.execution_id=outbox.execution_id
                                  and execution.status in ('DISPATCHING','DISPATCHED','RUNNING')
                                  and execution.timeout_at > ?
                            ) and outbox.available_at <= ? and (
                                outbox.status in ('PENDING','RETRY')
                                or outbox.status='SENT' and outbox.ack_deadline <= ?
                                or outbox.status='CLAIMED' and outbox.claim_until <= ?)
                        ) ranked
                        where tenant_rank <= ?
                        order by tenant_rank, tenant_id, available_at, outbox_id
                        """.formatted(typePlaceholders))) {
                    int parameter = 1;
                    for (DispatchType dispatchType : dispatchTypes) {
                        select.setString(parameter++, dispatchType.name());
                    }
                    select.setTimestamp(parameter++, Timestamp.from(databaseNow));
                    select.setTimestamp(parameter++, Timestamp.from(databaseNow));
                    select.setTimestamp(parameter++, Timestamp.from(databaseNow));
                    select.setTimestamp(parameter++, Timestamp.from(databaseNow));
                    select.setInt(parameter, perTenantCandidates);
                    try (ResultSet resultSet = select.executeQuery()) {
                        while (resultSet.next()) candidates.add(new FairCandidate(
                                resultSet.getString("outbox_id"), resultSet.getString("root_execution_id"),
                                resultSet.getInt("run_attempt"),
                                resultSet.getTimestamp("scheduled_fire_time").toInstant(),
                                resultSet.getTimestamp("dispatch_time").toInstant(),
                                resultSet.getTimestamp("available_at").toInstant(),
                                resultSet.getString("owner_node_id"), resultSet.getLong("fencing_token"),
                                resultSet.getInt("attempt"),
                                DispatchType.valueOf(resultSet.getString("dispatch_type")),
                                resultSet.getString("snapshot_payload"), resultSet.getString("tenant_id"),
                                resultSet.getInt("queue_priority")
                        ));
                    }
                }

                java.util.Map<String, Long> virtualFinishes = new java.util.HashMap<>();
                candidates.stream().map(FairCandidate::tenantId).distinct().sorted().forEach(tenantId -> {
                    try {
                        virtualFinishes.put(tenantId, lockOrCreateFairnessState(
                                connection, FAIRNESS_TENANT_PREFIX + tenantId,
                                fairnessVirtualTime, databaseNow
                        ));
                    } catch (SQLException failure) {
                        throw new JdbcException("failed to lock tenant fairness state", failure);
                    }
                });
                com.firefly.governance.WeightedFairQueue<FairCandidate> queue =
                        new com.firefly.governance.WeightedFairQueue<>(
                                fairness.agingInterval(), fairness::weightOf,
                                virtualFinishes, fairnessVirtualTime
                        );
                for (FairCandidate candidate : candidates) {
                    queue.offer(new com.firefly.governance.TenantQueueEntry<>(
                            candidate.id(), candidate.tenantId(), candidate.priority(),
                            candidate.availableAt(), candidate
                    ));
                }
                List<DispatchOutboxRecord> claimed = new ArrayList<>();
                while (claimed.size() < limit) {
                    Optional<com.firefly.governance.TenantQueueEntry<FairCandidate>> selected = queue.poll(databaseNow);
                    if (selected.isEmpty()) break;
                    FairCandidate candidate = selected.get().value();
                    try (PreparedStatement update = connection.prepareStatement("""
                            update firefly_dispatch_outbox
                            set status='CLAIMED', attempt=attempt+1, claim_owner=?, claim_until=?, updated_at=?
                            where outbox_id=? and available_at <= ? and (
                              status in ('PENDING','RETRY')
                              or status='SENT' and ack_deadline <= ?
                              or status='CLAIMED' and claim_until <= ?)
                            """)) {
                        update.setString(1, claimant);
                        update.setTimestamp(2, Timestamp.from(databaseNow.plus(claimDuration)));
                        update.setTimestamp(3, Timestamp.from(databaseNow));
                        update.setString(4, candidate.id());
                        update.setTimestamp(5, Timestamp.from(databaseNow));
                        update.setTimestamp(6, Timestamp.from(databaseNow));
                        update.setTimestamp(7, Timestamp.from(databaseNow));
                        if (update.executeUpdate() == 0) continue;
                    }
                    JobDefinition definition = decodeJobSnapshot(candidate.snapshot());
                    JdbcDiagnosticEvents.outbox(connection, candidate.id(), "OUTBOX", "CLAIMED",
                            databaseNow, "attempt " + (candidate.attempt() + 1));
                    claimed.add(new DispatchOutboxRecord(
                            candidate.id(),
                            new ExecutionCommand(candidate.id(), candidate.rootId(), candidate.runAttempt(),
                                    definition, candidate.fireTime(), candidate.dispatchTime(),
                                    candidate.owner(), candidate.token(), decodeTraceCarrier(candidate.snapshot())),
                            candidate.dispatchType(), DispatchOutboxStatus.CLAIMED, candidate.attempt() + 1,
                            candidate.availableAt(), claimant, databaseNow.plus(claimDuration), null, ""
                    ));
                }
                updateFairnessState(connection, FAIRNESS_GLOBAL_KEY, queue.virtualTime(), databaseNow);
                for (var entry : queue.virtualFinishes().entrySet()) {
                    updateFairnessState(connection, FAIRNESS_TENANT_PREFIX + entry.getKey(),
                            entry.getValue(), databaseNow);
                }
                connection.commit();
                return List.copyOf(claimed);
            } catch (SQLException | RuntimeException failure) {
                connection.rollback();
                throw failure;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException failure) {
            throw new JdbcException("failed to claim fair dispatch outbox", failure);
        }
    }

    private static long lockOrCreateFairnessState(
            Connection connection, String key, long initialValue, Instant now
    ) throws SQLException {
        Long current = selectFairnessState(connection, key, true);
        if (current != null) return current;
        try (PreparedStatement statement = connection.prepareStatement("""
                insert into firefly_dispatch_fairness_state
                (state_key, virtual_finish, updated_at) values (?, ?, ?)
                """)) {
            statement.setString(1, key);
            statement.setLong(2, initialValue);
            statement.setTimestamp(3, Timestamp.from(now));
            statement.executeUpdate();
        }
        return initialValue;
    }

    private static Long selectFairnessState(Connection connection, String key, boolean lock)
            throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("""
                select virtual_finish from firefly_dispatch_fairness_state where state_key=?
                """ + (lock ? " for update" : ""))) {
            statement.setString(1, key);
            try (ResultSet resultSet = statement.executeQuery()) {
                return resultSet.next() ? resultSet.getLong(1) : null;
            }
        }
    }

    private static void updateFairnessState(
            Connection connection, String key, long virtualFinish, Instant now
    ) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("""
                update firefly_dispatch_fairness_state
                set virtual_finish=?, updated_at=? where state_key=?
                """)) {
            statement.setLong(1, virtualFinish);
            statement.setTimestamp(2, Timestamp.from(now));
            statement.setString(3, key);
            if (statement.executeUpdate() != 1) {
                throw new IllegalStateException("tenant fairness state is missing: " + key);
            }
        }
    }

    @Override
    public boolean markDispatchSent(String outboxId, Instant ackDeadline) {
        try (Connection connection = dataSource.getConnection()) {
            return markDispatchSent(connection, outboxId, ackDeadline, timeSource.now(connection));
        } catch (SQLException e) {
            throw new JdbcException("failed to mark dispatch outbox sent", e);
        }
    }

    private boolean markDispatchSent(
            Connection connection,
            String outboxId,
            Instant ackDeadline,
            Instant updatedAt
    ) throws SQLException {
        connection.setAutoCommit(false);
        try (PreparedStatement statement = connection.prepareStatement("""
                     update firefly_dispatch_outbox set status='SENT', ack_deadline=?, claim_until=null,
                         last_error='', updated_at=? where outbox_id=? and status='CLAIMED'
                     """)) {
            statement.setTimestamp(1, Timestamp.from(ackDeadline));
            statement.setTimestamp(2, Timestamp.from(updatedAt));
            statement.setString(3, outboxId);
            boolean updated = statement.executeUpdate() > 0;
            if (updated) JdbcDiagnosticEvents.outbox(connection, outboxId, "OUTBOX", "SENT",
                    updatedAt, "dispatch sent; awaiting acknowledgment");
            connection.commit();
            return updated;
        }
    }

    @Override
    public boolean markDispatchSentFor(String outboxId, Duration ackTimeout) {
        try (Connection connection = dataSource.getConnection()) {
            Instant databaseNow = timeSource.now(connection);
            return markDispatchSent(connection, outboxId, databaseNow.plus(ackTimeout), databaseNow);
        } catch (SQLException e) {
            throw new JdbcException("failed to mark dispatch outbox sent", e);
        }
    }

    @Override
    public boolean markClaimedDispatchSentFor(
            String outboxId,
            String claimant,
            int claimAttempt,
            Duration ackTimeout
    ) {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            Instant databaseNow = timeSource.now(connection);
            try (PreparedStatement statement = connection.prepareStatement("""
                    update firefly_dispatch_outbox
                    set status='SENT', ack_deadline=?, claim_until=null,
                        last_error='', updated_at=?
                    where outbox_id=? and status='CLAIMED' and claim_owner=? and attempt=?
                    """)) {
                statement.setTimestamp(1, Timestamp.from(databaseNow.plus(ackTimeout)));
                statement.setTimestamp(2, Timestamp.from(databaseNow));
                statement.setString(3, outboxId);
                statement.setString(4, claimant);
                statement.setInt(5, claimAttempt);
                boolean updated = statement.executeUpdate() > 0;
                if (updated) JdbcDiagnosticEvents.outbox(connection, outboxId, "OUTBOX", "SENT",
                        databaseNow, "dispatch sent; awaiting acknowledgment");
                connection.commit();
                return updated;
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to mark claimed dispatch outbox sent", e);
        }
    }

    @Override
    public boolean acknowledgeDispatch(String executionId, Instant now) {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     update firefly_dispatch_outbox set status='DONE', claim_owner=null, claim_until=null,
                         ack_deadline=null, updated_at=?
                     where execution_id=? and status in ('SENT','CLAIMED')
                     """)) {
            connection.setAutoCommit(false);
            Instant databaseNow = timeSource.now(connection);
            statement.setTimestamp(1, Timestamp.from(databaseNow));
            statement.setString(2, executionId);
            boolean updated = statement.executeUpdate() > 0;
            if (updated) JdbcDiagnosticEvents.outbox(connection, executionId, "OUTBOX", "DONE",
                    databaseNow, "dispatch acknowledged");
            connection.commit();
            return updated;
        } catch (SQLException e) {
            throw new JdbcException("failed to acknowledge dispatch outbox", e);
        }
    }

    @Override
    public boolean retryDispatch(String outboxId, Instant availableAt, String error, int maxAttempts) {
        try (Connection connection = dataSource.getConnection()) {
            return retryDispatch(connection, outboxId, availableAt, timeSource.now(connection), error, maxAttempts);
        } catch (SQLException e) {
            throw new JdbcException("failed to retry dispatch outbox", e);
        }
    }

    private boolean retryDispatch(
            Connection connection,
            String outboxId,
            Instant availableAt,
            Instant updatedAt,
            String error,
            int maxAttempts
    ) throws SQLException {
        connection.setAutoCommit(false);
        try (PreparedStatement statement = connection.prepareStatement("""
                     update firefly_dispatch_outbox
                     set status=case when attempt >= ? then 'DEAD' else 'RETRY' end,
                         available_at=?, claim_owner=null, claim_until=null, ack_deadline=null,
                         last_error=?, updated_at=?
                     where outbox_id=? and status='CLAIMED'
                     """)) {
            statement.setInt(1, maxAttempts); statement.setTimestamp(2, Timestamp.from(availableAt));
            statement.setString(3, error == null ? "" : error);
            statement.setTimestamp(4, Timestamp.from(updatedAt));
            statement.setString(5, outboxId);
            boolean updated = statement.executeUpdate() > 0;
            if (updated) recordOutboxStatus(connection, outboxId, updatedAt, error);
            connection.commit();
            return updated;
        }
    }

    private static void recordOutboxStatus(Connection connection, String outboxId,
                                           Instant occurredAt, String error) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement(
                "select status from firefly_dispatch_outbox where outbox_id=?")) {
            statement.setString(1, outboxId);
            try (ResultSet resultSet = statement.executeQuery()) {
                if (resultSet.next()) {
                    String status = resultSet.getString(1);
                    String detail = error == null ? "" : error;
                    if (detail.length() > 4000) detail = detail.substring(0, 4000);
                    JdbcDiagnosticEvents.outbox(connection, outboxId, "OUTBOX", status,
                            occurredAt, detail);
                }
            }
        }
    }

    @Override
    public boolean retryDispatchAfter(String outboxId, Duration delay, String error, int maxAttempts) {
        try (Connection connection = dataSource.getConnection()) {
            Instant databaseNow = timeSource.now(connection);
            return retryDispatch(connection, outboxId, databaseNow.plus(delay), databaseNow, error, maxAttempts);
        } catch (SQLException e) {
            throw new JdbcException("failed to retry dispatch outbox", e);
        }
    }

    @Override
    public boolean retryClaimedDispatchAfter(
            String outboxId,
            String claimant,
            int claimAttempt,
            Duration delay,
            String error,
            int maxAttempts
    ) {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            Instant databaseNow = timeSource.now(connection);
            try (PreparedStatement statement = connection.prepareStatement("""
                    update firefly_dispatch_outbox
                    set status=case when attempt >= ? then 'DEAD' else 'RETRY' end,
                        available_at=?, claim_owner=null, claim_until=null, ack_deadline=null,
                        last_error=?, updated_at=?
                    where outbox_id=? and status='CLAIMED' and claim_owner=? and attempt=?
                    """)) {
                statement.setInt(1, maxAttempts);
                statement.setTimestamp(2, Timestamp.from(databaseNow.plus(delay)));
                statement.setString(3, error == null ? "" : error);
                statement.setTimestamp(4, Timestamp.from(databaseNow));
                statement.setString(5, outboxId);
                statement.setString(6, claimant);
                statement.setInt(7, claimAttempt);
                boolean updated = statement.executeUpdate() > 0;
                if (updated) recordOutboxStatus(connection, outboxId, databaseNow, error);
                connection.commit();
                return updated;
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to retry claimed dispatch outbox", e);
        }
    }

    @Override
    public boolean deferClaimedDispatch(
            String outboxId,
            String claimant,
            int claimAttempt,
            Duration delay,
            String reason
    ) {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            Instant databaseNow = timeSource.now(connection);
            try (PreparedStatement statement = connection.prepareStatement("""
                    update firefly_dispatch_outbox
                    set status='RETRY', attempt=case when attempt > 0 then attempt - 1 else 0 end,
                        available_at=?, claim_owner=null, claim_until=null, ack_deadline=null,
                        last_error=?, updated_at=?
                    where outbox_id=? and status='CLAIMED' and claim_owner=? and attempt=?
                    """)) {
                statement.setTimestamp(1, Timestamp.from(databaseNow.plus(delay)));
                statement.setString(2, reason == null ? "" : reason);
                statement.setTimestamp(3, Timestamp.from(databaseNow));
                statement.setString(4, outboxId);
                statement.setString(5, claimant);
                statement.setInt(6, claimAttempt);
                boolean updated = statement.executeUpdate() > 0;
                if (updated) JdbcDiagnosticEvents.outbox(connection, outboxId, "OUTBOX", "RETRY",
                        databaseNow, "route unavailable");
                connection.commit();
                return updated;
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to defer claimed dispatch outbox", e);
        }
    }

    @Override
    public boolean completeDispatch(String outboxId, Instant now) {
        return acknowledgeDispatch(outboxId, now);
    }

    @Override
    public boolean completeClaimedDispatch(
            String outboxId, String claimant, int claimAttempt, Instant now
    ) {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     update firefly_dispatch_outbox
                     set status='DONE', claim_owner=null, claim_until=null, ack_deadline=null, updated_at=?
                     where outbox_id=? and status='SENT' and claim_owner=? and attempt=?
                     """)) {
            connection.setAutoCommit(false);
            Instant databaseNow = timeSource.now(connection);
            statement.setTimestamp(1, Timestamp.from(databaseNow));
            statement.setString(2, outboxId);
            statement.setString(3, claimant);
            statement.setInt(4, claimAttempt);
            boolean updated = statement.executeUpdate() > 0;
            if (updated) JdbcDiagnosticEvents.outbox(connection, outboxId, "OUTBOX", "DONE",
                    databaseNow, "dispatch completed");
            connection.commit();
            return updated;
        } catch (SQLException e) {
            throw new JdbcException("failed to complete claimed dispatch outbox", e);
        }
    }

    @Override
    public boolean enqueueManual(ExecutionCommand command) {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try {
                Instant databaseNow = timeSource.now(connection);
                insertPlannedExecution(connection, command, databaseNow);
                insertOutbox(connection, command);
                connection.commit();
                return true;
            } catch (SQLException e) {
                connection.rollback();
                if ("23505".equals(e.getSQLState())) return false;
                throw e;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to enqueue manual execution", e);
        }
    }

    @Override
    public Optional<DispatchOutboxRecord> findDispatch(String executionId) {
        Objects.requireNonNull(executionId, "executionId");
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     select outbox_id, execution_id, root_execution_id, run_attempt, scheduled_fire_time,
                            dispatch_time, owner_node_id, fencing_token, dispatch_type, status, attempt,
                            available_at, claim_owner, claim_until, ack_deadline, snapshot_payload, last_error
                     from firefly_dispatch_outbox where execution_id=?
                     """)) {
            statement.setString(1, executionId);
            try (ResultSet resultSet = statement.executeQuery()) {
                return resultSet.next() ? Optional.of(mapDispatchRecord(resultSet)) : Optional.empty();
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to find dispatch snapshot", e);
        }
    }

    @Override
    public boolean scheduleExecutionRetry(String sourceExecutionId, Instant requestedAt, boolean timeout) {
        record Source(String rootId, int attempt, String status, String snapshot, Instant fireTime,
                      String owner, long token, DispatchType dispatchType) {}
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try {
                Source source;
                try (PreparedStatement statement = connection.prepareStatement("""
                        select execution.root_execution_id, execution.run_attempt, execution.status,
                               outbox.snapshot_payload, outbox.scheduled_fire_time,
                               outbox.owner_node_id, outbox.fencing_token, outbox.dispatch_type
                        from firefly_execution execution
                        join firefly_dispatch_outbox outbox on outbox.execution_id=execution.execution_id
                        where execution.execution_id=? and execution.retry_scheduled=false
                        for update
                        """)) {
                    statement.setString(1, sourceExecutionId);
                    try (ResultSet resultSet = statement.executeQuery()) {
                        if (!resultSet.next()) {
                            connection.rollback();
                            return false;
                        }
                        source = new Source(
                                resultSet.getString(1), resultSet.getInt(2), resultSet.getString(3),
                                resultSet.getString(4), resultSet.getTimestamp(5).toInstant(),
                                resultSet.getString(6), resultSet.getLong(7),
                                DispatchType.valueOf(resultSet.getString(8))
                        );
                    }
                }
                if (!java.util.Set.of("FAILED", "PARTIAL", "TIMEOUT").contains(source.status())) {
                    connection.rollback();
                    return false;
                }
                JobDefinition definition = decodeJobSnapshot(source.snapshot());
                var policy = definition.retryPolicy();
                int nextAttempt = source.attempt() + 1;
                boolean allowed = nextAttempt < policy.maxAttempts()
                        && (timeout ? policy.retryOnTimeout() : policy.retryOnFailure());
                try (PreparedStatement update = connection.prepareStatement("""
                        update firefly_execution set retry_scheduled=true, updated_at=current_timestamp
                        where execution_id=? and retry_scheduled=false
                        """)) {
                    update.setString(1, sourceExecutionId);
                    if (update.executeUpdate() == 0) {
                        connection.rollback();
                        return false;
                    }
                }
                if (!allowed) {
                    connection.commit();
                    return false;
                }
                Instant databaseNow = timeSource.now(connection);
                String executionId = source.rootId() + "@attempt:" + nextAttempt;
                ExecutionCommand retry = new ExecutionCommand(
                        executionId, source.rootId(), nextAttempt, definition, source.fireTime(), databaseNow,
                        source.owner(), source.token(), decodeTraceCarrier(source.snapshot())
                );
                Instant availableAt = databaseNow.plus(policy.delayBeforeAttempt(nextAttempt));
                insertPlannedExecution(connection, retry, availableAt);
                insertOutbox(connection, retry, availableAt);
                connection.commit();
                return true;
            } catch (SQLException | RuntimeException e) {
                connection.rollback();
                throw e;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to schedule execution retry", e);
        }
    }

    private void insertPlannedExecution(
            Connection connection,
            ExecutionCommand command,
            Instant timeoutBase
    ) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("""
                insert into firefly_execution
                (execution_id, root_execution_id, run_attempt, retry_scheduled, job_id,
                 scheduled_fire_time, dispatch_time, dispatch_mode, completion_policy,
                 status, expected_targets, accepted_targets, owner_node_id, fencing_token,
                 timeout_at, created_at, updated_at)
                values (?, ?, ?, false, ?, ?, ?, ?, ?, 'DISPATCHING', ?, 0, ?, ?, ?, ?, ?)
                """)) {
            bindPlannedExecution(statement, command, timeoutBase, timeSource.now(connection));
            statement.executeUpdate();
        }
    }

    private void bindPlannedExecution(
            PreparedStatement statement,
            ExecutionCommand command,
            Instant timeoutBase,
            Instant now
    ) throws SQLException {
        JobDefinition definition = command.definition();
        statement.setString(1, command.executionId()); statement.setString(2, command.rootExecutionId());
        statement.setInt(3, command.runAttempt()); statement.setString(4, definition.id());
        statement.setTimestamp(5, Timestamp.from(command.scheduledFireTime()));
        statement.setTimestamp(6, Timestamp.from(command.dispatchTime()));
        statement.setString(7, definition.dispatchMode().name());
        statement.setString(8, definition.completionPolicy().name());
        statement.setInt(9, definition.dispatchMode() == ExecutorDispatchMode.SHARDING ? definition.shardCount() : 1);
        statement.setString(10, command.ownerNodeId()); statement.setLong(11, command.fencingToken());
        statement.setTimestamp(12, Timestamp.from(timeoutBase.plus(definition.timeout())));
        statement.setTimestamp(13, Timestamp.from(now)); statement.setTimestamp(14, Timestamp.from(now));
    }

    private void insertOutbox(Connection connection, ExecutionCommand command) throws SQLException {
        insertOutbox(connection, command, timeSource.now(connection));
    }

    private void insertOutbox(Connection connection, ExecutionCommand command, Instant availableAt) throws SQLException {
        Instant databaseNow = timeSource.now(connection);
        try (PreparedStatement statement = connection.prepareStatement("""
                insert into firefly_dispatch_outbox
                (outbox_id, execution_id, root_execution_id, run_attempt, job_id,
                 scheduled_fire_time, dispatch_time, status, attempt,
                 available_at, owner_node_id, fencing_token, dispatch_type, snapshot_payload,
                 tenant_id, queue_priority, last_error, created_at, updated_at)
                values (?, ?, ?, ?, ?, ?, ?, 'PENDING', 0, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)
                """)) {
            bindOutbox(statement, command, availableAt, databaseNow);
            statement.executeUpdate();
        }
        JdbcDiagnosticEvents.outbox(connection, command.executionId(), "OUTBOX", "PENDING",
                databaseNow, "dispatch enqueued");
    }

    private void bindOutbox(
            PreparedStatement statement,
            ExecutionCommand command,
            Instant availableAt,
            Instant now
    ) throws SQLException {
        statement.setString(1, command.executionId()); statement.setString(2, command.executionId());
        statement.setString(3, command.rootExecutionId()); statement.setInt(4, command.runAttempt());
        statement.setString(5, command.definition().id());
        statement.setTimestamp(6, Timestamp.from(command.scheduledFireTime()));
        statement.setTimestamp(7, Timestamp.from(command.dispatchTime()));
        statement.setTimestamp(8, Timestamp.from(availableAt)); statement.setString(9, command.ownerNodeId());
        statement.setLong(10, command.fencingToken());
        statement.setString(11, dispatchType(command.definition()).name());
        statement.setString(12, encodeJobSnapshot(command));
        statement.setString(13, command.definition().tenantId());
        statement.setInt(14, command.definition().queuePriority());
        statement.setTimestamp(15, Timestamp.from(now));
        statement.setTimestamp(16, Timestamp.from(now));
    }

    private static DispatchType dispatchType(JobDefinition definition) {
        return definition.remote() ? DispatchType.REMOTE : DispatchType.LOCAL;
    }

    static String dispatchTypeForMigration(JobDefinition definition) {
        return dispatchType(definition).name();
    }

    static String encodeJobSnapshot(JobDefinition definition) {
        return encodeJobSnapshot(definition, TraceCarrier.empty());
    }

    private static String encodeJobSnapshot(ExecutionCommand command) {
        return encodeJobSnapshot(command.definition(), command.traceCarrier());
    }

    private static String encodeJobSnapshot(JobDefinition definition, TraceCarrier traceCarrier) {
        ScheduleStorage schedule = encodeSchedule(definition.schedule());
        java.util.Map<String, String> fields = new java.util.LinkedHashMap<>(java.util.Map.ofEntries(
                java.util.Map.entry("id", definition.id()),
                java.util.Map.entry("groupId", definition.groupId()),
                java.util.Map.entry("name", definition.name()),
                java.util.Map.entry("handlerName", definition.handlerName()),
                java.util.Map.entry("scheduleType", schedule.type()),
                java.util.Map.entry("scheduleValue", schedule.value()),
                java.util.Map.entry("zoneId", definition.zoneId().getId()),
                java.util.Map.entry("misfirePolicy", definition.misfirePolicy().name()),
                java.util.Map.entry("misfireGrace", definition.misfireGrace().toString()),
                java.util.Map.entry("concurrencyPolicy", definition.concurrencyPolicy().name()),
                java.util.Map.entry("maxCatchUpCount", Integer.toString(definition.maxCatchUpCount())),
                java.util.Map.entry("timeout", definition.timeout().toString()),
                java.util.Map.entry("parameters", JdbcEncoding.encodeMap(definition.parameters())),
                java.util.Map.entry("destinationType", definition.destination().type().name()),
                java.util.Map.entry("executorName", definition.destination().executorName()),
                java.util.Map.entry("retryMaxAttempts", Integer.toString(definition.retryPolicy().maxAttempts())),
                java.util.Map.entry("retryInitialDelay", definition.retryPolicy().initialDelay().toString()),
                java.util.Map.entry("retryMultiplier", Double.toString(definition.retryPolicy().multiplier())),
                java.util.Map.entry("retryMaxDelay", definition.retryPolicy().maxDelay().toString()),
                java.util.Map.entry("retryOnFailure", Boolean.toString(definition.retryPolicy().retryOnFailure())),
                java.util.Map.entry("retryOnTimeout", Boolean.toString(definition.retryPolicy().retryOnTimeout())),
                java.util.Map.entry("dispatchMode", definition.dispatchMode().name()),
                java.util.Map.entry("routingStrategy", definition.routingStrategy().name()),
                java.util.Map.entry("completionPolicy", definition.completionPolicy().name()),
                java.util.Map.entry("shardCount", Integer.toString(definition.shardCount())),
                java.util.Map.entry("routingKey", definition.routingKey()),
                java.util.Map.entry("retryScope", definition.retryScope().name()),
                java.util.Map.entry("enabled", Boolean.toString(definition.enabled())),
                java.util.Map.entry("calendarId", definition.calendarId()),
                java.util.Map.entry("dependencies", definition.dependencies().stream().map(d -> d.prerequisiteJobId() + ":" + d.maxWaitAttempts()).reduce((a,b)->a+","+b).orElse(""))
        ));
        traceCarrier.values().forEach((key, value) -> fields.put("trace." + key, value));
        return DispatchSnapshotCodec.encode(fields);
    }

    static String encodeSnapshotForMigration(JobDefinition definition) {
        return encodeJobSnapshot(definition);
    }

    private static TraceCarrier decodeTraceCarrier(String payload) {
        java.util.Map<String, String> snapshot = DispatchSnapshotCodec.decode(payload);
        java.util.Map<String, String> carrier = new java.util.LinkedHashMap<>();
        snapshot.forEach((key, value) -> {
            if (key.startsWith("trace.")) carrier.put(key.substring("trace.".length()), value);
        });
        return new TraceCarrier(carrier);
    }

    static JobDefinition findDefinitionForMigration(Connection connection, String jobId) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement(
                "select * from firefly_job where job_id=?")) {
            statement.setString(1, jobId);
            try (ResultSet resultSet = statement.executeQuery()) {
                if (!resultSet.next()) {
                    throw new JdbcException("cannot migrate outbox without job definition: " + jobId);
                }
                return mapRecord(resultSet).definition();
            }
        }
    }

    static JobDefinition decodeJobSnapshot(String payload) {
        java.util.Map<String, String> snapshot = DispatchSnapshotCodec.decode(payload);
        if (snapshot.isEmpty()) {
            throw new JdbcException("dispatch outbox is missing its immutable job snapshot");
        }
        JobDefinition.Builder builder = JobDefinition.builder()
                .id(snapshot.get("id"))
                .groupId(snapshot.get("groupId"))
                .name(snapshot.get("name"))
                .handlerName(snapshot.get("handlerName"))
                .schedule(decodeSchedule(snapshot.get("scheduleType"), snapshot.get("scheduleValue")))
                .zoneId(ZoneId.of(snapshot.get("zoneId")))
                .misfirePolicy(MisfirePolicy.valueOf(snapshot.get("misfirePolicy")))
                .misfireGrace(Duration.parse(snapshot.get("misfireGrace")))
                .concurrencyPolicy(ConcurrencyPolicy.valueOf(snapshot.get("concurrencyPolicy")))
                .maxCatchUpCount(Integer.parseInt(snapshot.get("maxCatchUpCount")))
                .timeout(Duration.parse(snapshot.get("timeout")))
                .parameters(JdbcEncoding.decodeMap(snapshot.get("parameters")))
                .dispatchMode(ExecutorDispatchMode.valueOf(snapshot.get("dispatchMode")))
                .routingStrategy(ExecutorRoutingStrategy.valueOf(snapshot.get("routingStrategy")))
                .completionPolicy(ExecutorCompletionPolicy.valueOf(snapshot.get("completionPolicy")))
                .shardCount(Integer.parseInt(snapshot.get("shardCount")))
                .routingKey(snapshot.get("routingKey"))
                .retryScope(com.firefly.domain.ExecutorRetryScope.valueOf(
                        snapshot.getOrDefault("retryScope", "FAILED_TARGETS_ONLY")))
                .enabled(strictBoolean(snapshot, "enabled"))
                .calendarId(snapshot.getOrDefault("calendarId", ""))
                .dependencies(decodeDependencies(snapshot.get("dependencies"), snapshot.get("id")));
        String destinationType = snapshot.get("destinationType");
        if (destinationType != null) {
            builder.destination(new com.firefly.domain.JobDestination(
                    com.firefly.domain.JobDestinationType.valueOf(destinationType),
                    snapshot.getOrDefault("executorName", "")
            ));
        }
        String retryMaxAttempts = snapshot.get("retryMaxAttempts");
        if (retryMaxAttempts != null) {
            builder.retryPolicy(new com.firefly.domain.ExecutionRetryPolicy(
                    Integer.parseInt(retryMaxAttempts),
                    Duration.parse(snapshot.get("retryInitialDelay")),
                    Double.parseDouble(snapshot.get("retryMultiplier")),
                    Duration.parse(snapshot.get("retryMaxDelay")),
                    strictBoolean(snapshot, "retryOnFailure"),
                    strictBoolean(snapshot, "retryOnTimeout")
            ));
        }
        return builder.build();
    }

    private static boolean strictBoolean(java.util.Map<String, String> snapshot, String field) {
        String value = snapshot.get(field);
        if ("true".equalsIgnoreCase(value)) return true;
        if ("false".equalsIgnoreCase(value)) return false;
        throw new JdbcException("dispatch snapshot field " + field + " must be true or false");
    }

    @Override
    public List<ScheduledJobRecord> list() {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     select *
                     from firefly_job
                     order by job_id
                     """);
             ResultSet resultSet = statement.executeQuery()) {
            List<ScheduledJobRecord> records = new ArrayList<>();
            while (resultSet.next()) {
                records.add(mapRecord(resultSet));
            }
            return List.copyOf(records);
        } catch (SQLException e) {
            throw new JdbcException("failed to list firefly jobs", e);
        }
    }

    @Override
    public List<ScheduledJobRecord> listForShards(Set<Integer> shardIds, int shardCount) {
        if (shardCount != schedulerShardCount) {
            throw new IllegalArgumentException("unsupported scheduler shard count: " + shardCount);
        }
        if (shardIds.isEmpty()) return List.of();
        String placeholders = String.join(",", java.util.Collections.nCopies(shardIds.size(), "?"));
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     select * from firefly_job
                     where enabled=true and shard_id in (%s)
                     order by next_fire_time, job_id
                     """.formatted(placeholders))) {
            int index = 1;
            for (Integer shardId : shardIds.stream().sorted().toList()) statement.setInt(index++, shardId);
            try (ResultSet resultSet = statement.executeQuery()) {
                List<ScheduledJobRecord> records = new ArrayList<>();
                while (resultSet.next()) records.add(mapRecord(resultSet));
                return List.copyOf(records);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to list jobs for scheduler shards", e);
        }
    }

    @Override
    public long configurationVersion() {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     select metadata_value from firefly_cluster_metadata where metadata_key='jobs.revision'
                     """); ResultSet resultSet = statement.executeQuery()) {
            if (!resultSet.next()) throw new JdbcException("cluster metadata jobs.revision is missing");
            return Long.parseLong(resultSet.getString(1));
        } catch (SQLException e) {
            throw new JdbcException("failed to read job configuration version", e);
        }
    }

    @Override
    public boolean setEnabled(String jobId, boolean enabled) {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try (PreparedStatement statement = connection.prepareStatement(
                    "update firefly_job set enabled=?, version=version+1 where job_id=?")) {
                statement.setBoolean(1, enabled);
                statement.setString(2, jobId);
                boolean updated = statement.executeUpdate() > 0;
                if (updated) bumpConfigurationVersion(connection);
                connection.commit();
                return updated;
            } catch (SQLException | RuntimeException e) {
                connection.rollback();
                throw e;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to change job enabled state", e);
        }
    }

    @Override
    public boolean delete(String jobId) {
        try (Connection connection = dataSource.getConnection()) {
            connection.setAutoCommit(false);
            try (PreparedStatement statement = connection.prepareStatement(
                    "delete from firefly_job where job_id=?")) {
                statement.setString(1, jobId);
                boolean deleted = statement.executeUpdate() > 0;
                if (deleted) bumpConfigurationVersion(connection);
                connection.commit();
                return deleted;
            } catch (SQLException | RuntimeException e) {
                connection.rollback();
                throw e;
            } finally {
                connection.setAutoCommit(true);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to delete job", e);
        }
    }

    private void bumpConfigurationVersion(Connection connection) throws SQLException {
        long current;
        try (PreparedStatement select = connection.prepareStatement("""
                select metadata_value from firefly_cluster_metadata
                where metadata_key='jobs.revision' for update
                """); ResultSet resultSet = select.executeQuery()) {
            if (!resultSet.next()) throw new JdbcException("cluster metadata jobs.revision is missing");
            current = Long.parseLong(resultSet.getString(1));
        }
        try (PreparedStatement update = connection.prepareStatement("""
                update firefly_cluster_metadata set metadata_value=?, updated_at=current_timestamp
                where metadata_key='jobs.revision'
                """)) {
            update.setString(1, Long.toString(current + 1));
            update.executeUpdate();
        }
    }

    @Override
    public java.util.Map<DispatchOutboxStatus, Long> outboxCounts() {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement(
                     "select status, count(*) from firefly_dispatch_outbox group by status");
             ResultSet resultSet = statement.executeQuery()) {
            java.util.EnumMap<DispatchOutboxStatus, Long> counts = new java.util.EnumMap<>(DispatchOutboxStatus.class);
            while (resultSet.next()) counts.put(DispatchOutboxStatus.valueOf(resultSet.getString(1)), resultSet.getLong(2));
            return java.util.Map.copyOf(counts);
        } catch (SQLException e) {
            throw new JdbcException("failed to count dispatch outbox", e);
        }
    }

    @Override
    public List<DispatchOutboxRecord> listDeadDispatches(int limit) {
        if (limit < 1) return List.of();
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     select outbox_id, execution_id, root_execution_id, run_attempt, scheduled_fire_time, dispatch_time,
                            owner_node_id, fencing_token, dispatch_type, status, attempt, available_at,
                            claim_owner, claim_until, ack_deadline, snapshot_payload, last_error
                     from firefly_dispatch_outbox
                     where status='DEAD'
                     order by available_at desc, outbox_id desc
                     """)) {
            statement.setMaxRows(limit);
            try (ResultSet resultSet = statement.executeQuery()) {
                List<DispatchOutboxRecord> records = new ArrayList<>();
                while (resultSet.next()) {
                    records.add(mapDispatchRecord(resultSet));
                }
                return List.copyOf(records);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to list dead dispatch outbox records", e);
        }
    }

    @Override
    public com.firefly.query.CursorPage<DispatchOutboxRecord> queryDeadDispatches(
            com.firefly.store.DispatchOutboxQuery query
    ) {
        StringBuilder sql = new StringBuilder("""
                select outbox_id, execution_id, root_execution_id, run_attempt, scheduled_fire_time, dispatch_time,
                       owner_node_id, fencing_token, dispatch_type, status, attempt, available_at,
                       claim_owner, claim_until, ack_deadline, snapshot_payload, last_error
                from firefly_dispatch_outbox where status='DEAD'
                """);
        List<Object> parameters = new ArrayList<>();
        if (!query.jobId().isBlank()) { sql.append(" and job_id=?"); parameters.add(query.jobId()); }
        if (query.dispatchType() != null) { sql.append(" and dispatch_type=?"); parameters.add(query.dispatchType().name()); }
        if (query.fromInclusive() != null) { sql.append(" and available_at>=?"); parameters.add(query.fromInclusive()); }
        if (query.toExclusive() != null) { sql.append(" and available_at<?"); parameters.add(query.toExclusive()); }
        if (query.after() != null) {
            sql.append(" and (available_at<? or (available_at=? and outbox_id<?))");
            parameters.add(query.after().timestamp());
            parameters.add(query.after().timestamp());
            parameters.add(query.after().id());
        }
        sql.append(" order by available_at desc, outbox_id desc limit ?");
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement(sql.toString())) {
            for (int index = 0; index < parameters.size(); index++) {
                Object value = parameters.get(index);
                if (value instanceof Instant instant) statement.setTimestamp(index + 1, Timestamp.from(instant));
                else statement.setString(index + 1, value.toString());
            }
            statement.setInt(parameters.size() + 1, query.limit() + 1);
            List<DispatchOutboxRecord> values = new ArrayList<>();
            try (ResultSet resultSet = statement.executeQuery()) {
                while (resultSet.next()) values.add(mapDispatchRecord(resultSet));
            }
            return com.firefly.query.CursorPage.of(values, query.limit(), value ->
                    new com.firefly.query.PageCursor(value.availableAt(), value.outboxId()));
        } catch (SQLException failure) {
            throw new JdbcException("failed to query dead dispatch outbox records", failure);
        }
    }

    private static DispatchOutboxRecord mapDispatchRecord(ResultSet resultSet) throws SQLException {
        JobDefinition definition = decodeJobSnapshot(resultSet.getString("snapshot_payload"));
        return new DispatchOutboxRecord(
                resultSet.getString("outbox_id"),
                new ExecutionCommand(
                        resultSet.getString("execution_id"), resultSet.getString("root_execution_id"),
                        resultSet.getInt("run_attempt"), definition,
                        resultSet.getTimestamp("scheduled_fire_time").toInstant(),
                        resultSet.getTimestamp("dispatch_time").toInstant(),
                        resultSet.getString("owner_node_id"), resultSet.getLong("fencing_token"),
                        decodeTraceCarrier(resultSet.getString("snapshot_payload"))
                ),
                DispatchType.valueOf(resultSet.getString("dispatch_type")),
                DispatchOutboxStatus.valueOf(resultSet.getString("status")),
                resultSet.getInt("attempt"), resultSet.getTimestamp("available_at").toInstant(),
                resultSet.getString("claim_owner"), timestampOrNull(resultSet, "claim_until"),
                timestampOrNull(resultSet, "ack_deadline"), resultSet.getString("last_error")
        );
    }

    @Override
    public boolean requeueDeadDispatch(String outboxId, Instant now) {
        Objects.requireNonNull(outboxId, "outboxId");
        Objects.requireNonNull(now, "now");
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     update firefly_dispatch_outbox
                     set status='RETRY', attempt=0, available_at=?, claim_owner=null, claim_until=null,
                         ack_deadline=null, last_error='', updated_at=?
                     where outbox_id=? and status='DEAD'
                     """)) {
            connection.setAutoCommit(false);
            statement.setTimestamp(1, Timestamp.from(now));
            statement.setTimestamp(2, Timestamp.from(now));
            statement.setString(3, outboxId);
            boolean updated = statement.executeUpdate() > 0;
            if (updated) JdbcDiagnosticEvents.outbox(connection, outboxId, "OUTBOX", "RETRY",
                    now, "operator requeued dead dispatch");
            connection.commit();
            return updated;
        } catch (SQLException e) {
            throw new JdbcException("failed to requeue dead dispatch outbox record", e);
        }
    }

    @Override
    public boolean cancelDispatch(String executionId, Instant now, String reason) {
        Objects.requireNonNull(executionId, "executionId");
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     update firefly_dispatch_outbox
                     set status='DEAD', claim_owner=null, claim_until=null, ack_deadline=null,
                         last_error=?, updated_at=?
                     where execution_id=? and status not in ('DONE','DEAD')
                     """)) {
            connection.setAutoCommit(false);
            Instant databaseNow = timeSource.now(connection);
            statement.setString(1, reason == null || reason.isBlank() ? "cancelled" : reason);
            statement.setTimestamp(2, Timestamp.from(databaseNow));
            statement.setString(3, executionId);
            boolean updated = statement.executeUpdate() > 0;
            if (updated) JdbcDiagnosticEvents.outbox(connection, executionId, "OUTBOX", "DEAD",
                    databaseNow, "dispatch cancelled");
            connection.commit();
            return updated;
        } catch (SQLException e) {
            throw new JdbcException("failed to cancel dispatch outbox", e);
        }
    }

    @Override
    public Optional<Instant> oldestActiveDispatchTime() {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     select min(dispatch_time) from firefly_dispatch_outbox
                     where status not in ('DONE','DEAD')
                     """); ResultSet resultSet = statement.executeQuery()) {
            if (!resultSet.next()) return Optional.empty();
            Timestamp value = resultSet.getTimestamp(1);
            return value == null ? Optional.empty() : Optional.of(value.toInstant());
        } catch (SQLException e) {
            throw new JdbcException("failed to read oldest active dispatch", e);
        }
    }

    @Override
    public long countActiveDispatchesOwnedBy(String nodeId) {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     select count(*) from firefly_dispatch_outbox
                     where claim_owner=? and status in ('CLAIMED','SENT')
                     """)) {
            statement.setString(1, nodeId);
            try (ResultSet resultSet = statement.executeQuery()) {
                return resultSet.next() ? resultSet.getLong(1) : 0L;
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to count active dispatches by owner", e);
        }
    }

    @Override
    public java.util.Map<Integer, Long> dueCountsByShard(Instant now, int shardCount) {
        try (Connection connection = dataSource.getConnection();
             PreparedStatement statement = connection.prepareStatement("""
                     select shard_id, count(*) from firefly_job
                     where enabled=true and next_fire_time <= ?
                     group by shard_id order by shard_id
                     """)) {
            statement.setTimestamp(1, Timestamp.from(timeSource.now(connection)));
            try (ResultSet resultSet = statement.executeQuery()) {
                java.util.Map<Integer, Long> counts = new java.util.LinkedHashMap<>();
                while (resultSet.next()) counts.put(resultSet.getInt(1), resultSet.getLong(2));
                return java.util.Map.copyOf(counts);
            }
        } catch (SQLException e) {
            throw new JdbcException("failed to count due jobs by shard", e);
        }
    }

    private static Instant timestampOrNull(ResultSet resultSet, String column) throws SQLException {
        Timestamp timestamp = resultSet.getTimestamp(column);
        return timestamp == null ? null : timestamp.toInstant();
    }

    private DueJobBatch mapDueBatch(PreparedStatement statement, int hardLimit) throws SQLException {
        try (ResultSet resultSet = statement.executeQuery()) {
            List<ScheduledJobRecord> records = new ArrayList<>(hardLimit);
            Instant fireTime = null;
            boolean truncated = false;
            while (resultSet.next()) {
                ScheduledJobRecord record = mapRecord(resultSet);
                if (fireTime == null) {
                    fireTime = record.nextFireTime();
                }
                if (!record.nextFireTime().equals(fireTime)) {
                    break;
                }
                if (records.size() >= hardLimit) {
                    truncated = true;
                    break;
                }
                records.add(record);
            }
            if (records.isEmpty()) {
                return DueJobBatch.empty();
            }
            return new DueJobBatch(fireTime, records, truncated);
        }
    }

    private String dueSql(Set<String> excludedJobIds, Set<Integer> shardIds) {
        StringBuilder sql = new StringBuilder("""
                select *
                from firefly_job
                where enabled = true
                  and next_fire_time <= ?
                """);
        if (!excludedJobIds.isEmpty()) {
            sql.append("  and job_id not in (");
            sql.append("?,".repeat(excludedJobIds.size()));
            sql.setLength(sql.length() - 1);
            sql.append(")\n");
        }
        if (shardIds != null) {
            sql.append("  and shard_id in (");
            sql.append("?,".repeat(shardIds.size()));
            sql.setLength(sql.length() - 1);
            sql.append(")\n");
        }
        sql.append("order by next_fire_time, job_id");
        return sql.toString();
    }

    private int updateJob(Connection connection, JobDefinition definition, Instant nextFireTime,
                          Long expectedVersion) throws SQLException {
        String sql = """
                update firefly_job
                set group_id = ?,
                    job_name = ?,
                    handler_name = ?,
                    schedule_type = ?,
                    schedule_value = ?,
                    zone_id = ?,
                    misfire_policy = ?,
                    misfire_grace = ?,
                    concurrency_policy = ?,
                    max_catch_up_count = ?,
                    timeout_value = ?,
                    parameters = ?,
                    shard_id = ?,
                    dispatch_mode = ?,
                    routing_strategy = ?,
                    completion_policy = ?,
                    shard_count = ?,
                    routing_key = ?,
                    retry_scope = ?,
                    enabled = ?,
                    next_fire_time = ?,
                    version = version + 1
                where job_id = ?
                """ + (expectedVersion == null ? "" : " and version = ?");
        try (PreparedStatement statement = connection.prepareStatement(sql)) {
            bindJob(statement, definition, nextFireTime);
            statement.setString(22, definition.id());
            if (expectedVersion != null) statement.setLong(23, expectedVersion);
            return statement.executeUpdate();
        }
    }

    private void insertJob(Connection connection, JobDefinition definition, Instant nextFireTime) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("""
                insert into firefly_job
                (group_id, job_name, handler_name, schedule_type, schedule_value, zone_id,
                 misfire_policy, misfire_grace, concurrency_policy, max_catch_up_count,
                 timeout_value, parameters, shard_id, dispatch_mode, routing_strategy, completion_policy,
                 shard_count, routing_key, retry_scope, enabled, next_fire_time, version, job_id)
                values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                """)) {
            bindJob(statement, definition, nextFireTime);
            statement.setString(22, definition.id());
            statement.executeUpdate();
        }
    }

    private void bindJob(PreparedStatement statement, JobDefinition definition, Instant nextFireTime) throws SQLException {
        ScheduleStorage schedule = encodeSchedule(definition.schedule());
        statement.setString(1, definition.groupId());
        statement.setString(2, definition.name());
        statement.setString(3, definition.handlerName());
        statement.setString(4, schedule.type());
        statement.setString(5, schedule.value());
        statement.setString(6, definition.zoneId().getId());
        statement.setString(7, definition.misfirePolicy().name());
        statement.setString(8, definition.misfireGrace().toString());
        statement.setString(9, definition.concurrencyPolicy().name());
        statement.setInt(10, definition.maxCatchUpCount());
        statement.setString(11, definition.timeout().toString());
        statement.setString(12, JdbcEncoding.encodeMap(persistedParameters(definition)));
        statement.setInt(13, ShardHasher.shardFor(definition.id(), schedulerShardCount));
        statement.setString(14, definition.dispatchMode().name());
        statement.setString(15, definition.routingStrategy().name());
        statement.setString(16, definition.completionPolicy().name());
        statement.setInt(17, definition.shardCount());
        statement.setString(18, definition.routingKey());
        statement.setString(19, definition.retryScope().name());
        statement.setBoolean(20, definition.enabled());
        statement.setTimestamp(21, Timestamp.from(nextFireTime));
    }

    private static java.util.Map<String, String> persistedParameters(JobDefinition definition) {
        java.util.HashMap<String, String> parameters = new java.util.HashMap<>(definition.parameters());
        if (!definition.calendarId().isBlank()) parameters.put("firefly.calendarId", definition.calendarId());
        if (!definition.dependencies().isEmpty()) {
            parameters.put("firefly.dependencies", definition.dependencies().stream()
                    .map(d -> d.prerequisiteJobId() + ":" + d.maxWaitAttempts())
                    .collect(java.util.stream.Collectors.joining(",")));
        }
        if (!definition.remote()) return java.util.Map.copyOf(parameters);
        parameters.put("executorName", definition.destination().executorName());
        parameters.put("handlerName", definition.businessHandlerName());
        parameters.put("firefly.retry.maxAttempts", Integer.toString(definition.retryPolicy().maxAttempts()));
        parameters.put("firefly.retry.initialDelay", definition.retryPolicy().initialDelay().toString());
        parameters.put("firefly.retry.multiplier", Double.toString(definition.retryPolicy().multiplier()));
        parameters.put("firefly.retry.maxDelay", definition.retryPolicy().maxDelay().toString());
        parameters.put("firefly.retry.onFailure", Boolean.toString(definition.retryPolicy().retryOnFailure()));
        parameters.put("firefly.retry.onTimeout", Boolean.toString(definition.retryPolicy().retryOnTimeout()));
        return java.util.Map.copyOf(parameters);
    }

    private static ScheduledJobRecord mapRecord(ResultSet resultSet) throws SQLException {
        java.util.Map<String, String> persisted = JdbcEncoding.decodeMap(resultSet.getString("parameters"));
        JobDefinition definition = JobDefinition.builder()
                .id(resultSet.getString("job_id"))
                .groupId(resultSet.getString("group_id"))
                .name(resultSet.getString("job_name"))
                .handlerName(resultSet.getString("handler_name"))
                .schedule(decodeSchedule(
                        resultSet.getString("schedule_type"),
                        resultSet.getString("schedule_value")
                ))
                .zoneId(ZoneId.of(resultSet.getString("zone_id")))
                .misfirePolicy(MisfirePolicy.valueOf(resultSet.getString("misfire_policy")))
                .misfireGrace(Duration.parse(resultSet.getString("misfire_grace")))
                .concurrencyPolicy(ConcurrencyPolicy.valueOf(resultSet.getString("concurrency_policy")))
                .maxCatchUpCount(resultSet.getInt("max_catch_up_count"))
                .timeout(Duration.parse(resultSet.getString("timeout_value")))
                .parameters(persisted)
                .calendarId(persisted.getOrDefault("firefly.calendarId", ""))
                .dependencies(decodeDependencies(persisted.get("firefly.dependencies"), resultSet.getString("job_id")))
                .dispatchMode(ExecutorDispatchMode.valueOf(resultSet.getString("dispatch_mode")))
                .routingStrategy(ExecutorRoutingStrategy.valueOf(resultSet.getString("routing_strategy")))
                .completionPolicy(ExecutorCompletionPolicy.valueOf(resultSet.getString("completion_policy")))
                .shardCount(resultSet.getInt("shard_count"))
                .routingKey(resultSet.getString("routing_key"))
                .retryScope(com.firefly.domain.ExecutorRetryScope.valueOf(resultSet.getString("retry_scope")))
                .enabled(resultSet.getBoolean("enabled"))
                .build();
        return new ScheduledJobRecord(definition, resultSet.getTimestamp("next_fire_time").toInstant(),
                resultSet.getLong("version"));
    }

    private static List<JobDependency> decodeDependencies(String value, String jobId) {
        if (value == null || value.isBlank()) return List.of();
        List<JobDependency> result = new ArrayList<>();
        for (String item : value.split(",")) {
            String[] parts = item.split(":", 2);
            if (parts.length != 2 || parts[0].isBlank()) {
                throw new JdbcException("invalid persisted dependency for job " + jobId);
            }
            try {
                result.add(new JobDependency(jobId, parts[0], Integer.parseInt(parts[1])));
            } catch (RuntimeException e) {
                throw new JdbcException("invalid persisted dependency for job " + jobId, e);
            }
        }
        return List.copyOf(result);
    }

    private static ScheduleStorage encodeSchedule(Schedule schedule) {
        if (schedule instanceof CronSchedule cronSchedule) {
            return new ScheduleStorage(SCHEDULE_CRON, cronSchedule.expression());
        }
        if (schedule instanceof FixedRateSchedule fixedRateSchedule) {
            return new ScheduleStorage(SCHEDULE_FIXED_RATE, fixedRateSchedule.interval().toString());
        }
        throw new IllegalArgumentException("unsupported schedule type: " + schedule.getClass().getName());
    }

    private static Schedule decodeSchedule(String type, String value) {
        return switch (type) {
            case SCHEDULE_CRON -> new CronSchedule(value);
            case SCHEDULE_FIXED_RATE -> new FixedRateSchedule(Duration.parse(value));
            default -> throw new IllegalArgumentException("unsupported schedule type: " + type);
        };
    }

    private record ScheduleStorage(String type, String value) {
    }
}
