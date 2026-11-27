import nodemailer, { Transporter } from "nodemailer";

// "sent"    = handed to the SMTP provider
// "console" = SMTP isn't configured, so the email was printed in the server terminal instead (development)
// "failed"  = SMTP is configured but sending failed (details are in the server terminal)
export type Delivery = "sent" | "console" | "failed";

const configured = () => !!(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);

let transport: Transporter | null = null;
function getTransport() {
  if (!transport) {
    const port = Number(process.env.SMTP_PORT ?? 587);
    transport = nodemailer.createTransport({
      host: process.env.SMTP_HOST, port,
      secure: process.env.SMTP_SECURE === "true" || port === 465, // 465 = SSL, 587 = STARTTLS
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
  }
  return transport;
}

export async function sendMail(opts: { to: string; subject: string; html: string; text: string }): Promise<Delivery> {
  if (!configured()) {
    console.log(`\n[MAIL - SMTP not configured, printing instead]\nTo: ${opts.to}\nSubject: ${opts.subject}\n\n${opts.text}\n`);
    return "console";
  }
  try {
    await getTransport().sendMail({ from: process.env.MAIL_FROM ?? `FastCart <${process.env.SMTP_USER}>`, ...opts });
    return "sent";
  } catch (err) {
    console.error(`[MAIL] Failed to send "${opts.subject}" to ${opts.to}:`, err);
    return "failed";
  }
}

// ---------------- templates ----------------
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const humanize = (role: string) => role.toLowerCase().split("_").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");

function layout(o: { preheader: string; heading: string; paragraphs: string[]; button: string; url: string; note: string }) {
  const body = o.paragraphs.map((p) => `<p style="margin:0 0 16px;font-size:15px;line-height:24px;color:#334155;">${p}</p>`).join("");
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f1f5f9;font-family:Segoe UI,Helvetica,Arial,sans-serif;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${esc(o.preheader)}</span>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f1f5f9;padding:32px 12px;"><tr><td align="center">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;background:#ffffff;border-radius:16px;overflow:hidden;">
    <tr><td style="background:#0f1f4d;padding:22px 32px;color:#ffffff;font-size:20px;font-weight:700;">FastCart <span style="font-size:12px;font-weight:400;color:#93c5fd;">Supermarket &amp; Pharmacy</span></td></tr>
    <tr><td style="padding:32px;">
      <h1 style="margin:0 0 16px;font-size:22px;line-height:30px;color:#0f172a;">${o.heading}</h1>
      ${body}
      <table role="presentation" cellpadding="0" cellspacing="0" style="margin:24px 0;"><tr><td style="background:#2563eb;border-radius:10px;">
        <a href="${esc(o.url)}" style="display:inline-block;padding:14px 28px;color:#ffffff;font-size:15px;font-weight:600;text-decoration:none;">${esc(o.button)}</a></td></tr></table>
      <p style="margin:0 0 6px;font-size:12px;line-height:18px;color:#64748b;">Button not working? Copy this link into your browser:</p>
      <p style="margin:0 0 20px;font-size:12px;line-height:18px;color:#2563eb;word-break:break-all;">${esc(o.url)}</p>
      <p style="margin:0;font-size:12px;line-height:18px;color:#94a3b8;">${o.note}</p>
    </td></tr>
  </table>
</td></tr></table></body></html>`;
}

export function sendVerificationEmail(to: string, name: string, url: string) {
  return sendMail({
    to, subject: "Verify your FastCart account",
    html: layout({ preheader: "Confirm your email to activate your account.", heading: `Welcome, ${esc(name.split(" ")[0])}!`,
      paragraphs: ["Thanks for creating your FastCart business account. Please confirm your email address to activate it."],
      button: "Verify my email", url, note: "If you didn't create this account, you can safely ignore this email." }),
    text: `Welcome to FastCart, ${name}!\n\nConfirm your email to activate your account:\n${url}\n\nIf you didn't create this account, ignore this email.`,
  });
}

export function sendInviteEmail(to: string, o: { inviter: string; business: string; role: string; url: string }) {
  const role = humanize(o.role);
  return sendMail({
    to, subject: `${o.inviter} invited you to ${o.business} on FastCart`,
    html: layout({ preheader: `Join ${o.business} as ${role}.`, heading: `Join ${esc(o.business)} on FastCart`,
      paragraphs: [`<b>${esc(o.inviter)}</b> has invited you to join <b>${esc(o.business)}</b> as <b>${esc(role)}</b>.`, "Set your name and password to get started."],
      button: "Accept invitation", url: o.url, note: "This invitation expires in 7 days. If you weren't expecting it, you can ignore this email." }),
    text: `${o.inviter} invited you to join ${o.business} on FastCart as ${role}.\n\nAccept the invitation (valid for 7 days):\n${o.url}`,
  });
}

export function sendPasswordResetEmail(to: string, name: string, url: string) {
  return sendMail({
    to, subject: "Reset your FastCart password",
    html: layout({ preheader: "Use this link to choose a new password.", heading: "Reset your password",
      paragraphs: [`Hi ${esc(name.split(" ")[0])}, we received a request to reset your FastCart password. This link works for 1 hour.`],
      button: "Choose a new password", url, note: "If you didn't ask for this, ignore this email. Your password won't change." }),
    text: `Hi ${name},\n\nReset your FastCart password (link valid for 1 hour):\n${url}\n\nIf you didn't ask for this, ignore this email.`,
  });
}
