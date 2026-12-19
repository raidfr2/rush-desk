package com.rush.checkout

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.IBinder
import android.os.PowerManager
import org.json.JSONArray
import org.json.JSONObject

/** Shows armed for auto hold on this phone: showId -> { name, qty }. One-shot: a show is disarmed once its hold is placed. */
object Auto {
    private fun prefs(c: Context) = c.applicationContext.getSharedPreferences("auto", Context.MODE_PRIVATE)

    @Synchronized fun all(c: Context): JSONObject = try { JSONObject(prefs(c).getString("shows", "{}")!!) } catch (_: Exception) { JSONObject() }
    @Synchronized private fun save(c: Context, o: JSONObject) { prefs(c).edit().putString("shows", o.toString()).apply() }

    /** qty 0 = ANY (most seats the window allows, then fewer, down to 1). picks = the showtimes to plan for
     *  ([{id,label,date}]); empty = any showtime, first to open, one hold and done. */
    @Synchronized fun set(c: Context, showId: String, name: String, qty: Int, on: Boolean, picks: JSONArray? = null) {
        val o = all(c)
        if (on) o.put(showId, JSONObject().put("name", name).put("qty", qty.coerceIn(0, 4)).put("picks", picks ?: JSONArray())
            .put("done", o.optJSONObject(showId)?.optJSONArray("done") ?: JSONArray()).put("at", System.currentTimeMillis())) else o.remove(showId)
        save(c, o)
    }
    /** A hold landed on [stId]. Returns true if the show stays armed for its other picks. */
    @Synchronized fun markDone(c: Context, showId: String, stId: String): Boolean {
        val o = all(c); val s = o.optJSONObject(showId) ?: return false
        val picks = s.optJSONArray("picks") ?: JSONArray()
        val done = s.optJSONArray("done") ?: JSONArray(); done.put(stId); s.put("done", done)
        if (s.optBoolean("web")) { save(c, o); return true }      // from the web plan: stays armed, this showtime is just ticked off
        val ids = (0 until picks.length()).map { picks.getJSONObject(it).optString("id") }
        val left = ids.any { id -> (0 until done.length()).none { done.optString(it) == id } }
        if (ids.isEmpty() || !left) o.remove(showId)
        save(c, o); return ids.isNotEmpty() && left
    }
    @Synchronized fun status(c: Context, showId: String, msg: String) {
        val o = all(c); val s = o.optJSONObject(showId) ?: return
        s.put("msg", msg); save(c, o)
    }
    @Synchronized fun clear(c: Context) = save(c, JSONObject())

    /** Arm what the web plan says (see [WebPlan]): shows armed by hand on this phone are left alone, shows the plan dropped are disarmed.
     *  A showtime already held stays ticked off in "done", so re-reading the plan never places the same hold twice. */
    @Synchronized fun applyWeb(c: Context, armed: Boolean, cells: JSONObject, names: JSONObject, shows: JSONObject = JSONObject()) {
        val o = all(c)
        for (k in o.keys().asSequence().toList()) if (o.getJSONObject(k).optBoolean("web") && (!armed || !cells.has(k))) o.remove(k)
        if (armed) for (sid in cells.keys()) {
            val cur = o.optJSONObject(sid)
            if (cur != null && !cur.optBoolean("web")) continue
            o.put(sid, JSONObject().put("name", names.optString(sid).ifEmpty { "Show $sid" }).put("qty", 2).put("picks", JSONArray()).put("web", true)
                .put("cells", cells.getJSONObject(sid)).put("priority", shows.optJSONObject(sid)?.optInt("multiplier", 1000)?.coerceIn(1, 1000) ?: 1000).put("done", cur?.optJSONArray("done") ?: JSONArray()).put("at", System.currentTimeMillis()))
        }
        save(c, o)
    }

    fun list(c: Context): JSONArray {
        val o = all(c); val out = JSONArray()
        for (k in o.keys()) { val s = o.getJSONObject(k); out.put(JSONObject(s.toString()).put("showId", k)) }
        return out
    }

    /** Start (or stop) the background watcher to match what is armed. */
    fun sync(c: Context) {
        val i = Intent(c, AutoService::class.java)
        if (all(c).length() > 0 || WebPlan.url(c).isNotEmpty()) c.startForegroundService(i) else c.stopService(i)
    }
}

/**
 * Watches every armed show and places a rush hold the moment its window opens, the same way the PC dashboard's auto hold does:
 * probe from EARLY_S before the listed opening (windows often open a little early), retry every 1 s until it opens,
 * retry every 1 s while the seats sit in other carts, give up on a performance after 5 real failures.
 * Every status line says how many seats are left in that rush window, when the API tells us.
 * Payment is never automated: the checkout opens (or a full-screen notification appears) and you pay yourself.
 */
class AutoService : Service() {
    companion object { const val EARLY_S = 120L }

    @Volatile private var running = false
    private var thread: Thread? = null
    private var webThread: Thread? = null
    private var wifi: WifiManager.WifiLock? = null
    private var cpu: PowerManager.WakeLock? = null
    private val tries = HashMap<String, Int>()            // showtimeId -> real failures
    private val cache = HashMap<String, Pair<Long, JSONArray>>()

    override fun onBind(i: Intent?): IBinder? = null

    override fun onStartCommand(i: Intent?, flags: Int, startId: Int): Int {
        RequestLog.init(this); Tt.init(this)
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel("auto", "Auto hold", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(NotificationChannel("checkout", "Checkout ready", NotificationManager.IMPORTANCE_HIGH))
        startForeground(2, ongoing("Watching ${Auto.all(this).length()} show(s) for rush"), ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        if (!running) {
            running = true
            wifi = (applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
                .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "rush:auto").apply { acquire() }
            cpu = (getSystemService(Context.POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "rush:auto").apply { acquire() }
            thread = Thread { loop() }.apply { start() }
        }
        if (webThread == null) webThread = Thread { webLoop() }.apply { isDaemon = true; start() }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false; thread?.interrupt(); webThread?.interrupt()
        wifi?.takeIf { it.isHeld }?.release(); cpu?.takeIf { it.isHeld }?.release()
        super.onDestroy()
    }

    private fun ongoing(text: String): Notification {
        val open = PendingIntent.getActivity(this, 0, Intent(this, AppActivity::class.java), PendingIntent.FLAG_IMMUTABLE)
        return Notification.Builder(this, "auto").setContentTitle("Auto hold on").setContentText(text)
            .setSmallIcon(android.R.drawable.stat_notify_sync).setOngoing(true).setContentIntent(open).build()
    }

    /** Reads the web plan every 45 s, on its own thread so a slow link never delays a rush retry. */
    private fun webLoop() {
        var lastErr = ""
        while (running) {
            try {
                if (WebPlan.url(this).isNotEmpty()) {
                    val r = WebPlan.sync(this)
                    if (r.startsWith("error") && r != lastErr) RequestLog.add("PLAN", "web plan $r")
                    lastErr = if (r.startsWith("error")) r else ""
                }
            } catch (_: Exception) {}
            try { Thread.sleep(45_000) } catch (_: InterruptedException) { return }
        }
    }

    /** " · 12 seats left" for a rush window, "" when the API gave no count. */
    private fun left(w: JSONObject): String {
        val n = w.optInt("seats", -1)
        return if (n >= 0) " · $n seat${if (n == 1) "" else "s"} left" else ""
    }

    private fun windows(showId: String, maxAgeMs: Long): JSONArray {
        val hit = cache[showId]
        if (hit != null && System.currentTimeMillis() - hit.first < maxAgeMs) return hit.second
        val ws = Tt.rushWindows(showId)
        cache[showId] = System.currentTimeMillis() to ws
        return ws
    }

    private fun loop() {
        val cart = Regex("other carts|already hold a cart", RegexOption.IGNORE_CASE)
        val terminal = Regex("sold out|sales are closed|already bought|active hold|closed", RegexOption.IGNORE_CASE)
        while (running) {
            var wait = 30_000L
            try {
                val armed = Auto.all(this)
                if (!Tt.loggedIn) { stopSelf(); return }
                if (armed.length() == 0) {
                    if (WebPlan.url(this).isEmpty()) { stopSelf(); return }
                    getSystemService(NotificationManager::class.java).notify(2, ongoing("Following the web plan - nothing armed"))
                    try { Thread.sleep(8_000) } catch (_: InterruptedException) { return }
                    continue
                }
                Tt.ensureFresh()
                var nextS = Long.MAX_VALUE
                var watching = ""
                for (showId in armed.keys().asSequence().toList()) {
                    val cfg = armed.getJSONObject(showId)
                    val name = cfg.optString("name")
                    val nowS = System.currentTimeMillis() / 1000
                    val ws = try { windows(showId, 900) } catch (e: Exception) { Auto.status(this, showId, "Can't read showtimes: ${e.message}"); continue }
                    val picks = HashSet<String>(); cfg.optJSONArray("picks")?.let { for (k in 0 until it.length()) picks.add(it.getJSONObject(k).optString("id")) }
                    val done = HashSet<String>(); cfg.optJSONArray("done")?.let { for (k in 0 until it.length()) done.add(it.optString(k)) }
                    val webCells = cfg.optJSONObject("cells")          // set for shows armed from the web plan
                    fun wanted(x: JSONObject) = x.optString("showtimeId") !in done &&
                        (if (webCells != null) WebPlan.wants(WebPlan.cellFor(webCells, x.optString("date"), x.optString("time")))
                         else picks.isEmpty() || x.optString("showtimeId") in picks)
                    for (k in 0 until ws.length()) { val x = ws.getJSONObject(k); val o = x.optLong("opensAt"); if (o > nowS && wanted(x)) nextS = minOf(nextS, maxOf(o - EARLY_S, nowS + 1)) }
                    // every window of the plan that is open (or about to open), in the order they open: first, second, ...
                    val elig = (0 until ws.length()).map { ws.getJSONObject(it) }.filter { x ->
                        val c = x.optLong("closesAt")
                        wanted(x) && x.optLong("opensAt") - EARLY_S <= nowS && (c == 0L || c > nowS) && (tries[x.optString("showtimeId")] ?: 0) < 5 }
                    if (elig.isEmpty()) {
                        val first = (0 until ws.length()).map { ws.getJSONObject(it) }.filter { it.optLong("opensAt") > nowS && wanted(it) }.minByOrNull { it.optLong("opensAt") }
                        Auto.status(this, showId, if (first != null) "Waiting - rush opens ${java.text.SimpleDateFormat("EEE HH:mm", java.util.Locale.getDefault()).format(java.util.Date(first.optLong("opensAt") * 1000)) + left(first)}" else "Waiting for the next rush window")
                        if (watching.isEmpty()) watching = name
                        continue
                    }
                    // one active hold per account: a second one would replace the one you are paying for
                    if (Holds.list(this).let { l -> (0 until l.length()).any { l.getJSONObject(it).optLong("expiresAt") > System.currentTimeMillis() } }) {
                        Auto.status(this, showId, "You already hold seats - the next one is placed after it expires or is paid")
                        wait = minOf(wait, 5000); continue
                    }
                    for (w in elig) {
                        val stId = w.optString("showtimeId")
                        val early = w.optLong("opensAt") > nowS
                        val maxT = w.optInt("maxTickets", 2).takeIf { it > 0 } ?: 2
                        val q = if (webCells != null) WebPlan.qtyOf(WebPlan.cellFor(webCells, w.optString("date"), w.optString("time"))) else cfg.optInt("qty", 2)
                        val qty = if (q <= 0) 0 else q                    // 0 = any; a chosen number is never lowered
                        Auto.status(this, showId, (if (early) "Rush opens soon - trying…" else "Rush open - placing hold…") + left(w))
                        try {
                            val prio = if (webCells != null) cfg.optInt("priority", 1000).coerceIn(1, 1000) else 1
                            val got = if (prio > 1) priorityHolds(prio, showId, stId, qty, name, maxT) else listOf(Tt.rushHold(showId, stId, qty, name, maxT))
                            for (x in got) Holds.add(this, x)
                            val h = got.first()
                            if (got.size > 1) RequestLog.add("AUTO", "priority $prio: ${got.size} holds landed for $name")
                            val more = Auto.markDone(this, showId, stId)     // picks left -> stay armed; otherwise one-shot, never stack holds
                            RequestLog.add("AUTO", "hold ${h.getString("holdId")} for $name (${h.optInt("seats")} seats)" + if (more) " - more picks left" else "")
                            for (x in got) ready(x)
                            break                                            // one hold at a time; the guard above waits for it to expire
                        } catch (e: Exception) {
                            val m = e.message ?: ""
                            if (early && w.optLong("opensAt") > System.currentTimeMillis() / 1000) { wait = minOf(wait, 1000); continue }  // not open yet
                            if (cart.containsMatchIn(m)) { Auto.status(this, showId, "Seats in other carts - retrying every 1 s" + left(w)); wait = minOf(wait, 1000); continue }
                            tries[stId] = if (terminal.containsMatchIn(m)) 99 else (tries[stId] ?: 0) + 1
                            Auto.status(this, showId, "Failed: $m" + left(w))
                            RequestLog.add("AUTO", "fail $name: $m" + left(w))
                            wait = minOf(wait, 1000)
                        }
                    }
                }
                if (nextS != Long.MAX_VALUE) wait = minOf(wait, maxOf(300L, nextS * 1000 - System.currentTimeMillis() + 300))
                val n = Auto.all(this).length()
                if (n == 0) { stopSelf(); return }
                getSystemService(NotificationManager::class.java).notify(2, ongoing("Watching $n show(s)" + if (watching.isNotEmpty() && n == 1) ": $watching" else ""))
            } catch (e: Exception) {
                RequestLog.add("AUTO", "error: ${e.javaClass.simpleName} ${e.message}")
                wait = 5000
            }
            try { Thread.sleep(wait) } catch (_: InterruptedException) { return }
        }
    }

    /**
     * Priority: asks on [prio] accounts at the same time - this phone's own and prio-1 others from the cloud - and keeps every hold that lands.
     * Throws this phone's own error when none lands (the same message the single-account path would give).
     */
    private fun priorityHolds(prio: Int, showId: String, stId: String, qty: Int, name: String, maxT: Int): List<JSONObject> {
        val others = try { Pool.pick(prio - 1) } catch (e: Exception) { RequestLog.add("AUTO", "priority: cannot read the other accounts (${e.message}), using this phone's only"); emptyList() }
        val out = java.util.Collections.synchronizedList(ArrayList<JSONObject>())
        var own: Exception? = null
        val threads = ArrayList<Thread>()
        threads.add(Thread { try { out.add(Tt.rushHold(showId, stId, qty, name, maxT)) } catch (e: Exception) { own = e } })
        for (session in others) threads.add(Thread {
            try {
                out.add(Tt.withSession(session) {
                    val h = Tt.rushHold(showId, stId, qty, name, maxT)
                    h.put("cookie", Tt.authCookie()).put("fill", Tt.fillJson()).put("email", Tt.email)
                })
            } catch (_: Exception) {}
        })
        threads.forEach { it.start() }; threads.forEach { it.join(30_000) }
        if (out.isEmpty()) throw own ?: TtError(502, "no account landed a hold")
        return out.toList()
    }

    /** A hold landed: open its checkout now if allowed, and always post a full-screen alert. */
    private fun ready(h: JSONObject) {
        val i = Tx.intent(this, h.getString("url")) ?: Intent(this, CheckoutActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            .putExtra("url", h.getString("url")).putExtra("cookie", h.optString("cookie").ifEmpty { Tt.authCookie() }).putExtra("expiresAt", h.getLong("expiresAt"))
            .putExtra("show", h.optString("showName")).putExtra("fill", h.optString("fill").ifEmpty { Tt.fillJson() })
            .putExtra("autofill", getSharedPreferences("cfg", Context.MODE_PRIVATE).getBoolean("autofill", true))
        if (!CheckoutActivity.active && (AppActivity.visible || android.provider.Settings.canDrawOverlays(this))) try { startActivity(i) } catch (_: Exception) {}
        val id = h.getString("holdId").hashCode()
        val pi = PendingIntent.getActivity(this, id, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        getSystemService(NotificationManager::class.java).notify(id,
            Notification.Builder(this, "checkout").setContentTitle("Auto hold placed - tap to pay").setContentText(h.optString("showName") + h.optInt("seats", 0).let { if (it > 0) " · $it ticket${if (it == 1) "" else "s"}" else "" })
                .setSmallIcon(android.R.drawable.stat_notify_more).setContentIntent(pi).setFullScreenIntent(pi, true).setAutoCancel(true)
                .setCategory(Notification.CATEGORY_ALARM).build())
    }
}
