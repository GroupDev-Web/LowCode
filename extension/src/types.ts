export interface LowFrameUser {
  id: string;
  email: string;
  username: string;
  hasGithub?: boolean;
}

export type ChatRole = "user" | "assistant" | "system";

export interface ChatTurn {
  role: ChatRole;
  content: string;
}

export type PermissionMode = "ask" | "auto";

export interface SavedChat {
  id: string;
  title: string;
  created_at: number;
  updated_at: number;
}

export interface SavedChatMessage {
  id: string;
  role: "user" | "ai";
  content: string;
  model: string;
  created_at: number;
}

/** Messages sent from the extension host to the webview. */
export type HostToWebviewMessage =
  | { type: "state"; loggedIn: boolean; username?: string; permissionMode: PermissionMode }
  | { type: "authError"; context: "login" | "signup"; message: string }
  | { type: "authNotice"; message: string }
  | { type: "chatMessage"; id: string; role: "user" | "assistant"; text: string }
  | { type: "question"; id: string; question: string; options: string[]; allowFreeText: boolean }
  | { type: "approval"; id: string; kind: "write_file" | "run_command"; title: string; detail: string }
  | { type: "busy"; busy: boolean; label?: string }
  | { type: "chatList"; chats: SavedChat[] }
  | { type: "fileEdited"; id: string; path: string }
  | { type: "undoResult"; path: string; ok: boolean; message: string }
  | { type: "clear" };

/** Messages sent from the webview to the extension host. */
export type WebviewToHostMessage =
  | { type: "ready" }
  | { type: "send"; text: string }
  | { type: "answer"; id: string; value: string }
  | { type: "approve"; id: string; approved: boolean; always?: boolean }
  | { type: "login"; email: string; password: string }
  | { type: "signup"; email: string; username: string; password: string }
  | { type: "loginGithub" }
  | { type: "logout" }
  | { type: "togglePermissionMode" }
  | { type: "newSession" }
  | { type: "listChats" }
  | { type: "openChat"; id: string }
  | { type: "undoEdit"; path: string };
