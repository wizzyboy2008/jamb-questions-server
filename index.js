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

// Helper function to handle external MyQuest requests
async function callMyQuestAPI(endpointQuery = '', body = {}) {
  const url = `${MYQUEST_BASE_URL}${endpointQuery}`;

  if (!API_KEY) {
    console.error("CRITICAL ERROR: MYQUEST_API_KEY is not set in environment variables!");
  }

  console.log(`[PROXY REQUEST] Fetching: ${url} with body:`, JSON.stringify(body));

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: Object.keys(body).length > 0 ? JSON.stringify(body) : undefined,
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
    throw new Error("Invalid response format received from upstream API");
  }
}

// 1. Get Exam List
app.post('/api/exams', async (req, res) => {
  try {
    const data = await callMyQuestAPI('?get=exam');
    res.json(data);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 2. Get Exam Year ID List
app.post('/api/years', async (req, res) => {
  try {
    const { exam } = req.body;
    const data = await callMyQuestAPI('?get=exam_year_id', { exam });
    res.json(data);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 3. Get Exam Subject List
app.post('/api/subjects', async (req, res) => {
  try {
    const { exam, exam_year_id } = req.body;
    const data = await callMyQuestAPI('?get=subject', { exam, exam_year_id });
    res.json(data);
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// 4. Get Exam Questions
app.post('/api/questions', async (req, res) => {
  try {
    const { exam, exam_year_id, subject, page } = req.body;
    const data = await callMyQuestAPI('', {
      exam,
      exam_year_id: String(exam_year_id), // MyQuest documentation expects string or number
      subject,
      page: page || 1,
    });
    res.json(data);
  } catch (error) {
    console.error("Error in /api/questions route:", error.message);
    res.status(500).json({ success: false, message: error.message });
  }
});

// Health check endpoint for Render
app.get('/health', (req, res) => {
  res.status(200).send('OK');
});

app.listen(PORT, () => {
  console.log(`Proxy server running on port ${PORT}`);
});
