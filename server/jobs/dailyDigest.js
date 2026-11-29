const cron = require('node-cron');
const User = require('../models/User');
const Digest = require('../models/Digest');
const { fetchAllNewsForDigest } = require('../services/newsService');
const { sendDailyDigest } = require('../services/emailService');
const { sendDailyDigestPush } = require('../services/pushService');
const { getTodayIST } = require('../utils/dateIST');

// In-process single-flight lock keyed by IST date (YYYY-MM-DD) so cron-job.org,
// internal node-cron, and manual clicks NEVER execute in parallel for the same day.
const activeDigestRuns = new Map();

const getActiveDigestRun = (date = getTodayIST()) => activeDigestRuns.get(date) || null;

const isDigestAlreadySent = (doc) => {
  if (!doc) return false;
  return doc.status === 'sent' || (doc.recipientCount || 0) > 0;
};

/**
 * Execute the daily digest workflow for a given IST date under single-flight + atomic DB locking.
 */
const executeDailyDigest = async (today, triggerSource) => {
  try {
    // Strict Once-Per-Day Guard: if already sent (or any subscribers already received today's email), skip immediately
    const existing = await Digest.findOne({ date: today }).select(
      'status recipientCount sentAt triggerSource updatedAt'
    );
    if (isDigestAlreadySent(existing)) {
      console.log(`⚠️  Already sent for ${today}. Skipping.`);
      return {
        skipped: true,
        alreadySent: true,
        sentTo: existing.recipientCount || 0,
        sentAt: existing.sentAt,
        reason: 'Already sent today (once-per-day rule).',
      };
    }

    // Cross-process guard if another worker recently claimed 'processing' (< 3 min old)
    if (
      existing &&
      existing.status === 'processing' &&
      existing.updatedAt &&
      Date.now() - new Date(existing.updatedAt).getTime() < 3 * 60 * 1000
    ) {
      console.log(`⚠️  Another worker is currently processing ${today}. Skipping.`);
      return {
        skipped: true,
        inProgress: true,
        reason: 'Digest is already being processed for today.',
      };
    }

    // Atomically claim the 'processing' lock in MongoDB (never throws VersionError)
    try {
      await Digest.findOneAndUpdate(
        {
          date: today,
          status: { $ne: 'sent' },
          recipientCount: { $not: { $gt: 0 } },
        },
        { $set: { status: 'processing', triggerSource } },
        { upsert: true, new: true }
      );
    } catch (lockErr) {
      if (lockErr?.code === 11000) {
        const latest = await Digest.findOne({ date: today }).select('status recipientCount sentAt');
        console.log(`⚠️  Concurrent lock conflict resolved for ${today} (status=${latest?.status}). Skipping.`);
        return {
          skipped: true,
          alreadySent: isDigestAlreadySent(latest),
          sentTo: latest?.recipientCount || 0,
          sentAt: latest?.sentAt || null,
          reason: isDigestAlreadySent(latest)
            ? 'Already sent today (once-per-day rule).'
            : 'Digest is already being processed.',
        };
      }
      throw lockErr;
    }

    // Fetch FRESH news (with 7-day + cross-section dedup + AI Why-This-Matters summaries)
    const { itNews, educationNews, generalNews } = await fetchAllNewsForDigest();
    console.log(`📰 Fresh News: IT=${itNews.length} | Education=${educationNews.length} | General=${generalNews.length}`);

    if (itNews.length === 0 && educationNews.length === 0 && generalNews.length === 0) {
      await Digest.findOneAndUpdate(
        { date: today, status: { $ne: 'sent' } },
        { $set: { status: 'failed' } }
      );
      return { success: false, error: 'Could not fetch any news articles for today.' };
    }

    // Save articles atomically BEFORE sending emails so digest._id exists for open tracking pixels
    const digest = await Digest.findOneAndUpdate(
      { date: today },
      { $set: { itNews, educationNews, generalNews, triggerSource } },
      { upsert: true, new: true }
    );

    // Defense-in-depth recheck right before hitting Brevo
    if (isDigestAlreadySent(digest)) {
      console.log(`⚠️  Digest for ${today} transitioned to sent during fetch. Skipping duplicate send.`);
      return {
        skipped: true,
        alreadySent: true,
        sentTo: digest.recipientCount || 0,
        sentAt: digest.sentAt,
        reason: 'Already sent today (once-per-day rule).',
      };
    }

    // Get subscribed users (include _id & name & email for personalized tracking pixel)
    const subscribers = await User.find({ isSubscribed: true }).select('_id name email');
    let successCount = 0;
    let failCount = 0;

    if (subscribers.length === 0) {
      console.log('⚠️  No email subscribers found.');
    } else {
      console.log(`📬 Sending to ${subscribers.length} subscriber(s)...`);
      const emailResult = await sendDailyDigest(digest, subscribers);
      successCount = emailResult.successCount;
      failCount = emailResult.failCount;
    }

    // Send 7 AM IST Web Push Notification to browser subscribers
    const pushReport = await sendDailyDigestPush(digest);

    // Finalize digest status atomically (sent if at least 1 email succeeded or 0 subscribers exist)
    const finalStatus = (successCount > 0 || subscribers.length === 0) ? 'sent' : 'failed';
    const sentAt = new Date();

    await Digest.findOneAndUpdate(
      { date: today },
      {
        $set: {
          sentAt,
          recipientCount: successCount,
          pushSentCount: pushReport.sent || 0,
          status: finalStatus,
        },
      }
    );

    if (subscribers.length > 0 && successCount > 0) {
      await User.updateMany({ isSubscribed: true }, { $inc: { digestsReceived: 1 } });
    }

    console.log(`✅ Digest done! Emails Sent: ${successCount}, Failed: ${failCount}, Push Alerts: ${pushReport.sent}\n`);
    return {
      success: finalStatus === 'sent',
      sentTo: successCount,
      failed: failCount,
      pushSent: pushReport.sent || 0,
    };
  } catch (error) {
    console.error('❌ Daily digest error:', error);
    // Never overwrite a valid 'sent' digest (or one with delivered recipients) with 'failed'
    const current = await Digest.findOne({ date: today }).select('status recipientCount');
    if (!current || (current.status !== 'sent' && !(current.recipientCount > 0))) {
      await Digest.findOneAndUpdate({ date: today }, { $set: { status: 'failed' } }, { upsert: true });
    }
    return { success: false, error: error.message };
  }
};

/**
 * Run the daily digest (safe against concurrent cron + webhook + admin calls).
 */
const runDailyDigest = async (triggerSource = 'cron') => {
  const today = getTodayIST();
  console.log(`\n🗞️  Daily digest requested for ${today} [${triggerSource}]...`);

  if (activeDigestRuns.has(today)) {
    console.log(`⚠️  Digest run already active for ${today}. Deduplicating ${triggerSource} trigger.`);
    return {
      skipped: true,
      inProgress: true,
      reason: 'Daily digest is already running for today.',
    };
  }

  const runPromise = executeDailyDigest(today, triggerSource).finally(() => {
    activeDigestRuns.delete(today);
  });
  activeDigestRuns.set(today, runPromise);

  return runPromise;
};

/**
 * Start node-cron scheduler
 * 7:00 AM IST = 1:30 AM UTC → cron: "30 1 * * *"
 */
const startDailyDigestJob = () => {
  cron.schedule(
    '30 1 * * *',
    () => {
      runDailyDigest('cron');
    },
    { timezone: 'UTC' }
  );

  console.log('⏰ Daily digest scheduled: 7:00 AM IST (01:30 UTC) | Format: 50% IT / 30% Education / 20% General');
  console.log('   🔄 Dedup: Articles from last 7 digests + cross-section are excluded');
  console.log('   🏢 IT Priority: Jobs/Internships → AI → Frameworks → Cybersecurity → Cloud');
  console.log('   🤖 AI Summaries + 🔔 Web Push + 📧 Open Tracking Enabled');
};

module.exports = { startDailyDigestJob, runDailyDigest, getActiveDigestRun };
