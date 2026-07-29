import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const MYQUEST_BASE_URL = 'https://api.myquest.com.ng/api/questions';
const API_KEY = process.env.MYQUEST_API_KEY;

// Middleware
app.use(cors()); // Configure allowed origins here for production if needed
app.use(express.json());

// Helper function to handle external MyQuest requests
async function callMyQuestAPI(endpointQuery, body = {}) {
  const url = `${MYQUEST_BASE_URL}${endpointQuery}`;

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });

  if (!response.ok) {
    const errorText = await response.text();
    throw new Error(`MyQuest API error (${response.status}): ${errorText}`);
  }

  return response.json();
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
    const { exam } = req.body; // e.g., { exam: "JAMB" }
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
      exam_year_id,
      subject,
      page: page || 1,
    });
    res.json(data);
  } catch (error) {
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
