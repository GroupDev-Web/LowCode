import * as vscode from "vscode";
import * as api from "../api/lowframeClient";
import type { AuthManager } from "../auth/authManager";
import type { ChatTurn, PermissionMode } from "../types";
import { ACTION_PROTOCOL_SYSTEM_PROMPT, parseAgentResponse, type AgentAction } from "./actionProtocol";
import { formatDocsForPrompt, lookupDocs } from "./docs";
import { detectMentionedLanguage, detectWorkspaceLanguages } from "./languageDetect";
import type { LanguageInfo } from "./languages";
import { readWorkspaceFile, runWorkspaceCommand, writeWorkspaceFile } from "./tools";

export interface AgentHost {
  postAssistantText(text: string): void;
  postStatus(text: string): void;
  askQuestion(question: string, options: string[]): Promise<string>;
  requestApproval(kind: "write_file" | "run_command", title: string, detail: string): Promise<{ approved: boolean; always: boolean }>;
  getPermissionMode(): PermissionMode;
  setPermissionMode(mode: PermissionMode): void;
  /** Lets the host offer an "Undo" affordance for a file write. previousContent is undefined if the file was newly created. */
  notifyFileWritten(path: string, previousContent: string | undefined): void;
}

const MAX_ITERATIONS = 12;

export class AgentSession {
  private history: ChatTurn[] = [];
  private establishedLanguage: LanguageInfo | undefined;
  private chatId: string | undefined;

  constructor(private readonly auth: AuthManager, private readonly host: AgentHost) {}

  reset(): void {
    this.history = [];
    this.establishedLanguage = undefined;
    this.chatId = undefined;
  }

  /** Seeds the session from a previously saved conversation so the user can continue it. */
  loadConversation(chatId: string, turns: { role: "user" | "ai"; content: string }[]): void {
    this.chatId = chatId;
    this.establishedLanguage = undefined;
    this.history = turns.map((turn) => ({ role: turn.role === "ai" ? "assistant" : "user", content: turn.content }));
  }

  async handleUserMessage(text: string): Promise<void> {
    // Top-level safety net: whatever goes wrong below, always surface it as a
    // message and always clear the busy indicator, instead of leaving the
    // panel stuck on "Thinking…" forever with no visible feedback.
    try {
      await this.ensureChat(text);
      void this.persistMessage("user", text);

      const mentioned = detectMentionedLanguage(text);
      if (mentioned) this.establishedLanguage = mentioned;
      if (!this.establishedLanguage) {
        const [top] = await detectWorkspaceLanguages(1);
        if (top) this.establishedLanguage = top;
      }

      let docsContext = "";
      if (this.establishedLanguage && looksLikeCodingRequest(text)) {
        this.host.postStatus(`Looking up ${this.establishedLanguage.label} documentation…`);
        const docs = await lookupDocs(this.establishedLanguage, text);
        docsContext = formatDocsForPrompt(docs);
      }

      this.history.push({
        role: "user",
        content: docsContext
          ? `${text}\n\n[Relevant ${this.establishedLanguage?.label ?? ""} documentation excerpts]\n${docsContext}`
          : text,
      });

      await this.runLoop();
    } catch (error) {
      this.host.postAssistantText(`Something went wrong: ${(error as Error).message}`);
    } finally {
      this.host.postStatus("");
    }
  }

  /** Conversation history is saved to the LowFrame account so it survives reloads. Best-effort: a save failure never blocks the chat itself. */
  private async ensureChat(firstMessage: string): Promise<void> {
    if (this.chatId) return;
    try {
      const title = firstMessage.replace(/\s+/g, " ").trim().slice(0, 60) || "New chat";
      const { chat } = await api.createChat(this.auth.requireToken(), title);
      this.chatId = chat.id;
    } catch {
      // No saved chat id means later saves are silently skipped; the live chat keeps working.
    }
  }

  private async persistMessage(role: "user" | "ai", text: string): Promise<void> {
    if (!this.chatId) return;
    try {
      await api.addChatMessage(this.auth.requireToken(), this.chatId, role, text);
    } catch {
      // Best-effort — a failed save should never interrupt the live chat.
    }
  }

  private async runLoop(): Promise<void> {
    let iterations = 0;
    const contextNote = workspaceStatusNote() + activeFileNote() + (await workspaceOverviewNote());
    while (iterations++ < MAX_ITERATIONS) {
      this.host.postStatus("Thinking…");
      let raw: string;
      try {
        const token = this.auth.requireToken();
        const messages: ChatTurn[] = [
          { role: "system", content: ACTION_PROTOCOL_SYSTEM_PROMPT + contextNote },
          ...this.history,
        ];
        const response = await api.agentChat(token, messages);
        raw = response.answer;
      } catch (error) {
        this.host.postAssistantText(`Something went wrong talking to LowCode's backend: ${(error as Error).message}`);
        return;
      }

      this.history.push({ role: "assistant", content: raw });
      const { chatText, actions } = parseAgentResponse(raw);
      if (chatText) {
        this.host.postAssistantText(chatText);
        void this.persistMessage("ai", chatText);
      }

      const done = actions.some((action) => action.kind === "done");
      const actionable = actions.filter((action): action is Exclude<AgentAction, { kind: "done" }> => action.kind !== "done");

      if (!actionable.length) {
        this.host.postStatus("");
        return;
      }

      for (const action of actionable) {
        const resultText = await this.executeAction(action);
        this.history.push({ role: "user", content: resultText });
      }

      if (done) {
        this.host.postStatus("");
        return;
      }
    }

    const stoppedText = "Stopped after a long run of actions — let me know if you want me to keep going.";
    this.host.postAssistantText(stoppedText);
    void this.persistMessage("ai", stoppedText);
    this.host.postStatus("");
  }

  private async executeAction(action: Exclude<AgentAction, { kind: "done" }>): Promise<string> {
    if (action.kind === "ask_user") {
      this.host.postStatus("");
      const answer = await this.host.askQuestion(action.question, action.options);
      return `[User answered] ${action.question} → ${answer}`;
    }

    if (action.kind === "write_file") {
      const existing = await readWorkspaceFile(action.path);
      if (looksLikeAccidentalWipe(existing, action.content)) {
        return (
          `[Write blocked] ${action.path} was NOT touched. It currently has ${existing!.length} characters, but the ` +
          `replacement content (${action.content.length} chars) looks like a placeholder instead of real file content. ` +
          `Re-send the write_file action with the COMPLETE real content, or ask the user for what's missing instead of guessing.`
        );
      }
      const decision = await this.approve(
        "write_file",
        existing ? `Overwrite ${action.path}` : `Create ${action.path}`,
        previewContent(action.content),
      );
      if (!decision.approved) return `[Action rejected by user] write_file ${action.path} was not applied.`;
      this.host.postStatus(`${existing ? "Editing" : "Creating"} ${action.path}…`);
      try {
        await writeWorkspaceFile(action.path, action.content);
        this.host.notifyFileWritten(action.path, existing);
        return `[File written] ${action.path} (${action.content.split("\n").length} lines).`;
      } catch (error) {
        return `[Write failed] ${action.path}: ${(error as Error).message}`;
      }
    }

    // run_command
    const decision = await this.approve("run_command", "Run command", action.command);
    if (!decision.approved) return `[Action rejected by user] run_command "${action.command}" was not run.`;
    this.host.postStatus(`Running ${action.command}…`);
    try {
      const result = await runWorkspaceCommand(action.command);
      return [
        `[Command output] ${action.command}`,
        `exit code: ${result.exitCode ?? "unknown"}${result.timedOut ? " (timed out)" : ""}`,
        result.stdout ? `stdout:\n${result.stdout}` : "",
        result.stderr ? `stderr:\n${result.stderr}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    } catch (error) {
      return `[Command failed] ${action.command}: ${(error as Error).message}`;
    }
  }

  private async approve(
    kind: "write_file" | "run_command",
    title: string,
    detail: string,
  ): Promise<{ approved: boolean }> {
    if (this.host.getPermissionMode() === "auto") return { approved: true };
    this.host.postStatus("");
    const decision = await this.host.requestApproval(kind, title, detail);
    if (decision.always) this.host.setPermissionMode("auto");
    return { approved: decision.approved || decision.always };
  }
}

function previewContent(content: string, maxChars = 2000): string {
  return content.length > maxChars ? `${content.slice(0, maxChars)}\n… (${content.length - maxChars} more characters)` : content;
}

function looksLikeCodingRequest(text: string): boolean {
  return /\b(write|create|build|implement|fix|refactor|add|generate|code|function|class|script|bug|error|test)\b/i.test(text);
}

function workspaceStatusNote(): string {
  if (vscode.workspace.workspaceFolders?.length) return "";
  return "\n\nNote: no folder/workspace is currently open in VS Code, so write_file and run_command are unavailable right now. If the request needs them, tell the user to open a folder first instead of emitting those actions.";
}

function activeFileNote(): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor || !vscode.workspace.workspaceFolders?.length) return "";
  const relative = vscode.workspace.asRelativePath(editor.document.uri, false);
  return `\n\nThe file currently open in the editor is "${relative}". If the user's request doesn't name a specific file or folder, assume they mean this one (or the workspace root) instead of asking which one.`;
}

async function workspaceOverviewNote(): Promise<string> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) return "";
  try {
    const entries = await vscode.workspace.fs.readDirectory(folder.uri);
    const names = entries
      .filter(([name]) => !name.startsWith("."))
      .slice(0, 40)
      .map(([name, type]) => (type === vscode.FileType.Directory ? `${name}/` : name));
    if (!names.length) return "";
    return `\n\nTop-level contents of the open workspace ("${folder.name}"): ${names.join(", ")}. Use this to infer paths instead of asking which directory to use.`;
  } catch {
    return "";
  }
}

const PLACEHOLDER_PATTERNS = [
  /paste (your|the) (code|project|file|content)/i,
  /insert (your|the) (code|content) here/i,
  /add (your|the) (code|content) here/i,
  /\btodo:?\s*(paste|fill|add)\b/i,
  /\[(your code|content) (goes )?here\]/i,
];

/**
 * Guards against the model overwriting a real, existing file with a lazy
 * placeholder (e.g. "please paste the project here") instead of asking for
 * missing context — this was silently destroying users' work.
 */
function looksLikeAccidentalWipe(existing: string | undefined, next: string): boolean {
  if (existing === undefined) return false; // creating a new file is always safe
  const trimmedExisting = existing.trim();
  const trimmedNext = next.trim();
  if (trimmedExisting.length < 40) return false; // nothing substantial to lose
  if (PLACEHOLDER_PATTERNS.some((pattern) => pattern.test(trimmedNext))) return true;
  return trimmedNext.length < 20 && trimmedNext.length < trimmedExisting.length * 0.1;
}
