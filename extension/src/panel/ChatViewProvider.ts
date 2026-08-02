import * as vscode from "vscode";
import { AgentSession, type AgentHost } from "../agent/agentLoop";
import { deleteWorkspaceFile, writeWorkspaceFile } from "../agent/tools";
import { LowFrameApiError, getChat, githubLoginUrl, listChats } from "../api/lowframeClient";
import type { AuthManager } from "../auth/authManager";
import type { HostToWebviewMessage, PermissionMode, WebviewToHostMessage } from "../types";

const PERMISSION_MODE_KEY = "lowcode.permissionMode";

interface PendingQuestion {
  resolve: (value: string) => void;
}

interface PendingApproval {
  resolve: (value: { approved: boolean; always: boolean }) => void;
}

interface FileBackup {
  /** Whether the file existed before this write (false means "undo" should delete it). */
  existed: boolean;
  content: string;
}

export class ChatViewProvider implements vscode.WebviewViewProvider, AgentHost {
  static readonly viewId = "lowcode.chatView";

  private view: vscode.WebviewView | undefined;
  private session: AgentSession;
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly fileBackups = new Map<string, FileBackup>();
  private nextId = 1;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly auth: AuthManager,
    private readonly context: vscode.ExtensionContext,
  ) {
    this.session = new AgentSession(this.auth, this);
    this.auth.onDidChangeAuth(() => this.sendState());
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.extensionUri, "media")],
    };
    webviewView.webview.html = this.renderHtml(webviewView.webview);

    webviewView.webview.onDidReceiveMessage((message: WebviewToHostMessage) => this.handleMessage(message));
    webviewView.onDidDispose(() => {
      this.view = undefined;
    });
  }

  async reveal(): Promise<void> {
    await vscode.commands.executeCommand("lowcode.chatView.focus");
  }

  triggerLogin(): void {
    void this.view?.show?.(true);
  }

  triggerLogout(): void {
    void this.auth.logout();
  }

  async handleAuthCallback(uri: vscode.Uri): Promise<void> {
    const params = new URLSearchParams(uri.query);
    const token = params.get("session");
    if (!token) return;
    try {
      await this.auth.completeExternalLogin(token);
      await this.reveal();
    } catch (error) {
      this.post({ type: "authError", context: "login", message: describeAuthError(error) });
    }
  }

  triggerNewSession(): void {
    this.session.reset();
    this.post({ type: "clear" });
  }

  togglePermissionModeCommand(): void {
    this.setPermissionMode(this.getPermissionMode() === "ask" ? "auto" : "ask");
    void vscode.window.showInformationMessage(`LowCode permission mode: ${this.getPermissionMode()}`);
  }

  // --- AgentHost ---

  postAssistantText(text: string): void {
    this.post({ type: "chatMessage", id: this.id(), role: "assistant", text });
  }

  postStatus(text: string): void {
    this.post({ type: "busy", busy: Boolean(text), label: text || undefined });
  }

  askQuestion(question: string, options: string[]): Promise<string> {
    const id = this.id();
    return new Promise((resolve) => {
      this.pendingQuestions.set(id, { resolve });
      this.post({ type: "question", id, question, options, allowFreeText: true });
    });
  }

  requestApproval(
    kind: "write_file" | "run_command",
    title: string,
    detail: string,
  ): Promise<{ approved: boolean; always: boolean }> {
    const id = this.id();
    return new Promise((resolve) => {
      this.pendingApprovals.set(id, { resolve });
      this.post({ type: "approval", id, kind, title, detail });
    });
  }

  getPermissionMode(): PermissionMode {
    return this.context.globalState.get<PermissionMode>(
      PERMISSION_MODE_KEY,
      vscode.workspace.getConfiguration("lowcode").get<PermissionMode>("permissionMode", "ask"),
    );
  }

  setPermissionMode(mode: PermissionMode): void {
    void this.context.globalState.update(PERMISSION_MODE_KEY, mode);
    this.sendState();
  }

  notifyFileWritten(path: string, previousContent: string | undefined): void {
    this.fileBackups.set(path, { existed: previousContent !== undefined, content: previousContent ?? "" });
    this.post({ type: "fileEdited", id: this.id(), path });
  }

  // --- internal ---

  private id(): string {
    return `m${this.nextId++}`;
  }

  private post(message: HostToWebviewMessage): void {
    void this.view?.webview.postMessage(message);
  }

  private sendState(): void {
    const user = this.auth.currentUser();
    this.post({
      type: "state",
      loggedIn: this.auth.isLoggedIn(),
      username: user?.username,
      permissionMode: this.getPermissionMode(),
    });
  }

  private async handleMessage(message: WebviewToHostMessage): Promise<void> {
    try {
      await this.dispatchMessage(message);
    } catch (error) {
      this.postStatus("");
      this.postAssistantText(`Something went wrong: ${describeAuthError(error)}`);
    }
  }

  private async dispatchMessage(message: WebviewToHostMessage): Promise<void> {
    switch (message.type) {
      case "ready":
        this.sendState();
        return;
      case "send":
        if (!this.auth.isLoggedIn()) return;
        this.post({ type: "chatMessage", id: this.id(), role: "user", text: message.text });
        await this.session.handleUserMessage(message.text);
        return;
      case "answer":
        this.pendingQuestions.get(message.id)?.resolve(message.value);
        this.pendingQuestions.delete(message.id);
        return;
      case "approve":
        this.pendingApprovals.get(message.id)?.resolve({
          approved: Boolean(message.approved),
          always: Boolean(message.always),
        });
        this.pendingApprovals.delete(message.id);
        return;
      case "login":
        try {
          await this.auth.login(message.email, message.password);
        } catch (error) {
          this.post({ type: "authError", context: "login", message: describeAuthError(error) });
        }
        return;
      case "loginGithub":
        void vscode.env.openExternal(vscode.Uri.parse(githubLoginUrl()));
        return;
      case "signup":
        try {
          const { verificationRequired } = await this.auth.signup(message.email, message.username, message.password);
          this.post({
            type: "authNotice",
            message: verificationRequired
              ? "Account created. Check your email to verify it, then log in."
              : "Account created. You can log in now.",
          });
        } catch (error) {
          this.post({ type: "authError", context: "signup", message: describeAuthError(error) });
        }
        return;
      case "logout":
        await this.auth.logout();
        this.session.reset();
        this.post({ type: "clear" });
        return;
      case "togglePermissionMode":
        this.setPermissionMode(this.getPermissionMode() === "ask" ? "auto" : "ask");
        return;
      case "newSession":
        this.triggerNewSession();
        return;
      case "listChats":
        try {
          const { chats } = await listChats(this.auth.requireToken());
          this.post({ type: "chatList", chats });
        } catch (error) {
          this.postAssistantText(`Couldn't load saved conversations: ${describeAuthError(error)}`);
        }
        return;
      case "openChat":
        try {
          const { chat, messages } = await getChat(this.auth.requireToken(), message.id);
          this.post({ type: "clear" });
          for (const saved of messages) {
            this.post({
              type: "chatMessage",
              id: this.id(),
              role: saved.role === "ai" ? "assistant" : "user",
              text: saved.content,
            });
          }
          this.session.loadConversation(
            chat.id,
            messages.map((saved) => ({ role: saved.role, content: saved.content })),
          );
        } catch (error) {
          this.postAssistantText(`Couldn't open that conversation: ${describeAuthError(error)}`);
        }
        return;
      case "undoEdit": {
        const backup = this.fileBackups.get(message.path);
        if (!backup) {
          this.post({ type: "undoResult", path: message.path, ok: false, message: "Nothing to undo." });
          return;
        }
        try {
          if (backup.existed) {
            await writeWorkspaceFile(message.path, backup.content);
          } else {
            await deleteWorkspaceFile(message.path);
          }
          this.fileBackups.delete(message.path);
          this.post({ type: "undoResult", path: message.path, ok: true, message: `Undid the edit to ${message.path}.` });
        } catch (error) {
          this.post({ type: "undoResult", path: message.path, ok: false, message: describeAuthError(error) });
        }
        return;
      }
    }
  }

  private renderHtml(webview: vscode.Webview): string {
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "main.js"));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(this.extensionUri, "media", "style.css"));
    const nonce = getNonce();

    return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src ${webview.cspSource}; img-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';"
    />
    <link rel="stylesheet" href="${styleUri}" />
    <title>LowCode</title>
  </head>
  <body>
    <section id="login-view" class="view">
      <div class="brand">
        <span class="brand-mark">⌁</span>
        <div>
          <h1>LowCode</h1>
          <p class="muted">Your LowFrame account is required to use the agent.</p>
        </div>
      </div>
      <form id="login-form">
        <label>Email<input id="login-email" type="email" required autocomplete="email" /></label>
        <label>Password<input id="login-password" type="password" required autocomplete="current-password" /></label>
        <button type="submit" class="primary-button">Log in</button>
      </form>
      <div class="auth-divider"><span>or</span></div>
      <button id="github-login" type="button" class="ghost auth-github">
        <span class="btn-icon">⌥</span>Continue with GitHub
      </button>
      <p id="auth-message" class="muted"></p>
      <details>
        <summary>Create an account instead</summary>
        <form id="signup-form">
          <label>Username<input id="signup-username" type="text" required autocomplete="username" /></label>
          <label>Email<input id="signup-email" type="email" required autocomplete="email" /></label>
          <label>Password<input id="signup-password" type="password" required minlength="8" autocomplete="new-password" /></label>
          <button type="submit" class="primary-button">Sign up</button>
        </form>
      </details>
    </section>

    <section id="chat-view" class="view hidden">
      <header id="chat-header">
        <div class="chat-header-top">
          <div class="brand brand-compact">
            <span class="brand-mark">⌁</span>
            <span id="account-label" class="muted"></span>
          </div>
        </div>
        <div class="toolbar">
          <button id="mode-toggle" class="ghost" title="Toggle whether LowCode asks before editing files or running commands"></button>
          <button id="history-button" class="ghost" title="Saved conversations"><span class="btn-icon">🕘</span>History</button>
          <button id="new-session" class="ghost" title="Start a new session"><span class="btn-icon">✚</span>New</button>
          <button id="logout-button" class="ghost" title="Log out">Logout</button>
        </div>
      </header>
      <div id="history-panel" class="hidden">
        <div class="history-header">
          <span>Saved conversations</span>
          <button id="history-close" class="ghost" title="Close">Close</button>
        </div>
        <div id="history-list"></div>
      </div>
      <div id="messages">
        <div id="empty-state" class="muted">
          <span class="brand-mark">⌁</span>
          <p>Ask LowCode to build, explain, or fix something in this workspace.</p>
        </div>
      </div>
      <div id="busy-indicator" class="hidden"><span class="spinner"></span><span id="busy-label"></span></div>
      <form id="composer">
        <textarea id="composer-input" rows="1" placeholder="Ask LowCode to build something…"></textarea>
        <button id="send-button" type="submit" title="Send">➤</button>
      </form>
    </section>

    <script nonce="${nonce}" src="${scriptUri}"></script>
  </body>
</html>`;
  }
}

function describeAuthError(error: unknown): string {
  if (error instanceof LowFrameApiError) return error.message;
  return error instanceof Error ? error.message : "Something went wrong.";
}

function getNonce(): string {
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  let text = "";
  for (let i = 0; i < 32; i++) text += chars.charAt(Math.floor(Math.random() * chars.length));
  return text;
}
