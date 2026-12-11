
import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import { createHash } from "node:crypto";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "10mb" }));

// =====================================================
// DATA SOURCES
// =====================================================

const STARHUB_DATA_URL =
  process.env.STARHUB_DATA_URL ||
  "https://raw.githubusercontent.com/flexisystems2000/StarHub-WAEC-Mock/main/aloc-questions-2027-chapter-1-revised.json";

const MYQUEST_BASE_URL =
  process.env.MYQUEST_BASE_URL || "https://myquest.com.ng/api";

const ALOC_BASE_URL =
  process.env.ALOC_BASE_URL || "https://aloc.com.ng/api";

const CACHE_DURATION = 10 * 60 * 1000;

let starHubCache = null;
let starHubCacheTime = 0;

// =====================================================
// AI CONFIGURATION — ENVIRONMENT ONLY
// =====================================================

const AI_CONFIG = {
  xkiroUrl: process.env.XKIRO_API_URL,
  xkiroModel: process.env.XKIRO_MODEL,

  groqUrl: process.env.GROQ_API_URL,
  groqModel: process.env.GROQ_MODEL,

  timeout: Number(process.env.AI_TIMEOUT || 25000),
  cacheDuration: Number(
    process.env.AI_CACHE_DURATION || 900000
  ),
  maxCacheEntries: Number(
    process.env.AI_CACHE_MAX_ENTRIES || 500
  ),
  maxTokens: Number(process.env.AI_MAX_TOKENS || 1800)
};

const aiCache = new Map();
const aiPending = new Map();

// =====================================================
// GENERAL HELPERS
// =====================================================

function clean(value) {
  return String(value ?? "").trim();
}

function normalize(value) {
  return clean(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

function getArray(data) {
  if (Array.isArray(data)) return data;
  if (Array.isArray(data?.questions)) return data.questions;
  if (Array.isArray(data?.data)) return data.data;
  if (Array.isArray(data?.results)) return data.results;
  return [];
}

// =====================================================
// QUESTION NORMALIZATION
// =====================================================

function getQuestionText(item) {
  const value =
    item.question ??
    item.text ??
    item.q_text ??
    item.q ??
    item.prompt ??
    "";

  return typeof value === "string"
    ? value
    : String(value ?? "");
}

function normalizeOptions(item) {
  const raw =
    item.options ??
    item.option ??
    item.choices ??
    item.answers ??
    {};

  const output = {};

  if (Array.isArray(raw)) {
    raw.forEach((value, index) => {
      if (index < 4 && value != null) {
        output["abcd"[index]] = value;
      }
    });

    return output;
  }

  if (raw && typeof raw === "object") {
    let index = 0;

    for (const [key, value] of Object.entries(raw)) {
      const normalizedKey = normalize(key)
        .replace(/^option/, "");

      let letter = null;

      if (/^[a-d]$/.test(normalizedKey)) {
        letter = normalizedKey;
      } else if (/^[1-4]$/.test(normalizedKey)) {
        letter = "abcd"[Number(normalizedKey) - 1];
      } else if (index < 4) {
        letter = "abcd"[index];
      }

      if (letter && value != null) {
        output[letter] = value;
      }

      index++;
    }
  }

  return output;
}

function normalizeAnswer(item) {
  const raw =
    item.answer ??
    item.correctAnswer ??
    item.correct_answer ??
    item.correctOption ??
    item.correct_option ??
    item.solution ??
    item.answerKey ??
    item.answer_key ??
    "";

  let value = raw;

  if (raw && typeof raw === "object") {
    value =
      raw.option ??
      raw.answer ??
      raw.correctAnswer ??
      raw.correct_answer ??
      raw.value ??
      "";
  }

  const answer = clean(value);

  const match = answer.match(
    /^(?:option\s*)?([a-d])(?:[\s.):-]|$)/i
  );

  return match ? match[1].toUpperCase() : answer;
}

function normalizeQuestion(item, source) {
  const metadata =
    item.metadata && typeof item.metadata === "object"
      ? item.metadata
      : {};

  const provenance =
    item.provenance && typeof item.provenance === "object"
      ? item.provenance
      : {};

  const options = normalizeOptions(item);
  const answer = normalizeAnswer(item);

  return {
    ...item,

    id:
      item.id ||
      item._id ||
      `${source}-${Math.random().toString(36).slice(2)}`,

    question: getQuestionText(item),

    options,
    option: options,

    answer,
    correct_answer: answer,

    explanation:
      item.explanation ??
      item.solution_explanation ??
      item.answerExplanation ??
      item.answer_explanation ??
      "",

    subject: item.subject || metadata.subject || "",

    year:
      item.year ??
      item.examYear ??
      item.exam_year ??
      "",

    examType:
      item.examType ||
      item.exam_type ||
      item.exam ||
      "",

    topic: item.topic || metadata.topic || "",
    subtopic: item.subtopic || metadata.subtopic || "",

    section:
      item.section ||
      item.passageTitle ||
      item.passage_title ||
      "",

    passage:
      item.passage ??
      item.comprehension ??
      item.readingPassage ??
      item.reading_passage ??
      null,

    instruction:
      item.instruction ??
      item.instructions ??
      item.questionInstruction ??
      item.question_instruction ??
      null,

    imageUrl:
      item.imageUrl ??
      item.image_url ??
      item.image ??
      item.diagramUrl ??
      item.diagram_url ??
      null,

    questionNumber:
      item.questionNumber ??
      item.question_number ??
      null,

    metadata,
    provenance,
    source,

    needsReview:
      item.needsReview ??
      item.needs_review ??
      metadata.needsReview ??
      metadata.needs_review ??
      false,

    reviewStatus:
      item.reviewStatus ??
      item.review_status ??
      provenance.reviewStatus ??
      provenance.review_status ??
      null
  };
}

// =====================================================
// HTTP HELPERS
// =====================================================

async function fetchJson(url, headers = {}) {
  const response = await fetch(url, { headers });

  if (!response.ok) {
    throw new Error(
      `Request failed: ${response.status} ${url}`
    );
  }

  return response.json();
}

// =====================================================
// STARHUB PRIMARY DATABASE
// =====================================================

async function loadStarHub(force = false) {
  if (
    !force &&
    starHubCache &&
    Date.now() - starHubCacheTime < CACHE_DURATION
  ) {
    return starHubCache;
  }

  const data = await fetchJson(STARHUB_DATA_URL);
  const questions = getArray(data);

  if (!questions.length) {
    throw new Error("StarHub returned no valid questions.");
  }

  starHubCache = questions;
  starHubCacheTime = Date.now();

  return starHubCache;
}

// =====================================================
// QUESTION FILTERS
// =====================================================

function examMatches(item, exam) {
  if (!exam) return true;

  const itemExam = normalize(
    item.examType ||
    item.exam_type ||
    item.exam ||
    item.category ||
    ""
  );

  const requested = normalize(exam);

  if (!itemExam) return false;

  if (requested.includes("jamb") || requested.includes("utme")) {
    return itemExam.includes("jamb") ||
      itemExam.includes("utme");
  }

  if (requested.includes("waec")) {
    return itemExam.includes("waec");
  }

  if (requested.includes("postutme")) {
    return itemExam.includes("postutme");
  }

  if (requested.includes("neco")) {
    return itemExam.includes("neco");
  }

  return itemExam === requested;
}

function subjectMatches(item, subject) {
  if (!subject) return true;
  return normalize(item.subject) === normalize(subject);
}

function yearMatches(item, year) {
  if (!year) return true;

  const itemYear =
    item.year ??
    item.examYear ??
    item.exam_year;

  return String(itemYear ?? "") === String(year);
}

function topicMatches(item, topic) {
  if (!topic) return true;

  const itemTopic = normalize(
    item.topic ||
    item.metadata?.topic ||
    item.chapter ||
    item.section ||
    ""
  );

  return itemTopic === normalize(topic);
}

function questionNumberMatches(item, questionNumber) {
  if (
    questionNumber === "" ||
    questionNumber === null ||
    questionNumber === undefined
  ) {
    return true;
  }

  const itemNumber =
    item.questionNumber ??
    item.question_number ??
    item.number ??
    null;

  return (
    itemNumber !== null &&
    String(itemNumber).trim() ===
      String(questionNumber).trim()
  );
}

function deduplicate(questions) {
  const seen = new Set();

  return questions.filter(item => {
    const key = normalize(item.question);

    if (!key || seen.has(key)) return false;

    seen.add(key);
    return true;
  });
}

// =====================================================
// MYQUEST SECONDARY SOURCE
// =====================================================

async function loadMyQuestFallback(params) {
  try {
    const url = new URL(`${MYQUEST_BASE_URL}/questions`);

    for (const [key, value] of Object.entries(params)) {
      if (
        value !== undefined &&
        value !== null &&
        value !== ""
      ) {
        url.searchParams.set(key, value);
      }
    }

    const data = await fetchJson(url.toString());

    return getArray(data)
      .map(item => normalizeQuestion(item, "MyQuest"))
      .filter(item => item.question);

  } catch (error) {
    console.error("[MyQuest fallback]", error.message);
    return [];
  }
}

// =====================================================
// ALOC SECONDARY SOURCE
// =====================================================

async function loadAlocFallback(params) {
  try {
    const url = new URL(`${ALOC_BASE_URL}/questions`);

    for (const [key, value] of Object.entries(params)) {
      if (
        value !== undefined &&
        value !== null &&
        value !== ""
      ) {
        url.searchParams.set(key, value);
      }
    }

    const headers = {};

    if (process.env.ALOC_API_KEY) {
      headers.Authorization =
        `Bearer ${process.env.ALOC_API_KEY}`;
    }

    const data = await fetchJson(url.toString(), headers);

    return getArray(data)
      .map(item => normalizeQuestion(item, "ALOC"))
      .filter(item => item.question);

  } catch (error) {
    console.error("[ALOC fallback]", error.message);
    return [];
  }
}

// =====================================================
// UNIVERSAL QUESTION RETRIEVAL
// =====================================================

async function getQuestions(params, examType) {
  const subject = params.subject || "";

  const year =
    params.exam_year_id ??
    params.year ??
    "";

  const topic =
    params.topic ||
    params.chapter ||
    "";

  const requestedQuestionNumber =
    params.questionNumber ??
    params.question_number ??
    "";

  const requestedCount = Math.min(
    Math.max(
      Number(params.limit || params.count || 40),
      1
    ),
    100
  );

  let starHubQuestions = [];

  try {
    const allStarHub = await loadStarHub();

    starHubQuestions = allStarHub
      .filter(item => examMatches(item, examType))
      .filter(item => subjectMatches(item, subject))
      .filter(item => yearMatches(item, year))
      .filter(item => topicMatches(item, topic))
      .filter(item =>
        questionNumberMatches(item, requestedQuestionNumber)
      )
      .map(item => normalizeQuestion(item, "StarHub"))
      .filter(item => item.question);

  } catch (error) {
    console.error("[StarHub primary]", error.message);
  }

  let combined = deduplicate(starHubQuestions);

  if (
    combined.length < requestedCount &&
    requestedQuestionNumber === ""
  ) {
    const missing = requestedCount - combined.length;

    let fallback = [];

    if (normalize(examType).includes("jamb")) {
      fallback = await loadMyQuestFallback({
        exam: examType,
        subject,
        year,
        topic,
        limit: missing
      });

    } else if (
      normalize(examType).includes("waec") ||
      normalize(examType).includes("postutme") ||
      normalize(examType).includes("neco")
    ) {
      fallback = await loadAlocFallback({
        exam: examType,
        subject,
        year,
        topic,
        limit: missing
      });
    }

    fallback = fallback
      .filter(item => subjectMatches(item, subject))
      .filter(item => yearMatches(item, year));

    combined = deduplicate([
      ...combined,
      ...fallback
    ]);
  }

  return combined.slice(0, requestedCount);
}

// =====================================================
// AI OPTION NORMALIZATION
// =====================================================

function normalizeAIOptions(options) {
  if (!options) return {};

  const output = {};

  if (Array.isArray(options)) {
    options.forEach((option, index) => {
      const key = String.fromCharCode(65 + index);

      const value =
        option?.text ??
        option?.value ??
        option?.content ??
        option;

      output[key] = String(value);
    });

    return output;
  }

  if (typeof options === "object") {
    for (const [key, value] of Object.entries(options)) {
      const normalizedKey = String(key)
        .trim()
        .replace(/^option\s*/i, "")
        .toUpperCase();

      if (!/^[A-Z]$/.test(normalizedKey)) continue;

      output[normalizedKey] = String(
        value?.text ??
        value?.value ??
        value?.content ??
        value
      );
    }
  }

  return output;
}

// =====================================================
// AI RESPONSE PARSING
// =====================================================

function extractAIJson(content) {
  if (Array.isArray(content)) {
    content = content
      .map(item => item.text || "")
      .join("\n");
  }

  if (typeof content !== "string") {
    throw new Error("AI returned an invalid response.");
  }

  const cleaned = content
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  const first = cleaned.indexOf("{");
  const last = cleaned.lastIndexOf("}");

  if (first === -1 || last === -1) {
    throw new Error("AI did not return valid JSON.");
  }

  return JSON.parse(
    cleaned.slice(first, last + 1)
  );
}

function validateAIAnswer(result, options) {
  if (!result || typeof result !== "object") {
    throw new Error("Invalid AI answer structure.");
  }

  const validKeys = Object.keys(options);

  let answer = result.correctAnswer ?? result.answer;

  if (typeof answer === "string") {
    answer = answer
      .trim()
      .toUpperCase()
      .replace(/^OPTION\s*/, "")
      .replace(/[.)\s].*$/, "");
  }

  const confidence = ["high", "medium", "low"].includes(
    String(result.confidence).toLowerCase()
  )
    ? String(result.confidence).toLowerCase()
    : "low";

  const validAnswer = validKeys.includes(answer);

  const rawExplanations =
    result.optionExplanations &&
    typeof result.optionExplanations === "object"
      ? result.optionExplanations
      : {};

  const optionExplanations = {};

  for (const key of validKeys) {
    optionExplanations[key] = String(
      rawExplanations[key] ??
      rawExplanations[key.toLowerCase()] ??
      ""
    ).trim();
  }

  const explanation = String(
    result.explanation || ""
  ).trim();

  const missingExplanations = validKeys.some(
    key => !optionExplanations[key]
  );

  const needsReview =
    !validAnswer ||
    confidence === "low" ||
    !explanation ||
    missingExplanations;

  return {
    answer: validAnswer ? answer : null,
    correctAnswer: validAnswer ? answer : null,
    explanation,
    optionExplanations,
    confidence,
    needsReview,
    reviewReason: needsReview
      ? String(
          result.reviewReason ||
          "Answer requires verification."
        )
      : null
  };
}

// =====================================================
// AI PROMPT
// =====================================================

function buildQuestionPrompt(data) {
  const optionsText = Object.entries(data.options)
    .map(([key, value]) => `${key}: ${value}`)
    .join("\n");

  return `
You are an independent examination question solver and tutor.

Solve the supplied question independently.

IMPORTANT RULES:

1. Determine the answer yourself.
2. Never assume a database answer is correct.
3. Read the entire question carefully.
4. Use the supplied comprehension passage when available.
5. Do not invent facts.
6. Explain why the correct answer is correct.
7. Explain why EVERY incorrect option is incorrect.
8. If the question is ambiguous, incomplete or unreliable,
   flag it for review instead of guessing.
9. Never force an answer when information is insufficient.
10. Return valid JSON only.

QUESTION:
${data.question}

PASSAGE:
${data.passage || "No passage supplied."}

INSTRUCTIONS:
${data.instruction || "No additional instructions."}

OPTIONS:
${optionsText}

Return this JSON structure:

{
  "correctAnswer": "A",
  "explanation": "Detailed explanation of the solution.",
  "optionExplanations": {
    "A": "Explanation of option A.",
    "B": "Explanation of option B.",
    "C": "Explanation of option C.",
    "D": "Explanation of option D."
  },
  "confidence": "high",
  "reviewReason": ""
}

Use only the option keys supplied.
`;
}

// =====================================================
// PROVIDER CONFIGURATION
// =====================================================

function getProviderConfig(provider) {
  const config = provider === "xkiro"
    ? {
        key: process.env.XKIRO_API_KEY,
        url: AI_CONFIG.xkiroUrl,
        model: AI_CONFIG.xkiroModel
      }
    : {
        key: process.env.GROQ_API_KEY,
        url: AI_CONFIG.groqUrl,
        model: AI_CONFIG.groqModel
      };

  if (!config.key || !config.url || !config.model) {
    throw new Error(
      `${provider} configuration is incomplete.`
    );
  }

  try {
    const parsedUrl = new URL(config.url);

    if (!["https:", "http:"].includes(parsedUrl.protocol)) {
      throw new Error("Unsupported provider URL protocol.");
    }
  } catch {
    throw new Error(`${provider} API URL is invalid.`);
  }

  return config;
}

// =====================================================
// AI PROVIDER REQUEST
// =====================================================

async function callAIProvider(provider, prompt, options) {
  const { key, url, model } =
    getProviderConfig(provider);

  const controller = new AbortController();

  const timeoutId = setTimeout(
    () => controller.abort(),
    AI_CONFIG.timeout
  );

  try {
    const response = await fetch(url, {
      method: "POST",
      signal: controller.signal,

      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${key}`
      },

      body: JSON.stringify({
        model,

        messages: [
          {
            role: "system",
            content:
              "You are a precise examination solver. Return JSON only."
          },
          {
            role: "user",
            content: prompt
          }
        ],

        temperature: 0.1,
        max_tokens: AI_CONFIG.maxTokens
      })
    });

    const responseText = await response.text();

    if (!response.ok) {
      throw new Error(
        `${provider} HTTP ${response.status}: ` +
        responseText.slice(0, 300)
      );
    }

    let payload;

    try {
      payload = JSON.parse(responseText);
    } catch {
      throw new Error(
        `${provider} returned invalid API JSON.`
      );
    }

    const content =
      payload?.choices?.[0]?.message?.content;

    if (!content) {
      throw new Error(
        `${provider} returned an empty answer.`
      );
    }

    const parsed = extractAIJson(content);

    return {
      ...validateAIAnswer(parsed, options),
      provider,
      model
    };

  } finally {
    clearTimeout(timeoutId);
  }
}

// =====================================================
// PROVIDER FALLBACK
// =====================================================

async function generateAIExplanation(data) {
  const prompt = buildQuestionPrompt(data);
  const errors = [];

  // Primary provider
  if (process.env.XKIRO_API_KEY) {
    try {
      console.log("[AI] Trying xKiro...");

      const result = await callAIProvider(
        "xkiro",
        prompt,
        data.options
      );

      console.log("[AI] xKiro succeeded.");

      return result;

    } catch (error) {
      errors.push(`xKiro: ${error.message}`);

      console.error(
        "[AI] xKiro failed:",
        error.message
      );
    }
  }

  // Automatic fallback
  if (process.env.GROQ_API_KEY) {
    try {
      console.log("[AI] Falling back to Groq...");

      const result = await callAIProvider(
        "groq",
        prompt,
        data.options
      );

      console.log("[AI] Groq succeeded.");

      return result;

    } catch (error) {
      errors.push(`Groq: ${error.message}`);

      console.error(
        "[AI] Groq failed:",
        error.message
      );
    }
  }

  throw new Error(
    errors.join(" | ") ||
    "No AI provider API keys are configured."
  );
}

// =====================================================
// AI CACHE
// =====================================================

function getAICacheKey(data) {
  return createHash("sha256")
    .update(JSON.stringify(data))
    .digest("hex");
}

function getCachedAIResult(key) {
  const cached = aiCache.get(key);

  if (!cached) return null;

  if (cached.expiresAt <= Date.now()) {
    aiCache.delete(key);
    return null;
  }

  return cached.result;
}

function saveAICache(key, result) {
  if (aiCache.size >= AI_CONFIG.maxCacheEntries) {
    const oldestKey = aiCache.keys().next().value;

    if (oldestKey) {
      aiCache.delete(oldestKey);
    }
  }

  aiCache.set(key, {
    result,
    expiresAt: Date.now() + AI_CONFIG.cacheDuration
  });
}

// =====================================================
// AI EXPLANATION ENDPOINT
// =====================================================

app.post("/api/ai/explain", async (req, res) => {
  try {
    const body = req.body || {};

    const question = clean(body.question);

    const options = normalizeAIOptions(body.options);

    const passage = clean(
      body.passage ??
      body.comprehensionPassage ??
      ""
    );

    const instruction = clean(
      body.instruction ??
      body.instructions ??
      ""
    );

    if (!question) {
      return res.status(400).json({
        success: false,
        error: "Question is required."
      });
    }

    if (Object.keys(options).length < 2) {
      return res.status(400).json({
        success: false,
        error: "At least two answer options are required."
      });
    }

    const data = {
      question,
      options,
      passage,
      instruction
    };

    const cacheKey = getAICacheKey(data);

    const cached = getCachedAIResult(cacheKey);

    if (cached) {
      return res.json({
        success: true,
        cached: true,
        ...cached
      });
    }

    // Deduplicate simultaneous identical requests.
    if (aiPending.has(cacheKey)) {
      const result = await aiPending.get(cacheKey);

      return res.json({
        success: true,
        cached: false,
        ...result
      });
    }

    const pendingRequest =
      generateAIExplanation(data);

    aiPending.set(cacheKey, pendingRequest);

    try {
      const result = await pendingRequest;

      saveAICache(cacheKey, result);

      return res.json({
        success: true,
        cached: false,
        ...result
      });

    } finally {
      aiPending.delete(cacheKey);
    }

  } catch (error) {
    console.error(
      "[AI] Explanation failed:",
      error.message
    );

    return res.status(502).json({
      success: false,
      error: "AI explanation is temporarily unavailable.",
      details: "Please try again shortly."
    });
  }
});

// =====================================================
// AI STATUS
// =====================================================

app.get("/api/ai/status", (req, res) => {
  res.json({
    status: "ok",

    providers: {
      xkiro: {
        configured: Boolean(
          process.env.XKIRO_API_KEY &&
          AI_CONFIG.xkiroUrl &&
          AI_CONFIG.xkiroModel
        ),
        model: AI_CONFIG.xkiroModel || null,
        priority: 1
      },

      groq: {
        configured: Boolean(
          process.env.GROQ_API_KEY &&
          AI_CONFIG.groqUrl &&
          AI_CONFIG.groqModel
        ),
        model: AI_CONFIG.groqModel || null,
        priority: 2
      }
    },

    cache: {
      entries: aiCache.size,
      maxEntries: AI_CONFIG.maxCacheEntries,
      durationMinutes:
        AI_CONFIG.cacheDuration / 60000
    }
  });
});

// =====================================================
// RESPONSE FORMAT
// =====================================================

function questionResponse(res, questions) {
  return res.json({
    success: true,
    source: "StarHub-first",
    count: questions.length,
    data: questions,
    questions
  });
}

// =====================================================
// HEALTH CHECK
// =====================================================

app.get("/health", async (req, res) => {
  try {
    const questions = await loadStarHub();

    res.json({
      status: "ok",
      primarySource: "StarHub",
      starHubQuestions: questions.length,
      cacheDuration: "10 minutes",
      aiEnabled: Boolean(
        process.env.XKIRO_API_KEY ||
        process.env.GROQ_API_KEY
      )
    });

  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

// =====================================================
// PROVIDERS
// =====================================================

app.get("/api/providers", (req, res) => {
  res.json({
    primary: "StarHub",
    secondary: ["MyQuest", "ALOC"],

    ai: {
      primary: "xKiro",
      fallback: "Groq",
      endpoint: "/api/ai/explain"
    },

    supportedExams: [
      "JAMB",
      "WAEC",
      "POST-UTME",
      "NECO"
    ],

    normalization: "Universal Question JSON",
    reviewFlagFiltering: false,
    questionNumberFiltering: true
  });
});

// =====================================================
// METADATA ENDPOINTS
// =====================================================

app.get("/api/exams", async (req, res) => {
  try {
    const data = await fetchJson(
      `${MYQUEST_BASE_URL}/exams`
    );

    res.json(data);

  } catch (error) {
    res.status(502).json({
      error: error.message
    });
  }
});

app.get("/api/years", async (req, res) => {
  try {
    const data = await fetchJson(
      `${MYQUEST_BASE_URL}/years`
    );

    res.json(data);

  } catch (error) {
    res.status(502).json({
      error: error.message
    });
  }
});

app.get("/api/subjects", async (req, res) => {
  try {
    const data = await fetchJson(
      `${MYQUEST_BASE_URL}/subjects`
    );

    res.json(data);

  } catch (error) {
    res.status(502).json({
      error: error.message
    });
  }
});

// =====================================================
// JAMB
// =====================================================

app.post("/api/questions", async (req, res) => {
  try {
    const questions = await getQuestions(
      req.body || {},
      "JAMB"
    );

    questionResponse(res, questions);

  } catch (error) {
    console.error("[JAMB]", error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// =====================================================
// WAEC
// =====================================================

app.post("/api/waec-questions", async (req, res) => {
  try {
    const questions = await getQuestions(
      req.body || {},
      "WAEC"
    );

    questionResponse(res, questions);

  } catch (error) {
    console.error("[WAEC]", error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// =====================================================
// POST-UTME
// =====================================================

app.post("/api/post-utme-questions", async (req, res) => {
  try {
    const questions = await getQuestions(
      req.body || {},
      "POST-UTME"
    );

    questionResponse(res, questions);

  } catch (error) {
    console.error("[POST-UTME]", error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// =====================================================
// START SERVER
// =====================================================

app.listen(PORT, () => {
  console.log(`Question server running on port ${PORT}`);
  console.log("Primary source: StarHub");
  console.log("Secondary sources: MyQuest and ALOC");
  console.log("Question format: Universal Question JSON");
  console.log("Question number filtering: enabled");
  console.log("AI primary provider: xKiro");
  console.log("AI fallback provider: Groq");
  console.log("AI models and URLs: environment controlled");
  console.log("AI endpoint: /api/ai/explain");
});
