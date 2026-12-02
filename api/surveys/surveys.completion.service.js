import { sequelize } from '../../config/database.js';
import Survey from './surveys.model.js';
import Result from '../results/results.model.js';
import * as paymentsService from '../payments/payments.service.js';

// ─────────────────────────────────────────────────────────────────────────────
// The ONE place a survey response is recorded and paid for.
//
// Both submission endpoints (strict /respond and /respond-permissive) build
// their answer rows however they like, then call recordSurveyCompletion().
// It guarantees:
//
//   1. Survey must be open: status 'active' and not past expirationTime.
//      (Before: closed/expired surveys still accepted answers and paid.)
//   2. Non-empty, no duplicate questions, nothing absurdly large.
//      (Before: POST [] saved nothing, passed the "already responded" check
//      forever and paid every time — unlimited money.) Required questions
//      are NOT enforced here on purpose: opina-cash's "Nunca" rule hides the
//      rest of a survey and submits only the visible questions.
//   3. One response per user per survey, even under a double tap: the survey
//      row is locked (SELECT … FOR UPDATE) for the duration, so concurrent
//      submissions for the same survey run one after the other and the
//      "already responded" + response-limit checks can't both pass twice.
//   4. All answer rows are saved atomically (all or nothing).
//   5. Payment (wallet + ledger) runs in a SAVEPOINT inside the same
//      transaction: if it fails, only the payment is rolled back — the
//      response is still kept — and the failure is logged with a
//      PAYMENT_RECONCILE tag so it can be paid manually. Never "paid but
//      not recorded", never "answers lost because payment hiccupped".
//
// No schema changes needed.
// ─────────────────────────────────────────────────────────────────────────────

export class CompletionError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'CompletionError';
    this.status = status;
    this.code = code;
  }
}

// Validates the raw request body shape. Throws CompletionError(400).
export const assertSubmissionShape = (questions, body) => {
  if (!Array.isArray(body)) {
    throw new CompletionError(400, 'INVALID_FORMAT', 'Response must be an array of { questionId, answer }.');
  }
  if (body.length === 0) {
    throw new CompletionError(400, 'EMPTY_RESPONSE', 'Response has no answers.');
  }
  const total = Array.isArray(questions) ? questions.length : 0;
  if (body.length > Math.max(total, 1)) {
    throw new CompletionError(400, 'TOO_MANY_ANSWERS', 'Response has more answers than the survey has questions.');
  }
  const seen = new Set();
  for (const item of body) {
    if (!item || typeof item !== 'object' || item.questionId === undefined || item.questionId === null || item.questionId === '') {
      throw new CompletionError(400, 'INVALID_FORMAT', 'Every answer needs a questionId.');
    }
    const key = String(item.questionId);
    if (seen.has(key)) {
      throw new CompletionError(400, 'DUPLICATE_ANSWER', `Question ${key} was answered more than once.`);
    }
    seen.add(key);
  }
};

// Read-only status for a user/survey — used by GET /surveys/respond/status
// and by the legacy "POST [] as a probe" the frontend still does.
export const getCompletionStatus = async (survey, userId) => {
  const alreadyResponded = userId
    ? Boolean(await Result.findOne({ where: { surveyId: survey.id, userId }, attributes: ['id'] }))
    : false;
  let limitReached = false;
  if (survey.responseLimit !== null && survey.responseLimit !== undefined) {
    const respondents = await Result.count({ where: { surveyId: survey.id }, distinct: true, col: 'userId' });
    limitReached = respondents >= survey.responseLimit;
  }
  let open = true;
  try { assertSurveyOpen(survey); } catch { open = false; }
  return { alreadyResponded, limitReached, open };
};

const assertSurveyOpen = (survey) => {
  if (survey.status && survey.status !== 'active') {
    throw new CompletionError(410, 'SURVEY_CLOSED', 'This survey is no longer accepting responses.');
  }
  if (survey.expirationTime && new Date(survey.expirationTime).getTime() < Date.now()) {
    throw new CompletionError(410, 'SURVEY_EXPIRED', 'This survey has expired.');
  }
};

/**
 * @param {object}   p
 * @param {number}   p.surveyId
 * @param {number}   p.userId
 * @param {object[]} p.entries   Result rows WITHOUT surveyId/userId (added here)
 * @param {boolean}  [p.pay=true]
 * @returns {{ survey, savedResults, amountPaid, paymentFailed }}
 */
export const recordSurveyCompletion = async ({ surveyId, userId, entries, pay = true }) => {
  if (!userId) throw new CompletionError(401, 'AUTH_REQUIRED', 'Authentication required. Please log in to respond to this survey.');
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new CompletionError(400, 'EMPTY_RESPONSE', 'Response has no answers.');
  }

  let paymentFailed = false;

  const outcome = await sequelize.transaction(async (t) => {
    // Lock the survey row: serializes submissions to THIS survey so the
    // duplicate check and the respondent cap are race-free.
    const survey = await Survey.findByPk(surveyId, { transaction: t, lock: t.LOCK.UPDATE });
    if (!survey) throw new CompletionError(404, 'SURVEY_NOT_FOUND', 'Survey not found');
    assertSurveyOpen(survey);

    const already = await Result.findOne({ where: { surveyId, userId }, transaction: t, attributes: ['id'] });
    if (already) {
      throw new CompletionError(400, 'ALREADY_RESPONDED', 'You have already responded to this survey');
    }

    if (survey.responseLimit !== null && survey.responseLimit !== undefined) {
      const respondents = await Result.count({ where: { surveyId }, distinct: true, col: 'userId', transaction: t });
      if (respondents >= survey.responseLimit) {
        throw new CompletionError(400, 'LIMIT_REACHED', 'This survey has reached the maximum response limit.');
      }
    }

    const savedResults = await Result.bulkCreate(
      entries.map((e) => ({ ...e, surveyId, userId })),
      { transaction: t }
    );

    let amountPaid = 0;
    if (pay) {
      try {
        // Nested transaction = SAVEPOINT: a payment failure rolls back only
        // the payment, never the answers.
        amountPaid = await sequelize.transaction({ transaction: t }, (sp) =>
          paymentsService.payRespondentForSurvey({ userId, survey, transaction: sp })
        );
      } catch (paymentError) {
        paymentFailed = true;
        console.error(
          `[PAYMENT_RECONCILE] respondent_reward NOT paid — userId=${userId} surveyId=${surveyId} ` +
          `amount=${survey.rewardPerResponse ?? 'default'}: ${paymentError.message}`
        );
      }
    }

    return { survey, savedResults, amountPaid };
  });

  return { ...outcome, paymentFailed };
};

// Maps any error from the flow above into an HTTP response.
export const sendCompletionError = (res, error, logPrefix) => {
  if (error instanceof CompletionError) {
    return res.status(error.status).json({ code: error.code, message: error.message });
  }
  if (error?.name === 'SequelizeDatabaseError' || error?.name === 'SequelizeValidationError') {
    console.error(`${logPrefix} rejected by DB:`, error.message);
    return res.status(400).json({ code: 'INVALID_DATA', message: 'Some answers could not be stored. Please review them and try again.' });
  }
  console.error(`${logPrefix} unexpected error:`, error?.stack || error);
  return res.status(500).json({ code: 'INTERNAL_ERROR', message: 'An error occurred while processing your response' });
};
