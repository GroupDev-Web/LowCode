package com.lowframe.lowcode

import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.ScrollView
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import kotlin.coroutines.resume

class MainActivity : AppCompatActivity() {

    private lateinit var auth: AuthManager
    private lateinit var storage: ProjectStorage
    private lateinit var session: AgentSession

    private lateinit var loginView: View
    private lateinit var chatView: View
    private lateinit var loginEmail: EditText
    private lateinit var loginPassword: EditText
    private lateinit var authMessage: TextView
    private lateinit var toggleSignup: TextView
    private lateinit var signupSection: View
    private lateinit var signupUsername: EditText
    private lateinit var signupEmail: EditText
    private lateinit var signupPassword: EditText
    private lateinit var accountLabel: TextView
    private lateinit var projectLabel: TextView
    private lateinit var messagesContainer: LinearLayout
    private lateinit var messagesScroll: ScrollView
    private lateinit var busyIndicator: ProgressBar
    private lateinit var busyLabel: TextView
    private lateinit var composerInput: EditText
    private lateinit var sendButton: Button

    private val folderPicker = registerForActivityResult(ActivityResultContracts.OpenDocumentTree()) { uri: Uri? ->
        if (uri != null) {
            storage.setTree(uri)
            updateProjectLabel()
        }
    }

    private val agentHost = object : AgentHost {
        override fun postAssistantText(text: String) {
            addBubble("assistant", text)
        }

        override fun postStatus(text: String) {
            val busy = text.isNotEmpty()
            busyIndicator.visibility = if (busy) View.VISIBLE else View.GONE
            busyLabel.visibility = if (busy) View.VISIBLE else View.GONE
            busyLabel.text = text
        }

        override suspend fun askQuestion(question: String, options: List<String>): String =
            suspendCancellableCoroutine { cont ->
                showQuestionDialog(question, options) { answer ->
                    if (cont.isActive) cont.resume(answer)
                }
            }

        override suspend fun requestApproval(title: String, detail: String): Boolean =
            suspendCancellableCoroutine { cont ->
                showApprovalDialog(title, detail) { approved ->
                    if (cont.isActive) cont.resume(approved)
                }
            }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        auth = AuthManager(this)
        storage = ProjectStorage(this)
        session = AgentSession(auth, storage, agentHost)

        bindViews()
        wireLogin()
        wireChat()

        if (auth.isLoggedIn) {
            showChat()
            lifecycleScope.launch {
                val stillValid = withContext(Dispatchers.IO) { auth.restoreSession() }
                if (!stillValid) showLogin() else updateAccountLabel()
            }
        } else {
            showLogin()
        }
    }

    private fun bindViews() {
        loginView = findViewById(R.id.loginView)
        chatView = findViewById(R.id.chatView)
        loginEmail = findViewById(R.id.loginEmail)
        loginPassword = findViewById(R.id.loginPassword)
        authMessage = findViewById(R.id.authMessage)
        toggleSignup = findViewById(R.id.toggleSignup)
        signupSection = findViewById(R.id.signupSection)
        signupUsername = findViewById(R.id.signupUsername)
        signupEmail = findViewById(R.id.signupEmail)
        signupPassword = findViewById(R.id.signupPassword)
        accountLabel = findViewById(R.id.accountLabel)
        projectLabel = findViewById(R.id.projectLabel)
        messagesContainer = findViewById(R.id.messagesContainer)
        messagesScroll = findViewById(R.id.messagesScroll)
        busyIndicator = findViewById(R.id.busyIndicator)
        busyLabel = findViewById(R.id.busyLabel)
        composerInput = findViewById(R.id.composerInput)
        sendButton = findViewById(R.id.sendButton)
    }

    private fun wireLogin() {
        findViewById<Button>(R.id.loginButton).setOnClickListener {
            val email = loginEmail.text.toString().trim()
            val password = loginPassword.text.toString()
            authMessage.text = ""
            lifecycleScope.launch {
                try {
                    withContext(Dispatchers.IO) { auth.login(email, password) }
                    showChat()
                } catch (error: Exception) {
                    authMessage.text = error.message ?: "Login failed."
                }
            }
        }

        toggleSignup.setOnClickListener {
            val show = signupSection.visibility != View.VISIBLE
            signupSection.visibility = if (show) View.VISIBLE else View.GONE
            toggleSignup.text = if (show) "Hide sign up" else "Create an account instead"
        }

        findViewById<Button>(R.id.signupButton).setOnClickListener {
            val email = signupEmail.text.toString().trim()
            val username = signupUsername.text.toString().trim()
            val password = signupPassword.text.toString()
            authMessage.text = ""
            lifecycleScope.launch {
                try {
                    val verificationRequired = withContext(Dispatchers.IO) { auth.signup(email, username, password) }
                    authMessage.setTextColor(Color.parseColor("#4ade80"))
                    authMessage.text = if (verificationRequired) {
                        "Account created. Check your email to verify it, then log in."
                    } else {
                        "Account created. You can log in now."
                    }
                } catch (error: Exception) {
                    authMessage.setTextColor(Color.parseColor("#f87171"))
                    authMessage.text = error.message ?: "Sign up failed."
                }
            }
        }
    }

    private fun wireChat() {
        findViewById<Button>(R.id.folderButton).setOnClickListener { folderPicker.launch(null) }

        findViewById<Button>(R.id.newSessionButton).setOnClickListener {
            session.reset()
            messagesContainer.removeAllViews()
        }

        findViewById<Button>(R.id.logoutButton).setOnClickListener {
            auth.logout()
            session.reset()
            messagesContainer.removeAllViews()
            showLogin()
        }

        sendButton.setOnClickListener { sendMessage() }
    }

    private fun sendMessage() {
        val text = composerInput.text.toString().trim()
        if (text.isEmpty()) return

        if (storage.treeUri == null) {
            addBubble("assistant", "Pick a project folder first (tap \"Folder\" above) so I have somewhere to write files.")
            return
        }

        composerInput.setText("")
        addBubble("user", text)
        sendButton.isEnabled = false
        lifecycleScope.launch {
            session.handleUserMessage(text)
            sendButton.isEnabled = true
        }
    }

    private fun showLogin() {
        loginView.visibility = View.VISIBLE
        chatView.visibility = View.GONE
    }

    private fun showChat() {
        loginView.visibility = View.GONE
        chatView.visibility = View.VISIBLE
        updateAccountLabel()
        updateProjectLabel()
    }

    private fun updateAccountLabel() {
        accountLabel.text = auth.username?.let { "Signed in as $it" } ?: ""
    }

    private fun updateProjectLabel() {
        val root = storage.rootName
        projectLabel.text = if (root != null) {
            "Project: $root"
        } else {
            "No project folder selected — tap Folder to choose one (e.g. a \"LowCode\" folder under Downloads)"
        }
    }

    // ---------------------------------------------------------------------
    // Chat bubbles
    // ---------------------------------------------------------------------

    private fun addBubble(role: String, text: String) {
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            ).apply { topMargin = dp(10) }
            gravity = if (role == "user") Gravity.END else Gravity.START
        }

        val bubble = TextView(this).apply {
            this.text = text
            setTextColor(Color.WHITE)
            textSize = 14f
            setPadding(dp(11), dp(9), dp(11), dp(9))
            background = ContextCompat.getDrawable(
                this@MainActivity,
                if (role == "user") R.drawable.bg_bubble_user else R.drawable.bg_bubble_assistant,
            )
            maxWidth = (resources.displayMetrics.widthPixels * 0.82).toInt()
        }

        row.addView(bubble)
        messagesContainer.addView(row)
        scrollToBottom()
    }

    private fun addSystemNote(text: String) {
        val note = TextView(this).apply {
            this.text = text
            setTextColor(Color.parseColor("#7a7a85"))
            textSize = 12f
            setPadding(dp(2), dp(6), dp(2), dp(2))
        }
        messagesContainer.addView(note)
        scrollToBottom()
    }

    private fun scrollToBottom() {
        messagesScroll.post { messagesScroll.fullScroll(View.FOCUS_DOWN) }
    }

    // ---------------------------------------------------------------------
    // Dialogs (ask_user / write_file approval)
    // ---------------------------------------------------------------------

    private fun showQuestionDialog(question: String, options: List<String>, onAnswer: (String) -> Unit) {
        addSystemNote("LowCode is asking:")

        val container = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(12), dp(20), dp(4))
        }

        container.addView(
            TextView(this).apply {
                text = question
                setTextColor(Color.WHITE)
                textSize = 15f
                setPadding(0, 0, 0, dp(14))
            },
        )

        var resolved = false
        val dialog = AlertDialog.Builder(this).setView(container).setCancelable(false).create()

        fun answer(value: String) {
            if (resolved || value.isBlank()) return
            resolved = true
            dialog.dismiss()
            addBubble("user", value)
            onAnswer(value)
        }

        for (option in options) {
            container.addView(
                Button(this).apply {
                    text = option
                    isAllCaps = false
                    layoutParams = LinearLayout.LayoutParams(
                        LinearLayout.LayoutParams.MATCH_PARENT,
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                    ).apply { topMargin = dp(6) }
                    setOnClickListener { answer(option) }
                },
            )
        }

        if (options.isNotEmpty()) {
            container.addView(
                TextView(this).apply {
                    text = "Or type your own answer:"
                    setTextColor(Color.parseColor("#7a7a85"))
                    textSize = 12f
                    setPadding(0, dp(12), 0, dp(4))
                },
            )
        }

        val inputRow = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT,
            )
        }
        val input = EditText(this).apply {
            hint = "Type your answer…"
            setTextColor(Color.WHITE)
            setHintTextColor(Color.parseColor("#7a7a85"))
            background = ContextCompat.getDrawable(this@MainActivity, R.drawable.bg_input)
            setPadding(dp(10), dp(8), dp(10), dp(8))
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
        }
        inputRow.addView(input)
        inputRow.addView(
            Button(this).apply {
                text = "Send"
                isAllCaps = false
                layoutParams = LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                    LinearLayout.LayoutParams.WRAP_CONTENT,
                ).apply { marginStart = dp(8) }
                setOnClickListener { answer(input.text.toString().trim()) }
            },
        )
        container.addView(inputRow)

        dialog.show()
    }

    private fun showApprovalDialog(title: String, detail: String, onDecision: (Boolean) -> Unit) {
        val scroll = ScrollView(this).apply {
            setPadding(dp(20), dp(8), dp(20), dp(4))
        }
        val detailView = TextView(this).apply {
            text = detail
            setTextColor(Color.parseColor("#c8c8d4"))
            textSize = 12f
            typeface = android.graphics.Typeface.MONOSPACE
            setBackgroundColor(Color.parseColor("#15151d"))
            setPadding(dp(10), dp(10), dp(10), dp(10))
        }
        scroll.addView(detailView)
        scroll.layoutParams = LinearLayout.LayoutParams(
            LinearLayout.LayoutParams.MATCH_PARENT,
            dp(220),
        )

        var resolved = false
        val dialog = AlertDialog.Builder(this)
            .setTitle(title)
            .setView(scroll)
            .setCancelable(false)
            .setPositiveButton("Approve") { _, _ ->
                if (!resolved) {
                    resolved = true
                    onDecision(true)
                }
            }
            .setNegativeButton("Reject") { _, _ ->
                if (!resolved) {
                    resolved = true
                    onDecision(false)
                }
            }
            .create()
        dialog.show()
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()
}
