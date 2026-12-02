import * as surveysService from './surveys.service.js';
import Survey from './surveys.model.js';
import { normalizeSurveyQuestions } from './surveys.response.validation.normalize.util.js';
import { validateResponseItem } from './surveys.response.answer-validator.util.js';
import { normalizeOtherOptionResponse } from './surveys.questions.normalize.util.js';
import {
  recordSurveyCompletion, assertSubmissionShape, getCompletionStatus, sendCompletionError,
} from './surveys.completion.service.js';
import User from '../users/users.model.js';
import { mapSurveyResultsToGraffarAnswers } from '../profiling/profiling.survey-mapper.js';
import { saveSurgicalProfile } from '../profiling/profiling.service.js';

// Strict survey-response submission endpoint (the one actually wired to
// POST /respond — see surveys.router.js). Every answer must match its
// question's expected shape exactly; compare with
// surveys.permissive.response.controller.js for the tolerant variant.
export const respondToSurveyByToken = async (req, res) => {
  const startTime = Date.now();

  try {
    const { accessToken } = req.query;
    if (!accessToken || typeof accessToken !== 'string') {
      return res.status(400).json({ code: 'TOKEN_REQUIRED', message: 'Access token is required' });
    }

    const userId = req.user?.userId ?? null;
    if (!userId) {
      return res.status(401).json({ code: 'AUTH_REQUIRED', message: 'Authentication required. Please log in to respond to this survey.' });
    }

    const survey = await surveysService.getSurveyByAccessToken(accessToken);
    if (!survey) {
      return res.status(404).json({ code: 'SURVEY_NOT_FOUND', message: 'Survey not found' });
    }

    // Legacy probe: the deployed frontend POSTs [] to learn whether the
    // user already answered (expects 400 + "already responded" / "response
    // limit"). Answer it read-only — an empty submission never saves or pays.
    if (Array.isArray(req.body) && req.body.length === 0) {
      const status = await getCompletionStatus(survey, userId);
      if (status.alreadyResponded) return res.status(400).json({ code: 'ALREADY_RESPONDED', message: 'You have already responded to this survey' });
      if (status.limitReached) return res.status(400).json({ code: 'LIMIT_REACHED', message: 'This survey has reached the maximum response limit.' });
      if (!status.open) return res.status(410).json({ code: 'SURVEY_CLOSED', message: 'This survey is no longer accepting responses.' });
      return res.status(400).json({ code: 'EMPTY_RESPONSE', message: 'Response has no answers.' });
    }

    const { questions } = survey;
    if (!Array.isArray(questions) || questions.length === 0) {
      return res.status(400).json({ code: 'NO_QUESTIONS', message: 'Survey has no questions' });
    }

    assertSubmissionShape(questions, req.body);

    const entries = [];
    for (const responseItem of req.body) {
      const question = questions.find(q => q.questionId === responseItem.questionId || q.id === responseItem.questionId);
      if (!question) {
        return res.status(400).json({ code: 'UNKNOWN_QUESTION', message: `Question with ID ${responseItem.questionId} not found` });
      }

      let validationError;
      try {
        validationError = validateResponseItem(question, responseItem);
      } catch {
        validationError = `Invalid answer for question "${question.question}"`;
      }
      if (validationError) {
        return res.status(400).json({ code: 'INVALID_ANSWER', message: validationError });
      }

      entries.push({
        question: question.question || `Question ${responseItem.questionId}`,
        questionId: String(responseItem.questionId),
        answer: question.otherOption === true
          ? normalizeOtherOptionResponse(question, responseItem.answer)
          : responseItem.answer,
      });
    }

    // Atomic: lock survey, re-check open/duplicate/limit, save all answers,
    // pay in a savepoint. See surveys.completion.service.js.
    const { savedResults, amountPaid, paymentFailed } = await recordSurveyCompletion({
      surveyId: survey.id,
      userId,
      entries,
    });

    // A survey marked surveyType: 'surgical_profiling' IS the Perfilación
    // Quirúrgica — its just-saved answers run through the Graffar formula.
    // Runs after the commit; a scoring hiccup never fails a saved response.
    if (survey.surveyType === 'surgical_profiling') {
      try {
        const answers = mapSurveyResultsToGraffarAnswers(savedResults);
        const user = await User.findByPk(userId);
        answers.pais = answers.pais ?? user?.country ?? null;
        await saveSurgicalProfile(userId, answers, survey.id);
      } catch (profilingError) {
        console.error(`[surveys.response.validation] Graffar scoring failed (userId=${userId}, surveyId=${survey.id}):`, profilingError.message);
      }
    }

    res.status(200).json({
      message: 'Responses saved successfully',
      surveyTitle: survey.title,
      surveyId: survey.id,
      userId,
      questionsAnswered: savedResults.length,
      reward: amountPaid,
      paymentPending: paymentFailed || undefined,
      responseTime: `${Date.now() - startTime}ms`
    });
  } catch (error) {
    return sendCompletionError(res, error, '[surveys.response.validation] respondToSurveyByToken');
  }
};

// Standalone validator (no HTTP response side effects) used where callers
// need a list of validation problems rather than a fail-fast 400 — a
// lighter subset of the checks in respondToSurveyByToken (see
// surveys.response.answer-validator.util.js for why they aren't shared).
export const validateSurveyResponses = async (surveyId, responses) => {
  const surveyDetails = await Survey.findByPk(surveyId);
  if (!surveyDetails) {
    throw new Error('Survey not found');
  }

  const normalizedSurvey = normalizeSurveyQuestions(surveyDetails);
  if (!normalizedSurvey) {
    throw new Error('Failed to normalize survey questions');
  }

  const { questions } = normalizedSurvey;
  const validationErrors = [];

  for (const responseItem of responses) {
    const question = questions.find(q => q.questionId === responseItem.questionId || q.id === responseItem.questionId);
    if (!question) {
      validationErrors.push(`Question with ID ${responseItem.questionId} not found`);
      continue;
    }
    if (question.type !== 'multiple') continue;

    const selectionLimit = Number(question.selectionLimit);
    if (question.multipleSelections === 'yes' && question.selectionLimit) {
      if (Array.isArray(responseItem.answer) && responseItem.answer.length > selectionLimit) {
        validationErrors.push(
          `Question "${question.question}" allows maximum ${selectionLimit} selection(s). You selected ${responseItem.answer.length}.`
        );
      }
    }

    if (question.multipleSelections === 'no' && Array.isArray(responseItem.answer)) {
      validationErrors.push(`Question "${question.question}" only accepts a single answer`);
    }

    const answers = Array.isArray(responseItem.answer) ? responseItem.answer : [responseItem.answer];
    for (const answer of answers) {
      if (!question.options || !question.options.includes(answer)) {
        validationErrors.push(`Invalid option "${answer}" for question "${question.question}"`);
      }
    }
  }

  return validationErrors;
};

export default { respondToSurveyByToken, validateSurveyResponses };

// GET /surveys/respond/status?accessToken=… — read-only: has this user
// already answered, is the survey full, is it still open. Replaces the
// frontend's old trick of POSTing an empty body to find out.
export const getResponseStatus = async (req, res) => {
  try {
    const { accessToken } = req.query;
    if (!accessToken || typeof accessToken !== 'string') {
      return res.status(400).json({ code: 'TOKEN_REQUIRED', message: 'Access token is required' });
    }
    const survey = await surveysService.getSurveyByAccessToken(accessToken);
    if (!survey) return res.status(404).json({ code: 'SURVEY_NOT_FOUND', message: 'Survey not found' });
    const status = await getCompletionStatus(survey, req.user?.userId ?? null);
    return res.status(200).json(status);
  } catch (error) {
    return sendCompletionError(res, error, '[surveys.response.validation] getResponseStatus');
  }
};
