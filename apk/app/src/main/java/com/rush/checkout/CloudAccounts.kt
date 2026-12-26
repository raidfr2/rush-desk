package com.rush.checkout

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * The accounts Rush Desk keeps in the cloud (the same document its sync writes, named by the sync key from Rush Desk).
 * The list shown on the phone has no logins; using one copies its login onto this phone.
 */
object CloudAccounts {
    private const val PROJECT = "rush-desk-accounts-raid"
    private const val API_KEY = "AIzaSyCZ-enS6-isNs6A21F9ThyY5jQxe2DDi6k"   // identifies the project only
    // The sync key of Rush Desk on this PC (only this user uses it; no need to type it in).
    private const val SYNC_KEY = "5ca41db4d5abe6d25004a242b36c4da3ae1c6492f087ec46"

    fun init(c: Context) {}

    /** The accounts in the cloud, without their logins. */
    fun list(): JSONArray {
        val accounts = fetch(SYNC_KEY)
        val out = JSONArray()
        for (i in 0 until accounts.length()) {
            val a = accounts.getJSONObject(i)
            val login = a.optString("accessToken").isNotEmpty() || a.optString("refreshToken").isNotEmpty()
            out.put(JSONObject().put("email", a.optString("email")).put("name", a.optString("name")).put("hasLogin", login))
        }
        return out
    }

    /** Every account in the cloud with its login, for the plan shows (see [Pool]). */
    fun listFull(): JSONArray = fetch(SYNC_KEY)

    /** Make this phone log in as that account, using the login saved in the cloud. */
    fun use(email: String) {
        val accounts = fetch(SYNC_KEY)
        var found: JSONObject? = null
        for (i in 0 until accounts.length()) {
            val a = accounts.getJSONObject(i)
            if (a.optString("email").equals(email, ignoreCase = true)) { found = a; break }
        }
        val a = found ?: throw TtError(404, "That account is not in the cloud list")
        if (a.optString("accessToken").isEmpty() && a.optString("refreshToken").isEmpty()) {
            throw TtError(409, "That account has no login saved yet. Open it on the PC once, then try again.")
        }
        Tt.importAccount(a)
    }

    /** The accounts: the main document, then the extra pieces (-a2, -a3 ...) a long list is cut into. */
    private fun fetch(key: String): JSONArray {
        val all = JSONArray()
        var n = 1
        while (n < 30) {
            val piece = fetchPiece(if (n == 1) key else "$key-a$n", first = n == 1) ?: break
            for (i in 0 until piece.length()) all.put(piece.get(i))
            n++
        }
        return all
    }

    private fun fetchPiece(doc: String, first: Boolean): JSONArray? {
        val conn = URL("https://firestore.googleapis.com/v1/projects/$PROJECT/databases/(default)/documents/vaults/$doc?key=$API_KEY")
            .openConnection() as HttpURLConnection
        conn.connectTimeout = 15000
        conn.readTimeout = 20000
        try {
            if (conn.responseCode == 404) { if (first) throw TtError(404, "No accounts for this sync key") else return null }
            if (conn.responseCode !in 200..299) throw TtError(conn.responseCode, "The cloud answered ${conn.responseCode}")
            val d = JSONObject(conn.inputStream.bufferedReader().readText())
            val json = d.optJSONObject("fields")?.optJSONObject("json")?.optString("stringValue") ?: ""
            return if (json.isEmpty()) JSONArray() else JSONArray(json)
        } finally {
            conn.disconnect()
        }
    }
}
