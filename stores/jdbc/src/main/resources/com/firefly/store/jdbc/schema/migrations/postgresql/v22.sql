create table if not exists firefly_execution_diagnostic_event (
    event_order bigserial,
    event_id varchar(36) primary key,
    execution_id varchar(256) not null,
    related_id varchar(256) not null,
    event_type varchar(48) not null,
    outcome varchar(64) not null,
    occurred_at timestamp not null,
    detail varchar(4096) not null
);
create index if not exists idx_firefly_diagnostic_execution_time
    on firefly_execution_diagnostic_event(execution_id, occurred_at, event_order);
create index if not exists idx_firefly_diagnostic_retention
    on firefly_execution_diagnostic_event(occurred_at, event_id);
