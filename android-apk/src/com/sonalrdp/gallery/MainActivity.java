package com.sonalrdp.gallery;

import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.DownloadManager;
import android.content.ClipData;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.MediaStore;
import android.util.Base64;
import android.webkit.DownloadListener;
import android.webkit.JavascriptInterface;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;

public class MainActivity extends Activity {

    private static final String APP_URL = "https://sonalrdp.github.io/Gallery/";
    static final int FILE_CHOOSER_REQUEST_CODE = 1001;

    WebView webView;
    ValueCallback<Uri[]> filePathCallback;

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        webView = new WebView(this);
        webView.setBackgroundColor(0xFF121210);
        setContentView(webView);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setAllowFileAccess(true);
        settings.setAllowContentAccess(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_COMPATIBILITY_MODE);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);

        webView.addJavascriptInterface(new VaultDownloadBridge(this), "AndroidVault");
        webView.setWebViewClient(new VaultWebViewClient(this));
        webView.setWebChromeClient(new VaultWebChromeClient(this));
        webView.setDownloadListener(new VaultDownloadListener(this, webView));

        webView.loadUrl(APP_URL);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQUEST_CODE) {
            if (filePathCallback == null) {
                super.onActivityResult(requestCode, resultCode, data);
                return;
            }
            Uri[] results = null;
            if (resultCode == Activity.RESULT_OK && data != null) {
                ClipData clipData = data.getClipData();
                if (clipData != null && clipData.getItemCount() > 0) {
                    results = new Uri[clipData.getItemCount()];
                    for (int i = 0; i < clipData.getItemCount(); i++) {
                        results[i] = clipData.getItemAt(i).getUri();
                    }
                } else if (data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
            }
            filePathCallback.onReceiveValue(results);
            filePathCallback = null;
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    @Override
    public void onBackPressed() {
        if (webView != null && webView.canGoBack()) {
            webView.goBack();
        } else {
            super.onBackPressed();
        }
    }
}

class VaultWebViewClient extends WebViewClient {
    private final MainActivity activity;

    VaultWebViewClient(MainActivity activity) {
        this.activity = activity;
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        Uri uri = request.getUrl();
        String host = uri.getHost() != null ? uri.getHost() : "";
        if (host.contains("sonalrdp.github.io")
                || host.contains("drive.google.com")
                || host.contains("script.google.com")
                || host.contains("googleusercontent.com")) {
            return false;
        }
        Intent intent = new Intent(Intent.ACTION_VIEW, uri);
        activity.startActivity(intent);
        return true;
    }
}

class VaultWebChromeClient extends WebChromeClient {
    private final MainActivity activity;

    VaultWebChromeClient(MainActivity activity) {
        this.activity = activity;
    }

    @Override
    public boolean onShowFileChooser(
            WebView view,
            ValueCallback<Uri[]> callback,
            FileChooserParams fileChooserParams
    ) {
        if (activity.filePathCallback != null) {
            activity.filePathCallback.onReceiveValue(null);
        }
        activity.filePathCallback = callback;

        Intent intent = new Intent(Intent.ACTION_GET_CONTENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"image/*", "video/*", "audio/*"});
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);

        try {
            activity.startActivityForResult(
                    Intent.createChooser(intent, "Select media to upload"),
                    MainActivity.FILE_CHOOSER_REQUEST_CODE
            );
        } catch (Exception e) {
            activity.filePathCallback = null;
            Toast.makeText(activity, "Cannot open file picker", Toast.LENGTH_SHORT).show();
            return false;
        }
        return true;
    }
}

class VaultDownloadListener implements DownloadListener {
    private final MainActivity activity;
    private final WebView webView;

    VaultDownloadListener(MainActivity activity, WebView webView) {
        this.activity = activity;
        this.webView = webView;
    }

    @Override
    public void onDownloadStart(
            String url,
            String userAgent,
            String contentDisposition,
            String mimetype,
            long contentLength
    ) {
        String filename = URLUtil.guessFileName(url, contentDisposition, mimetype);
        if (url != null && url.startsWith("blob:")) {
            String safeUrl = url.replace("'", "\\'");
            String safeName = filename.replace("'", "\\'");
            String safeMime = (mimetype != null ? mimetype : "application/octet-stream").replace("'", "\\'");
            String js = "(function(){"
                    + "fetch('" + safeUrl + "')"
                    + ".then(function(r){return r.blob();})"
                    + ".then(function(b){"
                    + "  var rd=new FileReader();"
                    + "  rd.onloadend=function(){"
                    + "    var res=String(rd.result||'');"
                    + "    var idx=res.indexOf(',');"
                    + "    if(idx>=0 && window.AndroidVault){"
                    + "      window.AndroidVault.saveBase64File('" + safeName + "', b.type || '" + safeMime + "', res.slice(idx+1));"
                    + "    }"
                    + "  };"
                    + "  rd.readAsDataURL(b);"
                    + "});"
                    + "})();";
            webView.evaluateJavascript(js, null);
            return;
        }

        try {
            DownloadManager.Request req = new DownloadManager.Request(Uri.parse(url));
            req.setMimeType(mimetype);
            req.addRequestHeader("User-Agent", userAgent);
            req.setTitle(filename);
            req.setDescription("Downloading from Drive Vault");
            req.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            req.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, filename);
            DownloadManager dm = (DownloadManager) activity.getSystemService(Context.DOWNLOAD_SERVICE);
            if (dm != null) {
                dm.enqueue(req);
                Toast.makeText(activity, "Downloading " + filename, Toast.LENGTH_SHORT).show();
            }
        } catch (Exception ex) {
            Intent viewIntent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
            activity.startActivity(viewIntent);
        }
    }
}

class VaultDownloadBridge {
    private final MainActivity activity;
    private final Map<String, VaultPendingDownload> pending = new HashMap<String, VaultPendingDownload>();

    VaultDownloadBridge(MainActivity activity) {
        this.activity = activity;
    }

    @JavascriptInterface
    public void saveBase64File(String fileName, String mimeType, String base64Data) {
        try {
            byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
            activity.runOnUiThread(new VaultSaveBytesRunnable(activity, fileName, mimeType, bytes));
        } catch (Exception e) {
            activity.runOnUiThread(new VaultToastRunnable(activity, "Download failed: " + e.getMessage()));
        }
    }

    @JavascriptInterface
    public synchronized void beginChunkedSave(String transferId, String fileName, String mimeType) {
        try {
            File tmp = File.createTempFile("vault_dl_", ".part", activity.getCacheDir());
            pending.put(transferId, new VaultPendingDownload(tmp, fileName, mimeType));
        } catch (Exception e) {
            activity.runOnUiThread(new VaultToastRunnable(activity, "Failed to start download: " + e.getMessage()));
        }
    }

    @JavascriptInterface
    public synchronized void appendChunk(String transferId, String base64Chunk) {
        VaultPendingDownload item = pending.get(transferId);
        if (item == null) return;
        try {
            byte[] chunk = Base64.decode(base64Chunk, Base64.DEFAULT);
            try (FileOutputStream fos = new FileOutputStream(item.tempFile, true)) {
                fos.write(chunk);
            }
        } catch (Exception e) {
            pending.remove(transferId);
            if (item.tempFile.exists()) item.tempFile.delete();
            activity.runOnUiThread(new VaultToastRunnable(activity, "Download chunk error: " + e.getMessage()));
        }
    }

    @JavascriptInterface
    public synchronized void finishChunkedSave(String transferId) {
        VaultPendingDownload item = pending.remove(transferId);
        if (item == null) return;
        activity.runOnUiThread(new VaultSaveFileRunnable(activity, item.fileName, item.mimeType, item.tempFile));
    }
}

class VaultPendingDownload {
    final File tempFile;
    final String fileName;
    final String mimeType;

    VaultPendingDownload(File tempFile, String fileName, String mimeType) {
        this.tempFile = tempFile;
        this.fileName = fileName;
        this.mimeType = mimeType;
    }
}

class VaultToastRunnable implements Runnable {
    private final MainActivity activity;
    private final String msg;

    VaultToastRunnable(MainActivity activity, String msg) {
        this.activity = activity;
        this.msg = msg;
    }

    @Override
    public void run() {
        Toast.makeText(activity, msg, Toast.LENGTH_LONG).show();
    }
}

class VaultSaveBytesRunnable implements Runnable {
    private final MainActivity activity;
    private final String fileName;
    private final String mimeType;
    private final byte[] bytes;

    VaultSaveBytesRunnable(MainActivity activity, String fileName, String mimeType, byte[] bytes) {
        this.activity = activity;
        this.fileName = fileName;
        this.mimeType = mimeType;
        this.bytes = bytes;
    }

    @Override
    public void run() {
        VaultDownloadSaver.saveBytes(activity, fileName, mimeType, bytes);
    }
}

class VaultSaveFileRunnable implements Runnable {
    private final MainActivity activity;
    private final String fileName;
    private final String mimeType;
    private final File tempFile;

    VaultSaveFileRunnable(MainActivity activity, String fileName, String mimeType, File tempFile) {
        this.activity = activity;
        this.fileName = fileName;
        this.mimeType = mimeType;
        this.tempFile = tempFile;
    }

    @Override
    public void run() {
        try {
            VaultDownloadSaver.saveFromTempFile(activity, fileName, mimeType, tempFile);
        } finally {
            if (tempFile.exists()) {
                tempFile.delete();
            }
        }
    }
}

class VaultDownloadSaver {
    static void saveBytes(MainActivity activity, String fileName, String mimeType, byte[] bytes) {
        try {
            String cleanName = (fileName != null && !fileName.isEmpty())
                    ? fileName
                    : "drive-vault-" + System.currentTimeMillis();
            String cleanMime = (mimeType != null && !mimeType.isEmpty())
                    ? mimeType
                    : "application/octet-stream";

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, cleanName);
                values.put(MediaStore.Downloads.MIME_TYPE, cleanMime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                Uri uri = activity.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri != null) {
                    try (OutputStream out = activity.getContentResolver().openOutputStream(uri)) {
                        if (out != null) {
                            out.write(bytes);
                        }
                    }
                }
            } else {
                File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (!dir.exists()) {
                    dir.mkdirs();
                }
                File outFile = new File(dir, cleanName);
                try (FileOutputStream fos = new FileOutputStream(outFile)) {
                    fos.write(bytes);
                }
            }
            Toast.makeText(activity, "Saved to Downloads: " + cleanName, Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Toast.makeText(activity, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }

    static void saveFromTempFile(MainActivity activity, String fileName, String mimeType, File tempFile) {
        try {
            String cleanName = (fileName != null && !fileName.isEmpty())
                    ? fileName
                    : "drive-vault-" + System.currentTimeMillis();
            String cleanMime = (mimeType != null && !mimeType.isEmpty())
                    ? mimeType
                    : "application/octet-stream";

            byte[] buf = new byte[65536];
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues values = new ContentValues();
                values.put(MediaStore.Downloads.DISPLAY_NAME, cleanName);
                values.put(MediaStore.Downloads.MIME_TYPE, cleanMime);
                values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
                Uri uri = activity.getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                if (uri != null) {
                    try (OutputStream out = activity.getContentResolver().openOutputStream(uri);
                         FileInputStream fis = new FileInputStream(tempFile)) {
                        if (out != null) {
                            int len;
                            while ((len = fis.read(buf)) != -1) {
                                out.write(buf, 0, len);
                            }
                        }
                    }
                }
            } else {
                File dir = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS);
                if (!dir.exists()) {
                    dir.mkdirs();
                }
                File outFile = new File(dir, cleanName);
                try (FileOutputStream fos = new FileOutputStream(outFile);
                     FileInputStream fis = new FileInputStream(tempFile)) {
                    int len;
                    while ((len = fis.read(buf)) != -1) {
                        fos.write(buf, 0, len);
                    }
                }
            }
            Toast.makeText(activity, "Saved to Downloads: " + cleanName, Toast.LENGTH_LONG).show();
        } catch (Exception e) {
            Toast.makeText(activity, "Download failed: " + e.getMessage(), Toast.LENGTH_LONG).show();
        }
    }
}
