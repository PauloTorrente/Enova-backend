import cron from 'node-cron';
import { Op } from 'sequelize';
import User from './users.model.js';
import { isEmailConfirmationRequired } from '../auth/auth.policy.js';

// Removes accounts that never confirmed their email.
//
// Previously this ran every minute and hard-deleted anything unconfirmed
// after 30 minutes — combined with confirmation emails that could never be
// delivered (Render blocks SMTP), it silently erased every new signup half
// an hour after they registered. Now:
//   • it only runs when confirmation is actually enforced (see auth.policy);
//   • the grace period is days, not minutes (UNCONFIRMED_USER_TTL_HOURS,
//     default 72h) so a slow inbox doesn't cost someone their account;
//   • it never touches soft-deleted rows or accounts that already have a
//     wallet balance / score (i.e. real activity);
//   • it logs only when it actually deleted something.
const TTL_HOURS = Math.max(1, Number(process.env.UNCONFIRMED_USER_TTL_HOURS) || 72);

let running = false;

export const cleanUnconfirmedUsers = async () => {
  if (running) return 0; // never overlap runs
  if (!isEmailConfirmationRequired()) return 0;

  running = true;
  try {
    const cutoff = new Date(Date.now() - TTL_HOURS * 60 * 60 * 1000);
    const deleted = await User.destroy({
      where: {
        isConfirmed: false,
        deleted: false,
        createdAt: { [Op.lt]: cutoff },
        [Op.and]: [
          { [Op.or]: [{ walletBalance: null }, { walletBalance: 0 }] },
          { [Op.or]: [{ score: null }, { score: 0 }] },
        ],
      },
    });
    if (deleted > 0) {
      console.log(`[cleanUnconfirmedUsers] Deleted ${deleted} account(s) unconfirmed for more than ${TTL_HOURS}h`);
    }
    return deleted;
  } catch (error) {
    console.error('[cleanUnconfirmedUsers] failed:', error.message);
    return 0;
  } finally {
    running = false;
  }
};

// Every hour at minute 7.
cron.schedule('7 * * * *', cleanUnconfirmedUsers);
