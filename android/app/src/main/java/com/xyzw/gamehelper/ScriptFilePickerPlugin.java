package com.xyzw.gamehelper;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.util.Base64;
import androidx.activity.result.ActivityResult;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.IOException;
import java.io.InputStream;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.Locale;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;

@CapacitorPlugin(name = "ScriptFilePicker")
public class ScriptFilePickerPlugin extends Plugin {
    private static final int MAX_FILES = 8;
    private static final int MAX_FILE_BYTES = 8 * 1024 * 1024;
    // Keep each native-to-WebView response small even for multi-megabyte scripts.
    private static final int CHUNK_BYTES = 96 * 1024;
    private final AtomicBoolean picking = new AtomicBoolean();
    private final LinkedHashMap<String, Uri> selectedFiles = new LinkedHashMap<>();
    private String readingId;
    private InputStream input;
    private int bytesRead;

    @PluginMethod
    public void pick(PluginCall call) {
        if (!picking.compareAndSet(false, true)) {
            call.reject("脚本选择器已打开");
            return;
        }
        getBridge().execute(() -> {
            clearSelection();
            getActivity().runOnUiThread(() -> {
                if (openPicker(call, Intent.ACTION_OPEN_DOCUMENT) || openPicker(call, Intent.ACTION_GET_CONTENT)) return;
                picking.set(false);
                call.reject("设备没有可用的文件选择器，请安装或启用系统文件管理器");
            });
        });
    }

    private boolean openPicker(PluginCall call, String action) {
        // Some providers report .user.js as text/plain or application/octet-stream.
        Intent intent = new Intent(action)
            .addCategory(Intent.CATEGORY_OPENABLE)
            .setType("*/*")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        try {
            startActivityForResult(call, intent, "onSelection");
            return true;
        } catch (ActivityNotFoundException | SecurityException unavailable) {
            return false;
        }
    }

    @ActivityCallback
    private void onSelection(PluginCall call, ActivityResult result) {
        if (call == null) {
            picking.set(false);
            return;
        }
        getBridge().execute(() -> {
            try {
                JSObject payload = new JSObject();
                JSArray files = new JSArray();
                payload.put("files", files);
                Intent data = result.getData();
                if (result.getResultCode() == Activity.RESULT_OK && data != null) {
                    LinkedHashSet<Uri> documents = new LinkedHashSet<>();
                    ClipData items = data.getClipData();
                    if (items != null) {
                        if (items.getItemCount() > MAX_FILES) throw new IOException("一次最多选择 8 个脚本");
                        for (int index = 0; index < items.getItemCount(); index++) {
                            documents.add(items.getItemAt(index).getUri());
                        }
                    } else if (data.getData() != null) {
                        documents.add(data.getData());
                    }
                    for (Uri uri : documents) files.put(describe(uri));
                }
                call.resolve(payload);
            } catch (IOException error) {
                clearSelection();
                call.reject(error.getMessage());
            } finally {
                picking.set(false);
            }
        });
    }

    private JSObject describe(Uri uri) {
        JSObject file = new JSObject();
        file.put("name", "所选文件");
        if (uri == null || !ContentResolver.SCHEME_CONTENT.equals(uri.getScheme())) {
            file.put("error", "系统没有提供可读取的文档");
            return file;
        }
        String[] columns = { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE };
        try (Cursor cursor = getContext().getContentResolver().query(uri, columns, null, null, null)) {
            String name = cursor != null && cursor.moveToFirst() ? cursor.getString(0) : null;
            if (name == null || name.length() > 255 || name.contains("/") || name.contains("\\")) {
                file.put("error", "无法读取文件名");
                return file;
            }
            file.put("name", name);
            if (!name.toLowerCase(Locale.ROOT).endsWith(".js")) {
                file.put("error", "仅支持 .js 和 .user.js 文件");
                return file;
            }
            if (!cursor.isNull(1) && cursor.getLong(1) > MAX_FILE_BYTES) {
                file.put("error", "单个脚本不能超过 8 MiB");
                return file;
            }
            String id = UUID.randomUUID().toString();
            selectedFiles.put(id, uri);
            file.put("id", id);
        } catch (RuntimeException error) {
            file.put("error", "无法读取所选文件");
        }
        return file;
    }

    @PluginMethod
    public void readChunk(PluginCall call) {
        getBridge().execute(() -> {
            String id = call.getString("id");
            Uri document = selectedFiles.get(id);
            if (document == null || (input != null && !id.equals(readingId))) {
                call.reject("脚本选择已失效，请重新选择");
                return;
            }
            try {
                if (input == null) {
                    input = getContext().getContentResolver().openInputStream(document);
                    if (input == null) throw new IOException();
                    readingId = id;
                    bytesRead = 0;
                }
                byte[] chunk = new byte[Math.min(CHUNK_BYTES, MAX_FILE_BYTES - bytesRead + 1)];
                int size = 0;
                boolean done = false;
                while (size < chunk.length) {
                    int count = input.read(chunk, size, chunk.length - size);
                    if (count < 0) {
                        done = true;
                        break;
                    }
                    if (count == 0) throw new IOException();
                    size += count;
                }
                bytesRead += size;
                if (bytesRead > MAX_FILE_BYTES) {
                    selectedFiles.remove(id);
                    closeInput();
                    call.reject("单个脚本不能超过 8 MiB");
                    return;
                }
                if (done) {
                    selectedFiles.remove(id);
                    closeInput();
                }
                JSObject result = new JSObject();
                result.put("data", Base64.encodeToString(chunk, 0, size, Base64.NO_WRAP));
                result.put("done", done);
                call.resolve(result);
            } catch (IOException | RuntimeException error) {
                selectedFiles.remove(id);
                closeInput();
                call.reject("读取所选脚本失败，请重新选择");
            }
        });
    }

    @PluginMethod
    public void finish(PluginCall call) {
        getBridge().execute(() -> {
            clearSelection();
            call.resolve();
        });
    }

    @Override
    protected void handleOnDestroy() {
        getBridge().execute(this::clearSelection);
    }

    private void clearSelection() {
        selectedFiles.clear();
        closeInput();
    }

    private void closeInput() {
        if (input != null) {
            try {
                input.close();
            } catch (IOException ignored) {
                // The result of the read has already been decided.
            }
        }
        input = null;
        readingId = null;
        bytesRead = 0;
    }
}
