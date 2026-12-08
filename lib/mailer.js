import nodemailer from "nodemailer";
import { config } from "../config.js";

const transporter =
  config.mail.user && config.mail.pass
    ? nodemailer.createTransport({ service: "Gmail", auth: { user: config.mail.user, pass: config.mail.pass } })
    : null;

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

// Sends an email; never throws. Outside production the content is also logged
// so the flows work without a mail account.
export async function sendMail({ to, subject, text, html }) {
  if (!config.isProd) console.log(`\n[mail] to=${to} subject="${subject}"\n${text}\n`);
  if (!transporter) return false;
  try {
    await transporter.sendMail({ from: config.mail.user, to, subject, text, html });
    return true;
  } catch (err) {
    console.error("[mail] send failed:", err.message);
    return false;
  }
}

export function verificationEmail(name, code) {
  return {
    subject: "Your Murmur verification code",
    text: `Hi ${name},\n\nYour verification code is ${code}. It expires in 30 minutes.`,
    html: `<p>Hi ${escapeHtml(name)},</p><p>Your verification code is <strong style="font-size:20px;letter-spacing:4px">${code}</strong>.</p><p>It expires in 30 minutes.</p>`,
  };
}

export function resetEmail(name, link) {
  return {
    subject: "Reset your Murmur password",
    text: `Hi ${name},\n\nReset your password with this link (valid for 30 minutes):\n${link}\n\nIf you didn't ask for this, ignore this email.`,
    html: `<p>Hi ${escapeHtml(name)},</p><p><a href="${escapeHtml(link)}">Reset your password</a> (valid for 30 minutes).</p><p>If you didn't ask for this, ignore this email.</p>`,
  };
}
