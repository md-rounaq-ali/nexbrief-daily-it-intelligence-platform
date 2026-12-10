const fetch = require('node-fetch');
const { cleanNewsText, buildSmartFallbackInsight } = require('./aiService');

// Brevo API Key
const BREVO_API_KEY = process.env.BREVO_API_KEY || process.env.BREVO_SMTP_PASS;
const BREVO_API_URL = 'https://api.brevo.com/v3/smtp/email';

// Category badge colors for email
const categoryColors = {
  Jobs: '#059669',
  AI: '#6366f1',
  Cybersecurity: '#ef4444',
  Software: '#10b981',
  Cloud: '#3b82f6',
  IT: '#8b5cf6',
  Technology: '#3b82f6',
  Education: '#f59e0b',
  Research: '#06b6d4',
  Science: '#ec4899',
  Business: '#64748b',
  General: '#64748b',
};

const escapeHtmlEmail = (str = '') =>
  String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const getGreetingFirstName = (user) => {
  const first = String(user?.name || '').trim().split(/\s+/)[0] || '';
  if (!first || /^test(ing|user)?$/i.test(first)) {
    return 'Engineer';
  }
  return first;
};

/**
 * Core helper to send email via Brevo Transactional HTTP API (runs over Port 443 / HTTPS)
 * This bypasses ISP SMTP blocks on ports 587 and 465.
 */
const sendEmailViaAPI = async ({ toEmail, toName, subject, htmlContent }) => {
  try {
    const response = await fetch(BREVO_API_URL, {
      method: 'POST',
      headers: {
        accept: 'application/json',
        'api-key': BREVO_API_KEY,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        sender: {
          name: process.env.FROM_NAME || 'NexBrief Daily',
          email: process.env.FROM_EMAIL,
        },
        to: [
          {
            email: toEmail,
            name: toName || toEmail.split('@')[0],
          },
        ],
        subject,
        htmlContent,
      }),
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.message || `Brevo API returned status ${response.status}`);
    }

    return data;
  } catch (error) {
    console.error(`❌ Brevo API Send Failure to ${toEmail}:`, error.message);
    throw error;
  }
};

/**
 * Ensures an email is unblocked on Brevo Transactional Blocklist.
 */
const unblockEmailIfBlocked = async (email) => {
  if (!email || !BREVO_API_KEY) return;
  try {
    const res = await fetch(`https://api.brevo.com/v3/smtp/blockedContacts/${encodeURIComponent(email.toLowerCase().trim())}`, {
      method: 'DELETE',
      headers: {
        'api-key': BREVO_API_KEY,
        accept: 'application/json',
      },
    });
    if (res.status === 204) {
      console.log(`🔓 Auto-unblocked ${email} from Brevo transactional blocklist.`);
    }
  } catch (err) {
    // Non-blocking
  }
};

// ─── Daily Digest Email Template (Bullet Points + Clip-Free Under Gmail 102 KB) ──
const formatDescriptionToCompactBullets = (desc, maxTotalLen = 190) => {
  const cleaned = cleanNewsText(desc);
  if (!cleaned) return '';

  const rawParts = cleaned.split(/\.\s+/);
  const sentences = [];
  let currentSentence = '';

  for (let i = 0; i < rawParts.length; i++) {
    const part = rawParts[i].trim();
    if (!part) continue;

    currentSentence = currentSentence ? `${currentSentence}. ${part}` : part;

    const words = part.split(/\s+/);
    const lastWord = words[words.length - 1].replace(/[.,/#!$%^&*;:{}=\-_`~()]/g, '');
    const isAbbreviation = ['us', 'mr', 'ms', 'dr', 'prof', 'tech', 'inc', 'ltd', 'vs', 'btech', 'mtech', 'ai'].includes(lastWord.toLowerCase());

    if (!isAbbreviation || i === rawParts.length - 1) {
      const done = currentSentence.endsWith('.') ? currentSentence : `${currentSentence}.`;
      sentences.push(done);
      currentSentence = '';
      if (sentences.length >= 2) break;
    }
  }

  // Keep total bullet text compact so 40 cards stay far below Gmail's 102 KB ceiling
  const bullets = [];
  let usedLen = 0;
  for (const s of sentences) {
    const remaining = maxTotalLen - usedLen;
    if (remaining < 25) break;
    if (s.length <= remaining) {
      bullets.push(s);
      usedLen += s.length;
    } else {
      const cut = s.slice(0, remaining - 1);
      const lastSp = cut.lastIndexOf(' ');
      bullets.push(`${(lastSp > 20 ? cut.slice(0, lastSp) : cut).trim()}…`);
      break;
    }
  }

  if (!bullets.length) return '';
  return `<ul class="u">${bullets.map((b) => `<li>${escapeHtmlEmail(b)}</li>`).join('')}</ul>`;
};

const renderDigestBodyHtml = (user, digest, dateStr, { isTest = false, itSlice, eduSlice, genSlice, totalCounts }) => {
  const appBase = (
    process.env.PUBLIC_APP_URL ||
    (process.env.APP_URL && !process.env.APP_URL.includes('localhost') ? process.env.APP_URL : null) ||
    'https://nexbrief-news.onrender.com'
  ).replace(/\/$/, '');
  const trackingUrl = `${appBase}/api/track/open?digestId=${encodeURIComponent(digest?._id || '')}&date=${encodeURIComponent(digest?.date || '')}&userId=${encodeURIComponent(user?._id || '')}${isTest ? '&test=1' : ''}`;
  const archiveUrl = digest?.date ? `${appBase}/archive/${digest.date}` : `${appBase}/archive`;

  const renderCards = (articles) =>
    (articles || [])
      .map((a) => {
        const why = a.whyItMatters || buildSmartFallbackInsight(a);
        const catColor = categoryColors[a.category] || '#6366f1';
        const bulletsHtml = formatDescriptionToCompactBullets(a.description);
        const pubDate = a.publishedAt ? new Date(a.publishedAt) : null;
        const dateBadge = pubDate && !Number.isNaN(pubDate.getTime())
          ? pubDate.toLocaleDateString('en-IN', { day: 'numeric', month: 'short', timeZone: 'Asia/Kolkata' })
          : '';
        const metaText = dateBadge
          ? `${escapeHtmlEmail(a.source || 'News')} · ${dateBadge}`
          : escapeHtmlEmail(a.source || 'News');
        const indiaTag = a.isIndia ? '<span class="in">🇮🇳 INDIA</span>' : '';
        return `<div class="c"><div><span class="bg" style="background:${catColor}">${escapeHtmlEmail(a.category || 'IT')}</span>${indiaTag}</div><div class="t">${escapeHtmlEmail(a.title)}</div>${bulletsHtml}<div class="w"><span class="wl">💡 WHY THIS MATTERS</span><div class="wt">${escapeHtmlEmail(why)}</div></div><table width="100%" cellpadding="0" cellspacing="0"><tr><td class="m">📰 ${metaText}</td><td align="right"><a href="${escapeHtmlEmail(a.url)}" class="rb" target="_blank">Read &rarr;</a></td></tr></table></div>`;
      })
      .join('');

  const omitted =
    (totalCounts.it - itSlice.length) +
    (totalCounts.edu - eduSlice.length) +
    (totalCounts.gen - genSlice.length);

  const moreBanner = omitted > 0
    ? `<div class="more">+ ${omitted} more curated articles waiting in your <a href="${appBase}/dashboard" style="color:#a5b4fc;font-weight:700;text-decoration:underline;">Dashboard</a> &amp; <a href="${archiveUrl}" style="color:#38bdf8;font-weight:700;text-decoration:underline;">Web Archive</a></div>`
    : '';

  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width,initial-scale=1.0"><title>NexBrief Daily</title><style>body{margin:0;padding:0;background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif}.w6{max-width:600px;width:100%}.hd{background:linear-gradient(135deg,#1e1b4b,#312e81);border-radius:16px 16px 0 0;padding:26px 22px;text-align:center}.dp{background:rgba(255,255,255,.1);border-radius:8px;padding:7px 14px;display:inline-block;margin-top:10px;color:#e2e8f0;font-size:12px}.sc{background:#0f172a;padding:12px 20px 4px}.sh{padding-left:10px;margin-bottom:12px}.sh h2{color:#f1f5f9;font-size:15px;font-weight:800;margin:0 0 2px}.sh p{color:#64748b;font-size:11px;margin:0}.c{background:#1e293b;border:1px solid #334155;border-radius:10px;padding:13px 14px;margin-bottom:10px}.bg{display:inline-block;color:#fff;font-size:10px;font-weight:700;padding:2px 8px;border-radius:12px;letter-spacing:.4px;text-transform:uppercase}.in{display:inline-block;background:rgba(16,185,129,.16);border:1px solid rgba(16,185,129,.35);color:#6ee7b7;font-size:9px;font-weight:700;padding:2px 6px;border-radius:10px;margin-left:5px}.t{color:#f1f5f9;font-size:14px;font-weight:700;margin:7px 0 5px;line-height:1.35}ul.u{margin:0 0 8px;padding-left:16px;color:#94a3b8;font-size:12px;line-height:1.5}ul.u li{margin-bottom:3px}.w{background:#17223b;border-left:3px solid #818cf8;border-radius:5px;padding:6px 10px;margin-bottom:9px}.wl{color:#a5b4fc;font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:.3px}.wt{color:#e2e8f0;font-size:11.5px;line-height:1.45;margin-top:2px}.m{color:#64748b;font-size:11px}.rb{display:inline-block;background:#6366f1;color:#fff;font-size:11px;font-weight:600;padding:5px 12px;border-radius:6px;text-decoration:none}.ft{background:#0f172a;border-radius:0 0 16px 16px;padding:20px;text-align:center;border-top:1px solid #1e293b}.more{text-align:center;color:#94a3b8;font-size:12px;padding:10px;background:#1e293b;border-radius:8px;margin-bottom:10px}</style></head><body bgcolor="#0f172a"><table width="100%" cellpadding="0" cellspacing="0" bgcolor="#0f172a"><tr><td align="center" style="padding:18px 10px"><table class="w6" width="600" cellpadding="0" cellspacing="0"><tr><td class="hd"><div style="font-size:24px;font-weight:900;color:#fff;letter-spacing:-.5px"><span style="color:#818cf8">Nex</span>Brief</div><div style="color:#c7d2fe;font-size:10px;margin-top:2px;letter-spacing:1.8px;text-transform:uppercase">Daily Intelligence Digest</div><div class="dp">📅 ${escapeHtmlEmail(dateStr)} · Good Morning, ${escapeHtmlEmail(getGreetingFirstName(user))}! ☀️</div></td></tr><tr><td style="background:#0f172a;padding:14px 20px 4px"><p style="color:#94a3b8;font-size:12.5px;line-height:1.55;margin:0">Your daily India-first briefing — <strong style="color:#818cf8">50% IT &amp; Jobs</strong>, <strong style="color:#f59e0b">30% Education</strong>, <strong style="color:#10b981">20% World</strong>.</p></td></tr><tr><td class="sc"><div class="sh" style="border-left:4px solid #6366f1"><h2>🔴 IT, Tech Jobs &amp; AI <span style="font-size:11px;color:#64748b;font-weight:400">(50%)</span></h2><p>Hiring · Internships · AI · Cybersecurity · Cloud · Dev Tools</p></div>${renderCards(itSlice) || '<p style="color:#64748b;font-size:12px">No IT news today.</p>'}</td></tr><tr><td class="sc"><div class="sh" style="border-left:4px solid #f59e0b"><h2>📚 Education &amp; Research <span style="font-size:11px;color:#64748b;font-weight:400">(30%)</span></h2><p>GATE · Campus Placements · IIT/NIT · Science &amp; Space</p></div>${renderCards(eduSlice) || '<p style="color:#64748b;font-size:12px">No education news today.</p>'}</td></tr><tr><td class="sc"><div class="sh" style="border-left:4px solid #10b981"><h2>🌐 World Headlines <span style="font-size:11px;color:#64748b;font-weight:400">(20%)</span></h2><p>Startups · Economy · Global Tech Policy</p></div>${renderCards(genSlice) || '<p style="color:#64748b;font-size:12px">No world news today.</p>'}${moreBanner}</td></tr><tr><td class="ft"><div style="margin-bottom:14px"><a href="${appBase}/dashboard" style="background:#6366f1;color:#fff;font-size:13px;font-weight:700;padding:10px 20px;border-radius:8px;text-decoration:none;display:inline-block;margin:4px">🖥️ Open Full Dashboard</a><a href="${archiveUrl}" style="background:#1e293b;border:1px solid #334155;color:#e2e8f0;font-size:13px;font-weight:600;padding:9px 18px;border-radius:8px;text-decoration:none;display:inline-block;margin:4px">🌐 View Web Edition</a></div><p style="color:#64748b;font-size:11px;margin:0 0 12px;line-height:1.5">Subscribed to <strong style="color:#818cf8">NexBrief Daily</strong> · Delivered daily at <strong>7:00 AM IST</strong></p><div style="border-top:1px solid #1e293b;padding-top:12px"><p style="color:#94a3b8;font-size:11px;margin:0 0 8px;line-height:1.5">&copy; ${new Date().getFullYear()} NexBrief. All rights reserved. Developed by <a href="https://md-rounaq-ali.netlify.app/" target="_blank" style="color:#818cf8;text-decoration:underline;font-weight:600">Md Rounaq Ali</a> for India's engineers.</p><p style="color:#64748b;font-size:11px;margin:0">Search Creator on Google: &nbsp;<a href="https://www.google.com/search?q=md+rounaq+ali" target="_blank" style="display:inline-block;padding:3px 12px;background:#0f2942;border:1px solid #0284c7;border-radius:16px;color:#38bdf8;font-size:11px;font-weight:600;text-decoration:none">md rounaq ali &#8599;</a></p></div></td></tr></table></td></tr></table><img src="${trackingUrl}" width="1" height="1" alt="" style="display:block;width:1px;height:1px;border:0;opacity:0"></body></html>`;
};

const buildDigestEmailHtml = (user, digest, dateStr, { isTest = false } = {}) => {
  const itAll = digest?.itNews || [];
  const eduAll = digest?.educationNews || [];
  const genAll = digest?.generalNews || [];
  const totalCounts = { it: itAll.length, edu: eduAll.length, gen: genAll.length };

  // Keep raw HTML safely under ~62 KB so even with Brevo link wrapping & MIME QP encoding
  // the final email stays well below Gmail's 102 KB clipping threshold.
  const MAX_SAFE_BYTES = 62000;
  let itLimit = itAll.length;
  let eduLimit = eduAll.length;
  let genLimit = genAll.length;

  let html = renderDigestBodyHtml(user, digest, dateStr, {
    isTest,
    itSlice: itAll,
    eduSlice: eduAll,
    genSlice: genAll,
    totalCounts,
  });

  while (Buffer.byteLength(html, 'utf8') > MAX_SAFE_BYTES && (itLimit > 5 || eduLimit > 3 || genLimit > 2)) {
    if (itLimit > 5) itLimit = Math.max(5, itLimit - 2);
    if (eduLimit > 3) eduLimit = Math.max(3, eduLimit - 1);
    if (genLimit > 2) genLimit = Math.max(2, genLimit - 1);
    html = renderDigestBodyHtml(user, digest, dateStr, {
      isTest,
      itSlice: itAll.slice(0, itLimit),
      eduSlice: eduAll.slice(0, eduLimit),
      genSlice: genAll.slice(0, genLimit),
      totalCounts,
    });
  }

  return html;
};

// ─── Registration Email Verification OTP (green theme) ───────────────────────
const buildRegistrationOTPHtml = (name, email, otp) => {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>NexBrief — Verify Your Email</title></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0">
    <tr><td align="center" style="padding:40px 16px;">
      <table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;">
        <tr>
          <td style="background:linear-gradient(135deg,#064e3b,#065f46);border-radius:20px 20px 0 0;padding:32px;text-align:center;">
            <div style="font-size:26px;font-weight:900;color:#fff;letter-spacing:-1px;margin-bottom:4px;"><span style="color:#6ee7b7;">Nex</span>Brief</div>
            <div style="font-size:13px;color:#a7f3d0;letter-spacing:1px;text-transform:uppercase;">Email Verification</div>
            <div style="font-size:40px;margin-top:16px;">✉️</div>
          </td>
        </tr>
        <tr>
          <td style="background:#0f172a;border-radius:0 0 20px 20px;padding:32px;">
            <p style="color:#f1f5f9;font-size:16px;font-weight:700;margin:0 0 6px 0;">Hi ${escapeHtmlEmail(name.split(' ')[0])}, almost there! 👋</p>
            <p style="color:#94a3b8;font-size:14px;line-height:1.7;margin:0 0 8px 0;">
              You're registering <strong style="color:#6ee7b7;">${escapeHtmlEmail(email)}</strong> on NexBrief.
            </p>
            <p style="color:#94a3b8;font-size:14px;line-height:1.7;margin:0 0 24px 0;">
              Enter the 6-digit code below to verify your email and complete your registration. The code expires in <strong style="color:#f1f5f9;">10 minutes</strong>.
            </p>
            <div style="background:#1e293b;border:2px dashed #10b981;border-radius:16px;padding:28px;text-align:center;margin-bottom:24px;">
              <div style="color:#94a3b8;font-size:13px;margin-bottom:10px;letter-spacing:1px;text-transform:uppercase;">Your Registration Code</div>
              <div style="font-size:48px;font-weight:900;letter-spacing:12px;color:#6ee7b7;font-family:monospace;">${otp}</div>
              <div style="color:#64748b;font-size:12px;margin-top:10px;">⏰ Valid for 10 minutes only</div>
            </div>
            <div style="background:rgba(16,185,129,0.08);border:1px solid rgba(16,185,129,0.2);border-radius:10px;padding:14px;margin-bottom:20px;">
              <p style="color:#6ee7b7;font-size:13px;margin:0;">🔒 <strong>Security:</strong> If you did not try to register on NexBrief, ignore this email. No account has been created yet.</p>
            </div>
            <div style="border-top:1px solid #1e293b;margin-top:20px;padding-top:16px;text-align:center;">
              <p style="color:#94a3b8;font-size:12px;margin:0 0 10px 0;line-height:1.6;">
                © ${new Date().getFullYear()} NexBrief. All rights reserved. Developed by <a href="https://md-rounaq-ali.netlify.app/" target="_blank" style="color:#6ee7b7;text-decoration:underline;font-weight:600;">Md Rounaq Ali</a> for India's engineers.
              </p>
              <p style="color:#64748b;font-size:12px;margin:0;line-height:1.6;">
                Search Creator on Google: &nbsp;<a href="https://www.google.com/search?q=md+rounaq+ali" target="_blank" style="display:inline-block;padding:4px 14px;background:#0f2942;border:1px solid #0284c7;border-radius:20px;color:#38bdf8;font-size:12px;font-weight:600;text-decoration:none;">md rounaq ali ↗</a>
              </p>
            </div>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
};

// ─── Password Reset OTP (purple theme) ───────────────────────────────────────
const buildOTPEmailHtml = (user, otp) => {
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>NexBrief — Password Reset Code</title></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0">
    <tr><td align="center" style="padding:40px 16px;">
      <table width="520" cellpadding="0" cellspacing="0" style="max-width:520px;width:100%;">
        <tr>
          <td style="background:linear-gradient(135deg,#1e1b4b,#312e81);border-radius:20px 20px 0 0;padding:32px;text-align:center;">
            <div style="font-size:26px;font-weight:900;color:#fff;letter-spacing:-1px;margin-bottom:4px;"><span style="color:#818cf8;">Nex</span>Brief</div>
            <div style="font-size:13px;color:#c7d2fe;letter-spacing:1px;text-transform:uppercase;">Password Reset</div>
            <div style="font-size:40px;margin-top:16px;">🔐</div>
          </td>
        </tr>
        <tr>
          <td style="background:#0f172a;border-radius:0 0 20px 20px;padding:32px;">
            <p style="color:#f1f5f9;font-size:16px;font-weight:600;margin:0 0 8px 0;">Hi ${escapeHtmlEmail(user.name.split(' ')[0])},</p>
            <p style="color:#94a3b8;font-size:14px;line-height:1.7;margin:0 0 24px 0;">We received a request to reset your NexBrief password. Use the code below — valid for <strong style="color:#f1f5f9;">10 minutes</strong>.</p>
            <div style="background:#1e293b;border:2px dashed #6366f1;border-radius:16px;padding:28px;text-align:center;margin-bottom:24px;">
              <div style="color:#94a3b8;font-size:13px;margin-bottom:10px;letter-spacing:1px;text-transform:uppercase;">Your Reset Code</div>
              <div style="font-size:48px;font-weight:900;letter-spacing:12px;color:#818cf8;font-family:monospace;">${otp}</div>
              <div style="color:#64748b;font-size:12px;margin-top:10px;">⏰ Expires in 10 minutes</div>
            </div>
            <p style="color:#64748b;font-size:13px;line-height:1.6;margin:0 0 20px 0;">If you didn't request this, safely ignore this email. Your password will not change.</p>
            <div style="border-top:1px solid #1e293b;margin-top:20px;padding-top:16px;text-align:center;">
              <p style="color:#94a3b8;font-size:12px;margin:0 0 10px 0;line-height:1.6;">
                © ${new Date().getFullYear()} NexBrief. All rights reserved. Developed by <a href="https://md-rounaq-ali.netlify.app/" target="_blank" style="color:#818cf8;text-decoration:underline;font-weight:600;">Md Rounaq Ali</a> for India's engineers.
              </p>
              <p style="color:#64748b;font-size:12px;margin:0;line-height:1.6;">
                Search Creator on Google: &nbsp;<a href="https://www.google.com/search?q=md+rounaq+ali" target="_blank" style="display:inline-block;padding:4px 14px;background:#0f2942;border:1px solid #0284c7;border-radius:20px;color:#38bdf8;font-size:12px;font-weight:600;text-decoration:none;">md rounaq ali ↗</a>
              </p>
            </div>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
};

// ─── Welcome Email ────────────────────────────────────────────────────────────
const buildWelcomeEmailHtml = (user) => {
  const appBase = (process.env.APP_URL || 'https://nexbrief-news.onrender.com').replace(/\/$/, '');
  return `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8"><title>Welcome to NexBrief!</title></head>
<body style="margin:0;padding:0;background:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0">
    <tr><td align="center" style="padding:40px 16px;">
      <table width="540" cellpadding="0" cellspacing="0" style="max-width:540px;width:100%;">
        <tr>
          <td style="background:linear-gradient(135deg,#1e1b4b,#312e81);border-radius:20px 20px 0 0;padding:36px 32px;text-align:center;">
            <div style="font-size:30px;font-weight:900;color:#fff;letter-spacing:-1px;margin-bottom:6px;"><span style="color:#818cf8;">Nex</span>Brief</div>
            <div style="color:#c7d2fe;font-size:12px;letter-spacing:2px;text-transform:uppercase;">Welcome Aboard!</div>
            <div style="font-size:50px;margin-top:16px;">🎉</div>
          </td>
        </tr>
        <tr>
          <td style="background:#0f172a;border-radius:0 0 20px 20px;padding:32px;">
            <h2 style="color:#f1f5f9;font-size:20px;font-weight:700;margin:0 0 12px 0;">Hello, ${escapeHtmlEmail(user.name)}! 👋</h2>
            <p style="color:#94a3b8;font-size:14px;line-height:1.7;margin:0 0 20px 0;">You've successfully joined <strong style="color:#818cf8;">NexBrief</strong> — India's dedicated daily intelligence platform for <strong style="color:#f1f5f9;">IT professionals and engineering students</strong>. Every morning at <strong style="color:#fff;">7:00 AM IST</strong>, you'll receive:</p>
            <div style="background:#1e293b;border-radius:14px;padding:20px;margin-bottom:22px;">
              <p style="color:#f1f5f9;font-size:14px;margin:0 0 10px 0;">🔴 <strong>50% IT, Jobs &amp; AI</strong> — Hiring, Internships, Frameworks, Cybersecurity</p>
              <p style="color:#f1f5f9;font-size:14px;margin:0 0 10px 0;">📚 <strong>30% Education &amp; Research</strong> — GATE, Campus Placements, IIT/NIT, ISRO</p>
              <p style="color:#f1f5f9;font-size:14px;margin:0 0 10px 0;">🌐 <strong>20% World Headlines</strong> — Startups, Economy &amp; Global Tech Policy</p>
              <p style="color:#a5b4fc;font-size:13px;margin:0;">🤖 <strong>Plus:</strong> AI "Why This Matters" summary on every headline</p>
            </div>
            <div style="text-align:center;margin-bottom:22px;">
              <a href="${appBase}/dashboard" style="background:linear-gradient(135deg,#6366f1,#8b5cf6);color:#fff;font-size:15px;font-weight:700;padding:14px 36px;border-radius:12px;text-decoration:none;display:inline-block;">🚀 Go to Your Dashboard</a>
            </div>
            <div style="border-top:1px solid #1e293b;margin-top:20px;padding-top:16px;text-align:center;">
              <p style="color:#94a3b8;font-size:12px;margin:0 0 10px 0;line-height:1.6;">
                © ${new Date().getFullYear()} NexBrief. All rights reserved. Developed by <a href="https://md-rounaq-ali.netlify.app/" target="_blank" style="color:#818cf8;text-decoration:underline;font-weight:600;">Md Rounaq Ali</a> for India's engineers.
              </p>
              <p style="color:#64748b;font-size:12px;margin:0;line-height:1.6;">
                Search Creator on Google: &nbsp;<a href="https://www.google.com/search?q=md+rounaq+ali" target="_blank" style="display:inline-block;padding:4px 14px;background:#0f2942;border:1px solid #0284c7;border-radius:20px;color:#38bdf8;font-size:12px;font-weight:600;text-decoration:none;">md rounaq ali ↗</a>
              </p>
            </div>
          </td>
        </tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
};

// ─── Send Functions ───────────────────────────────────────────────────────────
const sendWelcomeEmail = async (user) => {
  await sendEmailViaAPI({
    toEmail: user.email,
    toName: user.name,
    subject: `🎉 Welcome to NexBrief, ${user.name.split(' ')[0]}!`,
    htmlContent: buildWelcomeEmailHtml(user),
  });
  console.log(`✅ Welcome email sent via API → ${user.email}`);
};

const sendRegistrationOTPEmail = async (name, email, otp) => {
  await unblockEmailIfBlocked(email);
  await sendEmailViaAPI({
    toEmail: email,
    toName: name,
    subject: `✉️ NexBrief — Verify Your Email: ${otp}`,
    htmlContent: buildRegistrationOTPHtml(name, email, otp),
  });
  console.log(`✅ Registration OTP sent via API → ${email}`);
};

const sendOTPEmail = async (user, otp) => {
  await unblockEmailIfBlocked(user.email);
  await sendEmailViaAPI({
    toEmail: user.email,
    toName: user.name,
    subject: `🔐 NexBrief — Your Password Reset Code: ${otp}`,
    htmlContent: buildOTPEmailHtml(user, otp),
  });
  console.log(`✅ Password reset OTP sent via API → ${user.email}`);
};

const sendDailyDigest = async (digest, subscribers) => {
  const dateStr = new Date().toLocaleDateString('en-IN', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'Asia/Kolkata',
  });
  let successCount = 0;
  let failCount = 0;

  for (const user of subscribers) {
    try {
      await sendEmailViaAPI({
        toEmail: user.email,
        toName: user.name,
        subject: `📰 NexBrief Daily — ${dateStr}`,
        htmlContent: buildDigestEmailHtml(user, digest, dateStr, { isTest: false }),
      });
      successCount++;
    } catch (err) {
      console.error(`❌ Email failed to send via API → ${user.email}:`, err.message);
      failCount++;
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  console.log(`📧 API Digest Send Report: ${successCount} sent, ${failCount} failed`);
  return { successCount, failCount };
};

const sendTestEmail = async (toEmail, digest) => {
  const dateStr = `[TEST] ${new Date().toLocaleDateString('en-IN', {
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'Asia/Kolkata',
  })}`;
  await sendEmailViaAPI({
    toEmail,
    toName: 'Admin',
    subject: `[TEST] NexBrief Daily`,
    htmlContent: buildDigestEmailHtml({ name: 'Admin', email: toEmail }, digest, dateStr, { isTest: true }),
  });
  console.log(`✅ Test digest email sent via API → ${toEmail}`);
};

module.exports = {
  sendWelcomeEmail,
  sendRegistrationOTPEmail,
  sendOTPEmail,
  sendDailyDigest,
  sendTestEmail,
  buildDigestEmailHtml,
  unblockEmailIfBlocked,
};
