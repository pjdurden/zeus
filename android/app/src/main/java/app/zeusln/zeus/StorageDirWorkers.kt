package app.zeusln.zeus

import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/**
 * Tracks the threads that may still be writing an LDK Node storage dir.
 *
 * A dual-store build blocks in an FFI call that cannot be cancelled, so its
 * thread can outlive the buildNode() call that started it. Deleting the dir,
 * or building over it again, has to be coordinated with the thread itself.
 */
internal class StorageDirWorkers {
    private class Entry {
        var active = 0
        var deleteWhenDone = false
        val done = CountDownLatch(1)
    }

    private val lock = Any()
    private val entries = HashMap<String, Entry>()

    fun begin(path: String) {
        synchronized(lock) { entries.getOrPut(path) { Entry() }.active++ }
    }

    /**
     * Call once the worker is done with the dir, including its own cleanup.
     * A requested deletion runs before the dir is reported free, so a new
     * build waiting for the dir cannot lose files to it.
     */
    fun end(path: String) {
        synchronized(lock) {
            val entry = entries[path] ?: return
            if (--entry.active > 0) return
            if (entry.deleteWhenDone) {
                try { File(path).deleteRecursively() } catch (_: Exception) {}
            }
            entries.remove(path)
            entry.done.countDown()
        }
    }

    /** Returns whether the dir was free within timeoutMs. */
    fun await(path: String, timeoutMs: Long): Boolean {
        val entry = synchronized(lock) { entries[path] } ?: return true
        return entry.done.await(timeoutMs, TimeUnit.MILLISECONDS)
    }

    /**
     * Like await(), but when the dir is still in use after timeoutMs, the
     * last worker deletes it when it ends.
     */
    fun awaitOrDeleteWhenDone(path: String, timeoutMs: Long): Boolean {
        if (await(path, timeoutMs)) return true
        synchronized(lock) {
            val entry = entries[path] ?: return true
            entry.deleteWhenDone = true
            return false
        }
    }
}
