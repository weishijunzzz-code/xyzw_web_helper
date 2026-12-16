package com.xyzw.gamehelper;

import android.os.Bundle;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(BinaryHttpPlugin.class);
        registerPlugin(AndroidUiPlugin.class);
        registerPlugin(BinFilePickerPlugin.class);
        registerPlugin(GameAssetsPlugin.class);
        registerPlugin(ScriptFilePickerPlugin.class);
        super.onCreate(savedInstanceState);

        if (getBridge() != null) {
            getBridge().setWebViewClient(new IsolatedGameWebViewClient(getBridge(), getAssets()));
        }

        // 启用 WebView 调试 (debug 构建自动启用)
        WebView.setWebContentsDebuggingEnabled(true);
    }
}
