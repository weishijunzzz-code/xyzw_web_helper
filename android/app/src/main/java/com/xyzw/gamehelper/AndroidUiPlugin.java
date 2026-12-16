package com.xyzw.gamehelper;

import android.content.res.Configuration;
import android.graphics.Color;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "AndroidUi")
public class AndroidUiPlugin extends Plugin {
    private Integer windowSurface;

    @PluginMethod
    public void setWindowSurface(PluginCall call) {
        String surface = call.getString("color", "");
        final int color;
        try {
            color = Color.parseColor(surface);
        } catch (IllegalArgumentException e) {
            call.reject("Invalid window surface color", e);
            return;
        }

        getActivity().runOnUiThread(() -> {
            windowSurface = color;
            applyWindowSurface();
            call.resolve();
        });
    }

    @Override
    protected void handleOnConfigurationChanged(Configuration newConfig) {
        // SystemBars reapplies the native window theme during the same configuration callback.
        getActivity().getWindow().getDecorView().post(this::applyWindowSurface);
    }

    private void applyWindowSurface() {
        if (windowSurface != null) {
            getActivity().getWindow().getDecorView().setBackgroundColor(windowSurface);
        }
    }
}
