import nodemailer from "nodemailer";

// Without SMTP_URL (development only, config.js enforces this) emails are printed to the console.
export function createMailer({ smtpUrl, mailFrom, production }) {
  const transport = smtpUrl ? nodemailer.createTransport(smtpUrl) : null;
  return async function send(to, subject, text) {
    if (!transport) {
      if (!production) console.log(`\n--- email to ${to}: ${subject}\n${text}\n---\n`);
      return;
    }
    try {
      await transport.sendMail({ from: mailFrom, to, subject, text });
    } catch (err) {
      console.error(`Email send failed: ${err.code || err.message}`); // no address or content in logs
    }
  };
}
