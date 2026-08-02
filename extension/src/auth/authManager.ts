import * as vscode from "vscode";
import * as api from "../api/lowframeClient";
import type { LowFrameUser } from "../types";

const SECRET_KEY = "lowcode.sessionToken";

export class AuthManager {
  private token: string | undefined;
  private user: LowFrameUser | undefined;
  private readonly onDidChangeAuthEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeAuth = this.onDidChangeAuthEmitter.event;

  constructor(private readonly secrets: vscode.SecretStorage) {}

  async initialize(): Promise<void> {
    const stored = await this.secrets.get(SECRET_KEY);
    if (!stored) return;
    try {
      const { user } = await api.me(stored);
      this.token = stored;
      this.user = user;
    } catch {
      await this.secrets.delete(SECRET_KEY);
    }
    this.onDidChangeAuthEmitter.fire();
  }

  isLoggedIn(): boolean {
    return Boolean(this.token);
  }

  currentUser(): LowFrameUser | undefined {
    return this.user;
  }

  requireToken(): string {
    if (!this.token) throw new Error("Not logged in.");
    return this.token;
  }

  async login(email: string, password: string): Promise<LowFrameUser> {
    const { user, sessionToken } = await api.login(email, password);
    this.token = sessionToken;
    this.user = user;
    await this.secrets.store(SECRET_KEY, sessionToken);
    this.onDidChangeAuthEmitter.fire();
    return user;
  }

  async signup(email: string, username: string, password: string): Promise<{ verificationRequired: boolean }> {
    const { verificationRequired } = await api.signup(email, username, password);
    return { verificationRequired };
  }

  async completeExternalLogin(sessionToken: string): Promise<LowFrameUser> {
    const { user } = await api.me(sessionToken);
    this.token = sessionToken;
    this.user = user;
    await this.secrets.store(SECRET_KEY, sessionToken);
    this.onDidChangeAuthEmitter.fire();
    return user;
  }

  async logout(): Promise<void> {
    this.token = undefined;
    this.user = undefined;
    await this.secrets.delete(SECRET_KEY);
    this.onDidChangeAuthEmitter.fire();
  }
}
