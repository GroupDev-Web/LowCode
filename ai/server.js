const http = require("http");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 3000);
const PY_HOST = process.env.PY_HOST || "127.0.0.1";
const PY_PORT = Number(process.env.PY_PORT || 8765);
const PYTHON = process.env.PYTHON || "python3";
const ROOT = __dirname;

const staticFiles = new Map([
  ["/", "index.html"],
  ["/index.html", "index.html"],
  ["/main.js", "main.js"],
  ["/style.css", "style.css"],
]);

const contentTypes = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

let pythonProcess = null;

function startPythonBackend() {
  pythonProcess = spawn(PYTHON, ["personal_ai.py", "--server", "--host", PY_HOST, "--port", String(PY_PORT)], {
    cwd: ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });

  pythonProcess.stdout.on("data", (chunk) => {
    process.stdout.write(`[python] ${chunk}`);
  });

  pythonProcess.stderr.on("data", (chunk) => {
    process.stderr.write(`[python] ${chunk}`);
  });

  pythonProcess.on("exit", (code, signal) => {
    if (signal) {
      console.log(`[python] stopped by ${signal}`);
      return;
    }
    console.log(`[python] exited with code ${code}`);
  });
}

function stopPythonBackend() {
  if (pythonProcess && !pythonProcess.killed) {
    pythonProcess.kill("SIGINT");
  }
}

function serveStatic(request, response) {
  const filename = staticFiles.get(request.url);
  if (!filename) {
    return false;
  }

  const filePath = path.join(ROOT, filename);
  fs.readFile(filePath, (error, body) => {
    if (error) {
      response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      response.end("Not found");
      return;
    }

    const ext = path.extname(filePath);
    response.writeHead(200, { "Content-Type": contentTypes[ext] || "application/octet-stream" });
    response.end(body);
  });
  return true;
}

function proxyToPython(request, response) {
  const options = {
    hostname: PY_HOST,
    port: PY_PORT,
    path: request.url,
    method: request.method,
    headers: {
      ...request.headers,
      host: `${PY_HOST}:${PY_PORT}`,
    },
  };

  const proxy = http.request(options, (proxyResponse) => {
    response.writeHead(proxyResponse.statusCode || 502, proxyResponse.headers);
    proxyResponse.pipe(response);
  });

  proxy.on("error", (error) => {
    response.writeHead(502, { "Content-Type": "application/json; charset=utf-8" });
    response.end(JSON.stringify({
      error: "Python backend is not ready yet. Wait a second and try again.",
      detail: error.message,
    }));
  });

  request.pipe(proxy);
}

function handleRequest(request, response) {
  if (request.url.startsWith("/api/")) {
    proxyToPython(request, response);
    return;
  }

  if (serveStatic(request, response)) {
    return;
  }

  response.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
  response.end("Not found");
}

startPythonBackend();

const server = http.createServer(handleRequest);
server.listen(PORT, HOST, () => {
  console.log(`Nova Node server running at http://${HOST}:${PORT}`);
  console.log(`Proxying API requests to Python at http://${PY_HOST}:${PY_PORT}`);
  console.log("Press Ctrl+C to stop both servers.");
});

process.on("SIGINT", () => {
  console.log("\nStopping Nova...");
  stopPythonBackend();
  server.close(() => process.exit(0));
});

process.on("SIGTERM", () => {
  stopPythonBackend();
  server.close(() => process.exit(0));
});
