package com.rush.checkout

import android.content.Context
import android.content.Intent
import android.net.Uri

/** Opens a hold's checkout in the real TodayTix app instead of this app's own WebView. Falls back to the WebView when off / not installed. */
object Tx {
    const val PKG = "com.todaytix.TodayTix"
    /** Holds always open in this app's own checkout: opening them in the TodayTix app is no longer offered. */
    fun enabled(@Suppress("UNUSED_PARAMETER") c: Context) = false
    fun set(c: Context, on: Boolean) { c.applicationContext.getSharedPreferences("cfg", Context.MODE_PRIVATE).edit().putBoolean("usetx", on).apply() }
    fun installed(c: Context) = try { c.packageManager.getPackageInfo(PKG, 0); true } catch (_: Exception) { false }

    /** "Log in to TodayTix": asks the patched TodayTix to sign into this app's account and open. Null when that build is not installed. */
    fun loginIntent(c: Context): Intent? {
        if (!installed(c)) return null
        val i = Intent(Intent.ACTION_VIEW, Uri.parse("ttrush://login")).setPackage(PKG)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        return if (c.packageManager.resolveActivity(i, 0) == null) null else i
    }

    /** A VIEW intent for the TodayTix app, or null when the option is off, the app is not installed, or it is not the patched build.
     *  The stock app has no screen that accepts a hold, so this needs the patched TodayTix (it adds ttrush://hold?id=<holdId>,
     *  which loads that hold with the app's own login and opens the app's own checkout). resolveActivity is null for the stock app,
     *  so everything falls back to the built-in checkout instead of crashing. */
    fun intent(c: Context, url: String): Intent? {
        if (!enabled(c) || !installed(c)) return null
        val id = try { Uri.parse(url).getQueryParameter("holdId") } catch (_: Exception) { null }
        if (id.isNullOrEmpty() || !id.all { it.isDigit() }) return null
        val i = Intent(Intent.ACTION_VIEW, Uri.parse("ttrush://hold?id=$id")).setPackage(PKG)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        if (c.packageManager.resolveActivity(i, 0) == null) return null
        // hand the patched TodayTix this app's login (access token + e-mail, explicit package): it signs itself into the same account, no separate login
        Tt.sessionForTx()?.let { i.putExtra("token", it.first).putExtra("exp", it.second).putExtra("email", Tt.email) }
        return i
    }
}
