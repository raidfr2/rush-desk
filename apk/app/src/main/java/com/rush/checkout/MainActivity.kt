package com.rush.checkout

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.text.InputType
import android.widget.Button
import android.widget.CheckBox
import android.net.Uri
import android.provider.Settings
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONObject

class Pending(val id: Int, val show: String, val url: String, val cookie: String, val expiresAt: Long, val fill: String, val proxy: JSONObject? = null) {
    fun intent(c: Context, autofill: Boolean) = Intent(c, CheckoutActivity::class.java).apply {
        putExtra("url", url); putExtra("cookie", cookie); putExtra("expiresAt", expiresAt); putExtra("show", show)
        putExtra("fill", fill); putExtra("autofill", autofill); proxy?.let { putExtra("proxy", it.toString()) }
        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    }
}

class MainActivity : Activity() {
    companion object {
        val pending = java.util.concurrent.CopyOnWriteArrayList<Pending>()
        @Volatile var visible = false
        @Volatile var status: TextView? = null
        fun setStatus(s: String) { status?.post { status?.text = s } }
        fun deviceId(c: Context): String {
            val p = c.getSharedPreferences("cfg", Context.MODE_PRIVATE)
            var d = p.getString("device", "") ?: ""
            if (d.isEmpty()) { d = java.util.UUID.randomUUID().toString().take(12); p.edit().putString("device", d).apply() }
            return d
        }
    }

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        RequestLog.init(this)
        val prefs = getSharedPreferences("cfg", Context.MODE_PRIVATE)
        val pad = (20 * resources.displayMetrics.density).toInt()
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad * 2, pad, pad) }
        fun label(t: String) = TextView(this).apply { text = t; textSize = 14f; setPadding(0, pad / 2, 0, 0) }
        val addr = EditText(this).apply { hint = "paste the pairing link, or 192.168.1.5:3001"; setText(prefs.getString("addr", "").orEmpty().ifEmpty { if (Build.HARDWARE.contains("ranchu") || Build.HARDWARE.contains("goldfish") || Build.PRODUCT.contains("sdk")) "10.0.2.2:3001" else "" }); inputType = InputType.TYPE_TEXT_VARIATION_URI; isSingleLine = true }
        val code = EditText(this).apply { hint = "pairing code"; setText(prefs.getString("code", "").orEmpty()); inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS or InputType.TYPE_TEXT_VARIATION_VISIBLE_PASSWORD; isSingleLine = true }
        val devName = EditText(this).apply { hint = "e.g. Phone 1"; setText(prefs.getString("name", "").orEmpty().ifEmpty { "Phone-" + deviceId(this@MainActivity).takeLast(4) }); inputType = InputType.TYPE_CLASS_TEXT; isSingleLine = true }
        val fillBox = CheckBox(this).apply {
            text = "Auto-fill name / email / phone on the checkout page"
            isChecked = prefs.getBoolean("autofill", true)
            setOnCheckedChangeListener { _, on -> prefs.edit().putBoolean("autofill", on).apply() }
        }
        val overlay = Button(this).apply {
            text = "Allow auto-open (display over other apps)"
            setOnClickListener { startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + packageName))) }
        }
        val st = TextView(this).apply { text = "Not running"; textSize = 16f; setPadding(0, pad, 0, 0) }
        status = st
        val go = Button(this).apply {
            text = "Save and start listening"
            setOnClickListener {
                // accepts "host:port" (same Wi-Fi / emulator) or a full https link; a "#code" suffix (pairing link from the dashboard) fills the code
                var raw = addr.text.toString().trim()
                var cd = code.text.toString().trim().lowercase()
                if (raw.contains('#')) { cd = raw.substringAfter('#').trim().lowercase(); raw = raw.substringBefore('#'); code.setText(cd) }
                val cleanAddr = raw.trimEnd('/')
                addr.setText(cleanAddr)
                prefs.edit().putString("addr", cleanAddr).putString("code", cd).putString("name", devName.text.toString().trim()).putBoolean("enabled", true).putLong("last", 0).apply()
                startForegroundService(Intent(this@MainActivity, PollService::class.java))
                st.text = "Starting..."
            }
        }
        val stop = Button(this).apply {
            text = "Stop"
            setOnClickListener { prefs.edit().putBoolean("enabled", false).apply(); stopService(Intent(this@MainActivity, PollService::class.java)); st.text = "Stopped" }
        }
        root.addView(TextView(this).apply { text = "Rush Checkout"; textSize = 24f })
        root.addView(label("PC link (dashboard > Rush > phone button)")); root.addView(addr)
        root.addView(label("Pairing code")); root.addView(code)
        root.addView(label("This phone's name (use a different one on each phone)")); root.addView(devName)
        root.addView(fillBox)
        root.addView(overlay)
        root.addView(go); root.addView(stop); root.addView(st)
        root.addView(Button(this).apply { text = "Request log"; setOnClickListener { startActivity(Intent(this@MainActivity, LogActivity::class.java)) } })
        // checkouts received from the PC: tap to open any of them (also when auto-open or notifications are blocked on this phone)
        val box = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(0, pad / 2, 0, 0) }
        root.addView(TextView(this).apply { text = "Checkouts"; textSize = 18f; setPadding(0, pad / 2, 0, 0) }); root.addView(box)
        listBox = box
        val sv = android.widget.ScrollView(this); sv.addView(root)
        setContentView(sv)
        // bulk setup: the PC (via adb) or a rushcheckout://pair?link=...&name=... link can configure and start this phone with no typing
        onPair = { i ->
            var link = i.getStringExtra("link"); var nm = i.getStringExtra("name")
            val d = i.data
            if (d != null && d.scheme == "rushcheckout") { link = d.getQueryParameter("link"); nm = d.getQueryParameter("name") }
            if (!link.isNullOrBlank()) {
                addr.setText(link); if (!nm.isNullOrBlank()) devName.setText(nm)
                go.performClick()
            }
        }
        onPair?.invoke(intent)
        // already paired on this phone: connect straight away when the app is opened (no tapping)
        if (intent?.getStringExtra("link") == null && intent?.data == null &&
            prefs.getBoolean("enabled", true) && !prefs.getString("addr", "").isNullOrEmpty() && !prefs.getString("code", "").isNullOrEmpty()) {
            prefs.edit().putString("name", devName.text.toString().trim()).apply()
            startForegroundService(Intent(this, PollService::class.java)); st.text = "Starting..."
        }
        if (Build.VERSION.SDK_INT >= 33) requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), 1)
    }

    private var onPair: ((Intent) -> Unit)? = null
    override fun onNewIntent(i: Intent) { super.onNewIntent(i); setIntent(i); onPair?.invoke(i) }

    private var listBox: LinearLayout? = null
    private val tickH = android.os.Handler(android.os.Looper.getMainLooper())
    private val tick = object : Runnable {
        override fun run() {
            val box = listBox ?: return
            pending.removeAll { it.expiresAt in 1..(System.currentTimeMillis() - 60_000) }
            box.removeAllViews()
            if (pending.isEmpty()) box.addView(TextView(this@MainActivity).apply { text = "none yet"; textSize = 14f })
            for (p in pending.sortedBy { it.expiresAt }) {
                val s = if (p.expiresAt > 0) (p.expiresAt - System.currentTimeMillis()) / 1000 else -1
                val left = if (p.expiresAt <= 0) "" else if (s < 0) "  (expired)" else "  " + (s / 60) + ":" + (s % 60).toString().padStart(2, '0')
                box.addView(Button(this@MainActivity).apply {
                    text = "Open: " + p.show.ifEmpty { "checkout" } + left
                    setOnClickListener { startActivity((if (p.proxy == null) Tx.intent(this@MainActivity, p.url) else null) ?: p.intent(this@MainActivity, getSharedPreferences("cfg", Context.MODE_PRIVATE).getBoolean("autofill", true))) }
                })
            }
            tickH.postDelayed(this, 1000)
        }
    }
    override fun onResume() { super.onResume(); visible = true; tickH.removeCallbacks(tick); tick.run() }
    override fun onPause() { super.onPause(); visible = false; tickH.removeCallbacks(tick) }
}
