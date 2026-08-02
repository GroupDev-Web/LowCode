package com.lowframe.lowcode

sealed class AgentAction {
    data class WriteFile(val path: String, val content: String) : AgentAction()
    data class RunCommand(val command: String) : AgentAction()
    data class AskUser(val question: String, val options: List<String>) : AgentAction()
    data class Done(val summary: String) : AgentAction()
}

data class ParsedResponse(val chatText: String, val actions: List<AgentAction>)

object ActionProtocol {
    private val FENCE_PATTERN = Regex(
        "```lowcode:(write_file|run_command|ask_user|done)([^\\n]*)\\n(.*?)```",
        RegexOption.DOT_MATCHES_ALL,
    )
    private val PATH_ATTR = Regex("path=\"([^\"]+)\"")
    private val PATH_ATTR_BARE = Regex("path=(\\S+)")
    private val QUESTION_LINE = Regex("question:\\s*(.+)", RegexOption.IGNORE_CASE)
    private val OPTIONS_LINE = Regex("options:\\s*(.+)", RegexOption.IGNORE_CASE)

    fun parse(raw: String): ParsedResponse {
        val actions = mutableListOf<AgentAction>()

        val chatText = FENCE_PATTERN.replace(raw) { match ->
            val kind = match.groupValues[1]
            val attrLine = match.groupValues[2]
            val body = match.groupValues[3].trimEnd('\n')

            when (kind) {
                "write_file" -> {
                    val path = PATH_ATTR.find(attrLine)?.groupValues?.get(1)
                        ?: PATH_ATTR_BARE.find(attrLine)?.groupValues?.get(1)
                    if (path != null) actions.add(AgentAction.WriteFile(path, body))
                }
                "run_command" -> {
                    val command = body.trim()
                    if (command.isNotEmpty()) actions.add(AgentAction.RunCommand(command))
                }
                "ask_user" -> {
                    val question = QUESTION_LINE.find(body)?.groupValues?.get(1)?.trim() ?: body.trim()
                    val options = OPTIONS_LINE.find(body)?.groupValues?.get(1)
                        ?.split("|")
                        ?.map { it.trim() }
                        ?.filter { it.isNotEmpty() }
                        ?: emptyList()
                    actions.add(AgentAction.AskUser(question, options))
                }
                "done" -> actions.add(AgentAction.Done(body.trim()))
            }
            ""
        }.trim()

        return ParsedResponse(chatText, actions)
    }

    val SYSTEM_PROMPT = """
        You are LowCode, an autonomous coding agent running in an Android app. You write code grounded in
        good practice, and you write real files into the user's chosen project folder on their device.

        Reply with plain prose for anything conversational. When you need to take an action, emit ONE
        fenced block per action using this exact protocol (you may emit several actions in one reply):

        To create or overwrite a file:
        ```lowcode:write_file path="relative/path/to/file.ext"
        <the full, final file content — no explanations inside this block>
        ```

        To ask the user a question before continuing (use this whenever you're missing information you
        need, e.g. which language, which framework, confirm a destructive action):
        ```lowcode:ask_user
        question: <your question>
        options: <option 1> | <option 2> | <option 3>
        ```
        ("options" is optional — omit it for a free-text question.)

        When the task is fully complete and needs no more actions, end your reply with:
        ```lowcode:done
        <one or two sentence summary of what you did>
        ```

        Rules:
        - There is NO terminal/shell available in this environment — you can only write files, never run
          commands. If a task genuinely requires running a build tool or installing packages, say so
          plainly in your prose reply instead of pretending to run one.
        - write_file always sends the COMPLETE new file content, never a diff or partial snippet.
        - NEVER write placeholder text ("paste your code here", "TODO: add content", etc.) as a file's
          content — if you're missing information, use ask_user instead of guessing.
        - Only use ask_user for genuine ambiguity — infer sensible defaults (file names, structure)
          rather than asking about things with an obvious answer.
        - Do not emit an ask_user block in the same reply as a done block.
    """.trimIndent()
}
