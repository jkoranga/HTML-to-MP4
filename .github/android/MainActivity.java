package com.jkoranga.htmltomp4;

import android.app.*;
import android.content.*;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.*;
import android.widget.Toast;
import java.io.*;
import java.util.Locale;

public final class MainActivity extends Activity {
    private static final String HOST = "html-to-mp4-pi.vercel.app";
    private WebView web;
    private ValueCallback<Uri[]> chooser;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        web = new WebView(this);
        setContentView(web);
        web.setOnApplyWindowInsetsListener((view, insets) -> {
            view.setPadding(insets.getSystemWindowInsetLeft(), insets.getSystemWindowInsetTop(),
                insets.getSystemWindowInsetRight(), insets.getSystemWindowInsetBottom());
            return insets.consumeSystemWindowInsets();
        });
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        web.setWebChromeClient(new WebChromeClient() {
            @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback,
                                                       FileChooserParams params) {
                if (chooser != null) chooser.onReceiveValue(null);
                chooser = callback;
                Intent pick = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                    .setType("*/*").putExtra(Intent.EXTRA_ALLOW_MULTIPLE,
                        params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE);
                try { startActivityForResult(pick, 7); }
                catch (ActivityNotFoundException e) { chooser.onReceiveValue(null); chooser = null; }
                return true;
            }
        });
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest req) {
                Uri u = req.getUrl();
                if (!req.isForMainFrame() || local(u)) return false;
                external(u);
                return true;
            }
            @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest req) {
                Uri uri = req.getUrl();
                if (false || !local(uri) || !"GET".equals(req.getMethod())) return null;
                String path = uri.getPath();
                if (path == null || path.contains("..") || path.startsWith("/api/")) return null;
                path = path.equals("/") ? "index.html" : path.substring(1);
                if (path.endsWith("/")) path = path.substring(0, path.length()-1);
                if (!path.contains(".")) path += ".html";
                try { return asset(path); }
                catch (IOException ignored) {
                    if (req.isForMainFrame() && false) {
                        try { return asset("index.html"); } catch (IOException missing) { return null; }
                    }
                    return null;
                }
            }
        });
        web.setDownloadListener((url,ua,disposition,mime,size) -> external(Uri.parse(url)));
        if (state == null || web.restoreState(state) == null) web.loadUrl("https://" + HOST + "/");
    }
    private boolean local(Uri u) {
        return "https".equals(u.getScheme()) && HOST.equals(u.getHost()) &&
            (u.getPort() == -1 || u.getPort() == 443);
    }
    private WebResourceResponse asset(String path) throws IOException {
        String ext = path.substring(path.lastIndexOf('.')+1).toLowerCase(Locale.ROOT);
        String mime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        switch (ext) {
            case "mjs": case "js": mime = "text/javascript"; break;
            case "css": mime = "text/css"; break;
            case "html": mime = "text/html"; break;
            case "json": mime = "application/json"; break;
            case "wasm": mime = "application/wasm"; break;
        }
        return new WebResourceResponse(mime == null ? "application/octet-stream" : mime,
            null, getAssets().open("www/" + path));
    }
    private void external(Uri uri) {
        if ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme())) {
            try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); return; }
            catch (ActivityNotFoundException ignored) {}
        }
        Toast.makeText(this,"Open the site in a browser for this action",Toast.LENGTH_LONG).show();
    }
    @Override protected void onActivityResult(int code,int result,Intent data) {
        super.onActivityResult(code,result,data);
        if (code != 7 || chooser == null) return;
        Uri[] files = null;
        if (result == RESULT_OK && data != null) {
            ClipData clip = data.getClipData();
            if (clip != null) {
                files = new Uri[clip.getItemCount()];
                for (int i=0; i<files.length; i++) files[i]=clip.getItemAt(i).getUri();
            } else if (data.getData()!=null) files = new Uri[]{data.getData()};
        }
        chooser.onReceiveValue(files);
        chooser = null;
    }
    @Override protected void onSaveInstanceState(Bundle state) {
        web.saveState(state);
        super.onSaveInstanceState(state);
    }
    @Override public void onBackPressed() {
        if (web.canGoBack()) web.goBack(); else super.onBackPressed();
    }
}
