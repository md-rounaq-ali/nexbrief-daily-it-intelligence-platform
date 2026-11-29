const express = require('express');
const router = express.Router();
const mongoose = require('mongoose');
const Digest = require('../models/Digest');

// 1x1 transparent GIF (43 bytes)
const TRANSPARENT_GIF = Buffer.from(
  'R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7',
  'base64'
);

/**
 * Record email open asynchronously via atomic updates so concurrent opens never throw VersionError
 */
const recordEmailOpen = async ({ digestId, date, userId }) => {
  try {
    let filter = null;
    if (digestId && mongoose.Types.ObjectId.isValid(digestId)) {
      filter = { _id: new mongoose.Types.ObjectId(digestId) };
    } else if (date && /^\d{4}-\d{2}-\d{2}$/.test(date)) {
      filter = { date };
    }
    if (!filter) return;

    const now = new Date();
    await Digest.updateOne(filter, { $inc: { openCount: 1 } });

    if (userId && mongoose.Types.ObjectId.isValid(userId)) {
      const uid = new mongoose.Types.ObjectId(userId);
      const incRes = await Digest.updateOne(
        { ...filter, 'openedBy.userId': uid },
        { $inc: { 'openedBy.$.count': 1 }, $set: { 'openedBy.$.openedAt': now } }
      );
      if (incRes.matchedCount === 0) {
        await Digest.updateOne(filter, {
          $push: { openedBy: { userId: uid, openedAt: now, count: 1 } },
        });
      }
    }
  } catch (err) {
    console.warn('Email tracking record warning:', err.message);
  }
};

// @route   GET /api/track/open
// @desc    1x1 transparent email open tracking pixel
// @access  Public (called by email clients)
router.get('/open', (req, res) => {
  const { digestId, date, userId, test } = req.query;

  // Send 1x1 GIF immediately with strict no-cache headers
  res.set({
    'Content-Type': 'image/gif',
    'Content-Length': TRANSPARENT_GIF.length,
    'Cache-Control': 'no-store, no-cache, must-revalidate, proxy-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Expires': '0',
  });
  res.status(200).end(TRANSPARENT_GIF);

  // Skip DB logging for test emails
  if (test === '1') return;

  // Persist open asynchronously
  setImmediate(() => {
    recordEmailOpen({ digestId, date, userId });
  });
});

module.exports = router;
