package com.sportonica.app;

import android.Manifest;
import android.content.pm.PackageManager;
import android.webkit.GeolocationPermissions;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.ContextCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebChromeClient;

// Capacitor's own client asks for coarse and fine location together. The app
// only declares coarse, so on Android 11 and older that request always counts
// as refused and "near me" stops working. This one asks for coarse alone.
// Must be created in onCreate: launchers can't be registered once started.
public class ApproxLocationChromeClient extends BridgeWebChromeClient {
    private final Bridge bridge;
    private final ActivityResultLauncher<String> locationLauncher;
    private String pendingOrigin;
    private GeolocationPermissions.Callback pendingCallback;

    public ApproxLocationChromeClient(Bridge bridge) {
        super(bridge);
        this.bridge = bridge;
        locationLauncher = bridge.registerForActivityResult(new ActivityResultContracts.RequestPermission(), this::answer);
    }

    @Override
    public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
        boolean granted =
            ContextCompat.checkSelfPermission(bridge.getContext(), Manifest.permission.ACCESS_COARSE_LOCATION) ==
            PackageManager.PERMISSION_GRANTED;
        if (granted) {
            callback.invoke(origin, true, false);
            return;
        }
        pendingOrigin = origin;
        pendingCallback = callback;
        locationLauncher.launch(Manifest.permission.ACCESS_COARSE_LOCATION);
    }

    @Override
    public void onGeolocationPermissionsHidePrompt() {
        super.onGeolocationPermissionsHidePrompt();
        pendingOrigin = null;
        pendingCallback = null;
    }

    private void answer(boolean granted) {
        if (pendingCallback != null) pendingCallback.invoke(pendingOrigin, granted, false);
        pendingOrigin = null;
        pendingCallback = null;
    }
}
