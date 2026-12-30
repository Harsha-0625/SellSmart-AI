require("dotenv").config({ path: require("path").join(__dirname, ".env") });

const express = require("express");
const path = require("path");
const crypto = require("crypto");
const OpenAI = require("openai");
const { rateLimit } = require("express-rate-limit");
const helmet = require("helmet");
const { createClient } = require("@supabase/supabase-js");
const Razorpay = require("razorpay");

const app = express();
// Supabase backend connection
const supabaseAdmin = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SECRET_KEY
);
// Security headers (CSP disabled for inline website scripts and styles)
app.use(helmet({
  contentSecurityPolicy: false
}));

// Limit AI generation requests to protect API usage
const generateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: "draft-8",
  legacyHeaders: false,
  message: {
    success: false,
    message: "Generation limit reached. Please try again after 15 minutes."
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
// Connect to Razorpay
const razorpay = new Razorpay({
  key_id: process.env.RAZORPAY_KEY_ID,
  key_secret: process.env.RAZORPAY_KEY_SECRET
});
// Read JSON requests
app.use(express.json({
  limit: "10kb",
  verify: (req, res, buf) => {const path = require("path");
    req.rawBody = buf;
  }
}));

// Verify logged-in Supabase users
async function requireAuth(req, res, next) {
  try {
    const authHeader = req.headers.authorization;

    if (!authHeader || !authHeader.startsWith("Bearer ")) {
      return res.status(401).json({
        success: false,
        message: "Please log in to continue."
      });
    }

    const token = authHeader.substring(7);

    const { data, error } = await supabaseAdmin.auth.getUser(token);

    if (error || !data.user) {
      return res.status(401).json({
        success: false,
        message: "Invalid or expired login session."
      });
    }

    req.user = data.user;
    req.accessToken = token;
    req.supabaseUserClient = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_PUBLISHABLE_KEY,
  {
    global: {
      headers: {
        Authorization: `Bearer ${token}`
      }
    },
    auth: {
      persistSession: false,
      autoRefreshToken: false,
      detectSessionInUrl: false
    }
  }
);


    next();

  } catch (error) {
    return res.status(401).json({
      success: false,
      message: "Authentication failed."
    });
  }
}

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

// Create Razorpay Premium subscription
app.post("/api/create-subscription", requireAuth, async (req, res) => {
  try {
    const subscription = await razorpay.subscriptions.create({
      plan_id: process.env.RAZORPAY_PLAN_ID,
      total_count: 12,
      quantity: 1,
      customer_notify: 1,
      notes: {
        supabase_user_id: req.user.id
      }
    });

    // Save the subscription ID against the logged-in user
    const { error: dbError } = await supabaseAdmin
      .from("user_subscriptions")
      .upsert({
        user_id: req.user.id,
        plan: "free",
        status: "inactive",
        razorpay_subscription_id: subscription.id,
        updated_at: new Date().toISOString()
      }, {
        onConflict: "user_id"
      });

    if (dbError) {
      console.error("Subscription database error:", dbError.message);

      return res.status(500).json({
        success: false,
        message: "Unable to save subscription details. Please try again."
      });
    }

    res.json({
      success: true,
      subscriptionId: subscription.id,
      checkoutUrl: subscription.short_url
    });

  } catch (error) {
    console.error("Razorpay subscription error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to create Premium subscription. Please try again."
    });
  }
});

// Schedule Premium subscription cancellation
app.post("/api/cancel-subscription", requireAuth, async (req, res) => {
  try {
    const { data: userSubscription, error: dbError } =
      await supabaseAdmin
        .from("user_subscriptions")
        .select("razorpay_subscription_id, plan, status, current_period_end")
        .eq("user_id", req.user.id)
        .maybeSingle();

    if (dbError) {
      console.error("Cancellation lookup error:", dbError.message);

      return res.status(500).json({
        success: false,
        message: "Unable to retrieve subscription details."
      });
    }

    if (
      !userSubscription ||
      userSubscription.plan !== "premium" ||
      userSubscription.status !== "active" ||
      !userSubscription.razorpay_subscription_id
    ) {
      return res.status(400).json({
        success: false,
        message: "No active Premium subscription found."
      });
    }

    const cancelledSubscription =
      await razorpay.subscriptions.cancel(
        userSubscription.razorpay_subscription_id,
        true
      );
const { error: updateError } = await supabaseAdmin
  .from("user_subscriptions")
  .update({
    cancel_at_period_end: true,
    updated_at: new Date().toISOString()
  })
  .eq("user_id", req.user.id);

if (updateError) {
  console.error("Cancellation tracking error:", updateError.message);
}
    res.json({
      success: true,
      message: "Your Premium cancellation has been scheduled. You will retain Premium access until the end of your current billing period.",
      currentPeriodEnd: userSubscription.current_period_end
    });

  } catch (error) {
    console.error("Subscription cancellation error:", error.message);

    res.status(500).json({
      success: false,
      message: "Unable to schedule subscription cancellation. Please try again."
    });
  }
});

// Verify Razorpay webhook notifications
app.post("/api/razorpay-webhook", async (req, res) => {
  try {
    const signature = req.headers["x-razorpay-signature"];

    if (!signature || !req.rawBody || !process.env.RAZORPAY_WEBHOOK_SECRET) {
      return res.sendStatus(400);
    }

    const expectedSignature = crypto
      .createHmac("sha256", process.env.RAZORPAY_WEBHOOK_SECRET)
      .update(req.rawBody)
      .digest("hex");

    const received = Buffer.from(signature, "utf8");
    const expected = Buffer.from(expectedSignature, "utf8");

    if (
      received.length !== expected.length ||
      !crypto.timingSafeEqual(received, expected)
    ) {
      return res.sendStatus(400);
    }

    const event = req.body.event;
    const subscription = req.body.payload?.subscription?.entity;

    if (!subscription?.id) {
      return res.json({ received: true });
    }

    const activeEvents = ["subscription.activated", "subscription.charged"];
    const inactiveEvents = [
      "subscription.cancelled",
      "subscription.completed",
      "subscription.halted"
    ];

    let update = null;

    if (activeEvents.includes(event)) {
      if (!subscription.current_end) {
        return res.sendStatus(400);
      }

      update = {
        plan: "premium",
        status: "active",
        current_period_end: new Date(
          subscription.current_end * 1000
        ).toISOString(),
        updated_at: new Date().toISOString()
      };
    } else if (inactiveEvents.includes(event)) {
      update = {
        plan: "free",
        status: event === "subscription.halted" ? "past_due" : "cancelled",
        updated_at: new Date().toISOString()
      };
    }

    if (update) {
      const { error } = await supabaseAdmin
        .from("user_subscriptions")
        .update(update)
        .eq("razorpay_subscription_id", subscription.id);

      if (error) {
        console.error("Webhook database error:", error.message);
        return res.sendStatus(500);
      }
    }

      res.json({ received: true });

  } catch (error) {
    console.error("Webhook processing error:", error.message);
    res.sendStatus(500);
  }
});

// Generate AI marketing content
app.post("/api/generate", generateLimiter, requireAuth, async (req, res) => {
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

const validLanguages = [
  "both",
  "english",
  "telugu",
  "hindi",
  "telugu_english",
  "hindi_english",
  "telugu_hindi",
  "all"
];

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
// Check and consume the user's monthly generation allowance
const { data: usageCount, error: usageError } =
  await req.supabaseUserClient.rpc("consume_generation");

if (usageError) {
  if (usageError.message.includes("FREE_LIMIT_REACHED")) {
    return res.status(403).json({
      success: false,
      message: "You have used all 10 free generations this month. Upgrade to Premium for ₹169/month."
    });
  }

  console.error("Usage tracking error:", usageError.message);

  return res.status(500).json({
    success: false,
    message: "Unable to verify your subscription and generation limit."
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

        LANGUAGE RULES:
        - english: Write entirely in English.
        - telugu: Write entirely in natural Telugu.
        - hindi: Write entirely in natural Hindi.
        - both: Write naturally in Telugu and English.
        - telugu_english: Write naturally in Telugu and English.
        - hindi_english: Write naturally in Hindi and English.
        - telugu_hindi: Write naturally in Telugu and Hindi.
        - all: Write naturally in Telugu, Hindi, and English.

        For multiple languages, provide each content section
        in all requested languages.
        Use natural, grammatically correct language.
        Do not mix languages unless they are requested.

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