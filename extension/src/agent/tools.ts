import * as vscode from "vscode";
import * as path from "path";
import { exec } from "child_process";

export function workspaceRoot(): vscode.Uri {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) throw new Error("No workspace folder is open.");
  return folder.uri;
}

export function resolveWorkspacePath(relativePath: string): vscode.Uri {
  const root = workspaceRoot();
  const normalized = relativePath.replace(/^[/\\]+/, "");
  const resolved = vscode.Uri.joinPath(root, normalized);
  if (!resolved.fsPath.startsWith(root.fsPath)) {
    throw new Error(`Refusing to write outside the workspace: ${relativePath}`);
  }
  return resolved;
}

export async function readWorkspaceFile(relativePath: string): Promise<string | undefined> {
  try {
    const uri = resolveWorkspacePath(relativePath);
    const bytes = await vscode.workspace.fs.readFile(uri);
    return Buffer.from(bytes).toString("utf8");
  } catch {
    return undefined;
  }
}

export async function writeWorkspaceFile(relativePath: string, content: string): Promise<void> {
  const uri = resolveWorkspacePath(relativePath);
  const dir = vscode.Uri.file(path.dirname(uri.fsPath));
  await vscode.workspace.fs.createDirectory(dir);
  await vscode.workspace.fs.writeFile(uri, Buffer.from(content, "utf8"));
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc, { preview: false, preserveFocus: true });
}

export async function deleteWorkspaceFile(relativePath: string): Promise<void> {
  const uri = resolveWorkspacePath(relativePath);
  await vscode.workspace.fs.delete(uri, { useTrash: true });
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

const MAX_OUTPUT_CHARS = 8000;
const COMMAND_TIMEOUT_MS = 60_000;

export function runWorkspaceCommand(command: string): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    let cwd: string;
    try {
      cwd = workspaceRoot().fsPath;
    } catch (error) {
      reject(error);
      return;
    }
    exec(command, { cwd, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 10 * 1024 * 1024 }, (error, stdout, stderr) => {
      const exitCode = error ? (typeof error.code === "number" ? error.code : null) : 0;
      resolve({
        exitCode,
        stdout: stdout.toString().slice(0, MAX_OUTPUT_CHARS),
        stderr: stderr.toString().slice(0, MAX_OUTPUT_CHARS),
        timedOut: Boolean(error?.signal === "SIGTERM"),
      });
    });
  });
}
