import * as vscode from "vscode";
import type { ChatTurn, LowFrameUser, SavedChat, SavedChatMessage } from "../types";

export class LowFrameApiError extends Error {
  constructor(message: string, public status: number) {
    super(message);
  }
}

function baseUrl(): string {
  const configured = vscode.workspace.getConfiguration("lowcode").get<string>("apiBaseUrl");
  return (configured || "https://lowframe-auth.897mmo0216.workers.dev/").replace(/\/+$/, "");
}

async function request<T>(path: string, options: { method?: string; body?: unknown; token?: string } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  if (options.token) headers.Authorization = `Bearer ${options.token}`;

  const response = await fetch(`${baseUrl()}/${path.replace(/^\/+/, "")}`, {
    method: options.method || (options.body !== undefined ? "POST" : "GET"),
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const data = (await response.json().catch(() => ({}))) as Record<string, unknown> & { error?: string };
  if (!response.ok) {
    throw new LowFrameApiError(data.error || `Request failed (${response.status})`, response.status);
  }
  return data as T;
}

export async function login(email: string, password: string): Promise<{ user: LowFrameUser; sessionToken: string }> {
  return request("login", { body: { email, password } });
}

export function githubLoginUrl(): string {
  return `${baseUrl()}/login/github?client=vscode`;
}

export async function signup(
  email: string,
  username: string,
  password: string,
): Promise<{ user: LowFrameUser; verificationRequired: boolean }> {
  return request("signup", { body: { email, username, password } });
}

export async function me(token: string): Promise<{ user: LowFrameUser }> {
  return request("me", { token });
}

export async function agentChat(
  token: string,
  messages: ChatTurn[],
  model = "lowcode-agent",
): Promise<{ answer: string }> {
  return request("agent-chat", { token, body: { messages, model } });
}

export async function listChats(token: string): Promise<{ chats: SavedChat[] }> {
  return request("chats", { token });
}

export async function createChat(token: string, title: string): Promise<{ chat: SavedChat }> {
  return request("chats", { token, body: { title } });
}

export async function getChat(token: string, chatId: string): Promise<{ chat: SavedChat; messages: SavedChatMessage[] }> {
  return request(`chats/${encodeURIComponent(chatId)}`, { token });
}

export async function addChatMessage(
  token: string,
  chatId: string,
  role: "user" | "ai",
  content: string,
): Promise<{ ok: boolean }> {
  return request(`chats/${encodeURIComponent(chatId)}/messages`, { token, body: { role, content } });
}
