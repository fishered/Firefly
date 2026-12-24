create table if not exists firefly_execution_diagnostic_event (
    event_order bigint auto_increment unique,
    event_id varchar(36) primary key,
    execution_id varchar(256) not null,
    related_id varchar(256) not null,
    event_type varchar(48) not null,
    outcome varchar(64) not null,
    occurred_at timestamp(6) not null,
    detail varchar(4096) not null,
    index idx_firefly_diagnostic_execution_time (execution_id, occurred_at, event_order),
    index idx_firefly_diagnostic_retention (occurred_at, event_id)
);
