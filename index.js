import express from "express";
import cors from "cors";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "10mb" }));

const STARHUB_DATA_URL =
  process.env.STARHUB_DATA_URL ||
  "https://raw.githubusercontent.com/flexisystems2000/StarHub-WAEC-Mock/main/aloc-questions-2027-chapter-1-revised.json";

const MYQUEST_BASE_URL =
  process.env.MYQUEST_BASE_URL || "https://myquest.com.ng/api";

const ALOC_BASE_URL =
  process.env.ALOC_BASE_URL || "https://aloc.com.ng/api";

let starHubCache = null;
let starHubCacheTime = 0;
const CACHE_DURATION = 10 * 60 * 1000;

function clean(value) {
  return String(value ?? "").trim();
}

function normalize(value) {
  return clean(value)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .trim();
}

function getQuestionText(item) {
  return (
    item.question ||
    item.text ||
    item.q_text ||
    item.q ||
    ""
  );
}

function normalizeOptions(item) {
  const options = item.options || item.option || {};

  if (Array.isArray(options)) {
    return options;
  }

  if (typeof options === "object" && options !== null) {
    return options;
  }

  return {};
}

function normalizeQuestion(item, source) {
  const question = getQuestionText(item);

  const answer =
    item.answer ??
    item.correctAnswer ??
    item.correct_answer ??
    item.correct_option ??
    item.solution ??
    "";

  return {
    id: item.id || item._id || `${source}-${Math.random().toString(36).slice(2)}`,
    question,
    options: normalizeOptions(item),
    answer,
    correct_answer: answer,
    explanation: item.explanation || item.solution_explanation || "",
    subject: item.subject || "",
    year: item.year || item.examYear || "",
    imageUrl: item.imageUrl || item.image_url || item.image || null,
    source,
    needsReview: item.needsReview ?? item.needs_review ?? false,
    reviewStatus: item.reviewStatus ?? item.review_status ?? null
  };
}

async function fetchJson(url, headers = {}) {
  const response = await fetch(url, { headers });

  if (!response.ok) {
    throw new Error(`Request failed: ${response.status} ${url}`);
  }

  return response.json();
}

async function loadStarHub(force = false) {
  if (
    !force &&
    starHubCache &&
    Date.now() - starHubCacheTime < CACHE_DURATION
  ) {
    return starHubCache;
  }

  const data = await fetchJson(STARHUB_DATA_URL);

  const questions = Array.isArray(data)
    ? data
    : data.questions || data.data || data.results || [];

  if (!Array.isArray(questions)) {
    throw new Error("StarHub returned an invalid question format.");
  }

  starHubCache = questions;
  starHubCacheTime = Date.now();

  return starHubCache;
}

function examMatches(item, exam) {
  if (!exam) return true;

  const itemExam = normalize(
    item.examType || item.exam || item.exam_type || item.category || ""
  );

  const requested = normalize(exam);

  if (!itemExam) return true;

  if (requested.includes("jamb") || requested.includes("utme")) {
    return itemExam.includes("jamb") || itemExam.includes("utme");
  }

  if (requested.includes("waec")) {
    return itemExam.includes("waec");
  }

  if (requested.includes("postutme")) {
    return itemExam.includes("postutme") || itemExam.includes("post utme");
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

function topicMatches(item, topic) {
  if (!topic) return true;

  const itemTopic = normalize(
    item.topic || item.chapter || item.section || ""
  );

  return !itemTopic || itemTopic === normalize(topic);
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

async function loadMyQuestFallback(params) {
  try {
    const url = new URL(`${MYQUEST_BASE_URL}/questions`);

    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, value);
      }
    }

    const data = await fetchJson(url.toString());

    return (Array.isArray(data) ? data : data.questions || data.data || [])
      .map(item => normalizeQuestion(item, "MyQuest"))
      .filter(item => item.question);
  } catch (error) {
    console.error("[MyQuest fallback]", error.message);
    return [];
  }
}

async function loadAlocFallback(params) {
  try {
    const url = new URL(`${ALOC_BASE_URL}/questions`);

    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== null && value !== "") {
        url.searchParams.set(key, value);
      }
    }

    const headers = {};

    if (process.env.ALOC_API_KEY) {
      headers.Authorization = `Bearer ${process.env.ALOC_API_KEY}`;
    }

    const data = await fetchJson(url.toString(), headers);

    return (Array.isArray(data) ? data : data.questions || data.data || [])
      .map(item => normalizeQuestion(item, "ALOC"))
      .filter(item => item.question);
  } catch (error) {
    console.error("[ALOC fallback]", error.message);
    return [];
  }
}

async function getQuestions(params, examType) {
  const subject = params.subject || "";
  const topic = params.topic || params.chapter || "";
  const requestedCount = Math.min(
    Math.max(Number(params.limit || params.count || 40), 1),
    100
  );

  let starHubQuestions = [];

  try {
    const allStarHub = await loadStarHub();

    starHubQuestions = allStarHub
      .filter(item => examMatches(item, examType))
      .filter(item => subjectMatches(item, subject))
      .filter(item => topicMatches(item, topic))
      // Deliberately do not filter review flags.
      .map(item => normalizeQuestion(item, "StarHub"))
      .filter(item => item.question);
  } catch (error) {
    console.error("[StarHub primary source]", error.message);
  }

  let combined = deduplicate(starHubQuestions);

  if (combined.length < requestedCount) {
    const missing = requestedCount - combined.length;

    let fallback = [];

    if (normalize(examType).includes("jamb")) {
      fallback = await loadMyQuestFallback({
        subject,
        topic,
        limit: missing
      });
    } else if (
      normalize(examType).includes("waec") ||
      normalize(examType).includes("postutme")
    ) {
      fallback = await loadAlocFallback({
        exam: examType,
        subject,
        topic,
        limit: missing
      });
    }

    combined = deduplicate([...combined, ...fallback]);
  }

  return combined.slice(0, requestedCount);
}

// Health check
app.get("/health", async (req, res) => {
  try {
    const questions = await loadStarHub();

    res.json({
      status: "ok",
      primarySource: "StarHub",
      starHubQuestions: questions.length,
      cacheDuration: "10 minutes"
    });
  } catch (error) {
    res.status(500).json({
      status: "error",
      message: error.message
    });
  }
});

// Provider information
app.get("/api/providers", (req, res) => {
  res.json({
    primary: "StarHub",
    secondary: ["MyQuest", "ALOC"],
    supportedExams: ["JAMB", "WAEC", "POST-UTME", "NECO"],
    reviewFlagFiltering: false
  });
});

// Existing metadata endpoints
app.get("/api/exams", async (req, res) => {
  try {
    const data = await fetchJson(`${MYQUEST_BASE_URL}/exams`);
    res.json(data);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.get("/api/years", async (req, res) => {
  try {
    const data = await fetchJson(`${MYQUEST_BASE_URL}/years`);
    res.json(data);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

app.get("/api/subjects", async (req, res) => {
  try {
    const data = await fetchJson(`${MYQUEST_BASE_URL}/subjects`);
    res.json(data);
  } catch (error) {
    res.status(502).json({ error: error.message });
  }
});

// JAMB questions
app.post("/api/questions", async (req, res) => {
  try {
    const questions = await getQuestions(req.body || {}, "JAMB");

    res.json({
      success: true,
      source: "StarHub-first",
      count: questions.length,
      questions
    });
  } catch (error) {
    console.error("[JAMB]", error);
    res.status(500).json({ error: error.message });
  }
});

// WAEC questions
app.post("/api/waec-questions", async (req, res) => {
  try {
    const questions = await getQuestions(req.body || {}, "WAEC");

    res.json({
      success: true,
      source: "StarHub-first",
      count: questions.length,
      questions
    });
  } catch (error) {
    console.error("[WAEC]", error);
    res.status(500).json({ error: error.message });
  }
});

// Post-UTME questions
app.post("/api/post-utme-questions", async (req, res) => {
  try {
    const questions = await getQuestions(req.body || {}, "POST-UTME");

    res.json({
      success: true,
      source: "StarHub-first",
      count: questions.length,
      questions
    });
  } catch (error) {
    console.error("[POST-UTME]", error);
    res.status(500).json({ error: error.message });
  }
});

app.listen(PORT, () => {
  console.log(`Question server running on port ${PORT}`);
  console.log("Primary question source: StarHub");
  console.log("Fallback sources: MyQuest and ALOC");
});
