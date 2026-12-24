package com.firefly.store.jdbc;

import java.sql.Connection;
import java.sql.PreparedStatement;
import java.sql.SQLException;
import java.sql.Timestamp;
import java.time.Instant;
import java.util.UUID;

/** Writes diagnostic evidence in the transaction that commits the observed transition. */
final class JdbcDiagnosticEvents {
    private JdbcDiagnosticEvents() { }

    static void append(Connection connection, String executionId, String relatedId,
                       String type, String outcome, Instant occurredAt, String detail) throws SQLException {
        try (PreparedStatement statement = connection.prepareStatement("""
                insert into firefly_execution_diagnostic_event
                (event_id, execution_id, related_id, event_type, outcome, occurred_at, detail)
                values (?, ?, ?, ?, ?, ?, ?)
                """)) {
            statement.setString(1, UUID.randomUUID().toString());
            statement.setString(2, executionId);
            statement.setString(3, relatedId == null ? "" : relatedId);
            statement.setString(4, type);
            statement.setString(5, outcome);
            statement.setTimestamp(6, Timestamp.from(occurredAt));
            statement.setString(7, detail == null ? "" : detail);
            statement.executeUpdate();
        }
    }

    static void outbox(Connection connection, String outboxId, String type, String outcome,
                       Instant occurredAt, String detail) throws SQLException {
        append(connection, outboxId, outboxId, type, outcome, occurredAt, detail);
    }
}
