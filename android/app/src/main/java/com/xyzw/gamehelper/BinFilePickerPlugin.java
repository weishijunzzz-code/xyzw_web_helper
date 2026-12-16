package com.xyzw.gamehelper;

import android.Manifest;
import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import androidx.appcompat.app.AlertDialog;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Comparator;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(
    name = "BinFilePicker",
    permissions = @Permission(alias = "legacyDownloads", strings = Manifest.permission.READ_EXTERNAL_STORAGE)
)
public class BinFilePickerPlugin extends Plugin {
    private static final String LEGACY_DOWNLOADS = "legacyDownloads";
    private static final int MAX_FILES = 8;
    private static final int MAX_FILE_BYTES = 2 * 1024 * 1024;
    private static final int MAX_TOTAL_BYTES = 4 * 1024 * 1024;
    private final AtomicBoolean picking = new AtomicBoolean();

    @PluginMethod
    public void pick(PluginCall call) {
        if (!picking.compareAndSet(false, true)) {
            call.reject("文件选择器已打开");
            return;
        }

        getActivity().runOnUiThread(() -> {
            if (openSystemPicker(call, Intent.ACTION_OPEN_DOCUMENT)) return;
            if (openSystemPicker(call, Intent.ACTION_GET_CONTENT)) return;
            if (Build.VERSION.SDK_INT > Build.VERSION_CODES.P) {
                reject(call, "设备没有可用的文件选择器，请安装或启用系统文件管理器");
                return;
            }
            if (getPermissionState(LEGACY_DOWNLOADS) == PermissionState.GRANTED) {
                showLegacyDownloads(call);
            } else {
                explainDownloadsPermission(call);
            }
        });
    }

    private boolean openSystemPicker(PluginCall call, String action) {
        Intent intent = new Intent(action)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, Boolean.TRUE.equals(call.getBoolean("multiple")));
        try {
            startActivityForResult(call, intent, "onFileSelection");
            return true;
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            return false;
        }
    }

    @ActivityCallback
    private void onFileSelection(PluginCall call, ActivityResult result) {
        if (call == null) {
            picking.set(false);
            return;
        }
        Intent data = result.getData();
        if (result.getResultCode() != Activity.RESULT_OK || data == null) {
            resolve(call, new JSArray());
            return;
        }

        LinkedHashSet<Uri> selected = new LinkedHashSet<>();
        ClipData files = data.getClipData();
        if (files != null) {
            if (files.getItemCount() > MAX_FILES) {
                reject(call, "一次最多选择 8 个 BIN 文件");
                return;
            }
            for (int index = 0; index < files.getItemCount(); index++) {
                selected.add(files.getItemAt(index).getUri());
            }
        } else if (data.getData() != null) {
            selected.add(data.getData());
        }
        getBridge().execute(() -> readDocuments(call, selected));
    }

    private void explainDownloadsPermission(PluginCall call) {
        new AlertDialog.Builder(getActivity())
            .setTitle("从下载目录选择 BIN")
            .setMessage("设备没有可用的系统文件选择器。继续后会请求旧版 Android 的存储读取权限，本次只读取下载目录里选中的 BIN 或 DMP 文件。")
            .setPositiveButton("继续", (dialog, button) -> requestPermissionForAlias(LEGACY_DOWNLOADS, call, "onDownloadsPermission"))
            .setNegativeButton("取消", (dialog, button) -> resolve(call, new JSArray()))
            .setOnCancelListener(dialog -> resolve(call, new JSArray()))
            .show();
    }

    @PermissionCallback
    private void onDownloadsPermission(PluginCall call) {
        if (call == null) {
            picking.set(false);
            return;
        }
        if (getPermissionState(LEGACY_DOWNLOADS) == PermissionState.GRANTED) {
            showLegacyDownloads(call);
        } else {
            reject(call, "读取下载目录需要存储权限，请允许后重试");
        }
    }

    private void showLegacyDownloads(PluginCall call) {
        getBridge().execute(() -> {
            try {
                File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS).getCanonicalFile();
                File[] contents = downloads.listFiles();
                ArrayList<File> available = new ArrayList<>();
                if (contents != null) {
                    Arrays.sort(contents, Comparator.comparing(file -> file.getName().toLowerCase(Locale.ROOT)));
                    for (File file : contents) {
                        File canonical = file.getCanonicalFile();
                        if (downloads.equals(canonical.getParentFile()) && file.equals(canonical) &&
                            canonical.isFile() && isBinName(canonical.getName())) {
                            available.add(canonical);
                        }
                    }
                }
                getActivity().runOnUiThread(() -> selectDownloads(call, available));
            } catch (IOException | SecurityException error) {
                reject(call, "无法读取下载目录，请检查存储权限后重试");
            }
        });
    }

    private void selectDownloads(PluginCall call, ArrayList<File> files) {
        if (getActivity().isFinishing()) {
            resolve(call, new JSArray());
            return;
        }
        if (files.isEmpty()) {
            reject(call, "下载目录中没有 BIN 或 DMP 文件，请先把文件放入 Download 目录");
            return;
        }

        String[] names = files.stream().map(File::getName).toArray(String[]::new);
        AlertDialog.Builder dialog = new AlertDialog.Builder(getActivity())
            .setTitle("下载目录 · 选择 BIN")
            .setNegativeButton("取消", (box, button) -> resolve(call, new JSArray()))
            .setOnCancelListener(box -> resolve(call, new JSArray()));
        if (Boolean.TRUE.equals(call.getBoolean("multiple"))) {
            boolean[] checked = new boolean[names.length];
            dialog.setMultiChoiceItems(names, checked, (box, index, selected) -> checked[index] = selected)
                .setPositiveButton("确定", (box, button) -> {
                    ArrayList<File> selected = new ArrayList<>();
                    for (int index = 0; index < names.length; index++) {
                        if (checked[index]) selected.add(files.get(index));
                    }
                    readDownloads(call, selected);
                });
        } else {
            dialog.setItems(names, (box, index) -> {
                ArrayList<File> selected = new ArrayList<>();
                selected.add(files.get(index));
                readDownloads(call, selected);
            });
        }
        dialog.show();
    }

    private void readDocuments(PluginCall call, LinkedHashSet<Uri> selected) {
        JSArray files = new JSArray();
        ContentResolver resolver = getContext().getContentResolver();
        int total = 0;
        try {
            for (Uri uri : selected) {
                if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) {
                    throw new IOException("系统没有提供可安全读取的文件");
                }
                String name = documentName(resolver, uri);
                try (InputStream input = resolver.openInputStream(uri)) {
                    total += appendFile(files, name, input, MAX_TOTAL_BYTES - total);
                }
            }
            resolve(call, files);
        } catch (IOException error) {
            reject(call, error instanceof PickException ? error.getMessage() : "读取所选文件失败，请重新选择");
        } catch (RuntimeException error) {
            reject(call, "读取所选文件失败，请重新选择");
        }
    }

    private void readDownloads(PluginCall call, ArrayList<File> selected) {
        if (selected.size() > MAX_FILES) {
            reject(call, "一次最多选择 8 个 BIN 文件");
            return;
        }
        getBridge().execute(() -> {
            JSArray files = new JSArray();
            int total = 0;
            try {
                File downloads = Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS).getCanonicalFile();
                for (File file : selected) {
                    if (!file.equals(file.getCanonicalFile()) || !downloads.equals(file.getParentFile()) || !file.isFile()) {
                        throw new IOException("File changed after selection");
                    }
                    try (InputStream input = new FileInputStream(file)) {
                        total += appendFile(files, file.getName(), input, MAX_TOTAL_BYTES - total);
                    }
                }
                resolve(call, files);
            } catch (IOException error) {
                reject(call, error instanceof PickException ? error.getMessage() : "无法读取所选文件，请检查文件后重试");
            } catch (SecurityException error) {
                reject(call, "无法读取所选文件，请检查存储权限后重试");
            }
        });
    }

    private String documentName(ContentResolver resolver, Uri uri) {
        try (Cursor cursor = resolver.query(uri, new String[] { OpenableColumns.DISPLAY_NAME }, null, null, null)) {
            return cursor != null && cursor.moveToFirst() ? cursor.getString(0) : null;
        }
    }

    private int appendFile(JSArray files, String name, InputStream input, int totalRemaining) throws IOException {
        if (!isBinName(name)) throw new PickException("仅支持 .bin 和 .dmp 文件");
        if (input == null) throw new PickException("所选文件无法读取");
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        byte[] chunk = new byte[8192];
        int count;
        while ((count = input.read(chunk)) != -1) {
            if (bytes.size() + count > Math.min(MAX_FILE_BYTES, totalRemaining)) {
                throw new PickException("单个文件不能超过 2 MB，本次选择的文件合计不能超过 4 MB");
            }
            bytes.write(chunk, 0, count);
        }
        if (bytes.size() == 0) throw new PickException("所选文件为空");
        JSObject file = new JSObject();
        file.put("name", name);
        file.put("data", Base64.encodeToString(bytes.toByteArray(), Base64.NO_WRAP));
        files.put(file);
        return bytes.size();
    }

    private boolean isBinName(String name) {
        if (name == null || name.contains("/") || name.contains("\\") || name.length() > 255) return false;
        String lower = name.toLowerCase(Locale.ROOT);
        return lower.endsWith(".bin") || lower.endsWith(".dmp");
    }

    private void resolve(PluginCall call, JSArray files) {
        picking.set(false);
        JSObject result = new JSObject();
        result.put("files", files);
        call.resolve(result);
    }

    private void reject(PluginCall call, String message) {
        picking.set(false);
        call.reject(message);
    }

    private static class PickException extends IOException {
        PickException(String message) {
            super(message);
        }
    }
}
