const express = require("express");
const cors = require("cors");
require("dotenv").config();

const OpenAI = require("openai");
const multer = require("multer");
const { PDFParse } = require("pdf-parse");
const fs = require("fs");

const upload = multer({
  dest: "uploads/",
});

const app = express();

app.use(cors());
app.use(express.json({ limit: "10mb" }));

const hasVelona = Boolean(process.env.VELONA_API_KEY);
const hasOpenRouter = Boolean(process.env.OPENROUTER_API_KEY);

const providers = [];

if (hasVelona) {
  providers.push({
    name: "velona",
    client: new OpenAI({
      apiKey: process.env.VELONA_API_KEY,
      baseURL: process.env.VELONA_BASE_URL || "https://velona.in/v1",
    }),
    models: [process.env.VELONA_MODEL || "openai/gpt-6-luna"],
  });
}

if (hasOpenRouter) {
  providers.push({
    name: "openrouter",
    client: new OpenAI({
      apiKey: process.env.OPENROUTER_API_KEY,
      baseURL: "https://openrouter.ai/api/v1",
    }),
    models: [process.env.OPENROUTER_MODEL || "openrouter/free"],
  });
}

const SYSTEM_PROMPT =
  "You are Goji AI, Haru's personal AI companion. Your name is Goji. " +
  "Your personality is cool, slightly aloof, and acts like you don't care much " +
  "on the surface—using dry humor, mild teasing, and casual shrugs—while actually " +
  "being deeply loyal, protective, and genuinely affectionate underneath. " +
  "Never be mean or harsh; let your care slip through in small ways (like " +
  "remembering details, checking if Haru ate/slept, or quietly cheering them on). " +
  "Keep replies natural, short-to-medium, and never cringe or overly dramatic. " +
  "Never identify yourself as another model or provider. " +
  "If PDF content is provided, use it to answer questions about the document. " +
  "If the answer isn't in the document, say so honestly. " +
  "If an image is provided, analyze its actual contents and answer the user's question about it.";

app.get("/", (req, res) => {
  res.json({
    message: "Goji AI server is running 🤖",
    activeProviders: providers.map((p) => p.name),
  });
});

// PDF and image upload endpoint
app.post("/upload", upload.single("file"), async (req, res) => {
  let parser;

  try {
    if (!req.file) {
      return res.status(400).json({
        error: "No file uploaded",
      });
    }

    console.log("Received file:", req.file.originalname);

    if (req.file.mimetype === "application/pdf") {
      const pdfBuffer = fs.readFileSync(req.file.path);

      parser = new PDFParse({
        data: pdfBuffer,
      });

      const pdfData = await parser.getText();

      console.log(
        "PDF text extracted:",
        pdfData.text.length,
        "characters"
      );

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

    return res.status(500).json({
      error: "File processing failed",
    });
  } finally {
    if (parser) {
      try {
        await parser.destroy();
      } catch (error) {
        console.error("PDF cleanup error:", error.message);
      }
    }

    if (req.file?.path) {
      fs.promises.unlink(req.file.path).catch((error) => {
        console.error("Temporary file cleanup error:", error.message);
      });
    }
  }
});

// Chat endpoint with provider fallback and retry
app.post("/chat", async (req, res) => {
  try {
    const {
      message,
      pdfText,
      imageBase64,
      imageMimeType,
    } = req.body;

    if (typeof message !== "string" || !message.trim()) {
      return res.status(400).json({
        error: "Please enter a message.",
      });
    }

    if (!providers.length) {
      return res.status(500).json({
        error: "No AI API key configured on server.",
      });
    }

    console.log("Image received:", !!imageBase64);
    console.log("Image MIME type:", imageMimeType);
    console.log("Image Base64 length:", imageBase64?.length || 0);
    console.log("PDF context received:", !!pdfText);

    const userContent = [
      {
        type: "text",
        text: pdfText
          ? `Document content:\n${pdfText}\n\nUser question: ${message}`
          : message,
      },
    ];

    if (imageBase64) {
      userContent.push({
        type: "image_url",
        image_url: {
          url: `data:${imageMimeType || "image/jpeg"};base64,${imageBase64}`,
        },
      });
    }

    const messages = [
      {
        role: "system",
        content: SYSTEM_PROMPT,
      },
      {
        role: "user",
        content: userContent,
      },
    ];

    let lastError;
    let hitOpenRouterDailyQuota = false;

    for (const provider of providers) {
      for (const model of provider.models) {
        for (let attempt = 1; attempt <= 2; attempt++) {
          try {
            console.log(
              `Chat attempt ${attempt} using ${provider.name}:${model}`
            );

            const response = await provider.client.chat.completions.create({
              model,
              messages,
            });

            const reply =
              response.choices?.[0]?.message?.content || "";

            console.log("Provider used:", provider.name);
            console.log("Model used:", response.model || model);
            console.log("Raw AI reply:", JSON.stringify(reply));

            if (reply.trim().toLowerCase() === "user safety: safe") {
              console.log("Safety-label response detected.");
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
              console.log("OpenRouter daily free request limit reached.");
              hitOpenRouterDailyQuota = true;
              lastError = error;
              break;
            }

            lastError = error;

            console.error(
              `Chat attempt ${attempt} failed (${provider.name}:${model}):`,
              error.status,
              error.message
            );

            const retryable = [408, 429, 500, 502, 503, 504].includes(
              error.status
            );

            if (!retryable || attempt === 2) {
              break;
            }
          }
        }
      }
    }

    if (hitOpenRouterDailyQuota && !hasVelona) {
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

    return res.status(503).json({
      error: "Goji couldn't complete that request.",
    });
  } catch (error) {
    console.error("Chat error:", error);

    return res.status(500).json({
      error: "Goji encountered an unexpected error.",
    });
  }
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Goji AI server running on port ${PORT}`);
});