package com.alibaba.qwen.code.managedagent.contracts.session;

import java.util.Set;
import java.util.regex.Pattern;

/**
 * The Harness 409 codes that heal on their own: a fenced predecessor's
 * writer lease lapses, a busy or briefly unavailable Workspace frees up,
 * a closing Session finishes, a full cold-open admission slot frees up,
 * or a draining pooled Harness ({@code hosted_harness_quiescing}) finishes
 * releasing ownership so the Session moves. A public route crosses them as
 * the retryable 503, never as a conflict a client reads as final.
 *
 * <p>Pool-ownership selection on the server side has its own explicit
 * transient set ({@link #isTransientPoolOwnership(String)}), kept separate
 * from {@code HarnessCoordinator.isPoolWait} so the public retry promise
 * is justified per code rather than coupled to the Turn scheduler's
 * budget-exemption set:
 * <ul>
 *   <li>{@code harness_owner_still_live}: clears when the pool's 5 s
 *       reachability refresh restores the current owner after a transient
 *       lost answer, or when a dead owner's writer lease lapses.</li>
 *   <li>{@code harness_placement_changed}: clears on the next attempt after
 *       a racing takeover wins.</li>
 *   <li>{@code harness_placement_quiescing}: clears once the draining
 *       owner finishes releasing the placement.</li>
 *   <li>{@code harness_placement_released}: clears once an accepting
 *       member acquires or claims the released placement.</li>
 * </ul>
 * Deterministic placement conflicts ({@code harness_placement_not_admitted},
 * {@code harness_placement_epoch_exhausted},
 * {@code harness_session_scope_ambiguous}) stay 409.
 *
 * <p>{@code hosted_session_blocked} is deliberately excluded: a recovery
 * block can lift, but the cleanup-blocked paths may never do so, so a
 * retry cannot be promised. The scanner still re-drives this code after a
 * refused fire; the public route does not promise the same.
 * {@code hosted_session_teardown_blocked} is excluded for the same
 * reason: an uncertain teardown only an operator or the lifecycle
 * authority reconciles is a refusal, not a wait. Every other 409 stays
 * a conflict for the same reason.
 */
public final class HarnessConflictCodes {
    private static final Set<String> TRANSIENT = Set.of(
            "managed_session_writer_conflict", "workspace_busy",
            "workspace_unavailable", "hosted_session_closing",
            "hosted_session_open_busy", "hosted_harness_quiescing");

    private static final Set<String> POOL_OWNERSHIP_TRANSIENT = Set.of(
            "harness_owner_still_live", "harness_placement_changed",
            "harness_placement_quiescing", "harness_placement_released");

    public static boolean isTransient(String code) {
        return code != null && TRANSIENT.contains(code);
    }

    public static boolean isTransientPoolOwnership(String code) {
        return code != null && POOL_OWNERSHIP_TRANSIENT.contains(code);
    }

    // Tolerates whitespace around the colon and still matches a body
    // truncated mid-JSON, where a full parse would fail. Error codes are
    // plain identifiers, so the value never carries an escaped quote.
    private static final Pattern BODY_CODE = Pattern.compile(
            "\"code\"\\s*:\\s*\"([^\"]*)\"");

    /** The first {@code code} field named in a Harness error body, or null. */
    public static String bodyCode(String body) {
        if (body == null) {
            return null;
        }
        var matcher = BODY_CODE.matcher(body);
        return matcher.find() ? matcher.group(1) : null;
    }

    private HarnessConflictCodes() {
    }
}
