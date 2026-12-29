package com.liziwei626.diancan;

import android.content.pm.Signature;
import android.net.Uri;

import java.io.File;
import java.util.Arrays;
import java.util.Locale;

/** Offline contract tests. No Activity, package installation, or network involved. */
public final class UpdaterMetadataTest {
    private static final String URL = "https://diancan-live.hejieyanghomei520.workers.dev/app/latest.apk";
    private static final String SHA = "0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF0123456789ABCDEF";
    private static final String GOOD = "{\"versionCode\":42,\"versionName\":\"2.1\",\"size\":1024,"
            + "\"sha256\":\"" + SHA + "\",\"url\":\"" + URL + "\",\"notes\":\"新功能\\n改进\"}";
    private static int passed;

    private static void check(boolean ok, String name) {
        if (!ok) throw new AssertionError(name);
        passed++;
    }

    private static void reject(String value, String reason) {
        try {
            AppUpdater.parseRelease(value);
            throw new AssertionError("Accepted invalid metadata: " + reason);
        } catch (AppUpdater.Problem expected) {
            check(!expected.getMessage().isEmpty(), reason);
        }
    }

    private static String repeat(char character, int count) {
        char[] chars = new char[count];
        Arrays.fill(chars, character);
        return new String(chars);
    }

    private static void signerTests() {
        // Synthetic byte arrays test exact signer-set equality; no certificates or keys are read.
        Signature a = new Signature(new byte[]{11});
        Signature b = new Signature(new byte[]{12});
        Signature c = new Signature(new byte[]{13});
        Signature[] pair = {a, b};
        check(AppUpdater.sameSigners(new Signature[]{a}, new Signature[]{new Signature(new byte[]{11})}), "signer bytes");
        check(AppUpdater.sameSigners(pair, new Signature[]{b, a}), "multi-signer order");
        check(!AppUpdater.sameSigners(pair, new Signature[]{a, c}), "different signer");
        check(!AppUpdater.sameSigners(pair, new Signature[]{a}), "missing signer");
        check(!AppUpdater.sameSigners(pair, new Signature[]{a, a}), "duplicate signer");
        check(!AppUpdater.sameSigners(pair, null), "null signer array");
        check(!AppUpdater.sameSigners(new Signature[]{null}, new Signature[]{null}), "null signer entry");
        check(!AppUpdater.sameSigners(new Signature[0], new Signature[0]), "empty signer set");
    }

    private static void uriTests() {
        String prefix = "content://com.liziwei626.diancan.updates/apk/";
        String name = "0123456789abcdef0123456789abcdef.apk";
        String uri = prefix + name;
        check(name.equals(AppUpdateProvider.allowedName(AppUpdateProvider.uriFor(new File(name)))), "one exact URI");
        check(AppUpdateProvider.allowedName(null) == null, "no URI");
        for (String test : new String[]{prefix, prefix + "../" + name, prefix + "%2e%2e/" + name,
                prefix + "/" + name, prefix + "%30" + name.substring(1), prefix + "release.apk",
                uri + "?q=x", uri + "#fragment", uri.replace(".apk", ".part.apk"),
                uri.replace(".updates/", ".updates.example/"), uri.replace("content:", "file:"),
                uri.replace("/apk/", "/assets/"), uri + "/"}) {
            check(AppUpdateProvider.allowedName(Uri.parse(test)) == null, "invalid URI " + test);
        }
    }

    public static void main(String[] args) throws Exception {
        AppUpdater.Release release = AppUpdater.parseRelease(GOOD);
        check(release.code == 42 && release.name.equals("2.1") && release.size == 1024, "fields");
        check(release.hash.equals(SHA.toLowerCase(Locale.ROOT)), "hex normalized");
        check(release.notes.equals("新功能\n改进"), "notes");
        check(release.newerThan(41), "upgrade");
        check(!release.newerThan(42), "same version");
        check(!release.newerThan(43), "downgrade");
        check(!release.newerThan(0x100000000L), "installed long version");
        check(AppUpdater.parseRelease(GOOD.replace(":42,", ":2147483647,")
                .replace(":1024,", ":67108864,")).size == 67108864, "upper bounds");
        check(AppUpdater.parseRelease(GOOD.replace(":42,", ":1,")
                .replace(":1024,", ":1,").replace("新功能\\n改进", "")).notes.isEmpty(), "lower bounds");
        for (String link : new String[]{URL.replace("https:", "http:"), URL + "?id=1", URL + "#fragment",
                URL + "/", URL.replace(".dev/", ".dev:443/"), URL.replace(".dev/", ".dev.example/"),
                URL.replace(".dev/", ".dev@example.com/"), URL.replace("/app/", "/app/../app/"),
                URL.replace("/app/", "/app%2f"), URL.replace("latest", "beta"), "/app/latest.apk", ""}) {
            reject(GOOD.replace(URL, link), "untrusted URL " + link);
        }
        for (String number : new String[]{"0", "-1", "1.5", "2.0", "1e3", "true", "\"7\"", "null",
                "{}", "[]", "2147483648", "12345678901234567890"}) {
            reject(GOOD.replace(":42,", ":" + number + ","), "versionCode " + number);
            reject(GOOD.replace(":1024,", ":" + number + ","), "size " + number);
        }
        reject(GOOD.replace(":1024,", ":67108865,"), "APK too big");
        for (String hash : new String[]{SHA.substring(1), SHA + "a", SHA.replace('A', 'x'), ""}) {
            reject(GOOD.replace(SHA, hash), "bad SHA-256");
        }
        for (String key : new String[]{"versionCode", "versionName", "size", "sha256", "url", "notes"}) {
            reject(GOOD.replaceFirst("\"" + key + "\":[^,}]+,?", "").replace(",}", "}"), "missing " + key);
        }
        reject(GOOD.replace("2.1", " "), "blank version name");
        reject(GOOD.replace("2.1", repeat('a', 65)), "long version name");
        reject(GOOD.replace("2.1", "2.1\\n新版本"), "multiline name");
        reject(GOOD.replace("新功能", "\\u202E"), "direction control");
        reject(GOOD.replace("新功能", repeat('h', 2049)), "long notes");
        reject(GOOD.replace("\"新功能\\n改进\"", "null"), "null notes");
        reject(GOOD.replace("}", ",\"url\":\"" + URL + "\"}"), "duplicate key");
        reject(GOOD.replace("}", ",\"token\":true}"), "unknown key");
        reject(GOOD + repeat(' ', 16384), "oversize document");
        reject(GOOD + "{}", "trailing object");
        reject(GOOD.substring(1), "malformed");
        reject("[]", "array");
        reject("", "empty response");
        reject(null, "null response");
        signerTests();
        uriTests();
        System.out.println("PASS: " + passed + " updater assertions (offline)");
    }
}
