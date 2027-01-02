/**
 * Sending email, through the mail server set up in System settings. Everything
 * works without one; callers check `emailIsOn` and carry on.
 *
 * Deliberately not a "use server" file: nothing here checks who is asking.
 */

import nodemailer from "nodemailer";
import prisma from "@/lib/db";

export const SMTP_SECURITY = ["STARTTLS", "TLS", "NONE"] as const;
export type SmtpSecurity = (typeof SMTP_SECURITY)[number];

export interface EmailSettings {
  enabled: boolean;
  host: string;
  port: number;
  security: SmtpSecurity;
  user: string | null;
  password: string | null;
  from: string;
  /** Where people reach Tamam, without a slash at the end. */
  appUrl: string;
  lastError: string | null;
}

/** The mail server's settings, or null until they're filled in. */
export async function loadEmailSettings(): Promise<EmailSettings | null> {
  const row = await prisma.instanceSettings.findUnique({ where: { id: "default" } });
  if (!row?.smtpHost || !row.emailFrom || !row.appUrl) return null;
  return {
    enabled: row.emailEnabled,
    host: row.smtpHost,
    port: row.smtpPort,
    security: SMTP_SECURITY.find((s) => s === row.smtpSecurity) ?? "STARTTLS",
    user: row.smtpUser,
    password: row.smtpPassword,
    from: row.emailFrom,
    appUrl: row.appUrl,
    lastError: row.lastEmailError,
  };
}

/** The settings, when email is set up and turned on. */
export async function emailSettingsIfOn(): Promise<EmailSettings | null> {
  const settings = await loadEmailSettings();
  return settings?.enabled ? settings : null;
}

export interface EmailItem {
  title: string;
  text?: string;
  /** A path in Tamam. */
  path?: string;
}

export interface EmailContent {
  subject: string;
  /** The paragraphs above the button or the list. */
  intro: string[];
  button?: { label: string; path: string };
  items?: EmailItem[];
  /** Small print at the end. */
  footer: string;
  footerLink?: { label: string; path: string };
}

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** The message as HTML and as plain text. Everything in it is escaped: titles and names are other people's text. */
export function renderEmail(content: EmailContent, appUrl: string): { subject: string; html: string; text: string } {
  const url = (path: string) => `${appUrl}${path}`;
  const link = (path: string, label: string, style = "color:#2855e0") =>
    `<a href="${escapeHtml(url(path))}" style="${style}">${escapeHtml(label)}</a>`;
  const { intro, button, items = [], footer, footerLink } = content;

  const html = [
    '<div style="font-family:-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;font-size:15px;line-height:1.5;color:#1b1f27;max-width:560px;margin:0 auto;padding:24px 16px">',
    ...intro.map((p) => `<p style="margin:0 0 16px">${escapeHtml(p)}</p>`),
    button
      ? `<p style="margin:0 0 16px">${link(button.path, button.label, "display:inline-block;background:#2855e0;color:#ffffff;text-decoration:none;font-weight:600;padding:10px 18px;border-radius:6px")}</p>` +
        `<p style="margin:0 0 16px;font-size:13px;color:#5b6472">Or open this address: ${escapeHtml(url(button.path))}</p>`
      : "",
    ...items.map(
      (item) =>
        '<div style="margin:0 0 12px;padding:12px 14px;border:1px solid #dde1e8;border-radius:8px">' +
        `<div style="font-weight:600">${item.path ? link(item.path, item.title) : escapeHtml(item.title)}</div>` +
        (item.text ? `<div style="color:#4a5261">${escapeHtml(item.text)}</div>` : "") +
        "</div>"
    ),
    `<p style="margin:24px 0 0;font-size:12px;color:#5b6472">${escapeHtml(footer)}${footerLink ? ` ${link(footerLink.path, footerLink.label)}` : ""}</p>`,
    "</div>",
  ].join("\n");

  const text = [
    ...intro,
    ...(button ? [`${button.label}: ${url(button.path)}`] : []),
    ...items.map((item) => [item.title, item.text, item.path && url(item.path)].filter(Boolean).join("\n")),
    `-- \n${footer}${footerLink ? `\n${footerLink.label}: ${url(footerLink.path)}` : ""}`,
  ].join("\n\n");

  return { subject: content.subject.replace(/\s+/g, " ").slice(0, 200), html, text };
}

/** Hands one message to the mail server. Throws what the mail library throws; see `emailErrorText`. */
export async function sendEmail(settings: EmailSettings, to: string, content: EmailContent): Promise<void> {
  const transport = nodemailer.createTransport({
    host: settings.host,
    port: settings.port,
    secure: settings.security === "TLS",
    // Never quietly fall back to sending the password in the clear.
    requireTLS: settings.security === "STARTTLS",
    ignoreTLS: settings.security === "NONE",
    auth: settings.user ? { user: settings.user, pass: settings.password ?? "" } : undefined,
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  try {
    await transport.sendMail({
      from: { name: "Tamam", address: settings.from },
      to: { name: "", address: to },
      ...renderEmail(content, settings.appUrl),
      // Stops out-of-office replies.
      headers: { "Auto-Submitted": "auto-generated" },
    });
  } finally {
    transport.close();
  }
}

interface MailError {
  code?: string;
  command?: string;
  responseCode?: number;
  response?: string;
  message?: string;
}

/** Whether the server works but won't take mail for this one address. */
export function recipientRefused(error: unknown): { forGood: boolean } | null {
  const { code, command, responseCode } = (error ?? {}) as MailError;
  if (code !== "EENVELOPE" || command !== "RCPT TO") return null;
  return { forGood: (responseCode ?? 0) >= 500 };
}

/** What went wrong, for an administrator to act on. */
export function emailErrorText(error: unknown, settings: EmailSettings): string {
  const { code, response, message = "" } = (error ?? {}) as MailError;
  const server = `${settings.host}:${settings.port}`;
  const said = response ? ` It said: ${response.slice(0, 300)}` : "";
  if (code === "EAUTH") return `${server} refused the username or password.${said}`;
  if (code === "EENVELOPE") return `${server} refused the sender or the recipient.${said}`;
  if (code === "EDNS" || /ENOTFOUND|EAI_AGAIN/.test(message)) return `There's no server called ${settings.host}.`;
  if (code === "ETLS" || /certificate|wrong version number|ssl|tls/i.test(message)) {
    return `A secure connection to ${server} couldn't be made. Check the port and the kind of encryption. (${message.slice(0, 200)})`;
  }
  if (code === "ECONNECTION" || code === "ETIMEDOUT" || code === "ESOCKET") return `Couldn't connect to ${server}. Check the server's name, the port and the kind of encryption.`;
  return `${server} didn't accept the message.${said || ` (${message.slice(0, 200)})`}`;
}

/** Remembers whether sending works, for the Email settings. */
export async function recordEmailResult(error: string | null): Promise<void> {
  await prisma.instanceSettings.updateMany({
    where: { id: "default", ...(error === null && { lastEmailError: { not: null } }) },
    data: { lastEmailError: error },
  });
}
