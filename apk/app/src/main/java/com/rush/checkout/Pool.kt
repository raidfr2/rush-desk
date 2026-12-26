package com.rush.checkout

import org.json.JSONObject

/**
 * Every account on the phone: a plan show is asked on this phone's own account and all the others from the cloud list at the
 * same time, the way Rush Desk does on the PC. Each account that lands a hold keeps its own login for the checkout.
 * The list is read once in a while, not on every try.
 */
object Pool {
    private var at = 0L
    private var all: List<JSONObject> = emptyList()

    /** Every account other than the one logged in on this phone, in random order, as editable sessions. */
    @Synchronized fun others(maxAgeMs: Long = 5 * 60_000L): List<MutableMap<String, String>> {
        if (System.currentTimeMillis() - at > maxAgeMs || all.isEmpty()) {
            val l = CloudAccounts.listFull()
            all = (0 until l.length()).map { l.getJSONObject(it) }
            at = System.currentTimeMillis()
        }
        val me = Tt.email.lowercase()
        return all.filter { it.optString("email").lowercase() != me && it.optBoolean("active", true) && it.optString("use", "both") != "lottery"
                && it.optString("customerId").isNotEmpty() && (it.optString("accessToken").isNotEmpty() || it.optString("refreshToken").isNotEmpty()) }
            .shuffled().map { a ->
                mutableMapOf("email" to a.optString("email").lowercase(), "name" to a.optString("name"), "customerId" to a.optString("customerId"),
                    "accessToken" to a.optString("accessToken"), "refreshToken" to a.optString("refreshToken"),
                    "expiresAt" to a.optLong("expiresAt", 0).toString(), "anonId" to a.optString("anonId"), "pickupName" to a.optString("name"))
            }
    }
}
