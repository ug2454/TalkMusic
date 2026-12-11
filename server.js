const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.OPENAI_API_KEY;
const MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
};

function extractJsonObject(text) {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end === -1 || end <= start) return null;
  return text.slice(start, end + 1);
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (chunk) => {
      data += chunk;
      if (data.length > 1_000_000) {
        reject(new Error("Request body too large"));
      }
    });
    req.on("end", () => resolve(data));
    req.on("error", reject);
  });
}

async function handleChat(req, res) {
  if (!API_KEY) {
    sendJson(res, 500, {
      error: "Server missing OPENAI_API_KEY. Set it in your environment.",
    });
    return;
  }

  let parsed;
  try {
    const body = await readBody(req);
    parsed = body ? JSON.parse(body) : {};
  } catch {
    sendJson(res, 400, { error: "Invalid JSON payload." });
    return;
  }

  const message = typeof parsed.message === "string" ? parsed.message.trim() : "";
  const history = Array.isArray(parsed.history) ? parsed.history : [];

  if (!message) {
    sendJson(res, 400, { error: "Message is required." });
    return;
  }

  const safeHistory = history
    .filter(
      (item) =>
        item &&
        (item.role === "user" || item.role === "assistant") &&
        typeof item.content === "string" &&
        item.content.trim().length > 0
    )
    .slice(-12)
    .map((item) => ({ role: item.role, content: item.content }));

  const messages = [
    {
      role: "system",
      content:
        "You are a concise, helpful music assistant in the TalkMusic app. Keep answers short and practical.",
    },
    ...safeHistory,
    { role: "user", content: message },
  ];

  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages,
        temperature: 0.7,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      sendJson(res, response.status, {
        error: "OpenAI API error",
        details: errText.slice(0, 300),
      });
      return;
    }

    const data = await response.json();
    const reply =
      data &&
      data.choices &&
      data.choices[0] &&
      data.choices[0].message &&
      typeof data.choices[0].message.content === "string"
        ? data.choices[0].message.content
        : "I could not generate a reply.";

    sendJson(res, 200, { reply });
  } catch (error) {
    sendJson(res, 500, {
      error: "Failed to call OpenAI API.",
      details: String(error && error.message ? error.message : error),
    });
  }
}

function normalizeArrangement(payload) {
  const safeTempo = Math.max(70, Math.min(180, Number(payload.tempo) || 110));
  const safeKey = typeof payload.key === "string" ? payload.key.slice(0, 24) : "C major";
  const safeStyle = typeof payload.style === "string" ? payload.style.slice(0, 80) : "cinematic";
  const safeLengthBeats = Math.max(8, Math.min(128, Number(payload.lengthBeats) || 32));
  const rawTracks = Array.isArray(payload.tracks) ? payload.tracks : [];

  const tracks = rawTracks
    .slice(0, 6)
    .map((track) => {
      const name = typeof track.name === "string" ? track.name.slice(0, 32) : "Track";
      const instrument = typeof track.instrument === "string" ? track.instrument.toLowerCase() : "piano";
      const events = Array.isArray(track.events)
        ? track.events
            .slice(0, 500)
            .map((event) => ({
              beat: Math.max(0, Number(event.beat) || 0),
              duration: Math.max(0.1, Math.min(8, Number(event.duration) || 1)),
              note: typeof event.note === "string" ? event.note.slice(0, 12) : "C4",
              velocity: Math.max(0.1, Math.min(1, Number(event.velocity) || 0.8)),
            }))
        : [];
      return { name, instrument, events };
    })
    .filter((track) => track.events.length > 0);

  return {
    tempo: safeTempo,
    key: safeKey,
    style: safeStyle,
    lengthBeats: safeLengthBeats,
    tracks,
  };
}

async function handleArrange(req, res) {
  if (!API_KEY) {
    sendJson(res, 500, {
      error: "Server missing OPENAI_API_KEY. Set it in your environment.",
    });
    return;
  }

  let parsed;
  try {
    const body = await readBody(req);
    parsed = body ? JSON.parse(body) : {};
  } catch {
    sendJson(res, 400, { error: "Invalid JSON payload." });
    return;
  }

  const transcript = typeof parsed.transcript === "string" ? parsed.transcript.trim() : "";
  const styleHint = typeof parsed.styleHint === "string" ? parsed.styleHint.trim() : "";

  if (!transcript) {
    sendJson(res, 400, { error: "Transcript is required." });
    return;
  }

  const prompt = [
    "Create a compact multi-track music arrangement from this text transcript.",
    "Output strict JSON only.",
    "Schema:",
    "{",
    '  "tempo": number (70-180),',
    '  "key": "e.g. C major",',
    '  "style": "short description",',
    '  "lengthBeats": number (8-128),',
    '  "tracks": [',
    "    {",
    '      "name": "track name",',
    '      "instrument": "one of drums,bass,guitar,violin,piano,synth",',
    '      "events": [',
    "        {",
    '          "beat": number (0+),',
    '          "duration": number (0.1-8),',
    '          "note": "MIDI note name like C4, F#3, or drum token kick/snare/hihat/openhat/clap/tom",',
    '          "velocity": number (0.1-1)',
    "        }",
    "      ]",
    "    }",
    "  ]",
    "}",
    "Requirements:",
    "- 3 to 5 tracks total with rhythm and harmony.",
    "- Always include drums and bass.",
    "- Melody should be guitar or violin.",
    "- Keep it musically coherent and loopable.",
    styleHint ? `Style hint: ${styleHint}` : "",
    `Transcript: ${transcript}`,
  ]
    .filter(Boolean)
    .join("\n");

  try {
    const response = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages: [
          {
            role: "system",
            content:
              "You are a music arranger that outputs valid JSON only and never markdown or prose.",
          },
          { role: "user", content: prompt },
        ],
        temperature: 0.7,
      }),
    });

    if (!response.ok) {
      const errText = await response.text();
      sendJson(res, response.status, {
        error: "OpenAI API error",
        details: errText.slice(0, 300),
      });
      return;
    }

    const data = await response.json();
    const rawText =
      data &&
      data.choices &&
      data.choices[0] &&
      data.choices[0].message &&
      typeof data.choices[0].message.content === "string"
        ? data.choices[0].message.content
        : "";

    const jsonText = extractJsonObject(rawText);
    if (!jsonText) {
      sendJson(res, 502, { error: "Model did not return JSON." });
      return;
    }

    let arrangement;
    try {
      arrangement = JSON.parse(jsonText);
    } catch {
      sendJson(res, 502, { error: "Failed to parse arrangement JSON." });
      return;
    }

    sendJson(res, 200, { arrangement: normalizeArrangement(arrangement) });
  } catch (error) {
    sendJson(res, 500, {
      error: "Failed to call OpenAI API.",
      details: String(error && error.message ? error.message : error),
    });
  }
}

function serveStatic(req, res) {
  const requestPath = req.url === "/" ? "/index.html" : req.url;
  const cleanPath = requestPath.split("?")[0];
  const fsPath = path.join(process.cwd(), cleanPath);

  if (!fsPath.startsWith(process.cwd())) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }

  fs.readFile(fsPath, (err, content) => {
    if (err) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("Not Found");
      return;
    }

    const ext = path.extname(fsPath).toLowerCase();
    res.writeHead(200, {
      "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    });
    res.end(content);
  });
}

const server = http.createServer((req, res) => {
  if (req.method === "POST" && req.url === "/api/chat") {
    handleChat(req, res);
    return;
  }
  if (req.method === "POST" && req.url === "/api/arrange") {
    handleArrange(req, res);
    return;
  }

  if (req.method === "GET") {
    serveStatic(req, res);
    return;
  }

  res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8" });
  res.end("Method Not Allowed");
});

server.listen(PORT, () => {
  console.log(`TalkMusic server running at http://localhost:${PORT}`);
});
