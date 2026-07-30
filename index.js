import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const MYQUEST_BASE_URL = 'https://api.myquest.com.ng/api/questions';
const API_KEY = process.env.MYQUEST_API_KEY;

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

  console.log(`[PROXY REQUEST] POST ${url}`);
  console.log(`[PROXY BODY]`, JSON.stringify(body));

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
      'Accept': 'application/json'
    },
    body: JSON.stringify(body) // Always send valid JSON string body
  });

  const responseText = await response.text();

  if (!response.ok) {
    console.error(`[PROXY ERROR] Status ${response.status}: ${responseText}`);
    throw new Error(`MyQuest API error (${response.status}): ${responseText}`);
  }

  try {
    return JSON.parse(responseText);
  } catch (e) {
    console.error("[PROXY ERROR] Non-JSON response received:", responseText);
    throw new Error("Invalid JSON response received from MyQuest API");
  }
}

// 1. Get Exam List Endpoint
app.post('/api/exams', async (req, res) => {
  try {
    const data = await callMyQuestAPI('?get=exam', {});
    res.json(data);
  } catch (error) {
    console.error("Error in /api/exams route:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// 2. Get Exam Year ID List Endpoint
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

// 3. Get Exam Subject List Endpoint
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

// 4. Get Exam Questions Endpoint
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
      exam: String(exam).toUpperCase(),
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

// 5. Batch Questions Endpoint (Handles paginated/multi-fetch seamlessly from server-side)
app.post('/api/waec-batch', async (req, res) => {
  try {
    const { exam = "WAEC", exam_year_id, subject, pages = 1 } = req.body;

    if (!exam_year_id || !subject) {
      return res.status(400).json({ 
        success: false, 
        message: "Missing required parameters: exam_year_id and subject are required." 
      });
    }

    const requests = Array.from({ length: pages }, (_, index) => {
      const payload = {
        exam: String(exam).toUpperCase(),
        exam_year_id: String(exam_year_id),
        subject: String(subject),
        page: index + 1
      };
      return callMyQuestAPI('', payload).catch(err => {
        console.warn(`Failed page ${index + 1}:`, err.message);
        return null;
      });
    });

    const results = await Promise.all(requests);
    const validQuestions = results
      .filter(res => res && res.data)
      .flatMap(res => res.data);

    res.json({ success: true, count: validQuestions.length, data: validQuestions });
  } catch (error) {
    console.error("Error in /api/waec-batch route:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Health check endpoint for Render monitoring
app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

// Global fallback handler for unmatched routes
app.use((req, res) => {
  res.status(404).json({ success: false, message: "Route not found on proxy server." });
});

app.listen(PORT, () => {
  console.log(`Proxy server running on port ${PORT}`);
});
