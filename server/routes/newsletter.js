const express = require('express');
const router = express.Router();
const { protect } = require('../middleware/auth');
const { adminOnly } = require('../middleware/admin');
const { runDailyDigest, getActiveDigestRun } = require('../jobs/dailyDigest');
const { sendTestEmail } = require('../services/emailService');
const Digest = require('../models/Digest');
const { getTodayIST } = require('../utils/dateIST');

// @route   POST /api/newsletter/trigger
// @desc    Trigger today's digest (Admin manual wait=true OR fast non-blocking cron-job.org ping)
// @access  Admin OR via secret key
router.post('/trigger', async (req, res) => {
  try {
    const providedSecret = req.body?.secretKey || req.query?.secretKey || req.headers['x-cron-secret'];
    const isValidSecret = Boolean(providedSecret && providedSecret === process.env.JWT_SECRET);

    let isAdmin = false;
    const authHeader = req.headers.authorization;
    if (authHeader) {
      const jwt = require('jsonwebtoken');
      const User = require('../models/User');
      try {
        const token = authHeader.split(' ')[1];
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        const user = await User.findById(decoded.id);
        isAdmin = Boolean(user && user.isAdmin);
      } catch (e) {}
    }

    if (!isValidSecret && !isAdmin) {
      return res.status(403).json({ success: false, message: 'Unauthorized.' });
    }

    const today = getTodayIST();
    const triggerSource = isAdmin && !isValidSecret ? 'manual' : 'cron';

    // Strict Once-Per-Day Rule check before launching anything
    const existing = await Digest.findOne({ date: today }).select('status recipientCount sentAt triggerSource');
    if (existing && (existing.status === 'sent' || (existing.recipientCount || 0) > 0)) {
      return res.json({
        success: true,
        status: 'skipped',
        alreadySent: true,
        sentTo: existing.recipientCount || 0,
        sentAt: existing.sentAt,
        triggerSource: existing.triggerSource,
        reason: "Today's digest has already been sent (once-per-day rule).",
        timestamp: new Date().toISOString(),
      });
    }

    const activeRun = getActiveDigestRun(today);

    // Admin UI passes wait=true so it gets the final delivery report directly;
    // External schedulers (cron-job.org 30s limit) get an immediate HTTP 200 acknowledgement while running in background.
    if (req.body?.wait === true) {
      const result = await (activeRun || runDailyDigest(triggerSource));
      return res.json({
        success: true,
        status: result.skipped ? (result.inProgress ? 'processing' : 'skipped') : (result.success ? 'sent' : 'failed'),
        alreadySent: Boolean(result.alreadySent),
        sentTo: result.sentTo || 0,
        failed: result.failed || 0,
        pushSent: result.pushSent || 0,
        reason: result.reason || result.error || null,
        timestamp: new Date().toISOString(),
      });
    }

    if (activeRun) {
      return res.json({
        success: true,
        status: 'processing',
        reason: 'Daily digest is already running for today.',
        timestamp: new Date().toISOString(),
      });
    }

    // Start asynchronously so cron-job.org receives HTTP 200 in < 1s and never hits 30s timeout
    void runDailyDigest(triggerSource).catch((err) => {
      console.error('Background daily digest trigger error:', err);
    });

    return res.json({
      success: true,
      status: 'started',
      triggerSource,
      message: "Daily digest started in background for today.",
      timestamp: new Date().toISOString(),
    });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

// @route   POST /api/newsletter/test-email
// @desc    Send a test digest email to admin
// @access  Admin
router.post('/test-email', protect, adminOnly, async (req, res) => {
  try {
    const { toEmail } = req.body;
    const today = getTodayIST();

    let digest = await Digest.findOne({ date: today });
    if (!digest || !digest.itNews || digest.itNews.length === 0) {
      const { fetchAllNewsForDigest } = require('../services/newsService');
      const { itNews, educationNews, generalNews } = await fetchAllNewsForDigest();
      digest = { date: today, itNews, educationNews, generalNews };
    }

    await sendTestEmail(toEmail || req.user.email, digest);
    res.json({ success: true, message: `Test email sent to ${toEmail || req.user.email}` });
  } catch (error) {
    res.status(500).json({ success: false, message: error.message });
  }
});

module.exports = router;
