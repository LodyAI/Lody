package ai.lody.android;

import android.os.Bundle;
import android.view.ActionMode;
import android.view.Menu;
import android.view.MenuItem;
import android.webkit.JavascriptInterface;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;
import java.lang.ref.WeakReference;

public class MainActivity extends BridgeActivity {
    private static final int QUOTE_MENU_ITEM_ID = 0x4C4F4459;
    private volatile boolean quoteMenuActive = false;
    private volatile String quoteMenuLabel = "";
    private WeakReference<ActionMode> activeActionMode = new WeakReference<>(null);

    /** Present only in builds that include the iroh bindings; absence keeps Streams RPC. */
    @SuppressWarnings("unchecked")
    private void registerIrohPlugin() {
        try {
            registerPlugin((Class<? extends com.getcapacitor.Plugin>) Class.forName("ai.lody.android.LodyIrohPlugin"));
        } catch (ClassNotFoundException ignored) {
        }
    }

    private final class SelectionMenuBridge {
        @JavascriptInterface
        public void setAction(boolean active, String label) {
            String trimmed = label == null ? "" : label.trim();
            boolean nextActive = active && !trimmed.isEmpty() && trimmed.length() <= 100;
            String nextLabel = nextActive ? trimmed : "";
            if (quoteMenuActive == nextActive && quoteMenuLabel.equals(nextLabel)) {
                return;
            }
            quoteMenuActive = nextActive;
            quoteMenuLabel = nextLabel;
            runOnUiThread(() -> {
                ActionMode mode = activeActionMode.get();
                if (mode != null && syncQuoteActionModeItem(mode)) {
                    mode.invalidate();
                }
            });
        }
    }

    private boolean syncQuoteActionModeItem(ActionMode mode) {
        Menu menu = mode.getMenu();
        if (menu == null) return false;
        MenuItem existing = menu.findItem(QUOTE_MENU_ITEM_ID);
        if (!quoteMenuActive || quoteMenuLabel.isEmpty()) {
            if (existing != null) {
                menu.removeItem(QUOTE_MENU_ITEM_ID);
                return true;
            }
            return false;
        }
        if (existing != null) {
            if (!quoteMenuLabel.contentEquals(existing.getTitle())) {
                existing.setTitle(quoteMenuLabel);
                return true;
            }
            return false;
        }
        MenuItem item = menu.add(Menu.NONE, QUOTE_MENU_ITEM_ID, 0, quoteMenuLabel);
        item.setShowAsAction(MenuItem.SHOW_AS_ACTION_ALWAYS);
        item.setOnMenuItemClickListener(clicked -> {
            WebView webView = getBridge() != null ? getBridge().getWebView() : null;
            if (webView != null) {
                webView.post(() -> webView.evaluateJavascript(
                    "window.dispatchEvent(new CustomEvent('lody:selection-quote'))",
                    null
                ));
            }
            mode.finish();
            return true;
        });
        return true;
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(LodyStartupThemePlugin.class);
        registerPlugin(LodyKekPlugin.class);
        registerIrohPlugin();
        // Before super.onCreate: DayNight is resolved when the activity's theme
        // is applied, and the app's committed theme has to win over the system's.
        LodyStartupTheme theme = LodyStartupTheme.load(this);
        theme.apply(this);
        super.onCreate(savedInstanceState);
        // What shows between the splash and the page's first paint. The bridge is
        // null only when Capacitor fell back to its no-WebView layout.
        WebView webView = getBridge() != null ? getBridge().getWebView() : null;
        if (webView != null) {
            webView.setBackgroundColor(theme.backgroundColor(this));
            webView.addJavascriptInterface(new SelectionMenuBridge(), "LodySelectionMenu");
        }
    }

    @Override
    public void onActionModeStarted(ActionMode mode) {
        super.onActionModeStarted(mode);
        if (mode == null) return;
        activeActionMode = new WeakReference<>(mode);
        syncQuoteActionModeItem(mode);
    }

    @Override
    public void onActionModeFinished(ActionMode mode) {
        if (mode != null && activeActionMode.get() == mode) {
            activeActionMode = new WeakReference<>(null);
        }
        super.onActionModeFinished(mode);
    }
}
