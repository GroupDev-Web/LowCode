import * as vscode from "vscode";
import { AuthManager } from "./auth/authManager";
import { ChatViewProvider } from "./panel/ChatViewProvider";

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const auth = new AuthManager(context.secrets);
  const provider = new ChatViewProvider(context.extensionUri, auth, context);

  context.subscriptions.push(vscode.window.registerWebviewViewProvider(ChatViewProvider.viewId, provider));

  context.subscriptions.push(
    vscode.commands.registerCommand("lowcode.openChat", () => provider.reveal()),
    vscode.commands.registerCommand("lowcode.login", () => provider.triggerLogin()),
    vscode.commands.registerCommand("lowcode.logout", () => provider.triggerLogout()),
    vscode.commands.registerCommand("lowcode.newSession", () => provider.triggerNewSession()),
    vscode.commands.registerCommand("lowcode.togglePermissionMode", () => provider.togglePermissionModeCommand()),
  );

  context.subscriptions.push(
    vscode.window.registerUriHandler({
      handleUri: (uri) => void provider.handleAuthCallback(uri),
    }),
  );

  await auth.initialize();
}

export function deactivate(): void {
  // no-op
}
