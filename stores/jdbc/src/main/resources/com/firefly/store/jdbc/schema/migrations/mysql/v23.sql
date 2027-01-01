update firefly_tenant_policy set updated_at=current_timestamp(6)
where tenant_id='default' and cast(updated_at as char) like '0000-%';
update firefly_tenant_usage set trigger_window_started_at=current_timestamp(6)
where tenant_id='default' and cast(trigger_window_started_at as char) like '0000-%';
update firefly_dispatch_fairness_state set updated_at=current_timestamp(6)
where state_key='__global__' and cast(updated_at as char) like '0000-%';
alter table firefly_tenant_reservation modify column expires_at datetime(6) not null;
