import type { LanguageInfo } from "./languages";

export interface DocResult {
  title: string;
  url: string;
  text: string;
}

const USER_AGENT = "LowCode-VSCode-Extension/0.1 (+https://lowframe.site)";
const FETCH_TIMEOUT_MS = 8000;

async function fetchWithTimeout(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      signal: controller.signal,
      headers: { "User-Agent": USER_AGENT },
    });
  } finally {
    clearTimeout(timer);
  }
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

interface SearchHit {
  title: string;
  url: string;
}

async function duckDuckGoSiteSearch(query: string, domains: string[]): Promise<SearchHit[]> {
  const siteFilter = domains.map((domain) => `site:${domain}`).join(" OR ");
  const url = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`${query} ${siteFilter}`)}`;

  let html: string;
  try {
    const response = await fetchWithTimeout(url);
    if (!response.ok) return [];
    html = await response.text();
  } catch {
    return [];
  }

  const hits: SearchHit[] = [];
  const linkPattern = /<a[^>]+class="result__a"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(html)) && hits.length < 4) {
    const rawUrl = decodeDuckDuckGoUrl(match[1]);
    const title = stripHtml(match[2]);
    if (rawUrl && domains.some((domain) => rawUrl.includes(domain))) {
      hits.push({ title, url: rawUrl });
    }
  }
  return hits;
}

function decodeDuckDuckGoUrl(href: string): string {
  try {
    const parsed = new URL(href, "https://duckduckgo.com");
    const redirected = parsed.searchParams.get("uddg");
    return redirected ? decodeURIComponent(redirected) : parsed.toString();
  } catch {
    return href;
  }
}

async function fetchPageText(url: string, maxChars: number): Promise<string> {
  try {
    const response = await fetchWithTimeout(url);
    if (!response.ok) return "";
    const html = await response.text();
    return stripHtml(html).slice(0, maxChars);
  } catch {
    return "";
  }
}

/**
 * Looks up official documentation for `topic` within `language`'s doc domains
 * and returns extracted, truncated page text suitable for grounding a prompt.
 */
export async function lookupDocs(language: LanguageInfo, topic: string, maxResults = 2): Promise<DocResult[]> {
  const hits = await duckDuckGoSiteSearch(topic, language.docDomains);
  const results: DocResult[] = [];
  for (const hit of hits.slice(0, maxResults)) {
    const text = await fetchPageText(hit.url, 6000);
    if (text) results.push({ title: hit.title || hit.url, url: hit.url, text });
  }
  return results;
}

export function formatDocsForPrompt(results: DocResult[]): string {
  if (!results.length) return "(no documentation results found)";
  return results
    .map((r, i) => `[Doc ${i + 1}] ${r.title} — ${r.url}\n${r.text.slice(0, 3000)}`)
    .join("\n\n");
}
