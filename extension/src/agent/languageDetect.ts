import * as vscode from "vscode";
import { LANGUAGES, languageByExtension, type LanguageInfo } from "./languages";

const IGNORE_GLOB = "**/{node_modules,.git,dist,out,build,target,.venv,venv,__pycache__}/**";

/** Ranks languages already present in the open workspace by file count. */
export async function detectWorkspaceLanguages(limit = 3): Promise<LanguageInfo[]> {
  if (!vscode.workspace.workspaceFolders?.length) return [];

  const counts = new Map<string, number>();
  const files = await vscode.workspace.findFiles("**/*.*", IGNORE_GLOB, 2000);
  for (const file of files) {
    const ext = file.path.slice(file.path.lastIndexOf(".")).toLowerCase();
    const lang = languageByExtension(ext);
    if (!lang) continue;
    counts.set(lang.id, (counts.get(lang.id) || 0) + 1);
  }

  return [...counts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([id]) => LANGUAGES.find((lang) => lang.id === id))
    .filter((lang): lang is LanguageInfo => Boolean(lang));
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// Standard \b word-boundary assertions fail around tokens that end in a
// non-word character (e.g. "c++", "c#") because there's no word/non-word
// transition there. Lookaround against \w works for both cases.
function wholeTokenPattern(token: string): RegExp {
  return new RegExp(`(?<![\\w])${escapeRegExp(token)}(?![\\w])`, "i");
}

/** Best-effort keyword match against explicit language names mentioned in the request. */
export function detectMentionedLanguage(text: string): LanguageInfo | undefined {
  const lower = text.toLowerCase();
  const aliases: Record<string, string> = {
    js: "javascript",
    ts: "typescript",
    "c++": "cpp",
    "c#": "csharp",
    golang: "go",
    py: "python",
  };
  for (const [alias, id] of Object.entries(aliases)) {
    if (wholeTokenPattern(alias).test(lower)) {
      const lang = LANGUAGES.find((l) => l.id === id);
      if (lang) return lang;
    }
  }
  return LANGUAGES.find((lang) => wholeTokenPattern(lang.label.toLowerCase()).test(lower));
}
