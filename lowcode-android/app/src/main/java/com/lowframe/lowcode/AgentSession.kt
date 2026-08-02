package com.lowframe.lowcode

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext

interface AgentHost {
    fun postAssistantText(text: String)
    fun postStatus(text: String)
    suspend fun askQuestion(question: String, options: List<String>): String
    suspend fun requestApproval(title: String, detail: String): Boolean
}

private const val MAX_ITERATIONS = 12

class AgentSession(
    private val auth: AuthManager,
    private val storage: ProjectStorage,
    private val host: AgentHost,
) {
    private val history = mutableListOf<Pair<String, String>>() // role to content

    fun reset() {
        history.clear()
    }

    suspend fun handleUserMessage(text: String) {
        try {
            history.add("user" to text)
            runLoop()
        } catch (error: Exception) {
            host.postAssistantText("Something went wrong: ${error.message}")
        } finally {
            host.postStatus("")
        }
    }

    private suspend fun runLoop() {
        val contextNote = buildContextNote()
        var iterations = 0

        while (iterations++ < MAX_ITERATIONS) {
            host.postStatus("Thinking…")
            val raw = try {
                val messages = listOf("system" to (ActionProtocol.SYSTEM_PROMPT + contextNote)) + history
                withContext(Dispatchers.IO) { ApiClient.agentChat(auth.requireToken(), messages) }
            } catch (error: Exception) {
                host.postAssistantText("Something went wrong talking to LowCode's backend: ${error.message}")
                return
            }

            history.add("assistant" to raw)
            val parsed = ActionProtocol.parse(raw)
            if (parsed.chatText.isNotEmpty()) host.postAssistantText(parsed.chatText)

            val done = parsed.actions.any { it is AgentAction.Done }
            val actionable = parsed.actions.filterNot { it is AgentAction.Done }

            if (actionable.isEmpty()) {
                host.postStatus("")
                return
            }

            for (action in actionable) {
                history.add("user" to executeAction(action))
            }

            if (done) {
                host.postStatus("")
                return
            }
        }

        host.postAssistantText("Stopped after a long run of actions — let me know if you want me to keep going.")
        host.postStatus("")
    }

    private suspend fun executeAction(action: AgentAction): String {
        return when (action) {
            is AgentAction.AskUser -> {
                host.postStatus("")
                val answer = host.askQuestion(action.question, action.options)
                "[User answered] ${action.question} → $answer"
            }

            is AgentAction.RunCommand -> {
                "[Command unavailable] There is no shell in this Android app — \"${action.command}\" was not run. " +
                    "Only write_file is available here."
            }

            is AgentAction.WriteFile -> {
                val existing = try {
                    storage.readFile(action.path)
                } catch (_: Exception) {
                    null
                }

                if (looksLikeAccidentalWipe(existing, action.content)) {
                    "[Write blocked] ${action.path} was NOT touched — the replacement content " +
                        "(${action.content.length} chars) looks like a placeholder instead of real content " +
                        "for the existing ${existing!!.length}-char file. Re-send the COMPLETE real content, " +
                        "or ask the user for what's missing."
                } else {
                    val approved = host.requestApproval(
                        if (existing != null) "Overwrite ${action.path}" else "Create ${action.path}",
                        previewContent(action.content),
                    )
                    if (!approved) {
                        "[Action rejected by user] write_file ${action.path} was not applied."
                    } else {
                        host.postStatus("${if (existing != null) "Editing" else "Creating"} ${action.path}…")
                        try {
                            withContext(Dispatchers.IO) { storage.writeFile(action.path, action.content) }
                            "[File written] ${action.path} (${action.content.lines().size} lines)."
                        } catch (error: Exception) {
                            "[Write failed] ${action.path}: ${error.message}"
                        }
                    }
                }
            }

            is AgentAction.Done -> ""
        }
    }

    private fun buildContextNote(): String {
        val root = storage.rootName
            ?: return "\n\nNote: no project folder is selected yet, so write_file is unavailable right now. " +
                "Tell the user to pick a project folder first."
        val entries = storage.listTopLevel()
        val listing = if (entries.isEmpty()) "(empty)" else entries.joinToString(", ")
        return "\n\nProject folder: \"$root\". Top-level contents: $listing. " +
            "Use this to infer paths instead of asking which folder to use."
    }
}

private fun previewContent(content: String, maxChars: Int = 2000): String {
    return if (content.length > maxChars) {
        content.take(maxChars) + "\n… (${content.length - maxChars} more characters)"
    } else {
        content
    }
}

private val PLACEHOLDER_PATTERNS = listOf(
    Regex("paste (your|the) (code|project|file|content)", RegexOption.IGNORE_CASE),
    Regex("insert (your|the) (code|content) here", RegexOption.IGNORE_CASE),
    Regex("add (your|the) (code|content) here", RegexOption.IGNORE_CASE),
    Regex("\\btodo:?\\s*(paste|fill|add)\\b", RegexOption.IGNORE_CASE),
    Regex("\\[(your code|content) (goes )?here\\]", RegexOption.IGNORE_CASE),
)

/** Guards against the model overwriting a real, existing file with a lazy placeholder. */
private fun looksLikeAccidentalWipe(existing: String?, next: String): Boolean {
    if (existing == null) return false
    val trimmedExisting = existing.trim()
    val trimmedNext = next.trim()
    if (trimmedExisting.length < 40) return false
    if (PLACEHOLDER_PATTERNS.any { it.containsMatchIn(trimmedNext) }) return true
    return trimmedNext.length < 20 && trimmedNext.length < trimmedExisting.length * 0.1
}
