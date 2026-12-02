import Survey from './surveys.model.js';
import { mapResponseItemToResultEntry } from './surveys.permissive.answer-mapper.util.js';
import {
  recordSurveyCompletion, assertSubmissionShape, sendCompletionError, CompletionError,
} from './surveys.completion.service.js';

// Tolerant submission endpoint (not used by opina-cash, kept for older
// clients). Tolerant about answer FORMAT only — it goes through the same
// atomic recordSurveyCompletion() as /respond, so it can't double-save,
// pay twice, pay for an empty body, or write to closed/expired surveys.
export const respondToSurveyPermissive = async (req, res) => {
  try {
    const { accessToken } = req.query;
    const userId = req.user?.userId ?? null;

    if (!accessToken || typeof accessToken !== 'string') {
      return res.status(400).json({ code: 'TOKEN_REQUIRED', message: 'Access token is required' });
    }

    const survey = await Survey.findOne({ where: { accessToken } });
    if (!survey) {
      return res.status(404).json({ code: 'SURVEY_NOT_FOUND', message: 'Survey not found' });
    }

    let questions = survey.questions;
    if (typeof questions === 'string') {
      try { questions = JSON.parse(questions); } catch { questions = []; }
    }
    if (!Array.isArray(questions)) questions = [];

    assertSubmissionShape(questions, req.body);

    const entries = [];
    const warnings = [];
    for (const item of req.body) {
      const { entry, limitError } = mapResponseItemToResultEntry(item, questions, survey.id, userId, warnings);
      if (limitError) {
        throw new CompletionError(400, 'INVALID_ANSWER', limitError);
      }
      const { surveyId: _s, userId: _u, ...rest } = entry;
      entries.push({ ...rest, questionId: rest.questionId !== undefined ? String(rest.questionId) : null });
    }

    const { savedResults, amountPaid, paymentFailed } = await recordSurveyCompletion({
      surveyId: survey.id,
      userId,
      entries,
    });

    return res.status(200).json({
      message: 'Response recorded successfully',
      details: {
        savedCount: savedResults.length,
        surveyId: survey.id,
        surveyTitle: survey.title,
        reward: amountPaid,
        paymentPending: paymentFailed || undefined,
        warnings: warnings.length > 0 ? warnings : undefined
      }
    });
  } catch (error) {
    return sendCompletionError(res, error, '[surveys.permissive.response] respondToSurveyPermissive');
  }
};

export default { respondToSurveyPermissive };
