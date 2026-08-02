from __future__ import annotations

import html
import ctypes
import argparse
import os
import json
import math
import mimetypes
import queue
import random
import re
import threading
import time
import xml.etree.ElementTree as ET
from collections import Counter
from dataclasses import dataclass, field
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import quote_plus, urlencode
from urllib.request import Request, urlopen
from urllib.error import HTTPError

try:
    import tkinter as tk
    from tkinter import messagebox, scrolledtext, simpledialog, ttk

    TK_AVAILABLE = True
except ImportError as exc:
    TK_IMPORT_ERROR = exc
    TK_AVAILABLE = False

    class _MissingTk:
        Tk = object
        Event = object
        END = "end"
        WORD = "word"
        BOTH = "both"
        X = "x"
        RIGHT = "right"
        DISABLED = "disabled"
        NORMAL = "normal"

    tk = _MissingTk()
    messagebox = None
    simpledialog = None
    scrolledtext = None
    ttk = None


APP_DIR = Path(__file__).resolve().parent
MEMORY_FILE = APP_DIR / "ai_memory.json"
NATIVE_ACCEL_FILE = APP_DIR / "native_accel.so"
WEB_FILES = {
    "/": "index.html",
    "/index.html": "index.html",
    "/main.js": "main.js",
    "/style.css": "style.css",
}


class NativeAccel:
    _lib = None

    @classmethod
    def score(cls, left: str, right: str) -> float | None:
        if cls._lib is None:
            if not NATIVE_ACCEL_FILE.exists():
                return None
            try:
                cls._lib = ctypes.CDLL(str(NATIVE_ACCEL_FILE))
                cls._lib.similarity.argtypes = [ctypes.c_char_p, ctypes.c_char_p]
                cls._lib.similarity.restype = ctypes.c_double
            except OSError:
                return None
        return float(cls._lib.similarity(left.encode("utf-8"), right.encode("utf-8")))


DEFAULT_MEMORY = {
    "profile": {
        "name": "LowFrame AI",
        "style": "curious, crisp, encouraging, lightly witty",
        "favorite_phrases": [
            "Here is the clean version:",
            "My read:",
            "Small spark, useful answer:",
            "Let's make it practical:",
        ],
    },
    "facts": [],
    "lessons": [],
    "corrections": [],
    "liked_responses": [],
    "disliked_responses": [],
    "style_notes": [],
}


@dataclass
class WebResult:
    title: str
    url: str
    snippet: str


@dataclass
class ConversationTurn:
    user: str
    ai: str
    sources: list[WebResult] = field(default_factory=list)
    created_at: float = field(default_factory=time.time)


class MemoryStore:
    def __init__(self, path: Path):
        self.path = path
        self.data = self._load()

    def _load(self) -> dict:
        if not self.path.exists():
            return json.loads(json.dumps(DEFAULT_MEMORY))
        try:
            with self.path.open("r", encoding="utf-8") as handle:
                loaded = json.load(handle)
        except (json.JSONDecodeError, OSError):
            return json.loads(json.dumps(DEFAULT_MEMORY))

        merged = json.loads(json.dumps(DEFAULT_MEMORY))
        for key, value in loaded.items():
            if isinstance(value, dict) and isinstance(merged.get(key), dict):
                merged[key].update(value)
            else:
                merged[key] = value
        if not merged["lessons"]:
            for correction in merged.get("corrections", []):
                prompt = correction.get("user", "").strip()
                answer = correction.get("correction", "").strip()
                if prompt and answer:
                    merged["lessons"].append(
                        {
                            "prompt": prompt,
                            "answer": answer,
                            "source": "migrated-correction",
                            "tokens": self._keywords(prompt),
                            "created_at": correction.get("created_at", time.time()),
                            "uses": 0,
                        }
                    )
        if "disliked_patterns" in merged and merged["disliked_patterns"] and not merged["disliked_responses"]:
            merged["disliked_responses"] = merged["disliked_patterns"]
        return merged

    def save(self) -> None:
        with self.path.open("w", encoding="utf-8") as handle:
            json.dump(self.data, handle, indent=2)

    def add_fact(self, text: str) -> None:
        fact = text.strip()
        if fact and fact not in self.data["facts"]:
            self.data["facts"].append(fact)
            self.save()

    def add_lesson(self, prompt: str, answer: str, source: str = "manual") -> None:
        prompt = prompt.strip()
        answer = answer.strip()
        if not prompt or not answer:
            return
        lesson = {
            "prompt": prompt,
            "answer": answer,
            "source": source,
            "tokens": self._keywords(prompt),
            "created_at": time.time(),
            "uses": 0,
        }
        self.data["lessons"].append(lesson)
        self.save()

    def add_feedback(self, user_text: str, ai_text: str, correction: str, note: str = "") -> None:
        item = {
            "user": user_text.strip(),
            "original_ai": ai_text.strip(),
            "correction": correction.strip(),
            "note": note.strip(),
            "created_at": time.time(),
        }
        self.data["corrections"].append(item)
        self.add_lesson(user_text, correction, source="correction")
        self.save()

    def remember_like(self, user_text: str, ai_text: str) -> None:
        item = {
            "user": user_text.strip(),
            "ai": ai_text.strip(),
            "created_at": time.time(),
        }
        self.data["liked_responses"].append(item)
        self._learn_style_from_like(ai_text)
        self.save()

    def remember_dislike(self, user_text: str, ai_text: str, note: str = "") -> None:
        self.data["disliked_responses"].append(
            {
                "user": user_text.strip(),
                "ai": ai_text.strip(),
                "note": note.strip(),
                "created_at": time.time(),
            }
        )
        self.save()

    def best_lesson(self, user_text: str) -> tuple[dict | None, float]:
        user_tokens = self._keywords(user_text)
        best: dict | None = None
        best_score = 0.0
        for lesson in self.data["lessons"]:
            lesson_tokens = lesson.get("tokens") or self._keywords(lesson.get("prompt", ""))
            score = self._similarity_text(user_text, lesson.get("prompt", ""), user_tokens, lesson_tokens)
            lesson_text = self._normalized(lesson.get("prompt", ""))
            user_text_normalized = self._normalized(user_text)
            if lesson_text and lesson_text == user_text_normalized:
                score += 0.75
            elif lesson_text and lesson_text in user_text_normalized:
                score += 0.25
            if score > best_score:
                best_score = score
                best = lesson
        return best, min(best_score, 1.0)

    def mark_lesson_used(self, lesson: dict) -> None:
        lesson["uses"] = int(lesson.get("uses", 0)) + 1
        self.save()

    def memory_report(self) -> str:
        return (
            f"Facts: {len(self.data['facts'])}\n"
            f"Lessons: {len(self.data['lessons'])}\n"
            f"Corrections: {len(self.data['corrections'])}\n"
            f"Liked answers: {len(self.data['liked_responses'])}\n"
            f"Disliked answers: {len(self.data['disliked_responses'])}\n"
            f"Style notes: {', '.join(self.data['style_notes']) if self.data['style_notes'] else 'none yet'}"
        )

    def _learn_style_from_like(self, ai_text: str) -> None:
        notes = self.data["style_notes"]
        word_count = len(ai_text.split())
        if word_count <= 60 and "concise" not in notes:
            notes.append("concise")
        if "\n1." in ai_text and "numbered steps" not in notes:
            notes.append("numbered steps")
        if any(marker in ai_text.lower() for marker in ["code", "function", "script"]) and "practical coding detail" not in notes:
            notes.append("practical coding detail")

    @staticmethod
    def _similarity(left: list[str], right: list[str]) -> float:
        if not left or not right:
            return 0.0
        left_counts = Counter(left)
        right_counts = Counter(right)
        shared = set(left_counts) & set(right_counts)
        dot = sum(left_counts[word] * right_counts[word] for word in shared)
        left_norm = math.sqrt(sum(count * count for count in left_counts.values()))
        right_norm = math.sqrt(sum(count * count for count in right_counts.values()))
        cosine = dot / (left_norm * right_norm)
        overlap = len(shared) / max(len(set(left_counts)), len(set(right_counts)))
        return (cosine * 0.7) + (overlap * 0.3)

    @classmethod
    def _similarity_text(cls, left_text: str, right_text: str, left: list[str], right: list[str]) -> float:
        native_score = NativeAccel.score(left_text, right_text)
        if native_score is not None:
            return native_score
        return cls._similarity(left, right)

    @staticmethod
    def _normalized(text: str) -> str:
        return " ".join(re.findall(r"[a-zA-Z0-9]+", text.lower()))

    def relevant_correction(self, user_text: str) -> str | None:
        lesson, confidence = self.best_lesson(user_text)
        if lesson and confidence >= 0.34:
            self.mark_lesson_used(lesson)
            return lesson["answer"]
        return None

    def relevant_facts(self, user_text: str, limit: int = 3) -> list[str]:
        user_words = set(self._keywords(user_text))
        scored = []
        for fact in self.data["facts"]:
            score = len(user_words & set(self._keywords(fact)))
            if score:
                scored.append((score, fact))
        scored.sort(reverse=True)
        return [fact for _, fact in scored[:limit]]

    @staticmethod
    def _keywords(text: str) -> list[str]:
        stop = {
            "the",
            "and",
            "for",
            "you",
            "that",
            "this",
            "with",
            "have",
            "what",
            "when",
            "where",
            "how",
            "are",
            "is",
            "it",
            "its",
            "my",
            "me",
            "to",
            "in",
            "on",
            "of",
            "or",
            "as",
            "be",
            "was",
            "were",
            "from",
            "about",
            "your",
        }
        words = re.findall(r"[a-zA-Z0-9][a-zA-Z0-9_'-]*", text.lower())
        return [word for word in words if word not in stop]


class WebLookup:
    DUCKDUCKGO_PATTERN = re.compile(
        r'<a rel="nofollow" class="result__a" href="(?P<url>.*?)".*?>(?P<title>.*?)</a>.*?'
        r'<a class="result__snippet".*?>(?P<snippet>.*?)</a>',
        re.DOTALL,
    )

    @staticmethod
    def should_search(text: str) -> bool:
        lowered = text.lower()
        triggers = [
            "look up",
            "search web",
            "search the web",
            "google",
            "find online",
            "on the internet",
            "latest",
            "current",
            "today",
        ]
        return any(trigger in lowered for trigger in triggers)

    @staticmethod
    def clean_query(text: str) -> str:
        query = text.strip()
        patterns = [
            r"^please\s+",
            r"^(can you|could you|would you)\s+",
            r"^(look up|search the web for|search web for|search for|google|find online)\s+",
            r"\s+(on the internet|online)$",
        ]
        changed = True
        while changed:
            changed = False
            for pattern in patterns:
                cleaned = re.sub(pattern, "", query, flags=re.IGNORECASE).strip()
                if cleaned != query:
                    query = cleaned
                    changed = True
        return query or text.strip()

    def search(self, query: str, limit: int = 8) -> list[WebResult]:
        query = self.clean_query(query)
        results = self._search_duckduckgo_html(query, limit)
        if results:
            return results
        return self._search_bing_rss(query, limit)

    def _search_bing_rss(self, query: str, limit: int) -> list[WebResult]:
        url = f"https://www.bing.com/search?format=rss&q={quote_plus(query)}"
        request = Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0 PersonalAI/1.0",
            },
        )
        with urlopen(request, timeout=8) as response:
            body = response.read().decode("utf-8", errors="ignore")

        root = ET.fromstring(body)
        results = []
        for item in root.findall("./channel/item"):
            title = self._clean(item.findtext("title", default=""))
            result_url = html.unescape(item.findtext("link", default="")).strip()
            snippet = self._clean(item.findtext("description", default=""))
            if title and result_url and self._is_relevant(query, title, snippet):
                results.append(WebResult(title=title, url=result_url, snippet=snippet))
            if len(results) >= limit:
                break
        return results

    def _search_duckduckgo_html(self, query: str, limit: int) -> list[WebResult]:
        url = "https://html.duckduckgo.com/html/"
        data = urlencode({"q": query}).encode("utf-8")
        request = Request(
            url,
            data=data,
            headers={
                "User-Agent": "Mozilla/5.0 PersonalAI/1.0",
                "Content-Type": "application/x-www-form-urlencoded",
            },
        )
        with urlopen(request, timeout=8) as response:
            body = response.read().decode("utf-8", errors="ignore")

        results = []
        for match in self.DUCKDUCKGO_PATTERN.finditer(body):
            title = self._clean(match.group("title"))
            result_url = html.unescape(match.group("url"))
            snippet = self._clean(match.group("snippet"))
            if title and result_url and self._is_relevant(query, title, snippet):
                results.append(WebResult(title=title, url=result_url, snippet=snippet))
            if len(results) >= limit:
                break
        return results

    @staticmethod
    def _clean(text: str) -> str:
        text = re.sub(r"<.*?>", "", text)
        text = html.unescape(text)
        return re.sub(r"\s+", " ", text).strip()

    @staticmethod
    def _is_relevant(query: str, title: str, snippet: str) -> bool:
        query_words = set(MemoryStore._keywords(query))
        if not query_words:
            return True
        haystack = set(MemoryStore._keywords(title + " " + snippet))
        overlap = query_words & haystack
        return bool(overlap) or len(query_words) <= 2


class PollinationsVision:
    ENDPOINT = "https://gen.pollinations.ai/v1/chat/completions"

    @classmethod
    def describe(cls, prompt: str, images: list[dict]) -> str | None:
        api_key = os.environ.get("POLLINATIONS_API_KEY", "").strip()
        if not api_key:
            return None

        content = [{"type": "text", "text": prompt or "Describe this image clearly."}]
        for image in images[:3]:
            data_url = image.get("dataUrl", "")
            if data_url.startswith("data:image/"):
                content.append({"type": "image_url", "image_url": {"url": data_url}})

        payload = {
            "model": os.environ.get("POLLINATIONS_VISION_MODEL", "openai"),
            "messages": [{"role": "user", "content": content}],
        }
        request = Request(
            cls.ENDPOINT,
            data=json.dumps(payload).encode("utf-8"),
            headers={
                "Authorization": f"Bearer {api_key}",
                "Content-Type": "application/json",
                "User-Agent": "LowFrameAI/1.0",
            },
        )
        with urlopen(request, timeout=30) as response:
            data = json.loads(response.read().decode("utf-8"))
        return data["choices"][0]["message"]["content"].strip()


class ImageGenerator:
    HORDE_ENDPOINT = "https://aihorde.net/api/v2"
    last_request_at = 0.0
    cooldown_seconds = 8.0

    @classmethod
    def generate(cls, prompt: str, provider: str = "horde", pollinations_key: str = "") -> dict:
        now = time.time()
        wait = cls.cooldown_seconds - (now - cls.last_request_at)
        if wait > 0:
            raise RuntimeError(f"Image generation is cooling down. Try again in {math.ceil(wait)} seconds.")
        cls.last_request_at = now

        provider = provider.lower().strip()
        if provider == "pollinations":
            if pollinations_key:
                return cls.generate_pollinations(prompt, pollinations_key)
            raise RuntimeError("Pollinations now needs an API key. Enter your Pollinations API key or switch to AI Horde anonymous.")
        return cls.generate_horde(prompt)

    @classmethod
    def generate_pollinations(cls, prompt: str, api_key: str) -> dict:
        payload = {
            "prompt": prompt,
            "model": os.environ.get("POLLINATIONS_IMAGE_MODEL", "flux"),
            "size": "1024x1024",
            "response_format": "url",
        }
        data = cls._json_request(
            "https://gen.pollinations.ai/v1/images/generations",
            payload,
            headers={"Authorization": f"Bearer {api_key}"},
        )
        item = (data.get("data") or [{}])[0]
        if item.get("url"):
            return {"provider": "pollinations", "url": item["url"], "note": "Generated with Pollinations API key."}
        if item.get("b64_json"):
            return {
                "provider": "pollinations",
                "url": f"data:image/png;base64,{item['b64_json']}",
                "note": "Generated with Pollinations API key.",
            }
        raise RuntimeError(f"Pollinations did not return an image URL: {data}")

    @classmethod
    def generate_horde(cls, prompt: str) -> dict:
        api_key = os.environ.get("AI_HORDE_API_KEY", "0000000000")
        payload = {
            "prompt": prompt,
            "params": {
                "n": 1,
                "width": 512,
                "height": 512,
                "steps": 10,
                "cfg_scale": 7,
                "sampler_name": "k_euler",
            },
            "nsfw": False,
            "censor_nsfw": True,
            "trusted_workers": False,
            "models": ["stable_diffusion"],
        }
        submit = cls._json_request(
            f"{cls.HORDE_ENDPOINT}/generate/async",
            payload,
            headers={
                "apikey": api_key,
                "Client-Agent": "LowFrameAI:1.0:https://localhost",
            },
        )
        request_id = submit.get("id")
        if not request_id:
            raise RuntimeError(f"AI Horde did not return a request id: {submit}")

        for _ in range(90):
            time.sleep(1)
            status = cls._json_request(
                f"{cls.HORDE_ENDPOINT}/generate/status/{request_id}",
                headers={
                    "apikey": api_key,
                    "Client-Agent": "LowFrameAI:1.0:https://localhost",
                },
                method="GET",
            )
            generations = status.get("generations") or []
            if generations:
                image = generations[0].get("img")
                if image:
                    return {
                        "provider": "ai-horde",
                        "url": image,
                        "id": request_id,
                        "note": "Generated with AI Horde anonymous access. Anonymous jobs may be slow.",
                    }
            if status.get("faulted"):
                raise RuntimeError(f"AI Horde request faulted: {status}")
        raise TimeoutError("AI Horde generation timed out. Anonymous jobs can take a while; try again later.")

    @staticmethod
    def _json_request(url: str, payload: dict | None = None, headers: dict | None = None, method: str = "POST") -> dict:
        body = None if payload is None else json.dumps(payload).encode("utf-8")
        request_headers = {
            "Content-Type": "application/json",
            "User-Agent": "LowFrameAI/1.0",
        }
        if headers:
            request_headers.update(headers)
        request = Request(url, data=body, headers=request_headers, method=method)
        try:
            with urlopen(request, timeout=30) as response:
                return json.loads(response.read().decode("utf-8"))
        except HTTPError as exc:
            body = exc.read().decode("utf-8", errors="ignore")
            if exc.code == 429:
                raise RuntimeError("Too many image requests. Free anonymous providers are rate-limiting right now; wait a minute and try again.") from exc
            raise RuntimeError(f"Image provider returned HTTP {exc.code}: {body[:300]}") from exc


class PersonalAI:
    def __init__(self, memory: MemoryStore):
        self.memory = memory
        self.web = WebLookup()
        self.turns: list[ConversationTurn] = []
        self.last_sources: list[WebResult] = []

    def respond(self, user_text: str) -> str:
        self.last_sources = []
        user_text = user_text.strip()
        if not user_text:
            return "Give me a thought to work with and I'll meet you there."

        remembered = self._handle_memory_command(user_text)
        if remembered:
            return remembered

        if WebLookup.should_search(user_text):
            return self._respond_with_web(user_text)

        auto_web = self._should_auto_search(user_text)
        if auto_web:
            return self._respond_with_web(user_text, automatic=True)

        response = self._local_response(user_text)
        self.turns.append(ConversationTurn(user=user_text, ai=response))
        return response

    def respond_with_images(self, user_text: str, images: list[dict]) -> str:
        self.last_sources = []
        prompt = user_text.strip() or "What is in this image?"
        try:
            answer = PollinationsVision.describe(prompt, images)
            if answer:
                self.turns.append(ConversationTurn(user=prompt, ai=answer))
                return answer
        except Exception as exc:
            fallback = self._image_metadata_answer(prompt, images)
            return f"{fallback}\n\nVision API note: {exc}"
        return self._image_metadata_answer(prompt, images)

    @staticmethod
    def _image_metadata_answer(prompt: str, images: list[dict]) -> str:
        lines = [
            "I received the image upload, but full visual understanding needs `POLLINATIONS_API_KEY` set for Pollinations vision.",
            "What I can inspect locally:",
        ]
        for index, image in enumerate(images, start=1):
            name = image.get("name") or f"image {index}"
            mime = image.get("type") or "unknown type"
            width = image.get("width") or "unknown"
            height = image.get("height") or "unknown"
            size = image.get("size") or 0
            avg = image.get("averageColor") or "unknown"
            lines.append(f"{index}. {name}: {mime}, {width}x{height}, {size} bytes, average color {avg}")
        lines.append("Set `POLLINATIONS_API_KEY=...` before starting the server and I can ask the vision model what is actually in the image.")
        return "\n".join(lines)

    def _handle_memory_command(self, user_text: str) -> str | None:
        lowered = user_text.lower()
        if lowered in {"what have you learned", "show memory", "memory", "what do you remember"}:
            return "Here is my current local memory:\n\n" + self.memory.memory_report()

        train_match = re.match(r"^train\s*:\s*(?P<prompt>.+?)\s*=>\s*(?P<answer>.+)$", user_text, re.IGNORECASE | re.DOTALL)
        if train_match:
            prompt = train_match.group("prompt").strip()
            answer = train_match.group("answer").strip()
            self.memory.add_lesson(prompt, answer, source="training-command")
            return f"Trained. When you ask something like '{prompt}', I will answer closer to: {answer}"

        prefixes = ["remember that ", "remember: ", "learn this: ", "save this: "]
        for prefix in prefixes:
            if lowered.startswith(prefix):
                fact = user_text[len(prefix) :]
                self.memory.add_fact(fact)
                return f"Locked in. I will remember: {fact.strip()}"
        return None

    def _respond_with_web(self, user_text: str, automatic: bool = False) -> str:
        try:
            results = self.web.search(user_text)
        except Exception as exc:
            return (
                "I tried to look that up, but the web request failed.\n\n"
                f"Reason: {exc}\n\n"
                "You can still ask me from memory, or try again with a shorter query."
            )

        if not results:
            return "I searched, but I could not pull back useful results. Try a more specific query."

        best = results[0]
        self.last_sources = results
        answer = self._direct_web_answer(user_text, best, results)
        self.turns.append(ConversationTurn(user=user_text, ai=answer, sources=results))
        return answer

    def _direct_web_answer(self, user_text: str, result: WebResult, results: list[WebResult]) -> str:
        version_answer = self._latest_version_answer(user_text, results)
        if version_answer:
            return version_answer
        snippet = result.snippet.rstrip(".")
        if snippet:
            return f"The answer: {snippet}."
        title = result.title.rstrip(".")
        return f"The answer: {title}."

    @staticmethod
    def _latest_version_answer(user_text: str, results: list[WebResult]) -> str | None:
        lowered = user_text.lower()
        if not any(word in lowered for word in ["latest", "current", "version", "release"]):
            return None

        combined = "\n".join(f"{item.title} {item.snippet}" for item in results)
        if "jdk" in lowered or "java development kit" in lowered:
            title_text = "\n".join(item.title for item in results)
            versions = [int(match) for match in re.findall(r"\bJDK\s*(\d{1,3})\b", title_text, flags=re.IGNORECASE)]
            if not versions:
                versions = [int(match) for match in re.findall(r"\bJDK\s*(\d{2,3})\b", combined, flags=re.IGNORECASE)]
            if versions:
                latest = max(versions)
                return f"JDK {latest} is the latest JDK (Java Development Kit) version."

        product_patterns = [
            ("python", "Python"),
            ("node", "Node.js"),
            ("rust", "Rust"),
            ("go", "Go"),
        ]
        for keyword, label in product_patterns:
            if keyword in lowered:
                name_pattern = r"Node(?:\.js)?" if label == "Node.js" else re.escape(label)
                pattern = rf"\b{name_pattern}\s+(\d+(?:\.\d+)*)\b"
                versions = re.findall(pattern, combined, flags=re.IGNORECASE)
                if versions:
                    latest = max(versions, key=lambda value: [int(part) for part in value.split(".")])
                    return f"{label} {latest} is the latest {label} version."
        return None

    def _should_auto_search(self, user_text: str) -> bool:
        lowered = user_text.lower().strip()
        if self._simple_math(user_text) is not None:
            return False
        if self._classify(user_text) in {"code", "creative", "advice", "list", "greeting"}:
            return False
        if lowered.startswith(("what is", "what are", "who is", "who are", "when", "where", "why", "how many", "how much")):
            lesson, confidence = self.memory.best_lesson(user_text)
            return confidence < 0.34
        return False

    def _local_response(self, user_text: str) -> str:
        lesson, confidence = self.memory.best_lesson(user_text)
        if lesson and confidence >= 0.34:
            self.memory.mark_lesson_used(lesson)
            return lesson["answer"]

        math_answer = self._simple_math(user_text)
        if math_answer is not None:
            return math_answer

        facts = self.memory.relevant_facts(user_text)
        style = self._style_opening()

        intent = self._classify(user_text)
        if intent == "greeting":
            base = "Hey. I am LowFrame AI. I learn from corrections now, so if I miss, hit Correct or type `train: question => better answer`."
        elif intent == "creative":
            base = self._creative_answer(user_text, facts)
        elif intent == "code":
            base = self._code_answer(user_text, facts)
        elif intent == "advice":
            base = self._advice_answer(user_text, facts)
        elif intent == "explain":
            base = self._explain_answer(user_text, facts)
        elif intent == "list":
            base = self._list_answer(user_text, facts)
        else:
            base = self._general_answer(user_text, facts)

        if facts:
            fact_text = "\n".join(f"- {fact}" for fact in facts)
            return f"{style}\n\n{base}\n\nMemory I used:\n{fact_text}"
        return f"{style}\n\n{base}"

    def _style_opening(self) -> str:
        notes = set(self.memory.data.get("style_notes", []))
        if "concise" in notes:
            choices = ["Short version:", "Clean answer:", "My take:"]
        else:
            choices = self.memory.data["profile"]["favorite_phrases"]
        return random.choice(choices)

    @staticmethod
    def _simple_math(text: str) -> str | None:
        expression = text.lower().strip()
        expression = re.sub(r"^(what is|calculate|solve)\s+", "", expression).strip(" ?")
        expression = expression.replace("plus", "+").replace("minus", "-")
        expression = expression.replace("times", "*").replace("x", "*")
        expression = expression.replace("divided by", "/").replace("mod", "%")
        expression = expression.replace("^", "**")
        allowed_names = {
            "abs": abs,
            "round": round,
            "pow": pow,
            "sqrt": math.sqrt,
            "sin": math.sin,
            "cos": math.cos,
            "tan": math.tan,
            "log": math.log,
            "log10": math.log10,
            "ln": math.log,
            "floor": math.floor,
            "ceil": math.ceil,
            "pi": math.pi,
            "e": math.e,
        }
        if not re.fullmatch(r"[0-9a-z+\-*/%().,\s]+", expression):
            return None
        try:
            result = eval(expression, {"__builtins__": {}}, allowed_names)
        except Exception:
            return None
        if isinstance(result, float) and result.is_integer():
            result = int(result)
        return str(result)

    @staticmethod
    def _classify(text: str) -> str:
        lowered = text.lower()
        if re.search(r"\b(code|python|java|javascript|typescript|c\+\+|cpp|c#|script|function|app|program)\b", lowered):
            return "code"
        if re.search(r"\b(make|build|create|write)\b.*\b(app|program|script|function|code|tool|game|calculator|website)\b", lowered):
            return "code"
        if re.search(r"\b(hello|hi|hey)\b", lowered):
            return "greeting"
        if lowered.startswith(("explain", "what is", "what are", "why does", "how does")):
            return "explain"
        if any(word in lowered for word in ["list", "ideas", "options", "examples"]):
            return "list"
        if any(word in lowered for word in ["story", "poem", "idea", "name", "write"]):
            return "creative"
        if any(word in lowered for word in ["should i", "help me decide", "advice", "plan"]):
            return "advice"
        return "general"

    @staticmethod
    def _topic(text: str) -> str:
        cleaned = re.sub(
            r"^(please|can you|could you|would you|explain|write|make me|make|build me|build|create a|create|give me|help me|list)\s+",
            "",
            text.strip(),
            flags=re.IGNORECASE,
        )
        cleaned = re.sub(r"^(a|an|the)\s+", "", cleaned.strip(), flags=re.IGNORECASE)
        return cleaned.strip(" ?.!") or text.strip()

    @classmethod
    def _creative_answer(cls, text: str, facts: list[str]) -> str:
        topic = cls._topic(text)
        return (
            f"For `{topic}`, I would build around one clear mood and one concrete detail.\n\n"
            "1. Start with the strongest image, not background explanation.\n"
            "2. Give the piece a voice: calm, sharp, funny, eerie, or bold.\n"
            "3. End with a turn: a realization, a choice, or a line that changes the meaning."
        )

    @classmethod
    def _code_answer(cls, text: str, facts: list[str]) -> str:
        topic = cls._topic(text)
        lowered = text.lower()
        language, fence, run_command = cls._code_language(text)
        if language == "Java":
            code = cls._java_code(text)
        elif language == "JavaScript":
            code = cls._javascript_code(text)
        elif language == "C++":
            code = cls._cpp_code(text)
        else:
            code = cls._python_code(text, topic)
        return (
            f"Here is runnable {language} for `{topic}`:\n\n"
            f"```{fence}\n{code}\n```\n\n"
            f"Run it with `{run_command}`. If you tell me the exact features you want, I can rewrite it tighter."
        )

    @staticmethod
    def _code_language(text: str) -> tuple[str, str, str]:
        lowered = text.lower()
        if "java" in lowered and "javascript" not in lowered:
            return "Java", "java", "javac Main.java && java Main"
        if "javascript" in lowered or "node" in lowered or re.search(r"\bjs\b", lowered):
            return "JavaScript", "javascript", "node app.js"
        if "c++" in lowered or "cpp" in lowered:
            return "C++", "cpp", "g++ main.cpp -o main && ./main"
        return "Python", "python", "python3 filename.py"

    @staticmethod
    def _java_code(text: str) -> str:
        lowered = text.lower()
        if re.search(r"rock\s+paper\s+(scissors|siscors|scissor)", lowered):
            return PersonalAI._java_rock_paper_scissors()
        if any(word in lowered for word in ["calculator", "calculate", "math"]):
            return PersonalAI._java_calculator()
        if any(word in lowered for word in ["todo", "to-do", "task list", "tasks"]):
            return PersonalAI._java_todo()
        if any(word in lowered for word in ["guess", "number game"]):
            return PersonalAI._java_guess_number()
        message = PersonalAI._quoted_text(text) or "Hello World"
        if any(word in lowered for word in ["print", "prints", "say", "says"]):
            return f'''public class Main {{
    public static void main(String[] args) {{
        System.out.println("{PersonalAI._escape_java(message)}");
    }}
}}'''
        return '''import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner scanner = new Scanner(System.in);

        System.out.print("Enter your name: ");
        String name = scanner.nextLine();

        System.out.println("Hello, " + name + "!");
        scanner.close();
    }
}'''

    @staticmethod
    def _java_calculator() -> str:
        return '''import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner scanner = new Scanner(System.in);

        System.out.print("First number: ");
        double a = scanner.nextDouble();

        System.out.print("Operator (+, -, *, /): ");
        String operator = scanner.next();

        System.out.print("Second number: ");
        double b = scanner.nextDouble();

        switch (operator) {
            case "+" -> System.out.println(a + b);
            case "-" -> System.out.println(a - b);
            case "*" -> System.out.println(a * b);
            case "/" -> {
                if (b == 0) {
                    System.out.println("Cannot divide by zero.");
                } else {
                    System.out.println(a / b);
                }
            }
            default -> System.out.println("Unknown operator.");
        }

        scanner.close();
    }
}'''

    @staticmethod
    def _java_todo() -> str:
        return '''import java.util.ArrayList;
import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner scanner = new Scanner(System.in);
        ArrayList<String> tasks = new ArrayList<>();

        while (true) {
            System.out.println("\\n1. Show tasks");
            System.out.println("2. Add task");
            System.out.println("3. Remove task");
            System.out.println("4. Quit");
            System.out.print("Choose: ");
            String choice = scanner.nextLine();

            if (choice.equals("1")) {
                if (tasks.isEmpty()) {
                    System.out.println("No tasks yet.");
                } else {
                    for (int i = 0; i < tasks.size(); i++) {
                        System.out.println((i + 1) + ". " + tasks.get(i));
                    }
                }
            } else if (choice.equals("2")) {
                System.out.print("Task: ");
                tasks.add(scanner.nextLine());
            } else if (choice.equals("3")) {
                System.out.print("Task number: ");
                int index = Integer.parseInt(scanner.nextLine()) - 1;
                if (index >= 0 && index < tasks.size()) {
                    tasks.remove(index);
                } else {
                    System.out.println("Invalid task number.");
                }
            } else if (choice.equals("4")) {
                break;
            } else {
                System.out.println("Invalid choice.");
            }
        }

        scanner.close();
    }
}'''

    @staticmethod
    def _java_guess_number() -> str:
        return '''import java.util.Random;
import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner scanner = new Scanner(System.in);
        Random random = new Random();
        int secret = random.nextInt(100) + 1;
        int guesses = 0;

        System.out.println("Guess a number from 1 to 100.");

        while (true) {
            System.out.print("Your guess: ");
            int guess = scanner.nextInt();
            guesses++;

            if (guess == secret) {
                System.out.println("Correct! You got it in " + guesses + " guesses.");
                break;
            } else if (guess < secret) {
                System.out.println("Too low.");
            } else {
                System.out.println("Too high.");
            }
        }

        scanner.close();
    }
}'''

    @staticmethod
    def _java_rock_paper_scissors() -> str:
        return '''import java.util.Random;
import java.util.Scanner;

public class Main {
    public static void main(String[] args) {
        Scanner scanner = new Scanner(System.in);
        Random random = new Random();
        String[] choices = {"rock", "paper", "scissors"};

        System.out.println("Rock Paper Scissors");
        System.out.print("Choose rock, paper, or scissors: ");
        String player = scanner.nextLine().trim().toLowerCase();

        if (!player.equals("rock") && !player.equals("paper") && !player.equals("scissors")) {
            System.out.println("Invalid choice.");
            scanner.close();
            return;
        }

        String computer = choices[random.nextInt(choices.length)];
        System.out.println("Computer chose: " + computer);

        if (player.equals(computer)) {
            System.out.println("It's a tie!");
        } else if (
            (player.equals("rock") && computer.equals("scissors")) ||
            (player.equals("paper") && computer.equals("rock")) ||
            (player.equals("scissors") && computer.equals("paper"))
        ) {
            System.out.println("You win!");
        } else {
            System.out.println("You lose!");
        }

        scanner.close();
    }
}'''

    @staticmethod
    def _javascript_code(text: str) -> str:
        lowered = text.lower()
        if any(word in lowered for word in ["calculator", "calculate", "math"]):
            return '''const readline = require("readline");

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

rl.question("Expression: ", (expression) => {
  if (!/^[0-9+\\-*/%().\\s]+$/.test(expression)) {
    console.log("Only numbers and math operators are allowed.");
    rl.close();
    return;
  }
  console.log(Function(`"use strict"; return (${expression})`)());
  rl.close();
});'''
        message = PersonalAI._quoted_text(text) or "Hello World"
        return f'console.log("{PersonalAI._escape_js(message)}");'

    @staticmethod
    def _cpp_code(text: str) -> str:
        lowered = text.lower()
        if any(word in lowered for word in ["calculator", "calculate", "math"]):
            return '''#include <iostream>

int main() {
    double a;
    double b;
    char op;

    std::cout << "First number: ";
    std::cin >> a;

    std::cout << "Operator (+, -, *, /): ";
    std::cin >> op;

    std::cout << "Second number: ";
    std::cin >> b;

    switch (op) {
        case '+': std::cout << a + b << std::endl; break;
        case '-': std::cout << a - b << std::endl; break;
        case '*': std::cout << a * b << std::endl; break;
        case '/':
            if (b == 0) {
                std::cout << "Cannot divide by zero." << std::endl;
            } else {
                std::cout << a / b << std::endl;
            }
            break;
        default: std::cout << "Unknown operator." << std::endl;
    }

    return 0;
}'''
        message = PersonalAI._quoted_text(text) or "Hello World"
        return f'''#include <iostream>

int main() {{
    std::cout << "{PersonalAI._escape_cpp(message)}" << std::endl;
    return 0;
}}'''

    @staticmethod
    def _quoted_text(text: str) -> str | None:
        match = re.search(r'"([^"]+)"|\'([^\']+)\'', text)
        if not match:
            return None
        return match.group(1) or match.group(2)

    @staticmethod
    def _escape_java(text: str) -> str:
        return text.replace("\\", "\\\\").replace('"', '\\"')

    @staticmethod
    def _escape_js(text: str) -> str:
        return text.replace("\\", "\\\\").replace('"', '\\"')

    @staticmethod
    def _escape_cpp(text: str) -> str:
        return text.replace("\\", "\\\\").replace('"', '\\"')

    @staticmethod
    def _generic_python_code(topic: str) -> str:
        safe_name = re.sub(r"[^a-zA-Z0-9_]+", "_", topic.lower()).strip("_") or "app"
        return f'''"""
Small starter program for: {topic}
"""


def main():
    print("Starting {safe_name}...")
    user_input = input("What do you want to do? ").strip()
    if not user_input:
        print("No input given.")
        return
    print(f"You entered: {{user_input}}")


if __name__ == "__main__":
    main()'''

    @classmethod
    def _python_code(cls, text: str, topic: str) -> str:
        lowered = text.lower()
        if any(word in lowered for word in ["calculator", "calculate", "math"]):
            return cls._calculator_code()
        if any(word in lowered for word in ["todo", "to-do", "task list", "tasks"]):
            return cls._todo_code()
        if any(word in lowered for word in ["web", "search", "lookup", "look up"]):
            return cls._web_lookup_code()
        if re.search(r"rock\s+paper\s+(scissors|siscors|scissor)", lowered):
            return '''import random

choices = ["rock", "paper", "scissors"]
player = input("Choose rock, paper, or scissors: ").strip().lower()

if player not in choices:
    print("Invalid choice.")
else:
    computer = random.choice(choices)
    print(f"Computer chose: {computer}")
    if player == computer:
        print("It's a tie!")
    elif (
        (player == "rock" and computer == "scissors")
        or (player == "paper" and computer == "rock")
        or (player == "scissors" and computer == "paper")
    ):
        print("You win!")
    else:
        print("You lose!")'''
        quoted = cls._quoted_text(text)
        if quoted and any(word in lowered for word in ["print", "prints", "say", "says"]):
            return f'print("{cls._escape_js(quoted)}")'
        return cls._generic_python_code(topic)

    @staticmethod
    def _calculator_code() -> str:
        return '''import math

ALLOWED_NAMES = {
    "abs": abs,
    "round": round,
    "pow": pow,
    "sqrt": math.sqrt,
    "sin": math.sin,
    "cos": math.cos,
    "tan": math.tan,
    "log": math.log,
    "log10": math.log10,
    "ln": math.log,
    "floor": math.floor,
    "ceil": math.ceil,
    "pi": math.pi,
    "e": math.e,
}


def calculate(expression):
    expression = expression.replace("^", "**")
    allowed = set("0123456789abcdefghijklmnopqrstuvwxyz+-*/%()., ")
    if any(char not in allowed for char in expression):
        raise ValueError("Only numbers, operators, and approved math functions are allowed.")
    return eval(expression, {"__builtins__": {}}, ALLOWED_NAMES)


def main():
    print("Python Calculator")
    print("Operations: +, -, *, /, //, %, ** or ^")
    print("Functions: sqrt, sin, cos, tan, log, log10, ln, floor, ceil, abs, round, pow")
    print("Constants: pi, e")
    print("Type q to quit.")
    while True:
        expression = input("> ").strip()
        if expression.lower() == "q":
            break
        try:
            print(calculate(expression))
        except Exception as error:
            print(f"Error: {error}")


if __name__ == "__main__":
    main()'''

    @staticmethod
    def _todo_code() -> str:
        return '''import json
from pathlib import Path

TASK_FILE = Path("tasks.json")


def load_tasks():
    if TASK_FILE.exists():
        return json.loads(TASK_FILE.read_text())
    return []


def save_tasks(tasks):
    TASK_FILE.write_text(json.dumps(tasks, indent=2))


def main():
    tasks = load_tasks()
    while True:
        print("\\n1. Show tasks\\n2. Add task\\n3. Complete task\\n4. Quit")
        choice = input("> ").strip()
        if choice == "1":
            for index, task in enumerate(tasks, 1):
                mark = "x" if task["done"] else " "
                print(f"{index}. [{mark}] {task['text']}")
        elif choice == "2":
            text = input("Task: ").strip()
            if text:
                tasks.append({"text": text, "done": False})
                save_tasks(tasks)
        elif choice == "3":
            number = int(input("Task number: "))
            tasks[number - 1]["done"] = True
            save_tasks(tasks)
        elif choice == "4":
            break


if __name__ == "__main__":
    main()'''

    @staticmethod
    def _web_lookup_code() -> str:
        return '''from urllib.parse import quote_plus
from urllib.request import Request, urlopen


def search_web(query):
    url = "https://www.bing.com/search?format=rss&q=" + quote_plus(query)
    request = Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urlopen(request, timeout=10) as response:
        return response.read().decode("utf-8", errors="ignore")


def main():
    query = input("Search for: ").strip()
    if not query:
        return
    print(search_web(query)[:2000])


if __name__ == "__main__":
    main()'''

    @classmethod
    def _advice_answer(cls, text: str, facts: list[str]) -> str:
        topic = cls._topic(text)
        return (
            f"For `{topic}`, I would decide by this rule: pick the path that makes tomorrow's next step obvious.\n\n"
            "Check three things: cost, reversibility, and momentum. If an option is cheap to try, easy to undo, "
            "and teaches you something quickly, it is usually the strongest first move."
        )

    @classmethod
    def _explain_answer(cls, text: str, facts: list[str]) -> str:
        topic = cls._topic(text)
        return (
            f"`{topic}` is best understood by splitting it into purpose, parts, and behavior.\n\n"
            "Purpose: what problem it solves.\n"
            "Parts: the pieces involved.\n"
            "Behavior: what changes when you use it.\n\n"
            "Ask me for an example and I can make it more concrete."
        )

    @classmethod
    def _list_answer(cls, text: str, facts: list[str]) -> str:
        topic = cls._topic(text)
        return (
            f"Here are useful options for `{topic}`:\n\n"
            "1. Simple version: fastest to build, easiest to understand.\n"
            "2. Practical version: adds saving, settings, and better errors.\n"
            "3. Polished version: adds a nicer UI, history, search, and training tools.\n"
            "4. Advanced version: connects to a real local or API model for stronger answers."
        )

    @classmethod
    def _general_answer(cls, text: str, facts: list[str]) -> str:
        topic = cls._topic(text)
        return (
            f"I think the core topic is `{topic}`.\n\n"
            "My useful answer: tell me the outcome you want, the constraint that matters most, and what you have tried. "
            "Then I can answer less generally. You can also train me directly with:\n\n"
            "train: your question => the answer you wanted"
        )


class LowFrameApp(tk.Tk):
    def __init__(self):
        super().__init__()
        self.title("LowFrame AI")
        self.geometry("980x700")
        self.minsize(760, 560)

        self.memory = MemoryStore(MEMORY_FILE)
        self.ai = PersonalAI(self.memory)
        self.last_turn: ConversationTurn | None = None
        self.output_queue: queue.Queue[tuple[str, str, list[WebResult]]] = queue.Queue()

        self._configure_style()
        self._build_ui()
        self._insert_ai(
            "LowFrame AI",
            "Hey, I am LowFrame AI. Send a prompt, or use Train to teach me the answer you want.",
        )
        self.after(100, self._poll_queue)

    def _configure_style(self) -> None:
        self.configure(bg="#101418")
        style = ttk.Style(self)
        style.theme_use("clam")
        style.configure("Root.TFrame", background="#101418")
        style.configure("Panel.TFrame", background="#161c22")
        style.configure("Accent.TButton", background="#ffffff", foreground="#000000", padding=8)
        style.configure("Ghost.TButton", background="#1a1a1a", foreground="#f5f5f5", padding=8)
        style.configure("TLabel", background="#101418", foreground="#d8e2ea")

    def _build_ui(self) -> None:
        root = ttk.Frame(self, style="Root.TFrame", padding=16)
        root.pack(fill=tk.BOTH, expand=True)
        root.columnconfigure(0, weight=1)
        root.rowconfigure(1, weight=1)

        header = ttk.Frame(root, style="Root.TFrame")
        header.grid(row=0, column=0, sticky="ew", pady=(0, 12))
        header.columnconfigure(0, weight=1)

        title = tk.Label(
            header,
            text="LowFrame AI",
            bg="#101418",
            fg="#ffffff",
            font=("TkDefaultFont", 28, "bold"),
        )
        title.grid(row=0, column=0, sticky="w")

        subtitle = tk.Label(
            header,
            text="A local Python AI with personality, correction memory, and optional web lookup.",
            bg="#101418",
            fg="#9fb0bd",
            font=("TkDefaultFont", 11),
        )
        subtitle.grid(row=1, column=0, sticky="w")

        self.chat = scrolledtext.ScrolledText(
            root,
            wrap=tk.WORD,
            bg="#0d1116",
            fg="#e8eef4",
            insertbackground="#ffffff",
            relief=tk.FLAT,
            padx=14,
            pady=14,
            font=("TkDefaultFont", 11),
        )
        self.chat.grid(row=1, column=0, sticky="nsew")
        self.chat.configure(state=tk.DISABLED)
        self.chat.tag_configure("user_name", foreground="#d0d0d0", font=("TkDefaultFont", 11, "bold"))
        self.chat.tag_configure("ai_name", foreground="#ffffff", font=("TkDefaultFont", 11, "bold"))
        self.chat.tag_configure("body", foreground="#e8eef4")
        self.chat.tag_configure("muted", foreground="#9fb0bd")

        bottom = ttk.Frame(root, style="Root.TFrame")
        bottom.grid(row=2, column=0, sticky="ew", pady=(12, 0))
        bottom.columnconfigure(0, weight=1)

        self.entry = tk.Text(
            bottom,
            height=4,
            wrap=tk.WORD,
            bg="#161c22",
            fg="#e8eef4",
            insertbackground="#ffffff",
            relief=tk.FLAT,
            padx=12,
            pady=10,
            font=("TkDefaultFont", 11),
        )
        self.entry.grid(row=0, column=0, sticky="ew")
        self.entry.bind("<Control-Return>", self._send_event)

        buttons = ttk.Frame(bottom, style="Root.TFrame")
        buttons.grid(row=0, column=1, sticky="ns", padx=(10, 0))

        train = ttk.Button(buttons, text="Train", style="Ghost.TButton", command=self._open_training)
        train.grid(row=0, column=0, sticky="ew")

        send = ttk.Button(buttons, text="Send", style="Accent.TButton", command=self._send)
        send.grid(row=1, column=0, sticky="ew", pady=(8, 0))

        hint = tk.Label(
            bottom,
            text="Ctrl+Enter sends. Train teaches LowFrame AI what to answer next time.",
            bg="#101418",
            fg="#7f8d98",
        )
        hint.grid(row=1, column=0, columnspan=2, sticky="w", pady=(8, 0))

    def _send_event(self, _event: tk.Event) -> str:
        self._send()
        return "break"

    def _send(self) -> None:
        user_text = self.entry.get("1.0", tk.END).strip()
        if not user_text:
            return
        self.entry.delete("1.0", tk.END)
        self._insert_user("You", user_text)
        self._insert_ai("LowFrame AI", "Thinking...")
        threading.Thread(target=self._worker_respond, args=(user_text,), daemon=True).start()

    def _worker_respond(self, user_text: str) -> None:
        answer = self.ai.respond(user_text)
        self.output_queue.put((user_text, answer, self.ai.last_sources))

    def _poll_queue(self) -> None:
        try:
            while True:
                user_text, answer, sources = self.output_queue.get_nowait()
                self._replace_last_thinking(answer, sources)
                self.last_turn = ConversationTurn(user=user_text, ai=answer, sources=sources)
        except queue.Empty:
            pass
        self.after(100, self._poll_queue)

    def _insert_user(self, name: str, text: str) -> None:
        self._append_message(name, text, "user_name")

    def _insert_ai(self, name: str, text: str) -> None:
        self._append_message(name, text, "ai_name")

    def _append_message(self, name: str, text: str, name_tag: str) -> None:
        self.chat.configure(state=tk.NORMAL)
        self.chat.insert(tk.END, f"{name}\n", name_tag)
        self.chat.insert(tk.END, f"{text}\n\n", "body")
        self.chat.configure(state=tk.DISABLED)
        self.chat.see(tk.END)

    def _replace_last_thinking(self, answer: str, sources: list[WebResult]) -> None:
        self.chat.configure(state=tk.NORMAL)
        content = self.chat.get("1.0", tk.END)
        marker = "LowFrame AI\nThinking...\n\n"
        index = content.rfind(marker)
        if index != -1:
            start = f"1.0+{index}c"
            end = f"1.0+{index + len(marker)}c"
            self.chat.delete(start, end)
            self.chat.insert(start, f"LowFrame AI\n", "ai_name")
            self.chat.insert(f"{start}+5c", f"{answer}", "body")
            if sources:
                self.chat.insert(tk.END, " ")
                self._insert_sources_button(sources)
            self.chat.insert(tk.END, "\n\n", "body")
        else:
            self.chat.insert(tk.END, f"LowFrame AI\n{answer}", "body")
            if sources:
                self.chat.insert(tk.END, " ")
                self._insert_sources_button(sources)
            self.chat.insert(tk.END, "\n\n", "body")
        self.chat.configure(state=tk.DISABLED)
        self.chat.see(tk.END)

    def _insert_sources_button(self, sources: list[WebResult]) -> None:
        button = tk.Button(
            self.chat,
            text="Sources",
            cursor="hand2",
            relief=tk.FLAT,
            bg="#0d1116",
            fg="#ffffff",
            activebackground="#16211d",
            activeforeground="#ffffff",
            padx=4,
            pady=0,
            command=lambda: self._show_sources(sources),
        )
        self.chat.window_create(tk.END, window=button)

    def _open_training(self) -> None:
        window = tk.Toplevel(self)
        window.title("Train LowFrame AI")
        window.geometry("560x420")
        window.configure(bg="#101418")
        window.transient(self)
        window.grab_set()

        question_label = tk.Label(
            window,
            text="Question or prompt",
            bg="#101418",
            fg="#e8eef4",
            font=("TkDefaultFont", 12, "bold"),
        )
        question_label.pack(anchor="w", padx=16, pady=(16, 8))

        question_box = tk.Text(
            window,
            height=4,
            wrap=tk.WORD,
            bg="#161c22",
            fg="#e8eef4",
            insertbackground="#ffffff",
            relief=tk.FLAT,
            padx=10,
            pady=10,
        )
        question_box.pack(fill=tk.X, padx=16)
        if self.last_turn:
            question_box.insert("1.0", self.last_turn.user)

        answer_label = tk.Label(
            window,
            text="Answer LowFrame AI should give",
            bg="#101418",
            fg="#e8eef4",
            font=("TkDefaultFont", 12, "bold"),
        )
        answer_label.pack(anchor="w", padx=16, pady=(14, 8))

        box = tk.Text(
            window,
            height=9,
            wrap=tk.WORD,
            bg="#161c22",
            fg="#e8eef4",
            insertbackground="#ffffff",
            relief=tk.FLAT,
            padx=10,
            pady=10,
        )
        box.pack(fill=tk.BOTH, expand=True, padx=16)
        if self.last_turn:
            box.insert("1.0", self.last_turn.ai)

        def save() -> None:
            prompt = question_box.get("1.0", tk.END).strip()
            answer = box.get("1.0", tk.END).strip()
            if not prompt or not answer:
                return
            original = self.last_turn.ai if self.last_turn else ""
            self.memory.add_feedback(prompt, original, answer)
            self._insert_ai("LowFrame AI", "Trained. I saved that answer for similar prompts.")
            window.destroy()

        actions = ttk.Frame(window, style="Root.TFrame")
        actions.pack(fill=tk.X, padx=16, pady=16)
        ttk.Button(actions, text="Save Lesson", style="Accent.TButton", command=save).pack(side=tk.RIGHT)
        ttk.Button(actions, text="Cancel", style="Ghost.TButton", command=window.destroy).pack(side=tk.RIGHT, padx=(0, 8))

    def _show_sources(self, sources: list[WebResult]) -> None:
        source_text = "\n\n".join(
            f"{index}. {source.title}\n{source.snippet}\n{source.url}"
            for index, source in enumerate(sources, start=1)
        )
        messagebox.showinfo("Sources", source_text)


class LowFrameWebHandler(SimpleHTTPRequestHandler):
    ai = PersonalAI(MemoryStore(MEMORY_FILE))

    def do_GET(self) -> None:
        if self.path in WEB_FILES:
            self._serve_static(WEB_FILES[self.path])
            return
        self.send_error(404, "Not found")

    def do_POST(self) -> None:
        if self.path == "/api/chat":
            self._chat()
            return
        if self.path == "/api/train":
            self._train()
            return
        if self.path == "/api/image":
            self._image()
            return
        self.send_error(404, "Not found")

    def _serve_static(self, filename: str) -> None:
        path = APP_DIR / filename
        if not path.exists():
            self.send_error(404, "Missing file")
            return
        body = path.read_bytes()
        content_type = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        self.send_response(200)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _chat(self) -> None:
        payload = self._read_json()
        message = str(payload.get("message", "")).strip()
        images = payload.get("images", [])
        if not message and not images:
            self._write_json({"error": "Message or image is required"}, status=400)
            return
        if images:
            answer = self.ai.respond_with_images(message, images)
        else:
            answer = self.ai.respond(message)
        sources = [
            {"title": source.title, "url": source.url, "snippet": source.snippet}
            for source in self.ai.last_sources
        ]
        self._write_json({"answer": answer, "sources": sources})

    def _train(self) -> None:
        payload = self._read_json()
        prompt = str(payload.get("prompt", "")).strip()
        answer = str(payload.get("answer", "")).strip()
        if not prompt or not answer:
            self._write_json({"error": "Prompt and answer are required"}, status=400)
            return
        self.ai.memory.add_lesson(prompt, answer, source="web-train")
        self._write_json({"answer": "Trained."})

    def _image(self) -> None:
        payload = self._read_json()
        prompt = str(payload.get("prompt", "")).strip()
        provider = str(payload.get("provider", "horde")).strip()
        pollinations_key = str(payload.get("pollinationsKey", "")).strip()
        if not prompt:
            self._write_json({"error": "Prompt is required"}, status=400)
            return
        try:
            self._write_json(ImageGenerator.generate(prompt, provider, pollinations_key))
        except Exception as exc:
            self._write_json({"error": str(exc)}, status=502)

    def _read_json(self) -> dict:
        length = int(self.headers.get("Content-Length", "0"))
        body = self.rfile.read(length).decode("utf-8")
        if not body:
            return {}
        try:
            return json.loads(body)
        except json.JSONDecodeError:
            return {}

    def _write_json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format: str, *args: object) -> None:
        print(f"[web] {self.address_string()} - {format % args}")


def run_web_server(host: str = "127.0.0.1", port: int = 8000) -> None:
    server = ThreadingHTTPServer((host, port), LowFrameWebHandler)
    print(f"LowFrame AI web UI running at http://{host}:{port}")
    print("Image generation defaults to AI Horde anonymous access. Open the URL, then use the Image panel or type 'generate image of ...'.")
    print("Image uploads work locally; set POLLINATIONS_API_KEY before launch for full vision analysis.")
    print("Press Ctrl+C to stop.")
    server.serve_forever()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="LowFrame AI personal assistant")
    parser.add_argument("--server", action="store_true", help="Run the browser interface instead of Tkinter")
    parser.add_argument("--host", default="127.0.0.1", help="Web server host")
    parser.add_argument("--port", type=int, default=8000, help="Web server port")
    args = parser.parse_args()

    if args.server:
        run_web_server(args.host, args.port)
        raise SystemExit

    if not TK_AVAILABLE:
        raise SystemExit(
            "Tkinter could not be loaded. Install tkinter first, then run again.\n"
            "On Ubuntu/Debian: sudo apt install python3-tk\n"
            f"Original error: {TK_IMPORT_ERROR}"
        )
    LowFrameApp().mainloop()
