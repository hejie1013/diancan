package com.liziwei626.diancan;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;

import java.io.File;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.util.ArrayList;
import java.util.regex.Pattern;

/** Only a verified, immutable APK can be shared by an exact, temporary read grant. */
public final class AppUpdateProvider extends ContentProvider {
    static final String MIME = "application/vnd.android.package-archive";
    private static final String AUTHORITY = "com.liziwei626.diancan.updates";
    private static final String PREFIX = "content://" + AUTHORITY + "/apk/";
    private static final Pattern APK = Pattern.compile("[0-9a-f]{32}\\.apk");
    private static final long EXPIRES = 24 * 60 * 60 * 1000L;

    @Override public void attachInfo(Context context, ProviderInfo info) {
        if (info.exported || !info.grantUriPermissions || !AUTHORITY.equals(info.authority)) {
            throw new SecurityException("Unsafe update provider declaration");
        }
        super.attachInfo(context, info);
    }

    @Override public boolean onCreate() { return true; }

    static File directory(Context context) {
        return new File(context.getCacheDir(), "verified-updates");
    }

    static Uri uriFor(File file) {
        if (!APK.matcher(file.getName()).matches()) throw new IllegalArgumentException("APK name");
        return Uri.parse(PREFIX + file.getName());
    }

    // Never reuse a previous grant's path, including when downloading the same build again.
    static void prune(Context context) {
        File[] files = directory(context).listFiles();
        if (files == null) return;
        for (File file : files) {
            String name = file.getName();
            if ((APK.matcher(name).matches() || name.matches("[0-9a-f]{32}\\.part\\.apk"))
                    && System.currentTimeMillis() - file.lastModified() > EXPIRES) {
                file.delete();
            }
        }
    }

    static String allowedName(Uri uri) {
        if (uri == null) return null;
        String name = uri.getLastPathSegment();
        if (name == null || !APK.matcher(name).matches() || !uri.toString().equals(PREFIX + name)) {
            return null;
        }
        return name;
    }

    private File resolve(Uri uri) {
        String name = allowedName(uri);
        if (name == null) return null;
        File dir = directory(getContext());
        File file = new File(dir, name);
        try {
            File root = new File(getContext().getCacheDir().getCanonicalFile(), dir.getName());
            if (!new File(root, name).equals(file.getCanonicalFile())) return null;
        } catch (IOException e) {
            return null;
        }
        long age = System.currentTimeMillis() - file.lastModified();
        return file.isFile() && age >= 0 && age <= EXPIRES ? file : null;
    }

    @Override public String getType(Uri uri) { return resolve(uri) == null ? null : MIME; }

    @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
        if (!"r".equals(mode)) throw new FileNotFoundException("Read only");
        File file = resolve(uri);
        if (file == null) throw new FileNotFoundException("Invalid or expired update");
        return ParcelFileDescriptor.open(file, ParcelFileDescriptor.MODE_READ_ONLY);
    }

    @Override public Cursor query(Uri uri, String[] projection, String selection,
                                  String[] args, String sortOrder) {
        File file = resolve(uri);
        if (file == null) throw new IllegalArgumentException("Invalid or expired update");
        if (projection == null) projection = new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE};
        ArrayList<String> columns = new ArrayList<>();
        ArrayList<Object> row = new ArrayList<>();
        for (String column : projection) {
            if (OpenableColumns.DISPLAY_NAME.equals(column)) {
                columns.add(column);
                row.add("diancan.apk");
            } else if (OpenableColumns.SIZE.equals(column)) {
                columns.add(column);
                row.add(file.length());
            }
        }
        MatrixCursor cursor = new MatrixCursor(columns.toArray(new String[0]), 1);
        cursor.addRow(row);
        return cursor;
    }

    @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
    @Override public int delete(Uri uri, String where, String[] args) { throw new UnsupportedOperationException(); }
    @Override public int update(Uri uri, ContentValues values, String where, String[] args) {
        throw new UnsupportedOperationException();
    }
}
