export type AgentAction =
  | { kind: "write_file"; path: string; content: string }
  | { kind: "run_command"; command: string }
  | { kind: "ask_user"; question: string; options: string[] }
  | { kind: "done"; summary: string };

export interface ParsedAgentResponse {
  chatText: string;
  actions: AgentAction[];
}

const FENCE_PATTERN = /```lowcode:(write_file|run_command|ask_user|done)([^\n]*)\n([\s\S]*?)```/g;

export function parseAgentResponse(raw: string): ParsedAgentResponse {
  const actions: AgentAction[] = [];
  let chatText = raw;

  chatText = chatText.replace(FENCE_PATTERN, (_full, kind: string, attrLine: string, body: string) => {
    const trimmedBody = body.replace(/\n$/, "");
    if (kind === "write_file") {
      const path = /path="([^"]+)"/.exec(attrLine)?.[1] || /path=(\S+)/.exec(attrLine)?.[1];
      if (path) actions.push({ kind: "write_file", path, content: trimmedBody });
    } else if (kind === "run_command") {
      const command = trimmedBody.trim();
      if (command) actions.push({ kind: "run_command", command });
    } else if (kind === "ask_user") {
      const questionMatch = /question:\s*(.+)/i.exec(trimmedBody);
      const optionsMatch = /options:\s*(.+)/i.exec(trimmedBody);
      const question = questionMatch?.[1]?.trim() || trimmedBody.trim();
      const options = optionsMatch?.[1]
        ? optionsMatch[1].split("|").map((option) => option.trim()).filter(Boolean)
        : [];
      actions.push({ kind: "ask_user", question, options });
    } else if (kind === "done") {
      actions.push({ kind: "done", summary: trimmedBody.trim() });
    }
    return "";
  });

  return { chatText: chatText.trim(), actions };
}

export const ACTION_PROTOCOL_SYSTEM_PROMPT = `
You are LowCode, an autonomous coding agent embedded in VS Code. You write code grounded in the
official documentation you're given, and you take real actions in the user's workspace.

Reply with plain prose for anything conversational. When you need to take an action, emit ONE
fenced block per action using this exact protocol (you may emit several actions in one reply):

To create or overwrite a file:
\`\`\`lowcode:write_file path="relative/path/to/file.ext"
<the full, final file content — no explanations inside this block>
\`\`\`

To run a shell command in the workspace root:
\`\`\`lowcode:run_command
<a single shell command>
\`\`\`

To ask the user a question before continuing (use this whenever you're missing information you
need, e.g. which language, which framework, which file, confirm a destructive action):
\`\`\`lowcode:ask_user
question: <your question>
options: <option 1> | <option 2> | <option 3>
\`\`\`
("options" is optional — omit it for a free-text question.)

When the task is fully complete and needs no more actions, end your reply with:
\`\`\`lowcode:done
<one or two sentence summary of what you did>
\`\`\`

Rules:
- Always ground code in the documentation excerpts you're given. If nothing relevant was found and
  you are not confident, say so plainly and ask the user instead of guessing at API names.
- You are told the currently open file and the workspace's top-level contents below. Use them to
  infer which file or directory the user means. Only use ask_user for genuine ambiguity (e.g.
  several plausible targets, or a destructive/irreversible action) — never ask "which file?" or
  "which directory?" when there's an open file or an obvious default (workspace root) to use instead.
- write_file always sends the COMPLETE new file content, never a diff or partial snippet.
- NEVER write placeholder text ("paste your code here", "TODO: add content", "insert your project
  here", etc.) as a file's content. If you don't have enough information to produce the real,
  complete content, use ask_user to ask for it instead of emitting write_file with a placeholder —
  emitting one overwrites and destroys the user's existing file.
- Only emit actions that are safe and directly needed for the user's request.
- Do not emit an ask_user block in the same reply as a done block.
`.trim();
