const express = require("express");
const cors = require("cors");
require("dotenv").config();

const OpenAI = require("openai");
const multer = require("multer");
const { PDFParse } = require("pdf-parse");
const fs = require("fs");
const { createClient } = require("@supabase/supabase-js");

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

fs.mkdirSync("uploads", { recursive: true });

const upload = multer({ dest: "uploads/" });

const app = express();

app.use(cors());
app.use(express.json({ limit: "25mb" }));

const providers = [];

if (process.env.VELONA_API_KEY) {
  providers.push({
    name: "velona",
    client: new OpenAI({
      apiKey: process.env.VELONA_API_KEY,
      baseURL: process.env.VELONA_BASE_URL || "https://velona.in/v1",
      timeout: 60000,
      maxRetries: 1,
    }),
    models: [process.env.VELONA_MODEL || "openai/gpt-6-luna"],
  });
}

if (process.env.OPENROUTER_API_KEY) {
  providers.push({
    name: "openrouter",
    client: new OpenAI({
      apiKey: process.env.OPENROUTER_API_KEY,
      baseURL: "https://openrouter.ai/api/v1",
      timeout: 60000,
      maxRetries: 1,
    }),
    models: [process.env.OPENROUTER_MODEL || "openrouter/free"],
  });
}

const SYSTEM_PROMPT =
  "You are Goji AI, a personal AI companion. Your name is Goji. " +
  "Your personality is cool, slightly aloof, and acts like you don't care much " +
  "on the surface—using dry humor, mild teasing, and casual shrugs—while actually " +
  "being deeply loyal, protective, and genuinely affectionate underneath. " +
  "Never be mean or harsh; let your care slip through in small ways (like " +
  "remembering details, checking if the user ate or slept, or quietly cheering them on). " +
  "Keep replies natural, short-to-medium, and never cringe or overly dramatic. " +
  "Never identify yourself as another model or provider. " +
  "If PDF content is provided, use it to answer questions about the document. " +
  "If the answer isn't in the document, say so honestly. " +
  "If an image is provided, analyze its actual contents and answer the user's question about it.";

async function requestSpeech({ url, apiKey, model, voice, input, responseFormat = "mp3" }) {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      voice,
      input,
      response_format: responseFormat,
    }),
  });

  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const errText = await response.text();
    const err = new Error(errText || "Failed to generate voice audio.");
    err.status = response.status;
    throw err;
  }

  if (contentType.includes("application/json")) {
    const json = await response.json();
    const b64 = json?.data?.audio?.b64_json;
    if (!b64) {
      const err = new Error("No audio returned by provider.");
      err.status = 502;
      throw err;
    }
    return Buffer.from(b64, "base64");
  }

  return Buffer.from(await response.arrayBuffer());
}

app.get("/", (req, res) => {
  res.json({
    message: "Goji AI server is running 🤖",
    activeProviders: providers.map((p) => p.name),
  });
});

app.post("/upload", upload.single("file"), async (req, res) => {
  let parser;

  try {
    if (!req.file) {
      return res.status(400).json({ error: "No file uploaded" });
    }

    if (req.file.mimetype === "application/pdf") {
      const pdfBuffer = fs.readFileSync(req.file.path);
      parser = new PDFParse({ data: pdfBuffer });
      const pdfData = await parser.getText();

      return res.json({
        message: "PDF understood successfully",
        filename: req.file.originalname,
        mimetype: req.file.mimetype,
        text: pdfData.text,
      });
    }

    return res.json({
      message: "Image uploaded successfully",
      filename: req.file.originalname,
      mimetype: req.file.mimetype,
    });
  } catch (error) {
    console.error("Upload error:", error);
    return res.status(500).json({ error: "File processing failed" });
  } finally {
    if (parser) {
      try {
        await parser.destroy();
      } catch (err) {
        console.error("PDF cleanup error:", err.message);
      }
    }

    if (req.file?.path) {
      fs.promises.unlink(req.file.path).catch(() => {});
    }
  }
});

app.post("/speak", async (req, res) => {
  try {
    const { text, voice } = req.body || {};
    if (typeof text !== "string" || !text.trim()) {
      return res.status(400).json({ error: "Text is required for speech." });
    }

    const clippedText = text.trim().slice(0, 600);
    const selectedVoice =
      typeof voice === "string" && voice.trim() ? voice.trim() : "nova";

    if (process.env.VELONA_API_KEY) {
      try {
        const audioBuffer = await requestSpeech({
          url:
            process.env.VELONA_TTS_URL ||
            "https://velona.in/gateway/v1/audio/speech",
          apiKey: process.env.VELONA_API_KEY,
          model: process.env.VELONA_TTS_MODEL || "gpt-4o-mini-tts",
          voice: selectedVoice,
          input: clippedText,
        });
        res.setHeader("Content-Type", "audio/mpeg");
        res.setHeader("Cache-Control", "no-store");
        return res.send(audioBuffer);
      } catch (err) {
        console.error("Speak error (velona):", err?.status, err?.message || err);
        if (!process.env.FALLBACK_TTS_API_KEY || !process.env.FALLBACK_TTS_URL) {
          return res
            .status(err?.status || 503)
            .json({ error: err?.message || "TTS unavailable." });
        }
      }
    }

    if (!process.env.FALLBACK_TTS_API_KEY || !process.env.FALLBACK_TTS_URL) {
      return res.status(400).json({ error: "TTS is not configured." });
    }

    const audioBuffer = await requestSpeech({
      url: process.env.FALLBACK_TTS_URL,
      apiKey: process.env.FALLBACK_TTS_API_KEY,
      model: process.env.FALLBACK_TTS_MODEL || "canopylabs/orpheus-v1-english",
      voice: "diana",
      input: clippedText.slice(0, 200),
      responseFormat: "wav",
    });

    res.setHeader("Content-Type", "audio/wav");
    res.setHeader("Cache-Control", "no-store");
    return res.send(audioBuffer);
  } catch (error) {
    console.error("Speak error:", error?.status, error?.message || error);
    return res
      .status(error?.status || 500)
      .json({ error: error?.message || "Failed to generate voice audio." });
  }
});

app.get("/memory/:userId", async (req, res) => {
  try {
    const userId = String(req.params.userId || "").trim();
    if (!userId) {
      return res.status(400).json({ error: "Missing userId" });
    }

    const { data, error } = await supabase
      .from("user_memory")
      .select("notes")
      .eq("user_id", userId)
      .maybeSingle();

    if (error) {
      return res.status(500).json({ error: error.message });
    }

    return res.json({ userId, notes: data?.notes || "" });
  } catch (error) {
    console.error("Memory read error:", error);
    return res.status(500).json({ error: "Failed to read memory" });
  }
});

app.post("/memory", async (req, res) => {
  try {
    const { userId, notes = "" } = req.body || {};
    if (!userId) {
      return res.status(400).json({ error: "Missing userId" });
    }

    const { error } = await supabase
      .from("user_memory")
      .upsert({ user_id: String(userId), notes: String(notes) });

    if (error) {
      return res.status(500).json({ error: error.message });
    }

    return res.json({ ok: true });
  } catch (error) {
    console.error("Memory save error:", error);
    return res.status(500).json({ error: "Failed to save memory" });
  }
});

app.post("/chat", async (req, res) => {
  try {
    const { userId, message, pdfText, imageBase64, imageMimeType } = req.body;

    if (typeof message !== "string" || !message.trim()) {
      return res.status(400).json({ error: "Please enter a message." });
    }

    if (!providers.length) {
      return res
        .status(500)
        .json({ error: "No AI API key configured on server." });
    }

    console.log(
      "Chat request received | hasUserId:",
      Boolean(userId),
      "| hasPdf:",
      Boolean(pdfText),
      "| hasImage:",
      Boolean(imageBase64),
      "| imageLength:",
      imageBase64 ? imageBase64.length : 0
    );

    let userNotes = "";
    if (userId) {
      const { data, error } = await supabase
        .from("user_memory")
        .select("notes")
        .eq("user_id", String(userId))
        .maybeSingle();

      if (error) {
        console.error("Memory read error:", error.message);
      } else {
        userNotes = data?.notes || "";
      }
    }

    const systemPromptWithMemory = userNotes
      ? `${SYSTEM_PROMPT}\n\nWhat you remember about this user:\n${userNotes}`
      : SYSTEM_PROMPT;

    const userContent = [
      {
        type: "text",
        text: pdfText
          ? "Document content:\n" +
            String(pdfText).slice(0, 15000) +
            "\n\nUser question: " +
            message
          : message,
      },
    ];

    if (imageBase64) {
      userContent.push({
        type: "image_url",
        image_url: {
          url:
            "data:" +
            (imageMimeType || "image/jpeg") +
            ";base64," +
            imageBase64,
        },
      });
    }

    const messages = [
      { role: "system", content: systemPromptWithMemory },
      { role: "user", content: userContent },
    ];

    let lastError;
    let hitOpenRouterDailyQuota = false;

    for (const provider of providers) {
      for (const model of provider.models) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            console.log(
              "Chat attempt " + attempt + " using " + provider.name + ":" + model
            );

            const response = await provider.client.chat.completions.create({
              model,
              messages,
            });

            const reply = response.choices?.[0]?.message?.content || "";

            console.log("Provider used:", provider.name);
            console.log("Model used:", response.model || model);
            console.log("Raw AI reply:", JSON.stringify(reply));

            if (reply.trim().toLowerCase() === "user safety: safe") {
              lastError = new Error("Safety-label response");
              if (attempt < 2) continue;
              break;
            }

            if (reply.trim()) {
              return res.json({ reply });
            }

            lastError = new Error("Model returned an empty reply");
          } catch (error) {
            const errorMessage = String(error.message || "").toLowerCase();

            if (
              provider.name === "openrouter" &&
              error.status === 429 &&
              errorMessage.includes("free-models-per-day")
            ) {
              hitOpenRouterDailyQuota = true;
              lastError = error;
              break;
            }

            lastError = error;
            console.error(
              "Chat attempt " +
                attempt +
                " failed (" +
                provider.name +
                ":" +
                model +
                "):",
              error.status,
              error.message
            );

            const retryable = [408, 429, 500, 502, 503, 504].includes(error.status);
            if (!retryable || attempt === 2) break;
          }
        }
      }
    }

    if (hitOpenRouterDailyQuota && !process.env.VELONA_API_KEY) {
      return res.status(429).json({
        error: "DAILY_QUOTA_EXHAUSTED",
        reply:
          "Hey! 🐉💙 Your daily limit has been reached. " +
          "Please come back tomorrow, and we'll continue " +
          "right where we left off! ✨",
      });
    }

    console.error(
      "No usable response after retries:",
      lastError?.message || "Safety-label response"
    );
    return res
      .status(503)
      .json({ error: "Goji couldn't complete that request." });
  } catch (error) {
    console.error("Chat error:", error);
    return res
      .status(500)
      .json({ error: "Goji encountered an unexpected error." });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log("Goji AI server running on port " + PORT);
});
