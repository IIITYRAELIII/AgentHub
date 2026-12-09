package app.agenthub.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

public final class UpdateInstallReceiver extends BroadcastReceiver {
    public static final String ACTION_INSTALL_STATUS = "app.agenthub.mobile.UPDATE_INSTALL_STATUS";

    @Override
    public void onReceive(Context context, Intent intent) {
        try { UpdateInstaller.callback(context, intent); }
        catch (Exception error) { UpdateInstaller.diagnostic("CALLBACK_NOT_PERSISTED"); }
    }
}
