import { verifyClientAccessWithPrivileges } from './results.access.service.js';
import Result from './results.model.js';
import User from '../users/users.model.js';
import SurveyResponseEvaluation from './response-evaluation.model.js';

// Awards loyalty points to one user for responding to a survey. This is
// the only mutating endpoint in the results.client.* controllers — every
// other handler here is read-only.
export const awardPointsToUser = async (req, res) => {
  const { surveyId, userId } = req.params;
  const { points } = req.body;

  try {
    if (typeof points !== 'number' || !Number.isInteger(points) || points === 0) {
      return res.status(400).json({ message: 'Points must be a non-zero whole number' });
    }
    if (points < -5 || points > 5) {
      return res.status(400).json({ message: 'Points must be between -5 and 5' });
    }

    await verifyClientAccessWithPrivileges(surveyId, req.client?.id, req.client?.role);

    const userResponse = await Result.findOne({ where: { surveyId, userId } });
    if (!userResponse) {
      return res.status(404).json({ message: 'User did not respond to this survey' });
    }

    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({ message: 'User not found' });
    }

    // Atomic increment — two evaluators scoring at once can't lose a point.
    await User.increment('score', { by: points, where: { id: user.id } });
    await user.reload();
    const newScore = user.score;

    // Marks this respondent's answers to THIS survey as reviewed — lets
    // the survey list show "Evaluado" once every respondent has one of
    // these, independent of what score they actually got.
    await SurveyResponseEvaluation.findOrCreate({ where: { surveyId, userId } });

    res.status(200).json({
      success: true,
      message: 'Points awarded successfully!',
      pointsAwarded: points,
      user: {
        id: user.id,
        name: `${user.firstName} ${user.lastName}`,
        email: user.email,
        previousScore: newScore - points,
        newScore,
        totalChange: points
      },
      survey: { id: surveyId, responseId: userResponse.id },
      awardedBy: {
        clientId: req.client?.id,
        companyName: req.client?.companyName,
        role: req.client?.role,
        isAdmin: req.client?.role === 'client_admin',
        timestamp: new Date().toISOString()
      }
    });
  } catch (error) {
    console.error(`[results.client.points] awardPointsToUser failed (surveyId=${surveyId}, userId=${userId}, clientId=${req.client?.id}):`, error.message);
    const status = error.message.includes('Access denied') ? 403 : 500;
    res.status(status).json({
      success: false,
      message: 'Error awarding points',
      error: error.message,
      debug: process.env.NODE_ENV === 'development'
        ? { errorName: error.name, surveyId, userId, clientRole: req.client?.role }
        : undefined
    });
  }
};
