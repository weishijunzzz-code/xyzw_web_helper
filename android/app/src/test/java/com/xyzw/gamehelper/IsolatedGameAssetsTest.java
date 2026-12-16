package com.xyzw.gamehelper;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import org.junit.Test;

public class IsolatedGameAssetsTest {
    @Test
    public void virtualOriginPathsStayUnderGameAssets() {
        assertTrue(IsolatedGameWebViewClient.isPackagedAssetPath("android-single.html"));
        assertTrue(IsolatedGameWebViewClient.isPackagedAssetPath("assets/internal/index.js"));
        for (String path : new String[] { "../index.html", "assets/../index.html", "assets//x.js", "/index.html",
            "assets/%2e%2e/index.html", "assets\\index.html", "assets/", "" }) {
            assertFalse(path, IsolatedGameWebViewClient.isPackagedAssetPath(path));
        }
    }

    @Test
    public void nativeProxySelectsOnlyFixedOfficialEndpoints() {
        assertEquals("https://xxz-xyzw.hortorgames.com/login/manifest", GameAssetsPlugin.endpointUrl("manifest", null));
        assertEquals("https://xxz-xyzw.hortorgames.com/login/authuser", GameAssetsPlugin.endpointUrl("authuser", null));
        assertEquals("https://comb-platform.hortorgames.com/comb-custom-switch-server/api/v1/switch/multi/status",
            GameAssetsPlugin.endpointUrl("switch-status", null));
        assertThrows(IllegalArgumentException.class, () -> GameAssetsPlugin.endpointUrl("https://example.org", null));
        assertThrows(IllegalArgumentException.class, () -> GameAssetsPlugin.endpointUrl("manifest/../authuser", null));
    }

    @Test
    public void nativeProxyUsesOnlyKnownRequestMediaTypes() {
        assertEquals("application/json;charset=UTF-8", GameAssetsPlugin.requestContentType("manifest", "application/json; charset=UTF-8"));
        assertEquals("application/octet-stream", GameAssetsPlugin.requestContentType("authuser", null));
        assertThrows(IllegalArgumentException.class, () -> GameAssetsPlugin.requestContentType("switch-status", "application/octet-stream"));
        assertThrows(IllegalArgumentException.class, () -> GameAssetsPlugin.requestContentType("manifest", "application/json\r\nX-Other: value"));
    }
}
