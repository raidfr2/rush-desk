package com.rush.checkout

import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.graphics.Typeface
import android.os.Bundle
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView

class LogActivity : Activity() {
    private lateinit var text: TextView

    override fun onCreate(b: Bundle?) {
        super.onCreate(b)
        RequestLog.init(this)
        setTitle("Request log")
        val pad = (12 * resources.displayMetrics.density).toInt()
        text = TextView(this).apply { typeface = Typeface.MONOSPACE; textSize = 12f; setTextIsSelectable(true) }
        val refresh = Button(this).apply { this.text = "Refresh"; setOnClickListener { show() } }
        val copy = Button(this).apply {
            this.text = "Copy"
            setOnClickListener {
                getSystemService(ClipboardManager::class.java).setPrimaryClip(ClipData.newPlainText("Rush log", RequestLog.text()))
            }
        }
        val clear = Button(this).apply { this.text = "Clear"; setOnClickListener { RequestLog.clear(); show() } }
        val bar = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL }
        bar.addView(refresh); bar.addView(copy); bar.addView(clear)
        val scroll = ScrollView(this).apply { addView(text) }
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(pad, pad, pad, pad) }
        root.addView(bar)
        root.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f))
        setContentView(root)
        show()
    }

    override fun onResume() { super.onResume(); show() }

    private fun show() {
        text.text = RequestLog.text().ifEmpty { "No requests logged yet." }
    }
}
