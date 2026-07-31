import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const MYQUEST_BASE_URL = 'https://api.myquest.com.ng/api/questions';
const ALOC_BASE_URL = 'https://questions.aloc.com.ng/api/v2/q';

const API_KEY = process.env.MYQUEST_API_KEY;
const ALOC_API_KEY = process.env.ALOC_API_KEY || "QB-80cbf17c4627dffc";

// 1. Fully open CORS configuration to fix browser preflight issues
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization']
}));

app.use(express.json());

/**
 * Helper function to handle external MyQuest requests
 * @param {string} endpointQuery - Optional query string like '?get=exam_year_id'
 * @param {object} body - Request body object
 */
async function callMyQuestAPI(endpointQuery = '', body = {}) {
  const url = `${MYQUEST_BASE_URL}${endpointQuery}`;

  if (!API_KEY) {
    console.error("CRITICAL ERROR: MYQUEST_API_KEY is not set in environment variables!");
  }

  console.log(`[MYQUEST PROXY] POST ${url}`);
  console.log(`[MYQUEST BODY]`, JSON.stringify(body));

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify(body)
  });

  const responseText = await response.text();

  if (!response.ok) {
    console.error(`[MYQUEST ERROR] Status ${response.status}: ${responseText}`);
    throw new Error(`MyQuest API error (${response.status}): ${responseText}`);
  }

  try {
    return JSON.parse(responseText);
  } catch (e) {
    console.error("[MYQUEST ERROR] Non-JSON response received:", responseText);
    throw new Error("Invalid JSON response received from MyQuest API");
  }
}

// 1. Get Exam List Endpoint (MyQuest)
app.post('/api/exams', async (req, res) => {
  try {
    const data = await callMyQuestAPI('?get=exam', {});
    res.json(data);
  } catch (error) {
    console.error("Error in /api/exams route:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 2. Get Exam Year ID List Endpoint (MyQuest)
app.post('/api/years', async (req, res) => {
  try {
    const { exam } = req.body;
    const data = await callMyQuestAPI('?get=exam_year_id', { 
      exam: exam || "JAMB" 
    });
    res.json(data);
  } catch (error) {
    console.error("Error in /api/years route:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 3. Get Exam Subject List Endpoint (MyQuest)
app.post('/api/subjects', async (req, res) => {
  try {
    const { exam, exam_year_id } = req.body;
    const data = await callMyQuestAPI('?get=subject', { 
      exam: exam || "JAMB", 
      exam_year_id: String(exam_year_id) 
    });
    res.json(data);
  } catch (error) {
    console.error("Error in /api/subjects route:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 4. Get Exam Questions Endpoint (MyQuest - JAMB)
app.post('/api/questions', async (req, res) => {
  try {
    const { exam, exam_year_id, subject, page } = req.body;

    if (!exam || !exam_year_id || !subject) {
      return res.status(400).json({ 
        success: false, 
        message: "Missing required parameters: exam, exam_year_id, and subject are required." 
      });
    }

    const payload = {
      exam,
      exam_year_id: String(exam_year_id),
      subject: String(subject),
      page: page ? Number(page) : 1
    };

    const data = await callMyQuestAPI('', payload);
    res.json(data);
  } catch (error) {
    console.error("Error in /api/questions route:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 5. WAEC/ALOC Questions Endpoint (ALOC Proxy)
app.post('/api/waec-questions', async (req, res) => {
  try {
    const { subject, count = 40, type = 'wassce' } = req.body;

    if (!subject) {
      return res.status(400).json({ success: false, message: "Subject parameter is required." });
    }

    const alocUrl = `${ALOC_BASE_URL}/${count}?subject=${encodeURIComponent(subject)}&type=${encodeURIComponent(type)}`;
    console.log(`[ALOC PROXY] Fetching questions: ${alocUrl}`);

    const response = await fetch(alocUrl, {
      method: 'GET',
      headers: {
        'AccessToken': ALOC_API_KEY,
        'Accept': 'application/json'
      }
    });

    const responseText = await response.text();

    if (!response.ok) {
      console.error(`[ALOC ERROR] Status ${response.status}: ${responseText}`);
      return res.status(response.status).json({ 
        success: false, 
        message: `ALOC API Error: ${response.statusText}` 
      });
    }

    let parsedData;
    try {
      parsedData = JSON.parse(responseText);
    } catch (e) {
      return res.status(500).json({ success: false, message: "Invalid JSON returned by ALOC API." });
    }

    let rawList = parsedData.data;
    let questions = [];

    if (Array.isArray(rawList)) {
      questions = rawList.map(item => (item && item.data ? item.data : item));
    } else if (rawList && typeof rawList === 'object') {
      questions = [rawList.data ? rawList.data : rawList];
    }

    res.json({ 
      success: true, 
      count: questions.length, 
      data: questions 
    });

  } catch (error) {
    console.error("Error in /api/waec-questions route:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 6. Dedicated Post-UTME Endpoint (ALOC Proxy) -> ADDED HERE
app.post('/api/post-utme-questions', async (req, res) => {
  try {
    const { subject, count = 40 } = req.body;

    if (!subject) {
      return res.status(400).json({ success: false, message: "Subject parameter is required." });
    }

    const alocUrl = `${ALOC_BASE_URL}/${count}?subject=${encodeURIComponent(subject)}&type=post-utme`;
    console.log(`[ALOC PROXY] Fetching Post-UTME questions: ${alocUrl}`);

    const response = await fetch(alocUrl, {
      method: 'GET',
      headers: {
        'AccessToken': ALOC_API_KEY,
        'Accept': 'application/json'
      }
    });

    const responseText = await response.text();

    if (!response.ok) {
      console.error(`[ALOC ERROR] Status ${response.status}: ${responseText}`);
      return res.status(response.status).json({ 
        success: false, 
        message: `ALOC API Error: ${response.statusText}` 
      });
    }

    let parsedData;
    try {
      parsedData = JSON.parse(responseText);
    } catch (e) {
      return res.status(500).json({ success: false, message: "Invalid JSON returned by ALOC API." });
    }

    let rawList = parsedData.data;
    let questions = [];

    if (Array.isArray(rawList)) {
      questions = rawList.map(item => (item && item.data ? item.data : item));
    } else if (rawList && typeof rawList === 'object') {
      questions = [rawList.data ? rawList.data : rawList];
    }

    res.json({ 
      success: true, 
      count: questions.length, 
      data: questions 
    });

  } catch (error) {
    console.error("Error in /api/post-utme-questions route:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Health check endpoint for Render monitoring
app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

// Global fallback handler for unmatched routes (ALWAYS LAST)
app.use((req, res) => {
  res.status(404).json({ success: false, message: "Route not found on proxy server." });
});

app.listen(PORT, () => {
  console.log(`Proxy server running on port ${PORT}`);
});
