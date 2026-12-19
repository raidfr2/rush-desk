package com.rush.checkout

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Build
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.Executors

/** Holds placed from this phone, kept so the Holds tab can reopen a checkout until the hold expires. */
object Holds {
    private fun prefs(c: Context) = c.applicationContext.getSharedPreferences("holds", Context.MODE_PRIVATE)

    @Synchronized fun add(c: Context, h: JSONObject) {
        val all = JSONArray()
        all.put(JSONObject().put("holdId", h.getString("holdId")).put("url", h.getString("url")).put("expiresAt", h.getLong("expiresAt"))
            .put("showName", h.optString("showName")).put("seats", h.optInt("seats", 0)).put("at", System.currentTimeMillis())
            .put("cookie", h.optString("cookie")).put("fill", h.optString("fill")).put("email", h.optString("email")))
        val old = list(c)
        for (i in 0 until old.length()) if (old.getJSONObject(i).getString("holdId") != h.getString("holdId")) all.put(old.getJSONObject(i))
        prefs(c).edit().putString("list", all.toString()).apply()
    }

    // holds that have not expired (a minute of grace so a hold you are paying for does not vanish mid-checkout)
    @Synchronized fun list(c: Context): JSONArray {
        val out = JSONArray()
        val raw = try { JSONArray(prefs(c).getString("list", "[]")) } catch (_: Exception) { JSONArray() }
        for (i in 0 until raw.length()) { val o = raw.optJSONObject(i) ?: continue; if (o.optLong("expiresAt") > System.currentTimeMillis() - 60_000) out.put(o) }
        return out
    }

    @Synchronized fun find(c: Context, id: String): JSONObject? {
        val l = list(c); for (i in 0 until l.length()) if (l.getJSONObject(i).optString("holdId") == id) return l.getJSONObject(i); return null
    }

    @Synchronized fun clear(c: Context) { prefs(c).edit().clear().apply() }
}

/** The standalone app: a mobile page (assets/app.html) in a WebView, talking to the on-phone TodayTix client in [Tt]. */
class AppActivity : Activity() {
    companion object { @Volatile var visible = false }
    private lateinit var web: WebView
    private val pool = Executors.newFixedThreadPool(4)
    private val cfg by lazy { getSharedPreferences("cfg", Context.MODE_PRIVATE) }

    @Suppress("DEPRECATION")
    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        RequestLog.init(this); Tt.init(this); CloudAccounts.init(this)
        window.statusBarColor = Color.parseColor("#0E0E14"); window.navigationBarColor = Color.parseColor("#171722")
        window.decorView.systemUiVisibility = window.decorView.systemUiVisibility and View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR.inv() and
            (if (Build.VERSION.SDK_INT >= 26) View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR.inv() else -1)
        web = WebView(this)
        web.setBackgroundColor(Color.parseColor("#0E0E14"))
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.addJavascriptInterface(Bridge(), "Android")
        web.webViewClient = object : WebViewClient() {
            // the page is local; nothing may navigate it away to the web (poster images are the only remote content)
            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest) = true
        }
        setContentView(web)
        web.loadUrl("file:///android_asset/app.html")
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
        Auto.sync(this)   // keep watching armed shows after a restart
    }

    override fun onResume() { super.onResume(); visible = true }
    override fun onPause() { visible = false; super.onPause() }

    @Suppress("DEPRECATION", "OVERRIDE_DEPRECATION")
    override fun onBackPressed() {
        web.evaluateJavascript("window.__back && window.__back()") { r -> if (r != "true") super.onBackPressed() }
    }

    override fun onDestroy() { pool.shutdownNow(); super.onDestroy() }

    inner class Bridge {
        @JavascriptInterface
        fun call(id: String, name: String, args: String) {
            pool.execute {
                val res = JSONObject()
                try {
                    res.put("data", dispatch(name, JSONObject(args.ifEmpty { "{}" }))).put("ok", true)
                } catch (e: TtError) {
                    RequestLog.add("ERR", "$name: ${e.status} ${e.message}")
                    res.put("ok", false).put("error", e.message).put("status", e.status)
                } catch (e: Exception) {
                    RequestLog.add("ERR", "$name: ${e.javaClass.simpleName} ${e.message}")
                    res.put("ok", false).put("error", if (e is java.io.IOException) "Network problem: ${e.message}" else (e.message ?: e.javaClass.simpleName))
                }
                web.post { web.evaluateJavascript("window.__native(${JSONObject.quote(id)},${JSONObject.quote(res.toString())})", null) }
            }
        }
    }

    private fun dispatch(name: String, a: JSONObject): Any? = when (name) {
        "status" -> Tt.status().put("autofill", cfg.getBoolean("autofill", true)).put("useTx", Tx.enabled(this)).put("txInstalled", Tx.installed(this))
        "loginRequest" -> { Tt.loginRequest(a.getString("email")); JSONObject().put("ok", true) }
        "loginVerify" -> { Tt.loginVerify(a.getString("email"), a.getString("code")); Auto.sync(this); Tt.status() }
        "logout" -> { Tt.logout(); Holds.clear(this); Auto.clear(this); WebPlan.reset(this); Auto.sync(this); Tt.status() }
        "cloudAccounts" -> CloudAccounts.list()
        "planDoc" -> WebPlan.fetchDoc(this)
        "planSave" -> { val j = WebPlan.saveShows(this, a.getJSONObject("shows")); Auto.sync(this); WebPlan.sync(this); j }
        "proxyStatus" -> Proxies.status()
        "proxyImport" -> { Proxies.import(); Proxies.status() }
        "cloudUse" -> {
            CloudAccounts.use(a.getString("email"))
            Holds.clear(this); Auto.clear(this); WebPlan.reset(this); Auto.sync(this)   // holds and plans belong to the old account
            Tt.status()
        }
        "webPlanStatus" -> WebPlan.status(this)
        "webPlanSync" -> { WebPlan.reset(this); Auto.sync(this); WebPlan.sync(this); WebPlan.status(this) }   // "Update plan": look at the link right now and re-apply it
        "saveProfile" -> { Tt.saveProfile(a.optString("pickupName"), a.optString("phone")); Tt.status() }
        "listings" -> Tt.listings(a.optInt("locationId", 1))
        "showtimes" -> Tt.showtimes(a.getLong("showId"))
        "unlock" -> Tt.unlock(a.getString("showId"))
        "hold" -> {
            val h = Tt.rushHold(a.optString("showId"), a.getString("showtimeId"), a.optInt("numTickets", 2).coerceIn(0, 4), a.optString("showName"), a.optInt("maxTickets", 4))
            RequestLog.add("HOLD", "hold ${h.getString("holdId")} for ${a.optString("showName")}")
            Holds.add(this, h); h
        }
        "holds" -> Holds.list(this)
        "autoList" -> Auto.list(this)
        "autoSet" -> {
            if (a.optBoolean("on") && !Tt.loggedIn) throw TtError(401, "not logged in")
            Auto.set(this, a.getString("showId"), a.optString("name"), a.optInt("qty", 2), a.optBoolean("on"), a.optJSONArray("picks"))
            RequestLog.add("AUTO", (if (a.optBoolean("on")) "armed " else "disarmed ") + a.optString("name"))
            Auto.sync(this); Auto.list(this)
        }
        "openCheckout" -> {
            val h = Holds.find(this, a.getString("holdId")) ?: throw TtError(404, "That hold has expired")
            val i = Tx.intent(this, h.getString("url")) ?: Intent(this, CheckoutActivity::class.java)
                .putExtra("url", h.getString("url")).putExtra("cookie", h.optString("cookie").ifEmpty { Tt.authCookie() }).putExtra("expiresAt", h.getLong("expiresAt"))
                .putExtra("show", h.optString("showName")).putExtra("fill", h.optString("fill").ifEmpty { Tt.fillJson() }).putExtra("autofill", cfg.getBoolean("autofill", true))
            runOnUiThread { startActivity(i) }
            JSONObject().put("ok", true)
        }
        "openScreen" -> {
            val c = if (a.optString("name") == "log") LogActivity::class.java else MainActivity::class.java
            runOnUiThread { startActivity(Intent(this, c)) }
            JSONObject().put("ok", true)
        }
        "keepAwake" -> {
            val on = a.optBoolean("on")
            runOnUiThread { if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON) }
            JSONObject().put("ok", true)
        }
        else -> throw TtError(400, "unknown call: $name")
    }
}
