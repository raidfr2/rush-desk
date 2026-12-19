package com.rush.checkout

import org.json.JSONObject

/**
 * Priority on the phone: a show with Priority 10 is asked on 10 accounts at the same time (this phone's own account and 9 more
 * taken from the cloud list), the way Rush Desk does on the PC. Each account that lands a hold keeps its own login for the checkout.
 * The list is read once in a while, not on every try.
 */
object Pool {
    private var at = 0L
    private var all: List<JSONObject> = emptyList()

    /** Up to n accounts other than the one logged in on this phone, picked at random, as editable sessions. */
    @Synchronized fun pick(n: Int, maxAgeMs: Long = 5 * 60_000L): List<MutableMap<String, String>> {
        if (n <= 0) return emptyList()
        if (System.currentTimeMillis() - at > maxAgeMs || all.isEmpty()) {
            val l = CloudAccounts.listFull()
            all = (0 until l.length()).map { l.getJSONObject(it) }
            at = System.currentTimeMillis()
        }
        val me = Tt.email.lowercase()
        return all.filter { it.optString("email").lowercase() != me && it.optBoolean("active", true) && it.optString("use", "both") != "lottery"
                && it.optString("customerId").isNotEmpty() && (it.optString("accessToken").isNotEmpty() || it.optString("refreshToken").isNotEmpty()) }
            .shuffled().take(n).map { a ->
                mutableMapOf("email" to a.optString("email").lowercase(), "name" to a.optString("name"), "customerId" to a.optString("customerId"),
                    "accessToken" to a.optString("accessToken"), "refreshToken" to a.optString("refreshToken"),
                    "expiresAt" to a.optLong("expiresAt", 0).toString(), "anonId" to a.optString("anonId"), "pickupName" to a.optString("name"))
            }
    }
}
