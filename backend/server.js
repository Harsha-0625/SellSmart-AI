require("dotenv").config();

const express = require("express");
const path = require("path");
const OpenAI = require("openai");
const { rateLimit } = require("express-rate-limit");
const helmet = require("helmet");

const app = express();

// Security headers (CSP disabled for inline website scripts and styles)
app.use(helmet({
  contentSecurityPolicy: false
}));
// Limit AI generation requests to protect API usage
const generateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Too many generation requests. Please try again after 15 minutes."
  }
});
const PORT = process.env.PORT || 3000;

// Check API key
if (!process.env.OPENAI_API_KEY) {
  console.error("OPENAI_API_KEY is missing from the .env file");
  process.exit(1);
}

// Connect to OpenAI
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

// Read JSON requests
app.use(express.json({ limit: "10kb" }));

// Protect backend files from public access
app.use("/backend", (req, res) => {
  res.sendStatus(404);
});

// Serve the SellSmart AI homepage
app.use(express.static(path.join(__dirname, "..")));

// Homepage status
app.get("/api/status", (req, res) => {
  res.json({
    success: true,
    message: "SellSmart AI backend is connected!"
  });
});

// Generate AI marketing content
app.post("/api/generate", generateLimiter, async (req, res) => {
  try {
    const {
  product,
  price,
  language = "english",
  style = "professional"
} = req.body || {};
if (String(price).length > 10) {
  return res.status(400).json({
    success: false,
    message: "Price is too long."
  });
}

    const validLanguages = ["both", "english", "telugu"];
const validStyles = ["professional", "creative", "luxury", "friendly"];

if (
  typeof product !== "string" ||
  !product.trim() ||
  product.trim().length > 100
) {
  return res.status(400).json({
    success: false,
    message: "Product name is required and must be under 100 characters."
  });
}

if (
  price === undefined ||
  price === null ||
  String(price).trim() === "" ||
  !Number.isFinite(Number(price)) ||
  Number(price) <= 0
) {
  return res.status(400).json({
    success: false,
    message: "Please enter a valid price greater than zero."
  });
}

if (
  !validLanguages.includes(String(language).toLowerCase()) ||
  !validStyles.includes(String(style).toLowerCase())
) {
  return res.status(400).json({
    success: false,
    message: "Invalid language or writing style selected."
  });
}

    const response = await openai.responses.create({
      model: "gpt-6-luna",
      instructions: `
        You are SellSmart AI, a professional marketing content generator.

        Create attractive and persuasive marketing content for products.

        Follow the requested language and writing style.

        Include:
        1. Product description
        2. Attractive marketing headline
        3. Instagram caption
        4. Relevant hashtags
        5. Call to action

        If Telugu and English are requested,
        write naturally in both languages.

        Do not invent product specifications or features.
        Use only the information provided.
      `,
      input: `
        Product: ${product.trim()}
        Price: ${String(price)}
        Language: ${language}
        Style: ${style}

        Generate complete marketing content for this product.
      `,
      max_output_tokens: 700
    });

    res.json({
      success: true,
      message: "AI marketing content generated successfully!",
      data: {
        product,
        price,
        language,
        style,
        generatedContent: response.output_text
      }
    });

  } catch (error) {
    console.error("OpenAI API error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to generate content. Please check your API configuration and try again."
    });
  }
});

// Start server
app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `SellSmart AI running at http://localhost:${PORT}`
  );
});