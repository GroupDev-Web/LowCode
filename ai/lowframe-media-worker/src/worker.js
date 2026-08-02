const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
};

const IMAGE_MODEL_ALIASES = {
  "flux-klein": "@cf/black-forest-labs/flux-2-klein-4b",
  "flux-2-klein": "@cf/black-forest-labs/flux-2-klein-4b",
  "flux-2-klein-4b": "@cf/black-forest-labs/flux-2-klein-4b",
  "flux-schnell": "@cf/black-forest-labs/flux-1-schnell",
  flux: "@cf/black-forest-labs/flux-1-schnell",
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    try {
      if (request.method === "POST" && (url.pathname === "/" || url.pathname === "/generate")) {
        return withCors(await generateImage(request, env));
      }

      if (request.method === "POST" && url.pathname === "/upload") {
        return withCors(await uploadImage(request, env, url));
      }

      if (request.method === "POST" && url.pathname === "/vision") {
        return withCors(await analyzeImage(request, env));
      }

      if (request.method === "POST" && url.pathname === "/vision/agree") {
        return withCors(await agreeToVisionLicense(env));
      }

      if (request.method === "POST" && url.pathname === "/chat") {
        return withCors(await backupChat(request, env));
      }

      if (request.method === "GET" && url.pathname.startsWith("/file/")) {
        return withCors(await serveImage(url.pathname.slice("/file/".length), env));
      }

      return json({ ok: true, service: "LowFrame Media Worker" });
    } catch (error) {
      return json({ error: error.message || "Worker error" }, 500);
    }
  },
};

async function generateImage(request, env) {
  const body = await request.json().catch(() => ({}));
  const prompt = String(body.prompt || "").trim();
  if (!prompt) return json({ error: "Prompt is required." }, 400);

  const model = IMAGE_MODEL_ALIASES[body.model] || env.IMAGE_MODEL || IMAGE_MODEL_ALIASES["flux-schnell"];
  const [width, height] = imageSize(body.size);
  const steps = body.quality === "draft" ? 4 : body.quality === "high" ? 8 : 6;

  const input = model.includes("/flux-2-klein-")
    ? await multipartInput({ prompt, width, height, steps })
    : { prompt, width, height, steps };

  const result = await env.AI.run(model, input);

  if (result instanceof Response) {
    return result;
  }

  if (result?.image) {
    return json({
      image: result.image,
      mimeType: result.mimeType || "image/png",
      model,
    });
  }

  if (result instanceof ArrayBuffer) {
    return new Response(result, {
      headers: { "Content-Type": "image/png" },
    });
  }

  return json({ error: "Workers AI did not return image bytes.", detail: result }, 502);
}

async function multipartInput(fields) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) {
    form.append(key, String(value));
  }

  const formResponse = new Response(form);
  return {
    multipart: {
      body: formResponse.body,
      contentType: formResponse.headers.get("Content-Type"),
    },
  };
}

async function uploadImage(request, env, url) {
  if (!env.IMAGES) return json({ error: "R2 bucket binding IMAGES is not configured." }, 500);

  const form = await request.formData();
  const file = form.get("file");
  if (!file || typeof file === "string") return json({ error: "Upload field `file` is required." }, 400);
  if (!String(file.type || "").startsWith("image/")) return json({ error: "Only image uploads are allowed." }, 400);
  if (file.size > 10 * 1024 * 1024) return json({ error: "Image must be 10 MB or smaller." }, 413);

  const ext = extensionFor(file.type, file.name);
  const key = `uploads/${new Date().toISOString().slice(0, 10)}/${crypto.randomUUID()}${ext}`;
  await env.IMAGES.put(key, file.stream(), {
    httpMetadata: {
      contentType: file.type || "application/octet-stream",
      cacheControl: "public, max-age=31536000, immutable",
    },
    customMetadata: {
      originalName: file.name || "upload",
    },
  });

  const publicBase = String(env.PUBLIC_BASE_URL || "").replace(/\/+$/g, "");
  const publicUrl = publicBase
    ? `${publicBase}/${key}`
    : `${url.origin}/file/${encodeURIComponent(key).replaceAll("%2F", "/")}`;

  return json({ key, url: publicUrl, size: file.size, type: file.type });
}

async function analyzeImage(request, env) {
  const body = await request.json().catch(() => ({}));
  const prompt = String(body.prompt || "What is in this image?").trim();
  const bytes = await imageBytes(body.image || body.imageUrl);
  if (!bytes.length) return json({ error: "Image data is required." }, 400);

  const result = await env.AI.run(visionModel(env), {
    image: Array.from(bytes),
    prompt,
    max_tokens: 512,
  });

  const answer = result?.response || result?.description || result?.answer || result?.text;
  if (!answer) return json({ error: "Vision model did not return text.", detail: result }, 502);
  return json({ answer: String(answer).trim() });
}

async function agreeToVisionLicense(env) {
  const result = await env.AI.run(visionModel(env), { prompt: "agree" });
  return json({
    ok: true,
    message: "Vision model license agreement submitted for this Cloudflare account.",
    result,
  });
}

/**
 * Backup chat compute for lowframe-auth: only called when the primary account's
 * Workers AI usage is exhausted. Gated by a shared secret since this account's
 * AI quota is meant for this project, not the open internet.
 */
async function backupChat(request, env) {
  const provided = request.headers.get("X-Backup-Secret") || "";
  if (!env.BACKUP_SHARED_SECRET || provided !== env.BACKUP_SHARED_SECRET) {
    return json({ error: "Unauthorized." }, 401);
  }

  const body = await request.json().catch(() => ({}));
  const messages = Array.isArray(body.messages) ? body.messages : [];
  if (!messages.length) return json({ error: "messages is required." }, 400);

  const model = String(body.model || env.BACKUP_CHAT_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast");
  const maxTokens = Number(body.max_tokens) || 800;
  const temperature = Number.isFinite(Number(body.temperature)) ? Number(body.temperature) : 0.3;

  const result = await env.AI.run(model, { messages, max_tokens: maxTokens, temperature });
  const answer = result?.response || result?.answer || result?.text;
  if (!answer) return json({ error: "Workers AI did not return an answer.", detail: result }, 502);
  return json({ answer: String(answer).trim() });
}

function visionModel(env) {
  return env.VISION_MODEL || "@cf/meta/llama-3.2-11b-vision-instruct";
}

async function imageBytes(input) {
  const value = String(input || "");
  if (!value) return new Uint8Array();

  if (/^https?:\/\//i.test(value)) {
    const response = await fetch(value);
    if (!response.ok) throw new Error(`Could not fetch image URL: ${response.status}`);
    const contentType = response.headers.get("Content-Type") || "";
    if (!contentType.startsWith("image/")) throw new Error("Image URL did not return an image.");
    return new Uint8Array(await response.arrayBuffer());
  }

  const base64 = value.includes(",") ? value.split(",").pop() : value;
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

async function serveImage(key, env) {
  if (!env.IMAGES) return json({ error: "R2 bucket binding IMAGES is not configured." }, 500);
  const cleanKey = decodeURIComponent(key).replace(/^\/+/g, "");
  const object = await env.IMAGES.get(cleanKey);
  if (!object) return json({ error: "Image not found." }, 404);

  return new Response(object.body, {
    headers: {
      "Content-Type": object.httpMetadata?.contentType || "application/octet-stream",
      "Cache-Control": object.httpMetadata?.cacheControl || "public, max-age=3600",
    },
  });
}

function imageSize(size) {
  const match = String(size || "").match(/^(\d{3,4})x(\d{3,4})$/);
  if (!match) return [768, 768];
  const width = clamp(Number(match[1]), 512, 1024);
  const height = clamp(Number(match[2]), 512, 1024);
  return [width, height];
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function extensionFor(type, name = "") {
  const fromName = String(name).match(/\.(png|jpe?g|webp|gif)$/i)?.[0];
  if (fromName) return fromName.toLowerCase().replace(".jpeg", ".jpg");
  if (type === "image/png") return ".png";
  if (type === "image/webp") return ".webp";
  if (type === "image/gif") return ".gif";
  return ".jpg";
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}
