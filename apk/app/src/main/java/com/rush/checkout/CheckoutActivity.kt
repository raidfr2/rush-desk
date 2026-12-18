package com.rush.checkout

import android.app.Activity
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.LinearLayout
import android.widget.TextView

class CheckoutActivity : Activity() {
    companion object {
        @Volatile var active = false
        const val FILL_JS = """(function(f){var n=0,t=setInterval(function(){
  function set(sel,val){var e=document.querySelector(sel);if(!e)return false;if(e.value)return true;if(!val)return false;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,val);
    e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return true}
  var a=set('input[name=fullName],#full-name',f.fullName),b=set('input[name=email]',f.email),c=set('input[name=phone],#phone',f.phone);
  if((a&&b&&c)||++n>75)clearInterval(t)},400)})(__FILL__);"""
    }
    private var web: WebView? = null
    private val h = Handler(Looper.getMainLooper())

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        RequestLog.init(this)
        if (android.os.Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true) }
        showCheckout(intent)
    }

    override fun onNewIntent(i: Intent) {
        super.onNewIntent(i)
        setIntent(i)
        showCheckout(i)
    }

    private fun showCheckout(i: Intent) {
        h.removeCallbacksAndMessages(null)
        val url = i.getStringExtra("url") ?: return finish()
        val cookie = i.getStringExtra("cookie") ?: ""
        val expiresAt = i.getLongExtra("expiresAt", 0)
        val fill = if (i.getBooleanExtra("autofill", true)) (i.getStringExtra("fill") ?: "{}") else null
        RequestLog.add("CHECKOUT", "opened ${i.getStringExtra("show") ?: "checkout"}")
        val bar = TextView(this).apply {
            textSize = 18f
            setTextColor(Color.WHITE)
            setBackgroundColor(Color.parseColor("#6d28d9"))
            setPadding(24, 20, 24, 20)
        }
        // Google Pay refuses payments made inside this app (OR_BIBED_11: the merchant only accepts its own app / website),
        // so offer the same basket in Chrome, where it is the normal TodayTix website
        val chrome = android.widget.Button(this).apply {
            text = "Pay in Chrome"; isAllCaps = false; textSize = 14f
            setTextColor(Color.WHITE); setBackgroundColor(Color.parseColor("#4c1d95")); setPadding(28, 0, 28, 0)
            setOnClickListener {
                val web = android.net.Uri.parse(url).buildUpon().clearQuery().apply {
                    val u = android.net.Uri.parse(url)
                    for (k in u.queryParameterNames) if (k != "inApp" && k != "pointOfSale") appendQueryParameter(k, u.getQueryParameter(k))
                }.build()
                RequestLog.add("CHECKOUT", "opened in Chrome")
                val v = Intent(Intent.ACTION_VIEW, web).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                try { startActivity(Intent(v).setPackage("com.android.chrome")) } catch (_: Exception) { try { startActivity(v) } catch (_: Exception) {} }
                android.widget.Toast.makeText(this@CheckoutActivity, "Log in to todaytix.com in Chrome with the same account if it asks", android.widget.Toast.LENGTH_LONG).show()
            }
        }
        val top = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; setBackgroundColor(Color.parseColor("#6d28d9")) }
        top.addView(bar, LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1f))
        top.addView(chrome, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT))
        val wv = WebView(this)
        web = wv
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        root.addView(top, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT)
        root.addView(wv, ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        setContentView(root)

        val cm = CookieManager.getInstance()
        cm.setAcceptCookie(true)
        cm.setAcceptThirdPartyCookies(wv, true)
        // the same login cookie TodayTix's own app gives its checkout webview
        cm.setCookie("https://www.todaytix.com", "tt-app-auth=$cookie; Path=/; Secure; SameSite=None")
        cm.flush()
        wv.settings.javaScriptEnabled = true
        wv.settings.domStorageEnabled = true
        // Google Pay inside a WebView needs the Payment Request API switched on (needs an up-to-date Android System WebView)
        if (androidx.webkit.WebViewFeature.isFeatureSupported(androidx.webkit.WebViewFeature.PAYMENT_REQUEST)) {
            androidx.webkit.WebSettingsCompat.setPaymentRequestEnabled(wv.settings, true)
            RequestLog.add("PAY", "Google Pay (Payment Request) enabled")
        } else RequestLog.add("PAY", "WebView too old for Google Pay - update Android System WebView from the Play Store")
        wv.webViewClient = object : WebViewClient() {
            override fun onPageFinished(v: WebView, u: String?) {
                RequestLog.add("PAGE", "loaded " + RequestLog.shortUrl(android.net.Uri.parse(u ?: "")))
                // fill the contact form (name / email / phone) once the React page has rendered it; only empty fields, never card fields
                if (fill != null && u != null && u.contains("todaytix.com/checkout")) v.evaluateJavascript(FILL_JS.replace("__FILL__", fill), null)
            }
            override fun onReceivedHttpError(v: WebView, r: WebResourceRequest, e: android.webkit.WebResourceResponse) {
                RequestLog.add("HTTP", "${e.statusCode} ${r.method} ${RequestLog.shortUrl(r.url)}${if (r.isForMainFrame) " (page)" else ""}")
            }
            override fun onReceivedError(v: WebView, r: WebResourceRequest, e: android.webkit.WebResourceError) {
                RequestLog.add("ERROR", "${e.description} ${r.method} ${RequestLog.shortUrl(r.url)}${if (r.isForMainFrame) " (page)" else ""}")
            }
            override fun shouldOverrideUrlLoading(v: WebView, r: WebResourceRequest): Boolean {
                val u = r.url
                if (u.scheme == "http" || u.scheme == "https") return false
                RequestLog.add("OPEN", "external app for ${u.scheme}: link")
                try { startActivity(Intent(Intent.ACTION_VIEW, u)) } catch (_: Exception) {}
                return true
            }
        }
        wv.loadUrl(url)

        val tick = object : Runnable {
            override fun run() {
                val s = if (expiresAt > 0) (expiresAt - System.currentTimeMillis()) / 1000 else -1
                bar.text = when {
                    expiresAt <= 0 -> "Checkout"
                    s < 0 -> "Hold expired"
                    else -> "Hold expires in " + (s / 60) + ":" + (s % 60).toString().padStart(2, '0')
                }
                h.postDelayed(this, 500)
            }
        }
        tick.run()
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        val w = web
        if (w != null && w.canGoBack()) w.goBack() else super.onBackPressed()
    }

    override fun onStart() { super.onStart(); active = true; startShare() }
    override fun onStop() { super.onStop(); active = false; sharing = false }

    // ---- live view: while the PC dashboard is watching, upload screenshots of the checkout and run the taps / typing it sends back ----
    @Volatile private var sharing = false
    private val wake = Object()
    private fun baseUrl(): String {
        val addr = (getSharedPreferences("cfg", MODE_PRIVATE).getString("addr", "") ?: "").filter { !it.isWhitespace() }
        return (if (addr.startsWith("http://") || addr.startsWith("https://")) addr else "http://$addr").trimEnd('/')
    }
    private fun conn(path: String, post: Boolean, read: Int): java.net.HttpURLConnection {
        val prefs = getSharedPreferences("cfg", MODE_PRIVATE)
        val c = java.net.URL(baseUrl() + path).openConnection() as java.net.HttpURLConnection   // keep-alive: the connection is reused between frames
        c.connectTimeout = 5000; c.readTimeout = read; c.useCaches = false
        c.requestMethod = if (post) "POST" else "GET"; c.doOutput = post
        c.setRequestProperty("ngrok-skip-browser-warning", "1")
        c.setRequestProperty("Authorization", "Bearer " + (prefs.getString("code", "") ?: ""))
        c.setRequestProperty("X-Device", MainActivity.deviceId(this))
        return c
    }
    private fun runAll(r: org.json.JSONObject) {
        val cmds = r.optJSONArray("cmds") ?: return
        if (cmds.length() == 0) return
        for (i in 0 until cmds.length()) { val cmd = cmds.getJSONObject(i); h.post { runCmd(cmd) } }
        h.postDelayed({ synchronized(wake) { wake.notifyAll() } }, 180)   // show the result of a click right away
    }
    private fun startShare() {
        if (sharing) return
        // standalone mode has no PC to share the screen with: only run when an old-mode PC link is saved
        if ((getSharedPreferences("cfg", MODE_PRIVATE).getString("addr", "") ?: "").isBlank()) return
        sharing = true
        // channel 1: clicks/typing from the PC arrive instantly (the PC holds this request open until there is a command)
        Thread {
            while (sharing) {
                try {
                    val c = conn("/phone/cmd", false, 30000)
                    val r = org.json.JSONObject(c.inputStream.bufferedReader().readText())
                    runAll(r)
                } catch (_: Throwable) { try { Thread.sleep(1500) } catch (_: Exception) {} }
            }
        }.start()
        // channel 2: screenshots, only while the dashboard is watching
        Thread {
            var watch = false
            while (sharing) {
                try {
                    var jpg = ByteArray(0); var w = 0; var hh = 0
                    if (watch) {
                        val box = IntArray(2); val out = java.io.ByteArrayOutputStream()
                        val l = java.util.concurrent.CountDownLatch(1)
                        h.post {
                            try {
                                val v = web
                                if (v != null && v.width > 0 && v.height > 0) {
                                    val bm = android.graphics.Bitmap.createBitmap(400, (v.height * 400f / v.width).toInt().coerceAtLeast(1), android.graphics.Bitmap.Config.ARGB_8888)
                                    val loc = IntArray(2); v.getLocationInWindow(loc)
                                    // copy what is really on screen (a plain draw() of a scrolled WebView comes out white below the first screen)
                                    android.view.PixelCopy.request(window, android.graphics.Rect(loc[0], loc[1], loc[0] + v.width, loc[1] + v.height), bm, { res ->
                                        try {
                                            if (res == android.view.PixelCopy.SUCCESS) { bm.compress(android.graphics.Bitmap.CompressFormat.JPEG, 50, out); box[0] = bm.width; box[1] = bm.height }
                                        } catch (_: Throwable) {}
                                        l.countDown()
                                    }, h)
                                } else l.countDown()
                            } catch (_: Throwable) { l.countDown() }
                        }
                        l.await(2, java.util.concurrent.TimeUnit.SECONDS)
                        jpg = out.toByteArray(); w = box[0]; hh = box[1]
                    }
                    val c = conn("/phone/screen", true, 8000)
                    c.setRequestProperty("X-W", w.toString()); c.setRequestProperty("X-H", hh.toString())
                    c.setFixedLengthStreamingMode(jpg.size)
                    c.outputStream.use { it.write(jpg) }
                    val r = org.json.JSONObject(c.inputStream.bufferedReader().readText())
                    watch = r.optBoolean("watch"); runAll(r)
                } catch (_: Throwable) { watch = false; try { Thread.sleep(2000) } catch (_: Exception) {} }
                synchronized(wake) { try { wake.wait(if (watch) 150 else 1000) } catch (_: Exception) {} }
            }
        }.start()
    }

    private fun runCmd(c: org.json.JSONObject) {
        val v = web ?: return
        try {
            when (c.optString("type")) {
                "tap" -> {
                    val x = (c.optDouble("x") * v.width).toFloat(); val y = (c.optDouble("y") * v.height).toFloat()
                    val t = android.os.SystemClock.uptimeMillis()
                    v.dispatchTouchEvent(android.view.MotionEvent.obtain(t, t, android.view.MotionEvent.ACTION_DOWN, x, y, 0))
                    v.dispatchTouchEvent(android.view.MotionEvent.obtain(t, t + 60, android.view.MotionEvent.ACTION_UP, x, y, 0))
                }
                "scroll" -> {
                    // a real finger drag, so it scrolls the page or any inner scroll area like on the phone itself
                    val dist = (c.optDouble("dy") * v.height).toFloat().coerceIn(-v.height * 0.9f, v.height * 0.9f)
                    val x = v.width / 2f; val y0 = v.height / 2f + dist / 2; val t = android.os.SystemClock.uptimeMillis()
                    v.dispatchTouchEvent(android.view.MotionEvent.obtain(t, t, android.view.MotionEvent.ACTION_DOWN, x, y0, 0))
                    for (k in 1..6) h.postDelayed({
                        val n = android.os.SystemClock.uptimeMillis()
                        v.dispatchTouchEvent(android.view.MotionEvent.obtain(t, n, if (k == 6) android.view.MotionEvent.ACTION_UP else android.view.MotionEvent.ACTION_MOVE, x, y0 - dist * k / 6, 0))
                    }, 25L * k)
                }
                "text" -> {
                    val ev = android.view.KeyCharacterMap.load(android.view.KeyCharacterMap.VIRTUAL_KEYBOARD).getEvents(c.optString("text").toCharArray())
                    ev?.forEach { v.dispatchKeyEvent(it) }
                }
                "cvv" -> {
                    // fill the page's security-code input directly (React-safe setter), falling back to key events if it can't be found
                    val code = c.optString("text")
                    val js = "(function(v){function docs(d,o){o.push(d);var f=d.querySelectorAll('iframe');for(var i=0;i<f.length;i++){try{if(f[i].contentDocument)docs(f[i].contentDocument,o)}catch(e){}}return o}" +
                        "var all=docs(document,[]);for(var i=0;i<all.length;i++){var e=all[i].getElementById('encryptedSecurityCode')||all[i].querySelector('input[name=encryptedSecurityCode],input[autocomplete=cc-csc]');" +
                        "if(e){e.focus();Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(e,v);e.dispatchEvent(new Event('input',{bubbles:true}));e.dispatchEvent(new Event('change',{bubbles:true}));return 'ok'}}return 'none'})(" + org.json.JSONObject.quote(code) + ")"
                    v.evaluateJavascript(js) { r ->
                        if (r == null || !r.contains("ok")) {
                            val ev = android.view.KeyCharacterMap.load(android.view.KeyCharacterMap.VIRTUAL_KEYBOARD).getEvents(code.toCharArray())
                            ev?.forEach { v.dispatchKeyEvent(it) }
                        }
                    }
                }
                "pay" -> v.evaluateJavascript("(function(){var b=[].slice.call(document.querySelectorAll('button,[role=button],input[type=submit]')).filter(function(x){return !x.disabled&&/^(pay|complete|place order|confirm)/i.test((x.innerText||x.value||'').trim())});if(b.length){b[b.length-1].click();return 'ok'}return 'none'})()", null)
                "key" -> {
                    val k = when (c.optString("key")) { "enter" -> android.view.KeyEvent.KEYCODE_ENTER; "backspace" -> android.view.KeyEvent.KEYCODE_DEL; "tab" -> android.view.KeyEvent.KEYCODE_TAB; else -> 0 }
                    if (k != 0) { v.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, k)); v.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_UP, k)) }
                }
            }
        } catch (_: Throwable) {}
    }

    override fun onDestroy() {
        h.removeCallbacksAndMessages(null)
        super.onDestroy()
    }
}
