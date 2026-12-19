package com.rush.checkout

import android.content.Context
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * The plan Rush Desk (the exe) publishes to Firebase. Every phone reads the same link, so no phone needs to be
 * connected to the PC: whatever is armed there is armed here, and this phone then places its own holds with its own account.
 * There is one link, built in: the Firebase document named by the sync key. Nothing to type.
 */
object WebPlan {
    private fun st(c: Context) = c.applicationContext.getSharedPreferences("webplan", Context.MODE_PRIVATE)

    private const val PROJECT = "rush-desk-accounts-raid"
    private const val API_KEY = "AIzaSyCZ-enS6-isNs6A21F9ThyY5jQxe2DDi6k"   // identifies the project only
    // The same sync key Rush Desk uses for accounts (see CloudAccounts). The plan sits in its own document next to the accounts.
    private const val SYNC_KEY = "5ca41db4d5abe6d25004a242b36c4da3ae1c6492f087ec46"

    /** The one plan link: the Firebase document Rush Desk (the exe) keeps up to date. Always on; nothing to type. */
    fun url(@Suppress("UNUSED_PARAMETER") c: Context): String =
        "https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/documents/vaults/$SYNC_KEY-plan?key=$API_KEY"


    /** The whole plan document as Rush Desk wrote it (its shows with Priority, carts and the number for every time). */
    fun fetchDoc(c: Context): JSONObject {
        val conn = URL(url(c)).openConnection() as HttpURLConnection
        conn.connectTimeout = 10_000; conn.readTimeout = 10_000
        try {
            if (conn.responseCode == 404) throw java.io.IOException("no plan in the cloud yet: open Rush Desk on the PC once")
            if (conn.responseCode != 200) throw java.io.IOException("HTTP ${conn.responseCode}")
            val doc = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            return JSONObject(doc.getJSONObject("fields").getJSONObject("json").getString("stringValue"))
        } finally { conn.disconnect() }
    }

    /**
     * Saves the shows edited on the phone back to the same document: Rush Desk on the PC takes them within a minute.
     * "armed" is left as the PC wrote it. The simple view the phone's own watcher reads (cells, names) is rebuilt from the shows.
     */
    fun saveShows(c: Context, shows: JSONObject): JSONObject {
        val cur = fetchDoc(c)
        val cells = JSONObject(); val names = JSONObject()
        for (id in shows.keys()) {
            val sh = shows.getJSONObject(id); val src = sh.optJSONObject("cells") ?: JSONObject(); val on = JSONObject()
            for (k in src.keys()) { val v = src.get(k); if (wants(v)) on.put(k, if (v == "any") "a" else v) }
            if (on.length() > 0) { cells.put(id, on); if (sh.optString("name").isNotEmpty()) names.put(id, sh.getString("name")) }
        }
        val at = System.currentTimeMillis()
        val json = JSONObject().put("v", 1).put("updated", at).put("armed", cur.optBoolean("armed")).put("cells", cells).put("names", names).put("shows", shows)
        val body = JSONObject().put("fields", JSONObject().put("json", JSONObject().put("stringValue", json.toString())).put("at", JSONObject().put("integerValue", at.toString())))
        val conn = URL(url(c)).openConnection() as HttpURLConnection
        conn.requestMethod = "PATCH"; conn.doOutput = true; conn.connectTimeout = 10_000; conn.readTimeout = 10_000
        conn.setRequestProperty("Content-Type", "application/json")
        try {
            conn.outputStream.use { it.write(body.toString().toByteArray()) }
            if (conn.responseCode !in 200..299) throw java.io.IOException("the cloud answered ${conn.responseCode}")
        } finally { conn.disconnect() }
        reset(c)   // the next look applies the edited plan on this phone too
        return json
    }

    /** Forget what was applied, so the next check arms everything again (after a log out / a new link). */
    fun reset(c: Context) { st(c).edit().putLong("updated", -1).apply() }

    fun status(c: Context): JSONObject {
        val s = st(c)
        return JSONObject().put("url", url(c)).put("on", url(c).isNotEmpty()).put("checkedAt", s.getLong("checkedAt", 0))
            .put("updated", s.getLong("updated", -1)).put("error", s.getString("error", "")).put("armed", s.getBoolean("armed", false))
            .put("shows", s.getInt("shows", 0))
    }

    /** One look at the link. Applies the plan when it changed since the last look. Returns a short note for the log. */
    fun sync(c: Context): String {
        val u = url(c)
        val s = st(c)
        try {
            val conn = URL(u + (if ('?' in u) "&" else "?") + "t=" + System.currentTimeMillis()).openConnection() as HttpURLConnection
            conn.connectTimeout = 10_000; conn.readTimeout = 10_000
            conn.setRequestProperty("Cache-Control", "no-cache")
            val code = conn.responseCode
            if (code == 404) throw java.io.IOException("no plan in the cloud yet: open Rush Desk on the PC once")
            if (code != 200) throw java.io.IOException("HTTP $code")
            val doc = JSONObject(conn.inputStream.bufferedReader().use { it.readText() })
            val j = JSONObject(doc.getJSONObject("fields").getJSONObject("json").getString("stringValue"))
            val updated = j.optLong("updated")
            val armed = j.optBoolean("armed")
            val cells = j.optJSONObject("cells") ?: JSONObject()
            s.edit().putLong("checkedAt", System.currentTimeMillis()).putString("error", "").putBoolean("armed", armed).putInt("shows", cells.length()).apply()
            if (s.getLong("updated", -1) == updated) return "unchanged"
            Auto.applyWeb(c, armed, cells, j.optJSONObject("names") ?: JSONObject(), j.optJSONObject("shows") ?: JSONObject())
            s.edit().putLong("updated", updated).apply()
            RequestLog.add("PLAN", if (armed) "web plan: ${cells.length()} show(s) armed" else "web plan is off")
            return "applied"
        } catch (e: Exception) {
            s.edit().putLong("checkedAt", System.currentTimeMillis()).putString("error", e.message ?: e.javaClass.simpleName).apply()
            return "error: ${e.message}"
        }
    }

    /** The dashboard's rule: the most specific cell wins (date@time, time, date@any, any). null = nothing planned. */
    fun cellFor(cells: JSONObject, date: String, time: String): Any? {
        for (k in arrayOf("$date@$time", time, "$date@any", "any")) if (cells.has(k) && !cells.isNull(k)) return cells.get(k)
        return null
    }

    fun wants(v: Any?): Boolean = v != null && v.toString().let { it.isNotEmpty() && it != "0" && it != "false" }

    /** Seats per hold: only "a" (any) = the most the window allows, down to 1. Everything else = exactly a pair ("m" too: one hold per showtime here). */
    fun qtyOf(v: Any?): Int = if (v == "a" || v == "any") 0 else (v.toString().toIntOrNull()?.takeIf { it in 1..2 } ?: 2)
}
