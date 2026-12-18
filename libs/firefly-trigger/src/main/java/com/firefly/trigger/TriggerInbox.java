package com.firefly.trigger;

import com.firefly.query.CursorPage;
import com.firefly.query.PageCursor;

import java.time.Instant;
import java.util.List;
import java.util.Optional;

/** Idempotent event boundary. Implementations must enforce uniqueness on idempotencyKey. */
public interface TriggerInbox {
    boolean receive(EventTrigger trigger);
    default boolean receive(String jobId, EventTrigger trigger) { return receive(trigger); }
    Optional<EventTrigger> findByIdempotencyKey(String key);
    boolean markProcessed(String key, Instant processedAt);
    boolean markFailed(String key, Instant processedAt);

    default boolean markFailed(String key, Instant processedAt, String failureReason) {
        return markFailed(key, processedAt);
    }

    /** Atomically reserves a signed-request nonce until its expiry. */
    default boolean reserveNonce(String nonce, Instant expiresAt, Instant now) {
        throw new UnsupportedOperationException("nonce persistence is not implemented");
    }

    default List<FailedEventTrigger> listFailed(int limit) {
        return List.of();
    }

    /** Descending received time and idempotency key; JDBC implementations should push the cursor into SQL. */
    default CursorPage<FailedEventTrigger> queryFailed(PageCursor after, int limit) {
        if (limit < 1 || limit > 500) throw new IllegalArgumentException("limit must be between 1 and 500");
        List<FailedEventTrigger> fetched = listFailed(Integer.MAX_VALUE).stream()
                .filter(item -> after == null
                        || item.event().receivedAt().isBefore(after.timestamp())
                        || (item.event().receivedAt().equals(after.timestamp())
                        && item.event().idempotencyKey().compareTo(after.id()) < 0))
                .limit(limit + 1L).toList();
        return CursorPage.of(fetched, limit, item ->
                new PageCursor(item.event().receivedAt(), item.event().idempotencyKey()));
    }

    /** Atomically moves a failed event back to RECEIVED for one replay worker. */
    default Optional<FailedEventTrigger> claimFailedForReplay(String key, Instant claimedAt) {
        return Optional.empty();
    }

    default boolean acknowledgeFailed(String key, Instant acknowledgedAt) {
        return false;
    }

    default long countFailed() {
        return listFailed(Integer.MAX_VALUE).size();
    }
}
