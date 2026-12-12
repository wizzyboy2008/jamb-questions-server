import express from "express";
import cors from "cors";
import dotenv from "dotenv";
import crypto from "node:crypto";

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json({ limit: "5mb" }));

// ======================================================
// CONFIGURATION
// ======================================================

const CONFIG = {
  port: Number(process.env.PORT || 3000),

  starHubUrl: process.env.STARHUB_DATA_URL,
  myQuestUrl: process.env.MYQUEST_BASE_URL || "https://myquest.com.ng/api",
  alocUrl: process.env.ALOC_BASE_URL || "https://aloc.com.ng/api",
  alocKey: process.env.ALOC_API_KEY || "",

  xKiroKey: process.env.XKIRO_API_KEY || "",
  xKiroUrl: (process.env.XKIRO_BASE_URL || "https://api.xkiro.com/v1").replace(/\/$/, ""),

  groqKey: process.env.GROQ_API_KEY || "",
  groqUrl: (process.env.GROQ_BASE_URL || "https://api.groq.com/openai/v1").replace(/\/$/, ""),

  groqFreeConfirmed:
    String(process.env.GROQ_FREE_TIER_CONFIRMED).toLowerCase() === "true",

  aiTimeout: Number(process.env.AI_TIMEOUT_MS || 30000),
  catalogTTL: Number(process.env.AI_CATALOG_TTL_MS || 300000),
  cacheTTL: Number(process.env.AI_CACHE_TTL_MS || 900000),
  cacheMax: Number(process.env.AI_CACHE_MAX_ENTRIES || 500),
  maxTokens: Number(process.env.AI_MAX_TOKENS || 1600),
  maxAttempts: Number(process.env.AI_MAX_MODEL_ATTEMPTS || 5),
  aiReviewConfidenceThreshold: Number(process.env.AI_REVIEW_CONFIDENCE_THRESHOLD || 0.75),

  dataCacheTTL: Number(process.env.DATA_CACHE_MS || 600000)
};

// ======================================================
// UTILITIES
// ======================================================

function hash(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function safeJson(value, fallback = {}) {
  if (typeof value !== "string") return value ?? fallback;

  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

function normalizeText(value) {
  return String(value ?? "").trim();
}

function normalizeSubject(value) {
  return normalizeText(value)
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

function normalizeTopic(value) {
  return normalizeText(value)
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

function extractArray(data) {
  if (Array.isArray(data)) return data;

  const candidates = [
    data?.questions,
    data?.data,
    data?.results,
    data?.items,
    data?.records,
    data?.data?.questions,
    data?.data?.results
  ];

  return candidates.find(Array.isArray) || [];
}

function buildQuery(params = {}) {
  const query = new URLSearchParams();

  for (const [key, value] of Object.entries(params)) {
    if (
      value !== undefined &&
      value !== null &&
      value !== ""
    ) {
      query.set(key, String(value));
    }
  }

  return query.toString();
}

async function fetchJSON(url, options = {}, timeout = 20000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);

  try {
    const response = await fetch(url, {
      ...options,
      signal: controller.signal,
      headers: {
        Accept: "application/json",
        ...(options.headers || {})
      }
    });

    const responseText = await response.text();
    const data = safeJson(responseText, { raw: responseText });

    if (!response.ok) {
      const error = new Error(
        data?.message ||
        data?.error ||
        `HTTP ${response.status}`
      );

      error.status = response.status;
      error.retryAfter = response.headers.get("retry-after");

      throw error;
    }

    return data;
  } finally {
    clearTimeout(timer);
  }
}

// ======================================================
// QUESTION NORMALIZATION
// ======================================================

function normalizeOptions(options) {
  if (Array.isArray(options)) {
    return options.map((option, index) => {
      if (typeof option === "string") {
        return {
          label: String.fromCharCode(65 + index),
          text: option
        };
      }

      return {
        label:
          option.label ||
          option.key ||
          String.fromCharCode(65 + index),

        text:
          option.text ||
          option.value ||
          option.option ||
          ""
      };
    });
  }

  if (options && typeof options === "object") {
    return Object.entries(options).map(([label, text]) => ({
      label,
      text: String(text ?? "")
    }));
  }

  return [];
}

// ======================================================
// IMAGE URL NORMALIZATION (EXTENDED)
// ======================================================

function normalizeImageUrl(value, depth = 0) {
  if (!value || depth > 6) return null;

  if (Array.isArray(value)) {
    for (const item of value) {
      const found = normalizeImageUrl(item, depth + 1);
      if (found) return found;
    }
    return null;
  }

  if (typeof value === "object") {
    const preferredKeys = [
      "url", "src", "href", "uri", "link", "path",
      "imageUrl", "image_url", "imageURL",
      "questionImage", "question_image",
      "original", "originalUrl", "original_url",
      "full", "fullUrl", "full_url", "large",
      "secure_url", "downloadUrl", "download_url"
    ];

    for (const key of preferredKeys) {
      if (value[key] !== undefined) {
        const found = normalizeImageUrl(value[key], depth + 1);
        if (found) return found;
      }
    }

    for (const [key, nested] of Object.entries(value)) {
      if (/image|img|diagram|figure|illustration|picture|photo|media|attachment/i.test(key)) {
        const found = normalizeImageUrl(nested, depth + 1);
        if (found) return found;
      }
    }

    return null;
  }

  if (typeof value !== "string") return null;

  const candidate = value.trim();
  if (!candidate) return null;

  try {
    const parsed = new URL(candidate);
    return parsed.protocol === "http:" || parsed.protocol === "https:"
      ? candidate
      : null;
  } catch {
    return null;
  }
}

function getQuestionImageUrl(question = {}) {
  const seen = new WeakSet();

  function walk(value, depth = 0) {
    if (!value || typeof value !== "object" || depth > 7 || seen.has(value)) {
      return null;
    }

    seen.add(value);

    if (Array.isArray(value)) {
      for (const item of value) {
        const found = walk(item, depth + 1);
        if (found) return found;
      }
      return null;
    }

    const entries = Object.entries(value);

    // First inspect fields explicitly named for images/diagrams.
    for (const [key, nested] of entries) {
      if (/image|img|diagram|figure|illustration|picture|photo|media|attachment/i.test(key)) {
        const found = normalizeImageUrl(nested);
        if (found) return found;

        const deeper = walk(nested, depth + 1);
        if (deeper) return deeper;
      }
    }

    // Then inspect common containers that may hold image fields.
    for (const [key, nested] of entries) {
      if (/metadata|meta|assets|content|question|data|payload|body|details|resource/i.test(key)) {
        const found = walk(nested, depth + 1);
        if (found) return found;
      }
    }

    return null;
  }

  const direct = walk(question);
  if (direct) return direct;

  // Some question banks embed diagrams directly in HTML or Markdown text.
  const textFields = [
    question.question,
    question.questionText,
    question.text,
    question.body,
    question.content,
    question.description
  ];

  for (const field of textFields) {
    if (typeof field !== "string") continue;

    const htmlMatch = field.match(/<img\b[^>]*?src\s*=\s*["']([^"']+)["']/i);
    if (htmlMatch) {
      const url = normalizeImageUrl(htmlMatch[1]);
      if (url) return url;
    }

    const markdownMatch = field.match(/!\[[^\]]*\]\((https?:\/\/[^)]+)\)/i);
    if (markdownMatch) {
      const url = normalizeImageUrl(markdownMatch[1]);
      if (url) return url;
    }
  }

  return null;
}

function getQuestionSubject(question = {}) {
  const metadata = question.metadata || question.meta || {};

  return (
    question.subject ??
    question.subjectName ??
    question.subject_name ??
    question.subjectSlug ??
    question.subject_slug ??
    question.subjectCode ??
    question.subject_code ??
    question.course ??
    question.courseName ??
    question.course_name ??
    metadata.subject ??
    metadata.subjectName ??
    metadata.subject_name ??
    ""
  );
}

function isBiologySubject(value) {
  const subject = normalizeSubject(value).replace(/-/g, "");

  return (
    subject === "biology" ||
    subject === "biologicalscience" ||
    subject.startsWith("biology")
  );
}

// ======================================================
// ANSWER NORMALIZATION
// ======================================================

function normalizeAnswer(answer, options = []) {
  if (answer === undefined || answer === null) return null;

  const value = String(answer).trim();

  if (!value) return null;

  const letter = value.match(/^[A-D]$/i);

  if (letter) return letter[0].toUpperCase();

  const matchingOption = options.find(option =>
    String(option.text).toLowerCase() === value.toLowerCase()
  );

  return matchingOption?.label || value;
}

// ======================================================
// QUESTION NORMALIZATION
// PRESERVES PASSAGES AND IMAGE INFORMATION
// ======================================================

function normalizeQuestion(question, index = 0, source = "unknown") {
  const metadata = question.metadata || question.meta || {};

  const options = normalizeOptions(
    question.options ||
    question.option ||
    question.answers ||
    question.choices
  );

  const answer = normalizeAnswer(
    question.correctAnswer ??
    question.correct_answer ??
    question.answer ??
    question.answerKey,
    options
  );

  const topic =
    question.topic ||
    question.topicName ||
    metadata.topic ||
    "";

  const subtopic =
    question.subtopic ||
    question.subTopic ||
    metadata.subtopic ||
    "";

  const section = question.section || "";

  const passageFlag =
    question.hasPassage ??
    metadata.hasPassage ??
    Boolean(
      section &&
      (
        normalizeTopic(topic).includes("comprehension") ||
        normalizeTopic(topic).includes("cloze") ||
        normalizeTopic(subtopic).includes("comprehension") ||
        normalizeTopic(subtopic).includes("cloze")
      )
    );

  const passage =
    question.passage ||
    question.comprehension ||
    question.comprehensionPassage ||
    (passageFlag ? section : null) ||
    null;

  const id =
    question.id ||
    question.questionId ||
    question.question_id ||
    hash(JSON.stringify({
      question: question.question || question.text || "",
      year: question.year ?? question.examYear ?? question.exam_year,
      index,
      source
    })).slice(0, 20);

  const normalizedSubject = getQuestionSubject(question);

  return {
    ...question,

    id: String(id),

    question:
      question.question ||
      question.questionText ||
      question.text ||
      question.body ||
      "",

    options,
    correctAnswer: answer,

    explanation:
      question.explanation ||
      question.solution ||
      "",

    subject: normalizedSubject,

    exam:
      question.exam ||
      question.examType ||
      "JAMB",

    year:
      question.year ??
      question.examYear ??
      question.exam_year ??
      question.yearOfExam ??
      question.year_of_exam ??
      null,

    topic,
    subtopic,

    metadata: {
      ...metadata,
      topic,
      subtopic
    },

    section,
    hasPassage: Boolean(passageFlag),
    passage,

    instruction:
      question.instruction ||
      question.sectionInstruction ||
      null,

    imageUrl: getQuestionImageUrl(question),

    tags: Array.isArray(question.tags)
      ? question.tags
      : [],

    source
  };
}

// ======================================================
// DATA CACHE
// ======================================================

const dataCache = new Map();

function getCachedData(key) {
  const item = dataCache.get(key);

  if (!item || Date.now() > item.expiresAt) {
    dataCache.delete(key);
    return null;
  }

  return item.value;
}

function setCachedData(key, value) {
  dataCache.set(key, {
    value,
    expiresAt: Date.now() + CONFIG.dataCacheTTL
  });
}

// ======================================================
// QUESTION PROVIDERS
// ======================================================

async function loadStarHub() {
  if (!CONFIG.starHubUrl) {
    console.error("[StarHub] STARHUB_DATA_URL is missing");
    return [];
  }

  try {
    const data = await fetchJSON(CONFIG.starHubUrl);

    let questions = extractArray(data);

    if (!questions.length && data && typeof data === "object") {
      questions = [data];
    }

    const normalized = questions.map((question, index) =>
      normalizeQuestion(question, index, "StarHub")
    );

    const english = normalized.filter(question =>
      normalizeSubject(question.subject) === "english-language"
    );

    const passages = english.filter(question =>
      question.hasPassage
    );

    const comprehension = passages.filter(question =>
      normalizeTopic(question.topic).includes("comprehension") ||
      normalizeTopic(question.subtopic).includes("comprehension")
    );

    const cloze = passages.filter(question =>
      normalizeTopic(question.subtopic).includes("cloze")
    );

    console.log("[StarHub] Loaded:", normalized.length);
    console.log("[StarHub] English:", english.length);
    console.log("[StarHub] Passage questions:", passages.length);
    console.log("[StarHub] Comprehension:", comprehension.length);
    console.log("[StarHub] Cloze:", cloze.length);
    console.log(
      "[StarHub] Questions with images:",
      normalized.filter(question => question.imageUrl).length
    );

    const biologyQuestions = normalized.filter(question =>
      isBiologySubject(question.subject)
    );

    console.log("[StarHub] Biology:", biologyQuestions.length);
    console.log(
      "[StarHub] Biology questions with images:",
      biologyQuestions.filter(question => question.imageUrl).length
    );

    return normalized;

  } catch (error) {
    console.error("[StarHub]", error.message);
    return [];
  }
}

async function loadMyQuest(params = {}) {
  try {
    const query = buildQuery(params);

    const url =
      `${CONFIG.myQuestUrl}/questions` +
      (query ? `?${query}` : "");

    const data = await fetchJSON(url);

    return extractArray(data).map((question, index) =>
      normalizeQuestion(question, index, "MyQuest")
    );

  } catch (error) {
    console.error("[MyQuest]", error.message);
    return [];
  }
}

async function loadAloc(params = {}) {
  try {
    const query = buildQuery(params);

    const url =
      `${CONFIG.alocUrl}/questions` +
      (query ? `?${query}` : "");

    const headers = CONFIG.alocKey
      ? { Authorization: `Bearer ${CONFIG.alocKey}` }
      : {};

    const data = await fetchJSON(url, { headers });

    return extractArray(data).map((question, index) =>
      normalizeQuestion(question, index, "ALOC")
    );

  } catch (error) {
    console.error("[ALOC]", error.message);
    return [];
  }
}

// ======================================================
// QUESTION FILTERING
// ======================================================

function filterQuestions(questions, params = {}) {
  return questions.filter(question => {

    if (
      params.subject &&
      normalizeSubject(question.subject) !==
      normalizeSubject(params.subject)
    ) {
      return false;
    }

    if (
      params.year &&
      String(question.year) !== String(params.year)
    ) {
      return false;
    }

    if (
      params.topic &&
      !normalizeTopic(question.topic).includes(
        normalizeTopic(params.topic)
      )
    ) {
      return false;
    }

    if (
      params.subtopic &&
      !normalizeTopic(question.subtopic).includes(
        normalizeTopic(params.subtopic)
      )
    ) {
      return false;
    }

    if (
      params.exam &&
      normalizeText(question.exam).toLowerCase() !==
      normalizeText(params.exam).toLowerCase()
    ) {
      return false;
    }

    if (params.hasPassage !== undefined) {
      const required =
        String(params.hasPassage).toLowerCase() === "true";

      if (Boolean(question.hasPassage) !== required) {
        return false;
      }
    }

    if (params.hasImage !== undefined) {
      const required =
        String(params.hasImage).toLowerCase() === "true";

      if (Boolean(question.imageUrl) !== required) {
        return false;
      }
    }

    if (params.source) {
      if (
        normalizeText(question.source).toLowerCase() !==
        normalizeText(params.source).toLowerCase()
      ) {
        return false;
      }
    }

    return true;
  });
}

// ======================================================
// QUESTION RETRIEVAL
// ======================================================

async function getQuestions(params = {}) {
  const cacheKey = hash(JSON.stringify(params));
  const cached = getCachedData(cacheKey);

  if (cached) return cached;

  const exam = normalizeText(params.exam || "JAMB").toUpperCase();

  const normalizedParams = {
    ...params,
    exam,
    limit: Math.min(
      Math.max(Number(params.limit || 50), 1),
      100
    )
  };

  let questions = await loadStarHub();

  questions = filterQuestions(questions, normalizedParams);

  if (
    !normalizedParams.source &&
    questions.length < normalizedParams.limit
  ) {
    const fallback =
      exam === "JAMB"
        ? await loadMyQuest(normalizedParams)
        : await loadAloc(normalizedParams);

    questions = [
      ...questions,
      ...filterQuestions(fallback, normalizedParams)
    ];
  }

  const seen = new Set();

  questions = questions.filter(question => {
    const key = question.id;

    if (seen.has(key)) return false;

    seen.add(key);
    return true;
  });

  questions = questions.slice(0, normalizedParams.limit);

  const result = {
    success: true,
    count: questions.length,
    questions
  };

  setCachedData(cacheKey, result);

  return result;
}

// ======================================================
// PASSAGE GROUPING
// ======================================================

function getPassageKey(question) {
  const passage = normalizeText(question.passage || question.section);

  if (!passage) return null;

  return hash(
    passage
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim()
  );
}

function groupPassageQuestions(questions) {
  const groups = new Map();

  for (const question of questions) {
    if (!question.hasPassage) continue;

    const passage = normalizeText(
      question.passage || question.section
    );

    if (!passage) continue;

    const key = getPassageKey(question);

    if (!groups.has(key)) {
      groups.set(key, {
        passageId: key,
        passage,
        topic: question.topic,
        subtopic: question.subtopic,
        subject: question.subject,
        year: question.year,
        source: question.source,
        questionCount: 0,
        questions: []
      });
    }

    const group = groups.get(key);

    group.questionCount++;
    group.questions.push(question);
  }

  return Array.from(groups.values());
}

// ======================================================
// PASSAGE API
// ======================================================

app.get("/api/passages", async (req, res) => {
  try {
    const params = {
      ...req.query,
      exam: req.query.exam || "JAMB",
      subject: req.query.subject || "english-language",
      hasPassage: "true",
      limit: 100
    };

    const result = await getQuestions(params);

    const groups = groupPassageQuestions(result.questions);

    res.json({
      success: true,
      count: groups.length,
      questionCount: result.count,
      passages: groups
    });

  } catch (error) {
    console.error("[Passage API]", error);

    res.status(500).json({
      success: false,
      error: error.message,
      passages: []
    });
  }
});

// ======================================================
// PASSAGE DIAGNOSTICS
// ======================================================

app.get("/api/passages/diagnostics", async (req, res) => {
  try {
    const questions = await loadStarHub();

    const english = questions.filter(question =>
      normalizeSubject(question.subject) === "english-language" &&
      String(question.exam).toLowerCase() === "jamb"
    );

    const passages = english.filter(question =>
      question.hasPassage
    );

    const comprehension = passages.filter(question =>
      normalizeTopic(question.topic).includes("comprehension") ||
      normalizeTopic(question.subtopic).includes("comprehension")
    );

    const cloze = passages.filter(question =>
      normalizeTopic(question.subtopic).includes("cloze")
    );

    res.json({
      success: true,
      totals: {
        allQuestions: questions.length,
        englishQuestions: english.length,
        passageQuestions: passages.length,
        comprehensionQuestions: comprehension.length,
        clozeQuestions: cloze.length
      },
      passageGroups: {
        all: groupPassageQuestions(passages).length,
        comprehension: groupPassageQuestions(comprehension).length,
        cloze: groupPassageQuestions(cloze).length
      },
      availableYears: [
        ...new Set(passages.map(question => question.year))
      ].sort((a, b) => Number(a) - Number(b))
    });

  } catch (error) {
    console.error("[Passage diagnostics]", error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ======================================================
// IMAGE QUESTION DIAGNOSTICS (RAW + NORMALIZED STARHUB)
// ======================================================

app.get("/api/images/diagnostics", async (req, res) => {
  try {
    const questions = await loadStarHub();

    const biology = questions.filter(question =>
      isBiologySubject(question.subject) &&
      String(question.exam || "JAMB").toLowerCase() === "jamb"
    );

    const nonEnglish = questions.filter(question =>
      normalizeSubject(question.subject) !== "english-language" &&
      String(question.exam || "JAMB").toLowerCase() === "jamb"
    );

    const bySubject = {};
    const bySubjectAndYear = {};

    for (const question of nonEnglish) {
      const subject = normalizeSubject(question.subject) || "unknown";
      const year = String(question.year ?? "unknown");

      bySubject[subject] ||= { total: 0, withImage: 0 };
      bySubject[subject].total++;

      if (question.imageUrl) bySubject[subject].withImage++;

      bySubjectAndYear[subject] ||= {};
      bySubjectAndYear[subject][year] ||= { total: 0, withImage: 0 };
      bySubjectAndYear[subject][year].total++;

      if (question.imageUrl) bySubjectAndYear[subject][year].withImage++;
    }

    let rawBiologyCount = 0;
    let rawBiologyWithImage = 0;
    const imageFieldPaths = {};
    const rawSubjectLabels = {};
    const rawFieldNames = new Set();
    let rawInspectionError = null;

    if (CONFIG.starHubUrl) {
      try {
        const rawPayload = await fetchJSON(CONFIG.starHubUrl);
        const rawRows = extractArray(rawPayload);
        const rawBiology = rawRows.filter(row =>
          isBiologySubject(getQuestionSubject(row))
        );

        rawBiologyCount = rawBiology.length;

        function scanImageFields(value, path = "", depth = 0, seen = new WeakSet()) {
          if (!value || typeof value !== "object" || depth > 7 || seen.has(value)) {
            return false;
          }

          seen.add(value);
          let foundAny = false;

          if (Array.isArray(value)) {
            value.forEach((item, index) => {
              if (scanImageFields(item, `${path}[${index}]`, depth + 1, seen)) {
                foundAny = true;
              }
            });
            return foundAny;
          }

          for (const [key, nested] of Object.entries(value)) {
            const nextPath = path ? `${path}.${key}` : key;

            if (/image|img|diagram|figure|illustration|picture|photo|media|attachment/i.test(key)) {
              if (normalizeImageUrl(nested)) {
                imageFieldPaths[nextPath] = (imageFieldPaths[nextPath] || 0) + 1;
                foundAny = true;
              } else if (scanImageFields(nested, nextPath, depth + 1, seen)) {
                foundAny = true;
              }
            } else if (/metadata|meta|assets|content|question|data|payload|body|details|resource/i.test(key)) {
              if (scanImageFields(nested, nextPath, depth + 1, seen)) {
                foundAny = true;
              }
            }
          }

          return foundAny;
        }

        for (const row of rawBiology) {
          const label = String(getQuestionSubject(row) || "unknown");
          rawSubjectLabels[label] = (rawSubjectLabels[label] || 0) + 1;

          Object.keys(row || {}).forEach(key => rawFieldNames.add(key));

          if (scanImageFields(row)) rawBiologyWithImage++;
        }
      } catch (rawError) {
        rawInspectionError = rawError.message;
        console.error("[Raw Biology diagnostics]", rawError.message);
      }
    }

    res.json({
      success: true,
      source: "StarHub",

      totals: {
        nonEnglishQuestions: nonEnglish.length,
        nonEnglishImageQuestions:
          nonEnglish.filter(question => question.imageUrl).length,
        biologyQuestions: biology.length,
        biologyWithImage:
          biology.filter(question => question.imageUrl).length
      },

      biologyRaw: {
        records: rawBiologyCount,
        recordsWithImageFields: rawBiologyWithImage,
        subjectLabels: rawSubjectLabels,
        topLevelFields: [...rawFieldNames].slice(0, 100),
        imageFieldPaths,
        inspectionError: rawInspectionError
      },

      bySubject,
      bySubjectAndYear
    });

  } catch (error) {
    console.error("[Image diagnostics]", error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ======================================================
// AI MODEL DISCOVERY
// ======================================================

let modelCatalog = {
  expiresAt: 0,
  models: []
};

const modelCooldowns = new Map();

function isZeroPrice(value) {
  if (value === undefined || value === null) return false;

  const number = Number(value);

  return Number.isFinite(number) && number === 0;
}

function isFreeXKiroModel(model) {
  const pricing = model.pricing || {};

  const accessTier =
    String(model.access_tier || "").toLowerCase();

  const modality =
    String(model.modality || model.type || "").toLowerCase();

  if (accessTier !== "free") return false;
  if (!isZeroPrice(pricing.input)) return false;
  if (!isZeroPrice(pricing.output)) return false;

  if (
    modality.includes("image") ||
    modality.includes("audio") ||
    modality.includes("tts")
  ) {
    return false;
  }

  return Boolean(model.id);
}

async function discoverXKiroModels() {
  if (!CONFIG.xKiroKey) return [];

  try {
    const data = await fetchJSON(
      `${CONFIG.xKiroUrl}/models`,
      {
        headers: {
          Authorization: `Bearer ${CONFIG.xKiroKey}`
        }
      }
    );

    const models = Array.isArray(data.data)
      ? data.data
      : Array.isArray(data.models)
        ? data.models
        : [];

    return models
      .filter(isFreeXKiroModel)
      .map(model => ({
        id: model.id,
        provider: "xKiro",
        accessTier: model.access_tier,
        contextLength: model.context_length || null
      }));

  } catch (error) {
    console.error("[xKiro discovery]", error.message);
    return [];
  }
}

async function discoverGroqModels() {
  if (!CONFIG.groqKey || !CONFIG.groqFreeConfirmed) {
    return [];
  }

  try {
    const data = await fetchJSON(
      `${CONFIG.groqUrl}/models`,
      {
        headers: {
          Authorization: `Bearer ${CONFIG.groqKey}`
        }
      }
    );

    const models = Array.isArray(data.data)
      ? data.data
      : [];

    return models
      .filter(model => {
        const id = String(model.id || "").toLowerCase();

        if (!model.id || model.active === false) return false;

        if (
          id.includes("whisper") ||
          id.includes("guard") ||
          id.includes("embed") ||
          id.includes("speech") ||
          id.includes("audio")
        ) {
          return false;
        }

        return true;
      })
      .map(model => ({
        id: model.id,
        provider: "Groq",
        accessTier: "account-free-tier",
        contextLength: model.context_window || null
      }));

  } catch (error) {
    console.error("[Groq discovery]", error.message);
    return [];
  }
}

async function getEligibleModels(forceRefresh = false) {
  if (
    !forceRefresh &&
    Date.now() < modelCatalog.expiresAt
  ) {
    return modelCatalog.models;
  }

  const [xKiroModels, groqModels] = await Promise.all([
    discoverXKiroModels(),
    discoverGroqModels()
  ]);

  modelCatalog = {
    models: [
      ...xKiroModels,
      ...groqModels
    ],
    expiresAt: Date.now() + CONFIG.catalogTTL
  };

  return modelCatalog.models;
}

// ======================================================
// MODEL COOLDOWNS
// ======================================================

function getCooldownKey(model) {
  return `${model.provider}:${model.id}`;
}

function isCoolingDown(model) {
  const key = getCooldownKey(model);
  const expiry = modelCooldowns.get(key);

  if (!expiry) return false;

  if (Date.now() >= expiry) {
    modelCooldowns.delete(key);
    return false;
  }

  return true;
}

function setModelCooldown(model, error) {
  let duration = 30000;

  if (error.retryAfter) {
    const seconds = Number(error.retryAfter);

    if (Number.isFinite(seconds)) {
      duration = Math.max(1000, seconds * 1000);
    }
  } else if (error.status === 429) {
    duration = 60000;
  } else if (error.status >= 500) {
    duration = 20000;
  }

  modelCooldowns.set(
    getCooldownKey(model),
    Date.now() + duration
  );
}

// ======================================================
// AI PROVIDER REQUESTS
// ======================================================

function getProviderConfig(provider) {
  if (provider === "xKiro") {
    return {
      url: CONFIG.xKiroUrl,
      key: CONFIG.xKiroKey
    };
  }

  if (provider === "Groq") {
    return {
      url: CONFIG.groqUrl,
      key: CONFIG.groqKey
    };
  }

  throw new Error("Unknown AI provider");
}

async function callModel(model, messages) {
  const provider = getProviderConfig(model.provider);

  if (!provider.key) {
    throw new Error(`${model.provider} API key is missing`);
  }

  return fetchJSON(
    `${provider.url}/chat/completions`,
    {
      method: "POST",

      headers: {
        Authorization: `Bearer ${provider.key}`,
        "Content-Type": "application/json"
      },

      body: JSON.stringify({
        model: model.id,
        messages,
        temperature: 0.2,
        max_tokens: CONFIG.maxTokens
      })
    },
    CONFIG.aiTimeout
  );
}

// ======================================================
// AI EXPLANATION
// ======================================================

function buildExplanationPrompt(input) {
  return `
You are an independent examination question solver.

Solve the question independently. Never blindly trust a database
answer or a previously supplied answer.

Use the passage when one is supplied.

QUESTION:
${input.question}

OPTIONS:
${JSON.stringify(input.options || [], null, 2)}

PASSAGE:
${input.passage || "No passage supplied."}

INSTRUCTION:
${input.instruction || "No additional instruction."}

SUBJECT:
${input.subject || "Not specified"}

TASK:
1. Independently determine the most accurate answer.
2. Explain why the correct answer is correct.
3. Explain why every other option is incorrect.
4. Do not invent unsupported facts.
5. If ambiguous, state the uncertainty.
6. Use the passage where relevant.
7. Do not simply repeat a database answer.
8. Return valid JSON only.

OUTPUT:
{
  "answer": "A",
  "explanation": "Clear explanation.",
  "optionExplanations": {
    "A": "Explanation of A.",
    "B": "Explanation of B.",
    "C": "Explanation of C.",
    "D": "Explanation of D."
  },
  "confidence": 0.95,
  "reviewReason": null
}

Use actual option labels supplied.
Confidence must be between 0 and 1.
`;
}

function extractAIContent(data) {
  const content = data?.choices?.[0]?.message?.content;

  if (!content) {
    throw new Error("AI provider returned an empty response");
  }

  if (typeof content === "object") return content;

  const cleaned = String(content)
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();

  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");

    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }

    throw new Error("AI returned invalid JSON");
  }
}

function validateAIResult(result, options = []) {
  const answer = normalizeAnswer(result.answer, options);

  const validLabels = options.map(option =>
    String(option.label).toUpperCase()
  );

  const normalizedAnswer = String(answer || "").toUpperCase();

  const answerValid =
    validLabels.length === 0 ||
    validLabels.includes(normalizedAnswer);

  return {
    answer: answerValid ? answer : null,

    explanation: normalizeText(result.explanation),

    optionExplanations:
      result.optionExplanations &&
      typeof result.optionExplanations === "object"
        ? result.optionExplanations
        : {},

    confidence: Math.min(
      1,
      Math.max(0, Number(result.confidence) || 0)
    ),

    reviewReason: result.reviewReason || null
  };
}

// ======================================================
// AI FALLBACK ENGINE
// ======================================================

async function generateAIExplanation(input) {
  const messages = [
    {
      role: "system",
      content:
        "You are an accurate examination tutor. Solve independently and return valid JSON."
    },
    {
      role: "user",
      content: buildExplanationPrompt(input)
    }
  ];

  let catalog = await getEligibleModels();

  let available = catalog.filter(
    model => !isCoolingDown(model)
  );

  if (!available.length) {
    await getEligibleModels(true);

    catalog = modelCatalog.models;

    available = catalog.filter(
      model => !isCoolingDown(model)
    );
  }

  const xKiroModels = available.filter(
    model => model.provider === "xKiro"
  );

  const groqModels = available.filter(
    model => model.provider === "Groq"
  );

  if (!xKiroModels.length && !groqModels.length) {
    throw new Error(
      "No eligible free AI models are currently available."
    );
  }

  const attemptQueue = [
    ...xKiroModels.slice(0, CONFIG.maxAttempts),
    ...groqModels.slice(0, CONFIG.maxAttempts)
  ];

  const errors = [];

  for (const model of attemptQueue) {
    try {
      console.log(`[AI] Trying ${model.provider}: ${model.id}`);

      const response = await callModel(model, messages);

      const rawResult = extractAIContent(response);

      const result = validateAIResult(
        rawResult,
        input.options || []
      );

      if (!result.answer) {
        throw new Error("AI did not return a valid answer");
      }

      console.log(
        `[AI] Successful response: ${model.provider}/${model.id}`
      );

      return {
        success: true,
        provider: model.provider,
        model: model.id,
        result
      };

    } catch (error) {
      console.error(
        `[AI] ${model.provider}/${model.id} failed:`,
        error.message
      );

      setModelCooldown(model, error);

      errors.push({
        provider: model.provider,
        model: model.id,
        status: error.status || null,
        error: error.message
      });
    }
  }

  throw new Error(
    `All eligible models failed: ${JSON.stringify(errors)}`
  );
}

// ======================================================
// AI CACHE
// ======================================================

const aiCache = new Map();
const pendingAIRequests = new Map();

function getAICache(key) {
  const item = aiCache.get(key);

  if (!item || Date.now() > item.expiresAt) {
    aiCache.delete(key);
    return null;
  }

  return item.value;
}

function setAICache(key, value) {
  if (aiCache.size >= CONFIG.cacheMax) {
    const oldestKey = aiCache.keys().next().value;

    if (oldestKey) aiCache.delete(oldestKey);
  }

  aiCache.set(key, {
    value,
    expiresAt: Date.now() + CONFIG.cacheTTL
  });
}

// ======================================================
// AI REVIEW METADATA
// ======================================================

function normalizeReviewAnswer(answer, options = []) {
  if (answer === undefined || answer === null || answer === "") return null;
  const normalized = normalizeAnswer(answer, options);
  if (normalized === null || normalized === undefined || normalized === "") return null;
  return String(normalized).trim().toUpperCase();
}

function buildAIReviewState(request, options, aiOutput, failure = null) {
  const databaseAnswer = normalizeReviewAnswer(request.databaseAnswer, options);
  const candidateAnswer = normalizeReviewAnswer(request.candidateAnswer, options);
  const aiAnswer = normalizeReviewAnswer(aiOutput?.answer, options);
  const imageUrl =
    normalizeImageUrl(request.imageUrl) ||
    getQuestionImageUrl(request) ||
    null;
  const hasImage = Boolean(request.hasImage || imageUrl);
  const confidence = Number(aiOutput?.confidence || 0);
  const threshold = Number.isFinite(CONFIG.aiReviewConfidenceThreshold)
    ? CONFIG.aiReviewConfidenceThreshold
    : 0.75;

  const reasons = [];

  if (hasImage) reasons.push("image_requires_vision");
  if (!aiAnswer) reasons.push(failure ? "ai_unavailable" : "ai_answer_unavailable");
  if (aiAnswer && confidence < threshold) reasons.push("low_confidence");
  if (aiOutput?.reviewReason) reasons.push("ai_flagged_review");
  if (databaseAnswer && aiAnswer && databaseAnswer !== aiAnswer) {
    reasons.push("answer_mismatch");
  }

  const needsReview = reasons.length > 0;
  const reviewPayload = needsReview ? {
    status: "pending",
    createdAt: new Date().toISOString(),
    reason: reasons[0],
    reasons,
    questionId: request.questionId || request.id || null,
    question: normalizeText(request.question),
    options,
    passage: request.passage || "",
    instruction: request.instruction || "",
    subject: request.subject || "",
    exam: request.exam || request.examType || null,
    year: request.year || request.examYear || null,
    source: request.source || null,
    topic: request.topic || null,
    questionNumber: request.questionNumber || null,
    candidateAnswer,
    aiAnswer,
    databaseAnswer,
    aiExplanation: aiOutput?.explanation || "",
    optionExplanations: aiOutput?.optionExplanations || {},
    confidence,
    provider: aiOutput?.provider || null,
    model: aiOutput?.model || null,
    imageUrl,
    hasImage,
    error: failure ? String(failure.message || failure) : null
  } : null;

  return {
    needsReview,
    reviewStatus: needsReview ? "pending" : "not_required",
    reviewReasons: reasons,
    reviewPayload
  };
}

// ======================================================
// AI EXPLANATION ENDPOINT
// ======================================================

app.post("/api/ai/explain", async (req, res) => {
  const request = req.body || {};

  try {
    const {
      question,
      options,
      passage,
      instruction,
      subject
    } = request;

    if (!question || typeof question !== "string") {
      return res.status(400).json({
        success: false,
        error: "A valid question is required"
      });
    }

    if (
      options !== undefined &&
      options !== null &&
      !Array.isArray(options) &&
      typeof options !== "object"
    ) {
      return res.status(400).json({
        success: false,
        error: "Options must be an array or object"
      });
    }

    const normalizedOptions = normalizeOptions(options);

    // Only question content is sent to the AI. Database and candidate
    // answers are deliberately excluded to prevent answer-key leakage.
    const input = {
      question: question.trim(),
      options: normalizedOptions,
      passage: passage || "",
      instruction: instruction || "",
      subject: subject || ""
    };

    const cacheKey = hash(JSON.stringify(input));
    let baseOutput = getAICache(cacheKey);

    if (!baseOutput && pendingAIRequests.has(cacheKey)) {
      baseOutput = await pendingAIRequests.get(cacheKey);
    }

    if (!baseOutput) {
      const task = generateAIExplanation(input)
        .then(response => {
          const output = {
            success: true,
            answer: response.result.answer,
            explanation: response.result.explanation,
            optionExplanations: response.result.optionExplanations,
            confidence: response.result.confidence,
            reviewReason: response.result.reviewReason,
            provider: response.provider,
            model: response.model
          };

          // Cache only the independent AI solution. Request-specific
          // candidate/database answers and review metadata are never cached.
          setAICache(cacheKey, output);
          return output;
        })
        .finally(() => {
          pendingAIRequests.delete(cacheKey);
        });

      pendingAIRequests.set(cacheKey, task);
      baseOutput = await task;
    }

    const reviewState = buildAIReviewState(
      request,
      normalizedOptions,
      baseOutput
    );

    return res.json({
      ...baseOutput,
      ...reviewState
    });

  } catch (error) {
    console.error("[AI explanation]", error);

    const safeOptions = normalizeOptions(request.options);
    const reviewState = buildAIReviewState(
      request,
      safeOptions,
      null,
      error
    );

    return res.status(503).json({
      success: false,
      error: error.message,
      ...reviewState
    });
  }
});

// ======================================================
// AI STATUS
// ======================================================

app.get("/api/ai/status", async (req, res) => {
  try {
    const models = await getEligibleModels();

    res.json({
      success: true,

      providers: {
        xKiro: {
          configured: Boolean(CONFIG.xKiroKey),
          eligibleModels: models.filter(
            model => model.provider === "xKiro"
          ).length
        },

        Groq: {
          configured: Boolean(CONFIG.groqKey),
          freeTierConfirmed: CONFIG.groqFreeConfirmed,
          eligibleModels: models.filter(
            model => model.provider === "Groq"
          ).length
        }
      },

      models: models.map(model => ({
        provider: model.provider,
        id: model.id,
        accessTier: model.accessTier,
        coolingDown: isCoolingDown(model)
      }))
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ======================================================
// QUESTION ROUTES
// ======================================================

app.get("/api/questions", async (req, res) => {
  try {
    res.json(
      await getQuestions({
        ...req.query,
        exam: "JAMB"
      })
    );
  } catch (error) {
    console.error("[JAMB questions]", error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/api/waec-questions", async (req, res) => {
  try {
    res.json(
      await getQuestions({
        ...req.query,
        exam: "WAEC"
      })
    );
  } catch (error) {
    console.error("[WAEC questions]", error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/api/post-utme-questions", async (req, res) => {
  try {
    res.json(
      await getQuestions({
        ...req.query,
        exam: "POST-UTME"
      })
    );
  } catch (error) {
    console.error("[Post-UTME questions]", error);

    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ======================================================
// METADATA
// ======================================================

async function loadMetadata(endpoint) {
  try {
    return await fetchJSON(
      `${CONFIG.myQuestUrl}/${endpoint}`
    );
  } catch (error) {
    console.error(`[Metadata: ${endpoint}]`, error.message);

    return {
      success: false,
      data: []
    };
  }
}

app.get("/api/exams", async (req, res) => {
  res.json(await loadMetadata("exams"));
});

app.get("/api/years", async (req, res) => {
  res.json(await loadMetadata("years"));
});

app.get("/api/subjects", async (req, res) => {
  res.json(await loadMetadata("subjects"));
});

// ======================================================
// PROVIDERS
// ======================================================

app.get("/api/providers", async (req, res) => {
  try {
    const models = await getEligibleModels();

    res.json({
      success: true,

      questionSources: [
        {
          name: "StarHub",
          configured: Boolean(CONFIG.starHubUrl)
        },
        {
          name: "MyQuest",
          configured: Boolean(CONFIG.myQuestUrl)
        },
        {
          name: "ALOC",
          configured: Boolean(CONFIG.alocUrl)
        }
      ],

      aiProviders: [
        {
          name: "xKiro",
          configured: Boolean(CONFIG.xKiroKey),
          eligibleModels: models.filter(
            model => model.provider === "xKiro"
          ).length
        },
        {
          name: "Groq",
          configured: Boolean(CONFIG.groqKey),
          freeTierConfirmed: CONFIG.groqFreeConfirmed,
          eligibleModels: models.filter(
            model => model.provider === "Groq"
          ).length
        }
      ]
    });

  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ======================================================
// HEALTH CHECK
// ======================================================

app.get("/health", (req, res) => {
  res.json({
    success: true,
    status: "online",
    service: "JAMB Questions Server",
    timestamp: new Date().toISOString()
  });
});

app.get("/", (req, res) => {
  res.json({
    success: true,
    message: "JAMB Questions API is running",

    endpoints: [
      "/health",
      "/api/questions",
      "/api/passages",
      "/api/passages/diagnostics",
      "/api/images/diagnostics",
      "/api/waec-questions",
      "/api/post-utme-questions",
      "/api/exams",
      "/api/years",
      "/api/subjects",
      "/api/providers",
      "/api/ai/status",
      "/api/ai/explain"
    ]
  });
});

// ======================================================
// SERVER START
// ======================================================

app.listen(CONFIG.port, () => {
  console.log("========================================");
  console.log("JAMB QUESTIONS SERVER");
  console.log("========================================");
  console.log(`Port: ${CONFIG.port}`);
  console.log("Question sources: StarHub, MyQuest, ALOC");
  console.log("Passage extraction: Enabled");
  console.log("Comprehension filtering: Enabled");
  console.log("Cloze-test filtering: Enabled");
  console.log("Passage grouping: Enabled");
  console.log("Image URL normalization: Extended");
  console.log("Image-only/source filtering: Enabled");
  console.log("AI discovery: Automatic");
  console.log("xKiro: Primary");
  console.log(
    "Groq: Free-tier fallback:",
    CONFIG.groqFreeConfirmed
  );
  console.log("Hardcoded model IDs: None");
  console.log("========================================");
});
