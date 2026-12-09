package app.agenthub.mobile;

import java.util.concurrent.atomic.AtomicBoolean;

/** Execution token for this owner's accepted install, not a second durable receipt. */
final class UpdateInstallWork implements Runnable {
    private final AtomicBoolean claimed = new AtomicBoolean();
    private final Runnable action;
    private final Runnable neverStarted;

    UpdateInstallWork(Runnable action, Runnable neverStarted) {
        this.action = action;
        this.neverStarted = neverStarted;
    }

    @Override
    public void run() {
        if (claimed.compareAndSet(false, true)) action.run();
    }

    boolean cancelBeforeStart() {
        if (!claimed.compareAndSet(false, true)) return false;
        neverStarted.run();
        return true;
    }

    static int cancelReturned(Iterable<Runnable> returned) {
        int count = 0;
        // Only the actual unstarted tasks returned by our executor's shutdownNow.
        for (Runnable task : returned) {
            if (task instanceof UpdateInstallWork && ((UpdateInstallWork) task).cancelBeforeStart()) count++;
        }
        return count;
    }
}
