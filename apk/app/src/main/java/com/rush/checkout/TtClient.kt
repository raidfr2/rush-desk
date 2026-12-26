package com.rush.checkout

import android.content.Context
import android.os.Looper
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder
import java.security.MessageDigest
import java.util.UUID

class TtResult(val status: Int, val json: JSONObject?, val text: String) {
    val ok get() = status in 200..299
    // same order the PC dashboard used: message, error.message, errors[0].message, raw text, HTTP status
    fun message(): String {
        val j = json
        j?.optString("message")?.takeIf { it.isNotEmpty() }?.let { return it }
        j?.optJSONObject("error")?.optString("message")?.takeIf { it.isNotEmpty() }?.let { return it }
        j?.optJSONArray("errors")?.optJSONObject(0)?.optString("message")?.takeIf { it.isNotEmpty() }?.let { return it }
        return text.take(200).ifEmpty { "HTTP $status" }
    }
}

class TtError(val status: Int, message: String) : Exception(message)

/**
 * TodayTix client that runs on the phone itself: one account, direct connection (no proxies).
 * Login is the e-mail one-time-code flow. Tokens live in this app's private storage.
 */
object Tt {
    private const val API = "https://api.todaytix.com"
    const val SITE = "https://www.todaytix.com"
    private lateinit var prefs: android.content.SharedPreferences

    fun init(c: Context) {
        if (!::prefs.isInitialized) prefs = c.applicationContext.getSharedPreferences("acct", Context.MODE_PRIVATE)
        Proxies.init(c)
    }

    // A pooled account (another login from the cloud, used by the plan shows) runs on the thread that holds its session: everything below
    // reads and writes that session's own values instead of this phone's saved login.
    private val ses = ThreadLocal<MutableMap<String, String>?>()
    fun <T> withSession(data: MutableMap<String, String>, f: () -> T): T { ses.set(data); try { return f() } finally { ses.remove() } }
    private fun exp(): Long = ses.get()?.let { it["expiresAt"]?.toLongOrNull() ?: 0L } ?: prefs.getLong("expiresAt", 0)

    private fun s(k: String): String { val m = ses.get(); return if (m != null) (m[k] ?: "") else (prefs.getString(k, "") ?: "") }
    private fun put(vararg kv: Pair<String, Any?>) {
        val m = ses.get()
        if (m != null) { for ((k, v) in kv) if (v == null) m.remove(k) else m[k] = v.toString(); return }
        val e = prefs.edit()
        for ((k, v) in kv) when (v) { null -> e.remove(k); is Long -> e.putLong(k, v); else -> e.putString(k, v.toString()) }
        e.apply()
    }

    val email get() = s("email")
    val customerId get() = s("customerId")
    val name get() = s("name")
    val phone get() = s("phone")
    val pickupName get() = s("pickupName").ifEmpty { s("name") }
    val loggedIn get() = s("accessToken").isNotEmpty() || s("refreshToken").isNotEmpty()

    private fun anonId(): String {
        var a = s("anonId")
        if (a.isEmpty()) { a = UUID.randomUUID().toString(); put("anonId" to a) }
        return a
    }

    private fun sha1(x: String) = MessageDigest.getInstance("SHA-1").digest(x.toByteArray()).joinToString("") { "%02x".format(it) }

    // headers the TodayTix Android app sends; X-TT-Key is derived from the request time
    private fun headers(withAuth: Boolean = true): MutableMap<String, String> {
        val ts = (System.currentTimeMillis() / 1000).toString()
        val h = mutableMapOf(
            "X-TT-Platform" to "android", "X-TT-Version" to "2.341.0", "X-TT-Retailer" to "todaytix",
            "X-TT-Time" to ts, "X-TT-Key" to sha1("marathon$ts"),
            "X-TT-Device-Locale" to "en_US", "Accept" to "application/json", "X-TT-Anonymous-ID" to anonId(),
        )
        if (withAuth && s("accessToken").isNotEmpty()) h["Authorization"] = "Bearer " + s("accessToken")
        if (s("customerId").isNotEmpty()) h["X-TT-Customer-PubID"] = s("customerId")
        return h
    }

    private fun parse(text: String): JSONObject? = try { if (text.isBlank()) null else JSONObject(text) } catch (_: Exception) { null }

    private fun send(method: String, url: String, headers: Map<String, String>, body: ByteArray?, contentType: String?): TtResult {
        val c = Proxies.open(url)
        try {
            c.requestMethod = method
            c.connectTimeout = 8000; c.readTimeout = 15000; c.useCaches = false
            headers.forEach { (k, v) -> c.setRequestProperty(k, v) }
            if (body != null) {
                c.doOutput = true
                if (contentType != null) c.setRequestProperty("Content-Type", contentType)
                c.outputStream.use { it.write(body) }
            }
            val st = c.responseCode
            val text = (if (st >= 400) c.errorStream else c.inputStream)?.bufferedReader()?.readText() ?: ""
            return TtResult(st, parse(text), text)
        } finally { c.disconnect() }
    }

    fun call(method: String, path: String, query: Map<String, String>? = null, body: JSONObject? = null, retry: Boolean = true): TtResult {
        val q = if (query.isNullOrEmpty()) "" else "?" + query.entries.joinToString("&") { enc(it.key) + "=" + enc(it.value) }
        val r = send(method, API + path + q, headers(), body?.toString()?.toByteArray(), if (body != null) "application/json" else null)
        if (r.status == 401 && retry && s("refreshToken").isNotEmpty() && refresh()) return call(method, path, query, body, false)
        return r
    }

    private fun enc(v: String) = URLEncoder.encode(v, "UTF-8")

    @Synchronized
    fun refresh(): Boolean {
        val h = headers(false)
        h["Content-Type"] = "application/x-www-form-urlencoded"
        val form = "client_id=android&grant_type=refresh_token&refresh_token=" + enc(s("refreshToken"))
        val r = try { send("POST", "$API/oauth/v1/token", h, form.toByteArray(), "application/x-www-form-urlencoded") } catch (_: Exception) { return false }
        if (!r.ok) return false
        val j = r.json ?: return false
        if (j.optString("access_token").isEmpty()) return false
        put("accessToken" to j.optString("access_token"), "expiresAt" to (System.currentTimeMillis() + j.optLong("expires_in", 0) * 1000))
        if (j.optString("refresh_token").isNotEmpty()) put("refreshToken" to j.optString("refresh_token"))
        return true
    }

    // refresh the token a little before it runs out (called before every hold so the checkout cookie is valid)
    fun ensureFresh() {
        val exp = exp()
        if (s("refreshToken").isNotEmpty() && (exp == 0L || exp - System.currentTimeMillis() < 5 * 60_000)) { try { refresh() } catch (_: Exception) {} }
    }

    /** This login's access token and its expiry (epoch ms), to hand to the patched TodayTix app: a hold can only be read by the
     *  session that placed it. Null when there is no token or it is about to run out. Never refreshes on the main thread. */
    fun sessionForTx(): Pair<String, Long>? {
        if (!::prefs.isInitialized) return null
        if (Looper.myLooper() != Looper.getMainLooper()) ensureFresh()
        val t = s("accessToken")
        val exp = exp()
        return if (t.isNotEmpty() && exp - System.currentTimeMillis() > 30_000) t to exp else null
    }

    // ---- login: e-mail a one-time code, then trade it for tokens ----
    fun loginRequest(email: String) {
        val e = email.trim().lowercase()
        if (e.isEmpty()) throw TtError(400, "email required")
        if (e != this.email) logout()                 // a different e-mail starts from a clean account
        put("email" to e)
        val r = call("POST", "/api/v2/login", body = JSONObject().put("email", e), retry = false)
        if (!r.ok) throw TtError(r.status, r.message())
    }

    fun loginVerify(email: String, code: String): String {
        val e = email.trim().lowercase()
        if (e.isEmpty() || code.isBlank()) throw TtError(400, "email and code required")
        val r = send("POST", "$API/api/v2/accessTokens", headers(false), JSONObject()
            .put("code", code.trim()).put("grantType", "oneTimePassword").put("scope", "customer").put("email", e).toString().toByteArray(), "application/json")
        if (!r.ok) throw TtError(r.status, r.message())
        val d = r.json?.optJSONObject("data") ?: throw TtError(502, "login answered without tokens")
        put("email" to e, "accessToken" to d.optString("accessToken"), "refreshToken" to d.optString("refreshToken"),
            "expiresAt" to (System.currentTimeMillis() + d.optLong("expiresIn", 0) * 1000))
        val me = call("GET", "/api/v2/customers/me")
        if (me.ok) {
            val m = me.json?.optJSONObject("data")
            if (m != null) {
                val nm = listOf(m.optString("firstName"), m.optString("lastName")).filter { it.isNotEmpty() }.joinToString(" ")
                put("customerId" to m.opt("id")?.toString(), "name" to nm,
                    "phone" to (m.optString("phone").ifEmpty { m.optString("phoneNumber") }.ifEmpty { s("phone") }),
                    "countryCode" to m.optString("countryCode").ifEmpty { s("countryCode") })
                if (s("pickupName").isEmpty()) put("pickupName" to nm)
            }
        }
        return name
    }

    /** Use an account from the cloud: its login and identity replace this phone's (the phone keeps its own device id). */
    fun importAccount(a: JSONObject) {
        logout()
        put("email" to a.optString("email").lowercase(),
            "name" to a.optString("name"),
            "customerId" to a.optString("customerId").ifEmpty { null },
            "pickupName" to a.optString("name").ifEmpty { null },
            "accessToken" to a.optString("accessToken"),
            "refreshToken" to a.optString("refreshToken"),
            "expiresAt" to a.optLong("expiresAt", 0))
        if (a.optString("anonId").isNotEmpty()) put("anonId" to a.optString("anonId"))
    }

    fun logout() {
        val keep = s("anonId")
        prefs.edit().clear().apply()
        if (keep.isNotEmpty()) put("anonId" to keep)
    }

    fun saveProfile(pickupName: String?, phone: String?) {
        if (!pickupName.isNullOrBlank()) put("pickupName" to pickupName.trim())
        if (!phone.isNullOrBlank()) put("phone" to phone.trim())
    }

    fun status(): JSONObject = JSONObject().put("loggedIn", loggedIn).put("email", email).put("name", name)
        .put("pickupName", pickupName).put("phone", phone).put("customerId", customerId)

    // ---- shows ----
    private val TZ = mapOf(1 to "America/New_York", 2 to "Europe/London", 3 to "America/Chicago")

    fun listings(locationId: Int): JSONArray {
        val r = call("GET", "/api/v2/shows", mapOf("fieldset" to "SHOW_SUMMARY", "location" to locationId.toString(),
            "timezone" to (TZ[locationId] ?: TZ[1]!!), "limit" to "200", "context" to "TRANSACTIONAL"))
        if (!r.ok) throw TtError(r.status, r.message())
        val unlocked = HashSet<String>()
        if (loggedIn) {
            val g = call("GET", "/api/v2/customers/me/rushGrants")
            if (g.ok) g.json?.optJSONArray("data")?.let { a -> for (i in 0 until a.length()) a.optJSONObject(i)?.opt("showId")?.let { unlocked.add(it.toString()) } }
        }
        val data = r.json?.optJSONArray("data") ?: JSONArray()
        val rows = ArrayList<JSONObject>()
        for (i in 0 until data.length()) {
            val x = data.optJSONObject(i) ?: continue
            if (!x.optBoolean("isRushActive") && !x.optBoolean("isLotteryActive")) continue
            rows.add(JSONObject()
                .put("id", x.opt("id"))
                .put("name", x.optString("displayName").ifEmpty { x.optString("name") })
                .put("image", x.optString("posterImageSquareUrl").ifEmpty { x.optString("posterImageUrl") })
                .put("venue", x.optJSONObject("venue")?.optString("name") ?: "")
                .put("category", x.optJSONObject("category")?.optString("name") ?: "")
                .put("rushActive", x.optBoolean("isRushActive"))
                .put("rushAvailable", x.optBoolean("areRushTicketsAvailable"))
                .put("rushPrice", x.optJSONObject("lowPriceForRushTickets")?.opt("value") ?: JSONObject.NULL)
                .put("lotteryActive", x.optBoolean("isLotteryActive"))
                .put("lotteryAvailable", x.optBoolean("areLotteryTicketsAvailable"))
                .put("lotteryPrice", x.optJSONObject("lowPriceForLotteryTickets")?.opt("value") ?: JSONObject.NULL)
                .put("unlocked", unlocked.contains(x.opt("id")?.toString())))
        }
        rows.sortByDescending { (if (it.optBoolean("rushAvailable")) 1 else 0) + (if (it.optBoolean("lotteryAvailable")) 1 else 0) }
        return JSONArray(rows)
    }

    fun showtimes(showId: Long): JSONArray {
        val q = mapOf("context" to "TRANSACTIONAL")
        val st = call("GET", "/api/v2/shows/$showId/showtimes", q)
        if (!st.ok) throw TtError(st.status, st.message())
        val rushById = HashMap<String, Any?>()
        if (loggedIn) {
            val rr = call("GET", "/api/v2/shows/$showId/showtimes/with_rush_availability", q)
            rr.json?.optJSONArray("data")?.let { a -> for (i in 0 until a.length()) a.optJSONObject(i)?.let { o -> rushById[o.opt("id").toString()] = o.opt("rushTickets").takeIf { it != JSONObject.NULL } } }
        }
        val out = JSONArray()
        val data = st.json?.optJSONArray("data") ?: JSONArray()
        for (i in 0 until data.length()) {
            val x = data.optJSONObject(i) ?: continue
            val rush = rushById[x.opt("id").toString()] ?: x.opt("rushTickets")
            val lottery = x.opt("lotteryTickets")
            fun has(v: Any?) = v != null && v != JSONObject.NULL && v != false && v != 0 && v.toString() != "0"
            if (!has(rush) && !has(lottery)) continue
            out.put(JSONObject().put("id", x.opt("id")).put("localDate", x.optString("localDate")).put("localTime", x.optString("localTime"))
                .put("rush", rush ?: JSONObject.NULL).put("lottery", lottery ?: JSONObject.NULL))
        }
        return out
    }

    /** Rush windows of a show (open / upcoming), as the PC dashboard reads them: opensAt / closesAt in epoch seconds. */
    fun rushWindows(showId: String): JSONArray {
        val q = mapOf("context" to "TRANSACTIONAL")
        val st = call("GET", "/api/v2/shows/$showId/showtimes", q)
        if (!st.ok) throw TtError(st.status, st.message())
        val over = HashMap<String, JSONObject>()
        if (loggedIn) call("GET", "/api/v2/shows/$showId/showtimes/with_rush_availability", q).json?.optJSONArray("data")?.let { a ->
            for (i in 0 until a.length()) a.optJSONObject(i)?.let { o -> o.optJSONObject("rushTickets")?.let { over[o.opt("id").toString()] = it } } }
        val nowS = System.currentTimeMillis() / 1000
        val rows = ArrayList<JSONObject>()
        val data = st.json?.optJSONArray("data") ?: JSONArray()
        for (i in 0 until data.length()) {
            val x = data.optJSONObject(i) ?: continue
            val r = over[x.opt("id").toString()] ?: x.optJSONObject("rushTickets") ?: continue
            val closes = r.optLong("availableUntilEpoch")
            if (closes in 1..nowS) continue
            rows.add(JSONObject().put("showtimeId", x.opt("id").toString()).put("date", x.optString("localDate")).put("time", x.optString("localTime"))
                .put("opensAt", r.optLong("availableAfterEpoch")).put("closesAt", closes).put("maxTickets", r.optInt("maxTickets", 2)).put("minTickets", r.optInt("minTickets", 1))
                .put("seats", if (r.has("quantityAvailable") && !r.isNull("quantityAvailable")) r.optInt("quantityAvailable") else -1))
        }
        rows.sortBy { it.optLong("opensAt") }
        return JSONArray(rows.take(24))
    }

    // ---- rush: unlock, then hold ----
    fun unlock(showId: String): JSONObject {
        needLogin()
        val r = call("POST", "/api/v2/customers/me/rushGrants", body = JSONObject().put("showId", showId))
        if (!r.ok) throw TtError(r.status, r.message())
        return JSONObject().put("ok", true)
    }

    private val HOLD_ERR = linkedMapOf(
        "RushAlreadyMadePurchase" to "You already bought rush tickets for this show.", "RushSoldOut" to "Rush is sold out.",
        "SalesClosed" to "Sales are closed for this showtime.", "InvalidNumberOfSeats" to "That number of seats isn't allowed.",
        "DuplicateEntry" to "You already have an active hold - finish or cancel it first.", "OfferSoldOut" to "Sold out.",
        "AllSeatsInOtherUserCarts" to "Those seats are in other carts right now.", "PricesChanged" to "The price changed - refresh and retry.",
    )
    private val TERMINAL = Regex("sold out|sales are closed|already bought|active hold|isn't allowed|customer id unknown", RegexOption.IGNORE_CASE)
    private val SEAT_COUNT = Regex("isn't allowed", RegexOption.IGNORE_CASE)
    private val CART_BUSY = Regex("other carts|already hold a cart", RegexOption.IGNORE_CASE)

    private fun needLogin() { if (!loggedIn) throw TtError(401, "not logged in") }

    private fun createHold(body: JSONObject): JSONObject {
        val r = call("POST", "/api/v2/holds", body = body)
        if (!r.ok) {
            val raw = r.json?.toString() ?: r.text
            val known = HOLD_ERR.entries.firstOrNull { raw.contains(it.key) }
            throw TtError(r.status, known?.value ?: r.message())
        }
        val d = r.json?.optJSONObject("data") ?: JSONObject()
        val id = d.opt("id")?.takeIf { it != JSONObject.NULL } ?: d.opt("holdId")?.takeIf { it != JSONObject.NULL } ?: d.optJSONObject("hold")?.opt("id")
        if (id == null) throw TtError(502, "hold created but no id was returned")
        // the hold's expiry field name is not fixed: take any date-like field, else assume ~5 min
        var expiresAt = 0L
        for (k in d.keys()) if (Regex("expir|ttl|until|deadline", RegexOption.IGNORE_CASE).containsMatchIn(k) && !d.isNull(k)) {
            val v = d.get(k)
            expiresAt = when (v) {
                is Number -> if (v.toLong() < 1_000_000_000_000L) v.toLong() * 1000 else v.toLong()
                else -> try { java.time.Instant.parse(v.toString()).toEpochMilli() } catch (_: Exception) { 0L }
            }
            if (expiresAt > 0) break
        }
        if (expiresAt <= 0) expiresAt = System.currentTimeMillis() + 290_000
        return JSONObject().put("holdId", id.toString()).put("expiresAt", expiresAt)
    }

    /** Hold exactly the seats you asked for. numTickets 0 = ANY: try [maxTickets] seats, then one fewer, down to 1.
     *  Unlocks the show once if that is what is missing. */
    fun rushHold(showId: String, showtimeId: String, numTickets: Int, showName: String, maxTickets: Int = 4): JSONObject {
        needLogin()
        if (customerId.isEmpty()) throw TtError(400, "customer id unknown - log in again")
        ensureFresh()
        fun once(n: Int) = createHold(JSONObject().put("holdType", "RUSH").put("showtime", showtimeId).put("numTickets", n.toString()).put("customer", customerId))
        var reqErr: TtError? = null
        var hold: JSONObject? = null
        var used = 0
        // a chosen number means exactly that many, or nothing; only ANY (0) may step down to fewer seats
        val sizes = if (numTickets <= 0) (maxTickets.coerceIn(1, 4) downTo 1).toList() else listOf(numTickets)
        val first = sizes.first()
        for (n in sizes) {
            try { hold = once(n); used = n; break } catch (e: TtError) {
                if (n == first) reqErr = e
                if (TERMINAL.containsMatchIn(e.message ?: "") && !SEAT_COUNT.containsMatchIn(e.message ?: "")) throw e
            }
        }
        if (hold == null && reqErr != null && !CART_BUSY.containsMatchIn(reqErr.message ?: "") && showId.isNotEmpty()) {
            try { call("POST", "/api/v2/customers/me/rushGrants", body = JSONObject().put("showId", showId)) } catch (_: Exception) {}
            try { hold = once(first); used = first } catch (e: TtError) { if (TERMINAL.containsMatchIn(e.message ?: "") && !SEAT_COUNT.containsMatchIn(e.message ?: "")) throw e; reqErr = e }
        }
        if (hold == null) throw reqErr ?: TtError(502, "hold failed")
        val id = hold.getString("holdId")
        return JSONObject().put("ok", true).put("holdId", id).put("expiresAt", hold.getLong("expiresAt")).put("showName", showName).put("seats", used)
            .put("url", "$SITE/checkout/basket?holdId=$id&inApp=true&pointOfSale=android")
    }

    /** The login cookie TodayTix's own app gives its checkout WebView. */
    fun authCookie(): String {
        ensureFresh()
        val left = Math.max(60L, Math.round(((exp().takeIf { it > 0 } ?: (System.currentTimeMillis() + 1_800_000)) - System.currentTimeMillis()) / 1000.0))
        return JSONObject().put("access_token", s("accessToken")).put("refresh_token", s("refreshToken"))
            .put("expires_in", left).put("token_type", "Bearer").put("scope", "customer").put("SameSite", "Strict").toString()
    }

    /** Contact details the checkout form asks for (the app fills them in; it never touches card fields or presses Pay). */
    fun fillJson(): String = JSONObject().put("fullName", pickupName).put("email", email).put("phone", phone.filter { it.isDigit() }).toString()
}
