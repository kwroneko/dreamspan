package org.dreamspan.alpha;

import java.io.*;
import java.nio.file.*;
import java.security.GeneralSecurityException;
import java.util.Arrays;
import java.util.Comparator;
import java.util.Random;
import java.util.stream.Stream;

/** Standalone JDK tests with a synthetic cold state. No Android device or existing profile. */
public final class BackupTest {
    private static final char[] PASSWORD = "Ferry_3 🐈 flight".toCharArray();

    private static void check(boolean ok) {
        if (!ok) throw new AssertionError();
    }

    private static byte[] save(Path home) throws Exception {
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        Backup.save(home.toFile(), bytes, PASSWORD);
        return bytes.toByteArray();
    }

    private static void reject(Path home, byte[] backup, char[] pass) throws Exception {
        try {
            Backup.restore(home.toFile(), new ByteArrayInputStream(backup), pass);
            throw new AssertionError("Invalid archive was restored");
        } catch (IOException | GeneralSecurityException expected) {
            check(Files.exists(home.resolve("state/current")));
            check(Files.exists(home.resolve("origin")));
            check(!Files.exists(home.resolve("state.restoring")));
            check(!Files.exists(home.resolve("state.previous")));
        }
    }

    private static void run(Path home) throws Exception {
        Path state = Files.createDirectory(home.resolve("state"));
        byte[] db = "SQLite format 3\0synthetic".getBytes("US-ASCII");
        byte[] secret = "sample-private-material".getBytes("US-ASCII");
        byte[] media = new byte[512 * 1024 + 19];
        new Random(127).nextBytes(media);
        Files.write(state.resolve("dreamspan.db"), db);
        Files.write(state.resolve("secret.key"), secret);
        Files.write(state.resolve("dreamspan.db-wal"), new byte[]{42});
        Files.write(state.resolve("dreamspan.db-shm"), new byte[]{7});
        Files.createDirectories(state.resolve("files/empty"));
        Files.createDirectory(state.resolve("media"));
        Files.write(state.resolve("media/海.png"), media);
        Files.createFile(state.resolve("files/zero"));
        long time = Files.getLastModifiedTime(state.resolve("media/海.png")).toMillis();

        byte[] backup = save(home);
        check(!Arrays.equals(backup, save(home)));
        String encrypted = new String(backup, "ISO-8859-1");
        check(!encrypted.contains("sample-private-material") && !encrypted.contains("secret.key"));
        Path link = Files.createSymbolicLink(state.resolve("files/link"), state.resolve("secret.key"));
        try {
            save(home);
            throw new AssertionError("Followed a symlink");
        } catch (IOException ok) {
            Files.delete(link);
        }
        Files.createFile(state.resolve("current"));
        Files.delete(state.resolve("media/海.png"));
        Files.delete(state.resolve("secret.key"));
        Files.createFile(home.resolve("origin"));

        reject(home, backup, "wrong passphrase".toCharArray());
        byte[] edited = backup.clone();
        edited[edited.length / 2] ^= 1;
        reject(home, edited, PASSWORD);
        reject(home, Arrays.copyOf(backup, backup.length - 1), PASSWORD);
        reject(home, Arrays.copyOf(backup, backup.length + 1), PASSWORD);

        // Terminate between the two rename operations, including the origin rotation.
        Path old = home.resolve("state.previous");
        Files.createDirectory(home.resolve("state.restoring"));
        Files.move(state, old);
        Files.move(home.resolve("origin"), home.resolve("origin.previous"));
        Backup.recover(home.toFile());
        check(Files.exists(state.resolve("current")) && Files.exists(home.resolve("origin")));
        check(!Files.exists(home.resolve("state.restoring")));

        Backup.restore(home.toFile(), new ByteArrayInputStream(backup), PASSWORD);
        check(!Files.exists(home.resolve("origin")) && Files.exists(old.resolve("current")));
        // Simulate process death after the commit rename, before cleanup.
        Backup.recover(home.toFile());
        Backup.recover(home.toFile());
        check(!Files.exists(state.resolve("current")) && !Files.exists(old));
        check(!Files.exists(home.resolve("origin")) && !Files.exists(home.resolve("origin.previous")));
        check(Arrays.equals(db, Files.readAllBytes(state.resolve("dreamspan.db"))));
        check(Arrays.equals(secret, Files.readAllBytes(state.resolve("secret.key"))));
        check(Files.readAllBytes(state.resolve("dreamspan.db-wal"))[0] == 42);
        check(Files.readAllBytes(state.resolve("dreamspan.db-shm"))[0] == 7);
        check(Files.size(state.resolve("files/zero")) == 0 && Files.isDirectory(state.resolve("files/empty")));
        check(Arrays.equals(media, Files.readAllBytes(state.resolve("media/海.png"))));
        check(time == Files.getLastModifiedTime(state.resolve("media/海.png")).toMillis());

        Path fresh = Files.createDirectory(home.resolve("new-phone"));
        Backup.restore(fresh.toFile(), new ByteArrayInputStream(backup), PASSWORD);
        check(Arrays.equals(secret, Files.readAllBytes(fresh.resolve("state/secret.key"))));
    }

    // smoke.py calls this only after killing its own synthetic process. Reopening the
    // restored directory through the signed runtime tests committed WAL records too.
    private static void roundTrip(Path home) throws Exception {
        check(home.getFileName().toString().startsWith("dreamspan-alpha-"));
        check(home.equals(home.toRealPath()));
        Path state = home.resolve("state");
        check(Files.isDirectory(state, LinkOption.NOFOLLOW_LINKS));
        check(Files.isRegularFile(state.resolve("fixture.json"), LinkOption.NOFOLLOW_LINKS));
        Path archive = Files.createTempFile(home, "test-", ".dreamspan");
        try (OutputStream out = Files.newOutputStream(archive)) {
            Backup.save(home.toFile(), out, PASSWORD);
        }
        Path extra = Files.createFile(state.resolve("after-backup"));
        try (InputStream in = Files.newInputStream(archive)) {
            Backup.restore(home.toFile(), in, PASSWORD);
        }
        Backup.recover(home.toFile());
        check(Files.notExists(extra) && Files.notExists(home.resolve("origin")));
        check(Files.isRegularFile(state.resolve("fixture.json")));
        Files.delete(archive);
        System.out.println("PASS encrypted cold round trip of synthetic app state");
    }

    public static void main(String[] args) throws Exception {
        if (args.length != 0) {
            check(args.length == 2 && args[0].equals("--round-trip"));
            roundTrip(Paths.get(args[1]).toAbsolutePath().normalize());
            return;
        }
        Path home = Files.createTempDirectory("android-backup-");
        try {
            run(home);
            System.out.println("PASS encrypted backup, rejection, crash recovery, clean install");
        } finally {
            try (Stream<Path> paths = Files.walk(home)) {
                for (Path path : paths.sorted(Comparator.reverseOrder()).toArray(Path[]::new))
                    Files.delete(path);
            }
        }
    }
}
