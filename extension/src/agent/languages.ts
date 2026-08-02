export interface LanguageInfo {
  id: string;
  label: string;
  extensions: string[];
  docDomains: string[];
}

export const LANGUAGES: LanguageInfo[] = [
  { id: "python", label: "Python", extensions: [".py", ".pyi"], docDomains: ["docs.python.org"] },
  {
    id: "typescript",
    label: "TypeScript",
    extensions: [".ts", ".tsx"],
    docDomains: ["www.typescriptlang.org", "developer.mozilla.org"],
  },
  {
    id: "javascript",
    label: "JavaScript",
    extensions: [".js", ".jsx", ".mjs", ".cjs"],
    docDomains: ["developer.mozilla.org"],
  },
  { id: "rust", label: "Rust", extensions: [".rs"], docDomains: ["doc.rust-lang.org"] },
  { id: "go", label: "Go", extensions: [".go"], docDomains: ["pkg.go.dev", "go.dev"] },
  { id: "java", label: "Java", extensions: [".java"], docDomains: ["docs.oracle.com"] },
  {
    id: "csharp",
    label: "C#",
    extensions: [".cs"],
    docDomains: ["learn.microsoft.com"],
  },
  { id: "cpp", label: "C++", extensions: [".cpp", ".cc", ".cxx", ".hpp"], docDomains: ["en.cppreference.com"] },
  { id: "c", label: "C", extensions: [".c", ".h"], docDomains: ["en.cppreference.com"] },
  { id: "ruby", label: "Ruby", extensions: [".rb"], docDomains: ["docs.ruby-lang.org", "ruby-doc.org"] },
  { id: "php", label: "PHP", extensions: [".php"], docDomains: ["www.php.net"] },
  { id: "kotlin", label: "Kotlin", extensions: [".kt", ".kts"], docDomains: ["kotlinlang.org"] },
  { id: "swift", label: "Swift", extensions: [".swift"], docDomains: ["developer.apple.com", "www.swift.org"] },
  { id: "dart", label: "Dart", extensions: [".dart"], docDomains: ["dart.dev", "api.dart.dev"] },
  { id: "bash", label: "Bash", extensions: [".sh", ".bash"], docDomains: ["www.gnu.org"] },
  { id: "lua", label: "Lua", extensions: [".lua"], docDomains: ["www.lua.org"] },
  { id: "elixir", label: "Elixir", extensions: [".ex", ".exs"], docDomains: ["hexdocs.pm"] },
  { id: "haskell", label: "Haskell", extensions: [".hs"], docDomains: ["www.haskell.org", "hackage.haskell.org"] },
];

export function languageById(id: string): LanguageInfo | undefined {
  return LANGUAGES.find((lang) => lang.id === id);
}

export function languageByExtension(ext: string): LanguageInfo | undefined {
  return LANGUAGES.find((lang) => lang.extensions.includes(ext));
}
