package app.agenthub.mobile;

import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.RejectedExecutionException;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

public final class UpdateInstallRecoveryTest {
    private static int assertions;
    private static void check(boolean value) {
        assertions++;
        if (!value) throw new AssertionError("check " + assertions);
    }
    private static void refuses(Runnable action) {
        boolean refused = false;
        try { action.run(); } catch (IllegalStateException expected) { refused = true; }
        check(refused);
    }
    private static UpdateInstallState ready() { return UpdateInstallState.ready(20, 100, "a".repeat(64)); }

    public static void main(String[] args) throws Exception {
        switch (args[0]) {
            case "permission":
                for (boolean external : new boolean[]{false, true}) {
                    UpdateInstallState initial = ready();
                    UpdateInstallState committed = initial.begin(initial.id, false).session(44).committing();
                    UpdateInstallState original = external
                        ? committed.callback(initial.id, 44, 3, -115, "INSTALL_FAILED_ABORTED") : initial;
                    UpdateInstallState permission = original.permission(original.id, external);
                    check(permission.permission(original.id, external) == permission);
                    UpdateInstallState reopened = UpdateInstallState.decode(permission.encode());
                    check(reopened.id.equals(original.id) && reopened.external == external);
                    check(reopened.permission(original.id, external).encode().equals(permission.encode()));
                    refuses(() -> reopened.permission("foreign", external));
                    refuses(() -> reopened.permission(original.id, !external));
                    refuses(() -> reopened.begin(original.id, !external));
                    UpdateInstallState admitted = reopened.begin(original.id, external);
                    check(admitted.stage == (external ? UpdateInstallState.Stage.EXTERNAL : UpdateInstallState.Stage.WRITING));
                    refuses(() -> admitted.begin(original.id, external));
                }
                UpdateInstallState original = ready();
                refuses(() -> original.permission(original.id, true));
                break;
            case "queued-teardown": {
                UpdateInstallState initial = ready();
                UpdateInstallState admitted = initial.begin(initial.id, false);
                AtomicReference<UpdateInstallState> receipt = new AtomicReference<>(admitted);
                AtomicInteger dispatches = new AtomicInteger();
                AtomicInteger cancellations = new AtomicInteger();
                CountDownLatch held = new CountDownLatch(1);
                ExecutorService worker = Executors.newSingleThreadExecutor();
                UpdateInstallWork install = new UpdateInstallWork(dispatches::incrementAndGet, () -> {
                    cancellations.incrementAndGet();
                    receipt.updateAndGet(current -> current.cancelledBeforeStart(admitted));
                });
                try {
                    worker.execute(() -> {
                        held.countDown();
                        try { new CountDownLatch(1).await(); }
                        catch (InterruptedException stopped) { Thread.currentThread().interrupt(); }
                    });
                    check(held.await(5, TimeUnit.SECONDS));
                    worker.execute(install);
                    List<Runnable> returned = worker.shutdownNow();
                    check(returned.size() == 1 && UpdateInstallWork.cancelReturned(returned) == 1);
                    check(worker.awaitTermination(5, TimeUnit.SECONDS));
                    UpdateInstallState reopened = UpdateInstallState.decode(receipt.get().encode());
                    check(reopened.id.equals(admitted.id) && reopened.stage == UpdateInstallState.Stage.FAILED);
                    check(reopened.code.equals("CANCELLED_BEFORE_START") && !reopened.busy() && reopened.session == -1);
                    install.run();
                    check(!install.cancelBeforeStart() && dispatches.get() == 0 && cancellations.get() == 1);
                    check(UpdateInstallWork.cancelReturned(List.of((Runnable) () -> {})) == 0);
                } finally {
                    UpdateInstallWork.cancelReturned(worker.shutdownNow());
                    worker.awaitTermination(5, TimeUnit.SECONDS);
                }
                break;
            }
            case "active-teardown": {
                UpdateInstallState initial = ready();
                UpdateInstallState admitted = initial.begin(initial.id, false);
                AtomicReference<UpdateInstallState> receipt = new AtomicReference<>(admitted);
                AtomicInteger cancellations = new AtomicInteger();
                CountDownLatch active = new CountDownLatch(1);
                CountDownLatch finish = new CountDownLatch(1);
                UpdateInstallWork install = new UpdateInstallWork(() -> {
                    receipt.set(receipt.get().session(44).committing());
                    active.countDown();
                    try { finish.await(); }
                    catch (InterruptedException uncertainCommit) { receipt.set(receipt.get().localFailure("IO_EXCEPTION", true)); }
                }, () -> {
                    cancellations.incrementAndGet();
                    receipt.updateAndGet(current -> current.cancelledBeforeStart(admitted));
                });
                ExecutorService worker = Executors.newSingleThreadExecutor();
                try {
                    worker.execute(install);
                    check(active.await(5, TimeUnit.SECONDS));
                    check(UpdateInstallWork.cancelReturned(worker.shutdownNow()) == 0);
                    check(worker.awaitTermination(5, TimeUnit.SECONDS));
                    UpdateInstallState unknown = UpdateInstallState.decode(receipt.get().encode());
                    check(unknown.stage == UpdateInstallState.Stage.UNKNOWN && unknown.busy());
                    check(!install.cancelBeforeStart() && cancellations.get() == 0);
                    check(unknown.cancelledBeforeStart(admitted) == unknown);
                    refuses(() -> unknown.begin(unknown.id, false));
                    refuses(() -> unknown.begin(unknown.id, true));
                    check(unknown.callback(unknown.id, 44, 0, 1, "OK").stage == UpdateInstallState.Stage.SUCCESS);
                } finally {
                    finish.countDown();
                    UpdateInstallWork.cancelReturned(worker.shutdownNow());
                    worker.awaitTermination(5, TimeUnit.SECONDS);
                }
                break;
            }
            case "worker-rejected": {
                UpdateInstallState initial = ready();
                UpdateInstallState admitted = initial.begin(initial.id, false);
                AtomicReference<UpdateInstallState> receipt = new AtomicReference<>(admitted);
                AtomicInteger dispatches = new AtomicInteger();
                UpdateInstallWork install = new UpdateInstallWork(dispatches::incrementAndGet,
                    () -> receipt.updateAndGet(current -> current.cancelledBeforeStart(admitted)));
                ExecutorService worker = Executors.newSingleThreadExecutor();
                worker.shutdownNow();
                try { worker.execute(install); throw new AssertionError("Expected rejection"); }
                catch (RejectedExecutionException expected) { check(install.cancelBeforeStart()); }
                check(receipt.get().id.equals(admitted.id) && receipt.get().stage == UpdateInstallState.Stage.FAILED);
                check(!install.cancelBeforeStart() && dispatches.get() == 0);
                UpdateInstallState foreign = ready();
                check(foreign.cancelledBeforeStart(admitted) == foreign);
                break;
            }
            default: throw new IllegalArgumentException(args[0]);
        }
        System.out.println(args[0] + ": PASS assertions=" + assertions);
    }
}
