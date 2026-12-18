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
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

class PollService : Service() {
    @Volatile private var running = false
    private var wifi: WifiManager.WifiLock? = null
    private var cpu: PowerManager.WakeLock? = null

    override fun onBind(i: Intent?): IBinder? = null

    override fun onStartCommand(i: Intent?, flags: Int, startId: Int): Int {
        RequestLog.init(this)
        val nm = getSystemService(NotificationManager::class.java)
        nm.createNotificationChannel(NotificationChannel("watch", "Listening", NotificationManager.IMPORTANCE_LOW))
        nm.createNotificationChannel(NotificationChannel("checkout", "Checkout ready", NotificationManager.IMPORTANCE_HIGH))
        startForeground(
            1,
            Notification.Builder(this, "watch").setContentTitle("Rush Checkout").setContentText("Waiting for a checkout from the PC")
                .setSmallIcon(android.R.drawable.stat_notify_sync).setOngoing(true).build(),
            ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC
        )
        if (!running) {
            running = true
            wifi = (applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager)
                .createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "rush").apply { acquire() }
            cpu = (getSystemService(Context.POWER_SERVICE) as PowerManager)
                .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "rush:poll").apply { acquire() }
            Thread { loop() }.start()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running = false
        wifi?.takeIf { it.isHeld }?.release()
        cpu?.takeIf { it.isHeld }?.release()
        super.onDestroy()
    }

    private fun loop() {
        val prefs = getSharedPreferences("cfg", Context.MODE_PRIVATE)
        var fails = 0
        while (running) {
            try {
                val addr = (prefs.getString("addr", "") ?: "").filter { !it.isWhitespace() }
                val code = prefs.getString("code", "") ?: ""
                val after = prefs.getLong("last", 0)
                val base = (if (addr.startsWith("http://") || addr.startsWith("https://")) addr else "http://$addr").trimEnd('/')
                val c = URL("$base/phone/next?after=$after").openConnection() as HttpURLConnection
                c.connectTimeout = 5000
                c.readTimeout = 35000   // the PC holds the request open up to 25 s (long-poll)
                c.setRequestProperty("ngrok-skip-browser-warning", "1")
                c.setRequestProperty("Connection", "close")   // fresh connection each poll: tunnels/proxies often drop idle reused ones ("unexpected end of stream")
                c.useCaches = false
                c.setRequestProperty("Authorization", "Bearer $code")
                // identify this phone so the PC can spread checkouts across several phones
                val dev = MainActivity.deviceId(this)
                c.setRequestProperty("X-Device", dev)
                c.setRequestProperty("X-Name", java.net.URLEncoder.encode(prefs.getString("name", "") ?: "", "UTF-8").replace("+", "%20"))
                when (c.responseCode) {
                    200 -> handle(JSONObject(c.inputStream.bufferedReader().readText()))
                    204 -> MainActivity.setStatus("Connected - waiting for a checkout")
                    401 -> MainActivity.setStatus("Wrong pairing code")
                    429 -> MainActivity.setStatus("Too many wrong codes - wait a minute")
                    else -> MainActivity.setStatus("PC answered " + c.responseCode)
                }
                c.disconnect()
                if (fails > 0) RequestLog.add("PC", "reachable again")
                fails = 0
            } catch (e: Exception) {
                if (fails == 0) RequestLog.add("PC", "poll failed: ${e.javaClass.simpleName} ${e.message}")
                try { Thread.sleep(1500) } catch (_: InterruptedException) {}
                // one-off hiccups (a dropped connection) are retried silently; only a repeated failure is shown
                if (++fails >= 3) MainActivity.setStatus("Cannot reach the PC: " + e.javaClass.simpleName + ": " + e.message + " [addr=" + (getSharedPreferences("cfg", Context.MODE_PRIVATE).getString("addr", "") ?: "") + "]")
            }
            try { Thread.sleep(300) } catch (_: InterruptedException) {}
        }
    }

    private fun handle(o: JSONObject) {
        val prefs = getSharedPreferences("cfg", Context.MODE_PRIVATE)
        prefs.edit().putLong("last", o.getLong("id")).apply()
        val p = Pending(o.getInt("id"), o.optString("showName"), o.getString("url"), o.getString("cookie"),
            o.optLong("expiresAt", 0), (o.optJSONObject("fill") ?: JSONObject()).toString(), o.optJSONObject("proxy"))
        MainActivity.pending.removeAll { it.id == p.id }
        MainActivity.pending.add(p)                                   // every checkout stays in the app's list until it expires
        val i = (if (p.proxy == null) Tx.intent(this, p.url) else null) ?: p.intent(this, prefs.getBoolean("autofill", true))   // a proxied checkout must stay in our WebView
        MainActivity.setStatus("Checkout received: " + p.show)
        RequestLog.add("PC", "checkout from PC: ${p.show} hold=${o.optString("holdId")} via ${o.optJSONObject("proxy")?.let { "${it.optString("host")}:${it.optInt("port")}" } ?: "direct"}")
        // auto-open the first one when allowed; later ones wait in the list/notifications so they never replace a checkout you are paying
        if (!CheckoutActivity.active && (MainActivity.visible || android.provider.Settings.canDrawOverlays(this))) try { startActivity(i) } catch (_: Exception) {}
        val pi = PendingIntent.getActivity(this, p.id, i, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        getSystemService(NotificationManager::class.java).notify(
            100 + p.id,
            Notification.Builder(this, "checkout")
                .setContentTitle("Checkout ready - tap to pay").setContentText(p.show)
                .setSmallIcon(android.R.drawable.stat_notify_more)
                .setContentIntent(pi).setFullScreenIntent(pi, true).setAutoCancel(true)
                .setCategory(Notification.CATEGORY_ALARM).build()
        )
    }
}
