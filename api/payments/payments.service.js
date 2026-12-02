import { Op } from 'sequelize';
import { sequelize } from '../../config/database.js';
import PaymentTransaction from './payments.model.js';
import User from '../users/users.model.js';
import Client from '../client/client.model.js';
import {
  CURRENCY,
  DEFAULT_RESPONDENT_REWARD,
  DEFAULT_SURVEY_CREATION_FEE,
  AI_ADVISOR_SURCHARGE,
  BASIC_PROFILE_COMPLETION_REWARD,
  FILTRO_PRELIMINAR_COMPLETION_REWARD,
} from '../../config/paymentsConfig.js';

// Same definition of "complete" opina-cash's profile gate uses (see
// useIncompleteProfile.js) — kept here too since this is what decides
// whether the one-time reward fires, not just whether the UI nags the user.
export const isBasicProfileComplete = (user) => Boolean(user.phone_number) && Boolean(user.gender);

// The second onboarding session, right after the basic profile: country,
// postal code, birth year, education, occupation. hasChildren is checked
// for "answered at all" (not "truthy") since "no hijos" is a valid,
// complete answer.
export const isFiltroPreliminarComplete = (user) => (
  Boolean(user.country) &&
  Boolean(user.postalCode) &&
  Boolean(user.birthYear) &&
  Boolean(user.educationCode) &&
  Boolean(user.occupation) &&
  user.hasChildren !== null && user.hasChildren !== undefined
);

// ─────────────────────────────────────────────────────────────────────────────
// Money rules (all functions below):
//   • Balances change with a single atomic SQL increment/decrement — never
//     read-modify-write, which loses money when two updates overlap.
//   • The balance change and its ledger row (PaymentTransaction) are written
//     in the same DB transaction: either both exist or neither does.
//   • One-time rewards claim their "paid" flag with a conditional UPDATE
//     (WHERE flag = false) inside that transaction, so two concurrent
//     requests can never both pay.
// Every function accepts an optional outer `transaction` so callers can
// make the payment part of a bigger atomic unit (see surveys.completion).
// ─────────────────────────────────────────────────────────────────────────────

const inTx = (transaction, fn) =>
  transaction ? fn(transaction) : sequelize.transaction((t) => fn(t));

const safeAmount = (value, fallback) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
};

// Pays the respondent for one completed survey: wallet + ledger, atomically.
export const payRespondentForSurvey = async ({ userId, survey, transaction }) => {
  const amount = safeAmount(survey.rewardPerResponse, DEFAULT_RESPONDENT_REWARD);
  if (amount === 0) return 0;

  return inTx(transaction, async (t) => {
    const [[, affected]] = await User.increment('walletBalance', { by: amount, where: { id: userId }, transaction: t });
    if (!affected) throw new Error(`User ${userId} not found while paying survey ${survey.id}`);
    await PaymentTransaction.create({
      kind: 'respondent_reward',
      direction: 'credit',
      amount,
      currency: CURRENCY,
      userId,
      surveyId: survey.id,
    }, { transaction: t });
    return amount;
  });
};

// Charges the client's credit balance for publishing a survey. Techdemo
// behavior: creditBalance can go negative and creation is never blocked.
export const chargeClientForSurveyCreation = async ({ clientId, survey, transaction }) => {
  const amount = DEFAULT_SURVEY_CREATION_FEE + (survey.aiEnabled ? AI_ADVISOR_SURCHARGE : 0);

  return inTx(transaction, async (t) => {
    await Client.decrement('creditBalance', { by: amount, where: { id: clientId }, transaction: t });
    await PaymentTransaction.create({
      kind: 'survey_creation_fee',
      direction: 'debit',
      amount,
      currency: CURRENCY,
      clientId,
      surveyId: survey.id,
    }, { transaction: t });
    return amount;
  });
};

// Shared one-time-reward engine: claims the flag atomically, then credits.
const payOneTimeReward = async ({ user, flagField, isComplete, amount, kind }) => {
  if (user[flagField] || !isComplete(user)) return 0;

  const paid = await sequelize.transaction(async (t) => {
    const [claimed] = await User.update(
      { [flagField]: true },
      { where: { id: user.id, [flagField]: { [Op.not]: true } }, transaction: t }
    );
    if (claimed === 0) return 0; // another request already paid it
    await User.increment('walletBalance', { by: amount, where: { id: user.id }, transaction: t });
    await PaymentTransaction.create({
      kind, direction: 'credit', amount, currency: CURRENCY, userId: user.id,
    }, { transaction: t });
    return amount;
  });

  if (paid) {
    // Mirror the claimed flag on the caller's instance (so a second call in
    // the same request is a no-op). walletBalance is NOT touched here: the
    // caller adds the returned amount itself (users.profile.controller).
    if (typeof user.setDataValue === 'function') user.setDataValue(flagField, true);
    else user[flagField] = true;
  }
  return paid;
};

// "Completa tu registro y vas a ganar X" — one-time, when phone + gender
// become complete. Guarded by User.basicProfileRewardPaid.
export const payBasicProfileCompletionReward = (user) => payOneTimeReward({
  user,
  flagField: 'basicProfileRewardPaid',
  isComplete: isBasicProfileComplete,
  amount: BASIC_PROFILE_COMPLETION_REWARD,
  kind: 'basic_profile_completion',
});

// Second one-time reward, when the Filtro Preliminar is complete.
// Guarded by User.filtroPreliminarRewardPaid.
export const payFiltroPreliminarCompletionReward = (user) => payOneTimeReward({
  user,
  flagField: 'filtroPreliminarRewardPaid',
  isComplete: isFiltroPreliminarComplete,
  amount: FILTRO_PRELIMINAR_COMPLETION_REWARD,
  kind: 'filtro_preliminar_completion',
});

export const getRespondentTransactions = (userId) =>
  PaymentTransaction.findAll({ where: { userId }, order: [['createdAt', 'DESC']] });

export const getClientTransactions = (clientId) =>
  PaymentTransaction.findAll({ where: { clientId }, order: [['createdAt', 'DESC']] });
