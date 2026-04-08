const nodemailer = require("nodemailer");

const SMTP_HOST = process.env.SMTP_HOST || "smtp.gmail.com";
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const SMTP_SECURE = String(process.env.SMTP_SECURE || "true").toLowerCase() === "true";
const SMTP_USER = process.env.SMTP_USER || "";
const SMTP_PASS = process.env.SMTP_PASS || "";
const MAIL_FROM = process.env.MAIL_FROM || SMTP_USER;

const transporter = nodemailer.createTransport({
  host: SMTP_HOST,
  port: SMTP_PORT,
  secure: SMTP_SECURE,
  auth: {
    user: SMTP_USER,
    pass: SMTP_PASS,
  },
});

async function sendVideoReadyEmail(to, videoUrl) {
  if (!to) return;

  await transporter.sendMail({
    from: MAIL_FROM,
    to,
    subject: "Your digital message card is ready",
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.6;">
        <h2>Your video is ready 🎉</h2>
        <p>Your digital message card has finished rendering.</p>
        <p>
          <a href="${videoUrl}" target="_blank" rel="noopener noreferrer">
            Watch your video
          </a>
        </p>
      </div>
    `,
  });
}

async function sendVideoFailedEmail(to) {
  if (!to) return;

  await transporter.sendMail({
    from: MAIL_FROM,
    to,
    subject: "Your digital message card could not be completed",
    html: `
      <div style="font-family:Arial,sans-serif;line-height:1.6;">
        <h2>We couldn't complete your video</h2>
        <p>Something went wrong during rendering.</p>
        <p>Please try again in a little while.</p>
      </div>
    `,
  });
}

module.exports = {
  sendVideoReadyEmail,
  sendVideoFailedEmail,
};
