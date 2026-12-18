package com.rush.checkout

import android.content.Context
import android.net.Uri
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

// Request log on the phone: checkouts received from the PC, the proxy used, what the checkout page loaded or failed on.
// Stored in files/requests.log, trimmed to the last MAX lines. Never holds cookies, tokens, passwords or query strings.
object RequestLog {
    private const val MAX = 500
    private val fmt = SimpleDateFormat("MM-dd HH:mm:ss", Locale.US)
    private val lock = Any()
    @Volatile private var file: File? = null

    fun init(c: Context) { if (file == null) file = File(c.applicationContext.filesDir, "requests.log") }

    fun add(tag: String, msg: String) {
        val f = file ?: return
        val line = "${fmt.format(Date())} [$tag] $msg"
        synchronized(lock) {
            try {
                f.appendText(line + "\n")
                val lines = f.readLines()
                if (lines.size > MAX) f.writeText(lines.takeLast(MAX).joinToString("\n", postfix = "\n"))
            } catch (_: Exception) {}
        }
    }

    // newest first
    fun read(): List<String> = synchronized(lock) {
        try { file?.takeIf { it.exists() }?.readLines()?.takeLast(MAX)?.reversed() ?: emptyList() } catch (_: Exception) { emptyList() }
    }

    fun text(): String = read().joinToString("\n")

    fun clear() = synchronized(lock) { try { file?.delete() } catch (_: Exception) {} }

    // host + path only, so tokens or ids in the query string never reach the log
    fun shortUrl(u: Uri?): String = if (u == null) "" else "${u.host ?: ""}${u.path ?: ""}"
}
