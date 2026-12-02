import * as surveysService from './surveys.service.js';
import * as paymentsService from '../payments/payments.service.js';
import crypto from 'crypto';
import { isCerebroAvailable } from '../results/results.cerebro.util.js';

// Generates the respondent-facing access token. Generated here (rather
// than left to the service's own fallback) so the controller can echo it
// straight back in the response without a second DB read.
const generateSurveyToken = () => {
  return crypto.randomBytes(20).toString('hex');
};

// Create a new survey (accessible to both admin and clients)
// Only these fields can come from the request. Everything else (id,
// accessToken, timestamps, ...) is server-controlled. Before, the whole body
// was saved as-is: a company could set any rewardPerResponse (negative, or
// huge and paid out to a colluding respondent) or mark its survey as the
// platform-wide 'surgical_profiling' survey every respondent is sent to.
const CREATABLE_FIELDS = ['title', 'description', 'questions', 'expirationTime', 'status', 'responseLimit', 'rewardPerResponse', 'aiEnabled'];
const ADMIN_ONLY_FIELDS = ['surveyType'];

const pickSurveyFields = (body, isAdmin) => {
  const data = {};
  for (const key of [...CREATABLE_FIELDS, ...(isAdmin ? ADMIN_ONLY_FIELDS : [])]) {
    if (body?.[key] !== undefined) data[key] = body[key];
  }
  return data;
};

const validateSurveyData = (data) => {
  if (data.rewardPerResponse !== undefined && data.rewardPerResponse !== null) {
    const r = Number(data.rewardPerResponse);
    const max = Number(process.env.MAX_REWARD_PER_RESPONSE) || 10_000;
    if (!Number.isFinite(r) || r < 0 || r > max) {
      return `rewardPerResponse must be a number between 0 and ${max}`;
    }
    data.rewardPerResponse = r;
  }
  if (data.responseLimit !== undefined && data.responseLimit !== null) {
    const l = Number(data.responseLimit);
    if (!Number.isInteger(l) || l < 1) return 'responseLimit must be a positive whole number';
    data.responseLimit = l;
  }
  if (data.expirationTime !== undefined && Number.isNaN(new Date(data.expirationTime).getTime())) {
    return 'expirationTime must be a valid date';
  }
  if (data.status !== undefined && !['active', 'expired'].includes(data.status)) {
    return 'status is not valid';
  }
  if (typeof data.title !== 'string' || !data.title.trim() || data.title.length > 500) {
    return 'Title is required (max 500 characters)';
  }
  if (data.questions.length === 0 || data.questions.length > 500) {
    return 'A survey needs between 1 and 500 questions';
  }
  return null;
};

export const createSurvey = async (req, res) => {
  try {
    const isAdmin = !req.client?.id && req.user?.role === 'admin';
    const surveyData = pickSurveyFields(req.body, isAdmin);

    // Auto-assign client ID if request comes from authenticated client
    if (req.client?.id) {
      surveyData.clientId = req.client.id;
    }
    // Admin users can optionally specify clientId in request body
    else if (req.user?.role !== 'admin') {
      return res.status(403).json({ message: 'Access denied' });
    }

    if (!surveyData.title || !surveyData.questions || !Array.isArray(surveyData.questions)) {
      return res.status(400).json({
        message: 'Title and questions array are required'
      });
    }

    const invalid = validateSurveyData(surveyData);
    if (invalid) return res.status(400).json({ message: invalid });

    const accessToken = generateSurveyToken();
    surveyData.accessToken = accessToken;

    const survey = await surveysService.createSurvey(surveyData);

    // Techdemo payment scaffolding — charges the client's credit balance
    // for publishing this survey. Non-blocking: there's no real payment
    // method on file to actually decline yet, so this never stops survey
    // creation (see api/payments/payments.service.js).
    if (req.client?.id) {
      try {
        await paymentsService.chargeClientForSurveyCreation({ clientId: req.client.id, survey });
      } catch (paymentError) {
        console.error(`[surveys.creation] chargeClientForSurveyCreation failed (clientId=${req.client.id}, surveyId=${survey.id}):`, paymentError.message);
      }
    }

    // accessToken is echoed from the value we generated above (not
    // survey.accessToken) as a safety net in case the DB round-trip ever
    // strips it — the caller needs this token immediately to use the survey.
    const surveyResponse = {
      id: survey.id,
      title: survey.title,
      description: survey.description,
      questions: survey.questions,
      accessToken,
      expirationTime: survey.expirationTime,
      status: survey.status,
      responseLimit: survey.responseLimit,
      aiEnabled: isCerebroAvailable(survey),
      aiAdvisorSeal: !!survey.aiEnabled,
      clientId: survey.clientId,
      createdAt: survey.createdAt,
      updatedAt: survey.updatedAt
    };

    res.status(201).json(surveyResponse);
  } catch (error) {
    console.error(`[surveys.creation] createSurvey failed:`, error.message);

    if (error.name === 'SequelizeValidationError') {
      return res.status(400).json({
        message: 'Validation error',
        errors: error.errors.map(err => ({
          field: err.path,
          message: err.message
        }))
      });
    }

    const statusCode = error.message.includes('validation') ? 400 : 500;
    res.status(statusCode).json({
      message: 'Failed to create survey',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Get all active surveys (public endpoint)
export const getActiveSurveys = async (req, res) => {
  try {
    const surveys = await surveysService.getActiveSurveys();
    res.status(200).json({ surveys });
  } catch (error) {
    console.error(`[surveys.creation] getActiveSurveys failed:`, error.message);
    res.status(500).json({ message: 'Failed to fetch surveys' });
  }
};

// Export creation controller functions
export default {
  createSurvey,
  getActiveSurveys
};
