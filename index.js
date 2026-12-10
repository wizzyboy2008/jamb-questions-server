
import express from "express";
import cors from "cors";
import dotenv from "dotenv";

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

  return match
    ? match[1].toUpperCase()
    : answer;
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

    subject:
      item.subject ||
      metadata.subject ||
      "",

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

    topic:
      item.topic ||
      metadata.topic ||
      "",

    subtopic:
      item.subtopic ||
      metadata.subtopic ||
      "",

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

// NEW: EXACT QUESTION NUMBER FILTER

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
    const url = new URL(
      `${MYQUEST_BASE_URL}/questions`
    );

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
    const url = new URL(
      `${ALOC_BASE_URL}/questions`
    );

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

  // STARHUB ALWAYS GETS FIRST PRIORITY.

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

  // A SPECIFIC QUESTION LOOKUP MUST NOT RETURN
  // AN UNRELATED QUESTION FROM A SECONDARY PROVIDER.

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
// RESPONSE FORMAT
// =====================================================

function questionResponse(res, questions) {
  return res.json({
    success: true,
    source: "StarHub-first",
    count: questions.length,

    // Both fields are provided for frontend compatibility.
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
      cacheDuration: "10 minutes"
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
});
