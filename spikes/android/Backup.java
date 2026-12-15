package org.dreamspan.alpha;

import java.io.*;
import java.nio.ByteBuffer;
import java.nio.file.*;
import java.nio.file.attribute.FileTime;
import java.security.GeneralSecurityException;
import java.security.SecureRandom;
import java.util.Arrays;
import javax.crypto.Cipher;
import javax.crypto.SecretKeyFactory;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.PBEKeySpec;
import javax.crypto.spec.SecretKeySpec;

import static java.nio.file.LinkOption.NOFOLLOW_LINKS;
import static java.nio.file.StandardCopyOption.ATOMIC_MOVE;

/** Cold snapshots only. Run off the UI thread, before starting Node or any database worker. */
final class Backup {
    private static final byte[] MAGIC = {'D','R','E','A','M','S','P','A','N',1};
    private static final int CHUNK = 128 * 1024;
    private static final String OLD = "state.previous", STAGE = "state.restoring";

    // Committed when the staged directory becomes state. A process kill in between the two
    // renames leaves state absent, in which case the previous directory wins on next launch.
    static synchronized void recover(File home) throws IOException {
        Path root = home.toPath(), old = root.resolve(OLD), state = root.resolve("state");
        Path previousOrigin = root.resolve("origin.previous");
        if (Files.exists(old, NOFOLLOW_LINKS)) {
            if (Files.notExists(state, NOFOLLOW_LINKS)) {
                if (Files.exists(previousOrigin, NOFOLLOW_LINKS))
                    Files.move(previousOrigin, root.resolve("origin"), ATOMIC_MOVE);
                Files.move(old, state, ATOMIC_MOVE);
            }
            else if (Files.isDirectory(state, NOFOLLOW_LINKS)) remove(old);
            else throw new IOException("Cannot locate current library");
        }
        Files.deleteIfExists(previousOrigin);
        remove(root.resolve(STAGE));
    }

    private static void remove(Path path) throws IOException {
        if (Files.isDirectory(path, NOFOLLOW_LINKS)) {
            try (DirectoryStream<Path> entries = Files.newDirectoryStream(path)) {
                for (Path child : entries) remove(child);
            }
        }
        Files.deleteIfExists(path);
    }

    private static void check(boolean valid) throws IOException {
        if (!valid) throw new IOException("Invalid Dreamspan backup");
    }

    private static void validate(Path state) throws IOException {
        Path db = state.resolve("dreamspan.db"), key = state.resolve("secret.key");
        check(Files.isDirectory(state, NOFOLLOW_LINKS) && Files.isRegularFile(db, NOFOLLOW_LINKS)
            && Files.isRegularFile(key, NOFOLLOW_LINKS) && Files.size(key) >= 16);
        try (DataInputStream header = new DataInputStream(Files.newInputStream(db))) {
            byte[] magic = new byte[16];
            header.readFully(magic);
            check(Arrays.equals(magic, "SQLite format 3\0".getBytes("US-ASCII")));
        }
    }

    static synchronized void save(File home, OutputStream output, char[] password) throws IOException, GeneralSecurityException {
        recover(home);
        Path state = home.toPath().resolve("state");
        validate(state);
        DataOutputStream out = new DataOutputStream(new BufferedOutputStream(output));
        byte[] salt = new byte[32];
        new SecureRandom().nextBytes(salt);
        out.write(MAGIC);
        out.write(salt);
        new Backup(password, salt).writeDirectory(state, out, 0);
        out.flush();
    }

    static synchronized void restore(File home, InputStream input, char[] password) throws IOException, GeneralSecurityException {
        recover(home);
        DataInputStream in = new DataInputStream(new BufferedInputStream(input));
        byte[] magic = new byte[MAGIC.length], salt = new byte[32];
        in.readFully(magic);
        check(Arrays.equals(magic, MAGIC));
        in.readFully(salt);
        Path root = home.toPath(), state = root.resolve("state"), staged = root.resolve(STAGE);
        Files.createDirectory(staged);
        try {
            new Backup(password, salt).readDirectory(staged, in, 0);
            check(in.read() == -1);
            validate(staged);
            if (Files.exists(state, NOFOLLOW_LINKS)) Files.move(state, root.resolve(OLD), ATOMIC_MOVE);
            // Unsynced WebView drafts from the replaced library must stay on the old origin.
            Path origin = root.resolve("origin");
            if (Files.exists(origin, NOFOLLOW_LINKS))
                Files.move(origin, root.resolve("origin.previous"), ATOMIC_MOVE);
            Files.move(staged, state, ATOMIC_MOVE);
        } catch (IOException | GeneralSecurityException | RuntimeException e) {
            recover(home);
            throw e;
        }
        // Leave the previous tree intact until recover() on launch or the next operation.
    }

    // Each archive has an independent key. Authenticate every entry header and file chunk
    // in order, including the end markers. Bound memory even on providers that buffer GCM
    // input until the tag verifies. No archive filenames or metadata leave storage in clear.
    private final SecretKeySpec key;
    private final Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
    private long index;
    private final byte[] buffer = new byte[CHUNK + 16];

    private Backup(char[] password, byte[] salt) throws GeneralSecurityException {
        PBEKeySpec spec = new PBEKeySpec(password, salt, 600_000, 256);
        try {
            key = new SecretKeySpec(SecretKeyFactory.getInstance("PBKDF2WithHmacSHA256")
                .generateSecret(spec).getEncoded(), "AES");
        } finally {
            spec.clearPassword();
        }
    }

    private byte[] transform(int mode, byte[] bytes, int length) throws GeneralSecurityException {
        byte[] nonce = ByteBuffer.allocate(12).putLong(4, index++).array();
        cipher.init(mode, key, new GCMParameterSpec(128, nonce));
        cipher.updateAAD(MAGIC);
        return cipher.doFinal(bytes, 0, length);
    }

    private void writeRecord(DataOutputStream out, byte[] bytes, int length) throws IOException, GeneralSecurityException {
        byte[] encrypted = transform(Cipher.ENCRYPT_MODE, bytes, length);
        out.writeInt(encrypted.length);
        out.write(encrypted);
    }

    private byte[] readRecord(DataInputStream in) throws IOException, GeneralSecurityException {
        int length = in.readInt();
        check(length >= 16 && length <= buffer.length);
        in.readFully(buffer, 0, length);
        return transform(Cipher.DECRYPT_MODE, buffer, length);
    }

    // Each non-empty header names one child. A size of -1 starts a directory, otherwise
    // exactly size bytes follow in fixed-size chunks. An empty header ends the directory.
    private void writeDirectory(Path dir, DataOutputStream out, int depth) throws IOException, GeneralSecurityException {
        check(depth <= 128);
        try (DirectoryStream<Path> entries = Files.newDirectoryStream(dir)) {
            for (Path path : entries) {
                boolean folder = Files.isDirectory(path, NOFOLLOW_LINKS);
                check(folder || Files.isRegularFile(path, NOFOLLOW_LINKS));
                long size = folder ? -1 : Files.size(path);
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                DataOutputStream header = new DataOutputStream(bytes);
                header.writeUTF(path.getFileName().toString());
                header.writeLong(size);
                header.writeLong(Files.getLastModifiedTime(path).toMillis());
                writeRecord(out, bytes.toByteArray(), bytes.size());
                if (folder) writeDirectory(path, out, depth + 1);
                else try (DataInputStream file = new DataInputStream(Files.newInputStream(path))) {
                    while (size > 0) {
                        int n = (int)Math.min(size, CHUNK);
                        file.readFully(buffer, 0, n);
                        writeRecord(out, buffer, n);
                        size -= n;
                    }
                    check(file.read() == -1);
                }
            }
        }
        writeRecord(out, buffer, 0);
    }

    private void readDirectory(Path dir, DataInputStream in, int depth) throws IOException, GeneralSecurityException {
        check(depth <= 128);
        while (true) {
            byte[] bytes = readRecord(in);
            if (bytes.length == 0) return;
            DataInputStream header = new DataInputStream(new ByteArrayInputStream(bytes));
            String name = header.readUTF();
            check(!name.isEmpty() && !name.equals(".") && !name.equals("..") && !name.contains("/") && name.indexOf(0) < 0);
            Path child = dir.resolve(name);
            long size = header.readLong(), modified = header.readLong();
            check(size >= -1 && header.read() == -1);
            if (size == -1) readDirectory(Files.createDirectory(child), in, depth + 1);
            else try (OutputStream file = Files.newOutputStream(child, StandardOpenOption.CREATE_NEW)) {
                while (size > 0) {
                    byte[] data = readRecord(in);
                    check(data.length == Math.min(size, CHUNK));
                    file.write(data);
                    size -= data.length;
                }
            }
            Files.setLastModifiedTime(child, FileTime.fromMillis(modified));
        }
    }
}
