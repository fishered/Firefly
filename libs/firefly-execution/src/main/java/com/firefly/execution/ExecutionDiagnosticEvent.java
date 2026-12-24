package com.firefly.execution;

import java.time.Instant;
import java.util.Objects;

/** A committed admission or dispatch transition associated with one execution. */
public record ExecutionDiagnosticEvent(
        String eventId, String executionId, String relatedId, String type,
        String outcome, Instant occurredAt, String detail
) {
    public ExecutionDiagnosticEvent {
        Objects.requireNonNull(eventId, "eventId");
        Objects.requireNonNull(executionId, "executionId");
        Objects.requireNonNull(type, "type");
        Objects.requireNonNull(outcome, "outcome");
        Objects.requireNonNull(occurredAt, "occurredAt");
        relatedId = relatedId == null ? "" : relatedId;
        detail = detail == null ? "" : detail;
    }
}
