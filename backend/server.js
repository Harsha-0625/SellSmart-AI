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
app.set("trust proxy", 1);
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
// Connect to Razorpay Live Mode separately
const razorpayLive =
  process.env.RAZORPAY_LIVE_KEY_ID &&
  process.env.RAZORPAY_LIVE_KEY_SECRET
    ? new Razorpay({
        key_id: process.env.RAZORPAY_LIVE_KEY_ID,
        key_secret: process.env.RAZORPAY_LIVE_KEY_SECRET
      })
    : null;

// Select the correct Razorpay client
function getRazorpayClient(mode) {
  if (mode === "live") {
    if (!razorpayLive) {
      throw new Error("Razorpay Live Mode credentials are missing.");
    }

    return razorpayLive;
  }

  return razorpay;
}
// Read JSON requests
app.use(express.json({
  limit: "10kb",
  verify: (req, res, buf) => {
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


// Get the logged-in user's monthly generation usage
app.get("/api/usage", requireAuth, async (req, res) => {
  try {
    const userId = req.user.id;
    const currentMonth = new Date();
    currentMonth.setUTCDate(1);
    const monthStart = currentMonth.toISOString().slice(0, 10);

    // Check the user's subscription
    const { data: subscription, error: subscriptionError } =
      await req.supabaseUserClient
        .from("user_subscriptions")
        .select("plan, status, current_period_end")
        .eq("user_id", userId)
        .maybeSingle();

    if (subscriptionError) {
      console.error("Usage subscription lookup failed:", subscriptionError.message);
      return res.status(500).json({
        success: false,
        message: "Unable to retrieve subscription information."
      });
    }

    const isPremium =
      subscription &&
      subscription.plan === "premium" &&
      subscription.status === "active" &&
      (
        !subscription.current_period_end ||
        new Date(subscription.current_period_end) > new Date()
      );

    // Premium users do not have a Free-plan usage limit
    if (isPremium) {
      return res.json({
        success: true,
        plan: "premium",
        isPremium: true
      });
    }

    // Retrieve this user's usage for the current month
    const { data: usage, error: usageError } =
      await req.supabaseUserClient
        .from("generation_usage")
        .select("generations_used")
        .eq("user_id", userId)
        .eq("month_start", monthStart)
        .maybeSingle();

    if (usageError) {
      console.error("Monthly usage lookup failed:", usageError.message);
      return res.status(500).json({
        success: false,
        message: "Unable to retrieve monthly usage."
      });
    }

    const used = usage ? usage.generations_used : 0;
    const limit = 10;

    return res.json({
      success: true,
      plan: "free",
      isPremium: false,
      used,
      limit,
      remaining: Math.max(0, limit - used)
    });

  } catch (error) {
    console.error("Usage API error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to retrieve usage information."
    });
  }
});

// Create Razorpay Premium subscription
app.post("/api/create-subscription", requireAuth, async (req, res) => {
  try {
    // Prevent duplicate active Premium subscriptions
    const { data: currentSubscription, error: currentError } =
      await supabaseAdmin
        .from("user_subscriptions")
        .select("plan, status, razorpay_subscription_id")
        .eq("user_id", req.user.id)
        .maybeSingle();

    if (currentError) {
      console.error("Current subscription lookup error:", currentError.message);

      return res.status(500).json({
        success: false,
        message: "Unable to verify your current subscription."
      });
    }

    if (
      currentSubscription &&
      currentSubscription.plan === "premium" &&
      currentSubscription.status === "active" &&
      currentSubscription.razorpay_subscription_id
    ) {
      return res.status(400).json({
        success: false,
        message: "You already have an active Premium subscription."
      });
    }

    const mode = process.env.RAZORPAY_MODE === "live"
      ? "live"
      : "test";

    const razorpayClient = getRazorpayClient(mode);

    const planId = mode === "live"
      ? process.env.RAZORPAY_LIVE_PLAN_ID
      : process.env.RAZORPAY_PLAN_ID;

    if (!planId) {
      return res.status(500).json({
        success: false,
        message: "Razorpay plan configuration is missing."
      });
    }

    const subscription = await razorpayClient.subscriptions.create({
      plan_id: planId,
      total_count: 12,
      quantity: 1,
      customer_notify: 1,
      notes: {
        supabase_user_id: req.user.id,
        gateway_mode: mode
      }
    });

    const { error: dbError } = await supabaseAdmin
      .from("razorpay_subscriptions")
      .insert({
        user_id: req.user.id,
        gateway_mode: mode,
        razorpay_subscription_id: subscription.id,
        razorpay_plan_id: planId,
        status: subscription.status || "created",
        updated_at: new Date().toISOString()
      });

    if (dbError) {
      console.error("Subscription database error:", dbError.message);

      try {
        await razorpayClient.subscriptions.cancel(
          subscription.id,
          false
        );

        console.log(
          "Unrecorded Razorpay subscription cancelled:",
          subscription.id
        );

      } catch (cleanupError) {
        console.error(
          "URGENT: Unable to cancel unrecorded Razorpay subscription:",
          subscription.id,
          cleanupError.message
        );

        return res.status(500).json({
          success: false,
          message: "Subscription details could not be saved and automatic cancellation failed. Please contact support."
        });
      }

      return res.status(500).json({
        success: false,
        message: "Subscription could not be saved. The newly created payment subscription was cancelled. Please try again later."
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

    // Identify the gateway for this subscription
    const { data: paymentRecord, error: paymentError } =
      await supabaseAdmin
        .from("razorpay_subscriptions")
        .select("gateway_mode, razorpay_subscription_id")
        .eq("razorpay_subscription_id", userSubscription.razorpay_subscription_id)
        .eq("user_id", req.user.id)
        .maybeSingle();

    if (paymentError || !paymentRecord) {
      console.error("Payment record lookup error:", paymentError?.message);

      return res.status(500).json({
        success: false,
        message: "Unable to identify the payment gateway. Please contact support."
      });
    }

    const razorpayClient = getRazorpayClient(paymentRecord.gateway_mode);

    await razorpayClient.subscriptions.cancel(
      paymentRecord.razorpay_subscription_id,
      true
    );

    const now = new Date().toISOString();

    const { error: paymentUpdateError } = await supabaseAdmin
      .from("razorpay_subscriptions")
      .update({
        cancel_at_period_end: true,
        updated_at: now
      })
      .eq("razorpay_subscription_id", paymentRecord.razorpay_subscription_id)
      .eq("user_id", req.user.id);

    if (paymentUpdateError) {
      console.error("Payment cancellation tracking error:", paymentUpdateError.message);

      return res.status(500).json({
        success: false,
        message: "Cancellation was sent to Razorpay, but payment records could not be updated. Please contact support before trying again."
      });
    }

    const { error: updateError } = await supabaseAdmin
      .from("user_subscriptions")
      .update({
        cancel_at_period_end: true,
        updated_at: now
      })
      .eq("user_id", req.user.id)
      .eq("razorpay_subscription_id", paymentRecord.razorpay_subscription_id);

    if (updateError) {
      console.error("Subscription cancellation tracking error:", updateError.message);

      return res.status(500).json({
        success: false,
        message: "Cancellation was sent to Razorpay, but account records could not be updated. Please contact support."
      });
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


// Verify Razorpay webhook notifications safely
function createRazorpayWebhookHandler(mode) {
  return async (req, res) => {
    try {
      // 1. Verify webhook signature
      const signature = req.headers["x-razorpay-signature"];

      const webhookSecret = mode === "live"
        ? process.env.RAZORPAY_LIVE_WEBHOOK_SECRET
        : process.env.RAZORPAY_WEBHOOK_SECRET;

      if (!signature || !req.rawBody || !webhookSecret) {
        return res.sendStatus(400);
      }

      const expectedSignature = crypto
        .createHmac("sha256", webhookSecret)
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

      // 2. Validate event details
      const event = req.body?.event;
      const subscription = req.body?.payload?.subscription?.entity;
      const eventId = req.headers["x-razorpay-event-id"];
      const eventCreatedAt = Number(req.body?.created_at);

const supportedEvents = [
  "subscription.authenticated",
  "subscription.pending",
  "subscription.activated",
  "subscription.updated",
  "subscription.charged",
  "subscription.cancelled",
  "subscription.completed",
  "subscription.halted",
  "subscription.paused",
  "subscription.resumed"
];

      if (!supportedEvents.includes(event)) {
        return res.json({ received: true });
      }

      if (
        !subscription?.id ||
        typeof eventId !== "string" ||
        !eventId.trim() ||
        !Number.isFinite(eventCreatedAt) ||
        eventCreatedAt <= 0
      ) {
        return res.sendStatus(400);
      }

      // 3. Confirm this subscription belongs to the correct gateway
      const { data: paymentRecord, error: lookupError } =
        await supabaseAdmin
          .from("razorpay_subscriptions")
          .select("id")
          .eq("razorpay_subscription_id", subscription.id)
          .eq("gateway_mode", mode)
          .maybeSingle();

      if (lookupError) {
        console.error("Webhook lookup error:", lookupError.message);
        return res.sendStatus(500);
      }

      if (!paymentRecord) {
        return res.json({ received: true });
      }

      // 4. Fetch the latest subscription state from Razorpay
      const razorpayClient = getRazorpayClient(mode);

      const latestSubscription =
        await razorpayClient.subscriptions.fetch(subscription.id);

const validStatuses = [
  "created",
  "authenticated",
  "active",
  "pending",
  "paused",
  "halted",
  "cancelled",
  "completed",
  "expired"
];

      const latestStatus = latestSubscription?.status;

      if (!validStatuses.includes(latestStatus)) {
        console.error(
          "Unexpected Razorpay subscription status:",
          latestStatus
        );
        return res.sendStatus(500);
      }

      // 5. Convert Razorpay period end into a database timestamp
      let currentPeriodEnd = null;

      if (
        latestSubscription.current_end !== undefined &&
        latestSubscription.current_end !== null
      ) {
        const periodEndSeconds = Number(latestSubscription.current_end);

        if (
          !Number.isFinite(periodEndSeconds) ||
          periodEndSeconds <= 0
        ) {
          return res.sendStatus(500);
        }

        currentPeriodEnd = new Date(
          periodEndSeconds * 1000
        ).toISOString();
      }
      // An active subscription must have a valid billing-period end
      if (latestStatus === "active" && !currentPeriodEnd) {
        console.error(
          "Active Razorpay subscription has no valid billing-period end."
        );
        return res.sendStatus(500);
      }
      // 6. Atomically process the event in Supabase
      const { data: processed, error: rpcError } =
        await supabaseAdmin.rpc("process_razorpay_webhook", {
          p_subscription_id: subscription.id,
          p_gateway_mode: mode,
          p_event_created_at: new Date(
            eventCreatedAt * 1000
          ).toISOString(),
          p_event_id: eventId,
          p_subscription_status: latestStatus,
          p_current_period_end: currentPeriodEnd
        });

      if (rpcError) {
        console.error(
          "Atomic webhook processing error:",
          rpcError.message
        );
        return res.sendStatus(500);
      }

      console.log("Razorpay webhook processed:", {
        mode,
        event,
        subscriptionId: subscription.id,
        status: latestStatus,
        processed
      });

      return res.json({ received: true });

    } catch (error) {
      console.error(
        "Webhook processing error:",
        error.message
      );
      return res.sendStatus(500);
    }
  };
}
// Test Mode webhook (existing URL)
app.post(
  "/api/razorpay-webhook",
  createRazorpayWebhookHandler("test")
);

// Live Mode webhook (separate URL)
app.post(
  "/api/razorpay-webhook-live",
  createRazorpayWebhookHandler("live")
);

// Generate AI marketing content
app.post("/api/generate", generateLimiter, requireAuth, async (req, res) => {
  let generationRequestId = null;
  let usageCount = null;

  const refundGenerationAttempt = async () => {
    if (
      !generationRequestId ||
      usageCount === -1
    ) {
      return;
    }

    try {
      const { data, error } = await supabaseAdmin.rpc(
        "refund_generation_attempt",
        {
          p_request_id: generationRequestId
        }
      );

      if (error) {
        console.error("Generation refund failed:", error.message);
      } else if (data !== true) {
        console.warn("Generation refund was not applied:", generationRequestId);
      } else {
        console.log("Failed generation allowance refunded.");
      }
    } catch (refundError) {
      console.error("Generation refund error:", refundError.message);
    }
  };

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
// Reserve and track this generation attempt atomically
generationRequestId = crypto.randomUUID();

const reservationResult =
  await req.supabaseUserClient.rpc("reserve_generation_attempt", {
    p_request_id: generationRequestId
  });

usageCount = reservationResult.data;
const usageError = reservationResult.error;

if (usageError) {
  await refundGenerationAttempt();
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
// Ensure the generation allowance was successfully reserved
if (
  !Number.isInteger(usageCount) ||
  (usageCount !== -1 && (usageCount < 1 || usageCount > 10))
) {
  await refundGenerationAttempt();

  console.error("Invalid generation reservation result:", usageCount);

  return res.status(500).json({
    success: false,
    message: "Unable to verify your generation allowance. Please try again."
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

    if (response.status !== "completed") {
      console.error("OpenAI response was not completed:", {
        status: response.status,
        reason: response.incomplete_details?.reason || null
      });

      await refundGenerationAttempt();

      return res.status(502).json({
        success: false,
        message: "AI could not complete the content. Please try again."
      });
    }

    const generatedContent = response.output_text?.trim();

    if (!generatedContent) {
      console.error("OpenAI returned empty marketing content.");

      await refundGenerationAttempt();

      return res.status(502).json({
        success: false,
        message: "AI returned empty content. Please try again."
      });
    }

    res.json({
      success: true,
      message: "AI marketing content generated successfully!",
      data: {
        product,
        price,
        language,
        style,
        generatedContent
      }
    });

  } catch (error) {
    await refundGenerationAttempt();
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