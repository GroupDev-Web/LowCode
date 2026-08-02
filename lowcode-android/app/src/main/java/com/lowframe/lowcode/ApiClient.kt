package com.lowframe.lowcode

import org.json.JSONArray
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.nio.charset.StandardCharsets

class ApiException(message: String, val status: Int) : Exception(message)

/** Minimal client for the LowFrame auth/agent backend — same account system as the website and VS Code extension. */
object ApiClient {

    private const val BASE_URL = "https://lowframe-auth.897mmo0216.workers.dev"

    private fun request(path: String, method: String, token: String? = null, body: JSONObject? = null): JSONObject {
        val url = URL("$BASE_URL/${path.trimStart('/')}")
        val connection = url.openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.connectTimeout = 20_000
            connection.readTimeout = 90_000
            if (token != null) connection.setRequestProperty("Authorization", "Bearer $token")
            if (body != null) {
                connection.setRequestProperty("Content-Type", "application/json")
                connection.doOutput = true
                OutputStreamWriter(connection.outputStream, StandardCharsets.UTF_8).use { it.write(body.toString()) }
            }

            val status = connection.responseCode
            val stream = if (status in 200..299) connection.inputStream else connection.errorStream
            val text = stream?.bufferedReader(StandardCharsets.UTF_8)?.use { it.readText() } ?: "{}"
            val json = try {
                JSONObject(text)
            } catch (_: Exception) {
                JSONObject()
            }

            if (status !in 200..299) {
                throw ApiException(json.optString("error", "Request failed ($status)"), status)
            }
            return json
        } finally {
            connection.disconnect()
        }
    }

    fun login(email: String, password: String): Pair<JSONObject, String> {
        val response = request("login", "POST", body = JSONObject().put("email", email).put("password", password))
        return response.getJSONObject("user") to response.getString("sessionToken")
    }

    fun signup(email: String, username: String, password: String): JSONObject {
        return request(
            "signup",
            "POST",
            body = JSONObject().put("email", email).put("username", username).put("password", password),
        )
    }

    fun me(token: String): JSONObject {
        return request("me", "GET", token = token).getJSONObject("user")
    }

    fun agentChat(token: String, messages: List<Pair<String, String>>): String {
        val array = JSONArray()
        for ((role, content) in messages) {
            array.put(JSONObject().put("role", role).put("content", content))
        }
        val response = request(
            "agent-chat",
            "POST",
            token = token,
            body = JSONObject().put("messages", array).put("model", "lowcode-agent"),
        )
        return response.getString("answer")
    }
}
