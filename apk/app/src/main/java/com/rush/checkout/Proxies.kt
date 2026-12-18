package com.rush.checkout

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.net.Authenticator
import java.net.HttpURLConnection
import java.net.InetSocketAddress
import java.net.PasswordAuthentication
import java.net.Proxy
import java.net.URL

/**
 * The proxy list Rush Desk keeps in the cloud (the document next to the accounts, named by the same sync key).
 * "Import" copies it onto this phone; every request to TodayTix then goes through a random one of them.
 * Formats: host:port, host:port:user:pass, http://user:pass@host:port, socks5://host:port.
 */
object Proxies {
    private const val PROJECT = "rush-desk-accounts-raid"
    private const val API_KEY = "AIzaSyCZ-enS6-isNs6A21F9ThyY5jQxe2DDi6k"   // identifies the project only
    private const val SYNC_KEY = "5ca41db4d5abe6d25004a242b36c4da3ae1c6492f087ec46"

    private var prefs: android.content.SharedPreferences? = null
    private var list: List<Entry> = emptyList()

    class Entry(val proxy: Proxy, val user: String, val pass: String)

    fun init(c: Context) {
        if (prefs != null) return
        prefs = c.applicationContext.getSharedPreferences("proxies", Context.MODE_PRIVATE)
        load()
        // The login for a proxy is asked by the connection; answer it from the proxy that was asked.
        Authenticator.setDefault(object : Authenticator() {
            override fun getPasswordAuthentication(): PasswordAuthentication? {
                val e = list.firstOrNull { (it.proxy.address() as? InetSocketAddress)?.let { a -> a.hostString == requestingHost && a.port == requestingPort } == true && it.user.isNotEmpty() }
                    ?: return null
                return PasswordAuthentication(e.user, e.pass.toCharArray())
            }
        })
    }

    private fun load() {
        val raw = JSONArray(prefs?.getString("list", "[]") ?: "[]")
        list = (0 until raw.length()).mapNotNull { parse(raw.getString(it)) }
    }

    fun count() = list.size

    fun status(): JSONObject = JSONObject().put("count", list.size).put("at", prefs?.getLong("at", 0) ?: 0)

    /** A random proxy for the next request, or null (a direct connection) when none are imported. */
    fun pick(): Proxy? = if (list.isEmpty()) null else list.random().proxy

    fun open(url: String): HttpURLConnection {
        val p = pick()
        return (if (p == null) URL(url).openConnection() else URL(url).openConnection(p)) as HttpURLConnection
    }

    /** Reads the cloud list and keeps it on this phone. Returns how many proxies it holds now. */
    fun import(): Int {
        val conn = URL("https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/documents/vaults/$SYNC_KEY-proxies?key=$API_KEY")
            .openConnection() as HttpURLConnection   // the cloud itself is reached directly, never through a proxy
        conn.connectTimeout = 15000; conn.readTimeout = 20000
        try {
            if (conn.responseCode == 404) throw TtError(404, "No proxies in the cloud yet: open Rush Desk on the PC once")
            if (conn.responseCode !in 200..299) throw TtError(conn.responseCode, "The cloud answered ${conn.responseCode}")
            val doc = JSONObject(conn.inputStream.bufferedReader().readText())
            val json = JSONObject(doc.getJSONObject("fields").getJSONObject("json").getString("stringValue"))
            val raw = json.optJSONArray("list") ?: JSONArray()
            val ok = JSONArray()
            for (i in 0 until raw.length()) if (parse(raw.getString(i)) != null) ok.put(raw.getString(i).trim())
            prefs?.edit()?.putString("list", ok.toString())?.putLong("at", System.currentTimeMillis())?.apply()
            load()
            return list.size
        } finally { conn.disconnect() }
    }

    fun parse(raw: String): Entry? {
        val s = raw.trim()
        if (s.isEmpty()) return null
        Regex("^([^\\s:@/]+):(\\d{1,5}):([^:\\s@/]+):(\\S+)$").matchEntire(s)?.let {
            val port = it.groupValues[2].toInt()
            return if (port in 1..65535) Entry(Proxy(Proxy.Type.HTTP, InetSocketAddress.createUnresolved(it.groupValues[1], port)), it.groupValues[3], it.groupValues[4]) else null
        }
        val withScheme = Regex("^[a-zA-Z][a-zA-Z0-9+.-]*://").containsMatchIn(s)
        val u = try { java.net.URI(if (withScheme) s else "http://$s") } catch (_: Exception) { return null }
        val scheme = (u.scheme ?: "http").lowercase()
        if (scheme !in listOf("http", "https", "socks5", "socks")) return null
        val host = u.host ?: return null
        val port = if (u.port > 0) u.port else if (withScheme) (if (scheme == "https") 443 else if (scheme.startsWith("socks")) 1080 else 80) else return null
        val (user, pass) = (u.userInfo ?: "").let { ui -> ui.substringBefore(":", ui) to ui.substringAfter(":", "") }
        val type = if (scheme.startsWith("socks")) Proxy.Type.SOCKS else Proxy.Type.HTTP
        return Entry(Proxy(type, InetSocketAddress.createUnresolved(host, port)), user, pass)
    }
}
