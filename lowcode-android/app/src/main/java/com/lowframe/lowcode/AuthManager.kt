package com.lowframe.lowcode

import android.content.Context
import org.json.JSONObject

class AuthManager(context: Context) {
    private val prefs = context.getSharedPreferences("lowcode_auth", Context.MODE_PRIVATE)

    var token: String? = prefs.getString("session_token", null)
        private set
    var username: String? = prefs.getString("username", null)
        private set

    val isLoggedIn: Boolean get() = token != null

    /** Verifies the stored token is still valid; clears it if not. Call once at startup. */
    fun restoreSession(): Boolean {
        val savedToken = token ?: return false
        return try {
            val user = ApiClient.me(savedToken)
            username = user.optString("username")
            true
        } catch (_: Exception) {
            clear()
            false
        }
    }

    fun login(email: String, password: String) {
        val (user, sessionToken) = ApiClient.login(email, password)
        store(sessionToken, user)
    }

    fun signup(email: String, username: String, password: String): Boolean {
        val response = ApiClient.signup(email, username, password)
        return response.optBoolean("verificationRequired", false)
    }

    fun logout() {
        clear()
    }

    fun requireToken(): String = token ?: throw IllegalStateException("Not logged in.")

    private fun store(sessionToken: String, user: JSONObject) {
        token = sessionToken
        username = user.optString("username")
        prefs.edit()
            .putString("session_token", sessionToken)
            .putString("username", username)
            .apply()
    }

    private fun clear() {
        token = null
        username = null
        prefs.edit().clear().apply()
    }
}
