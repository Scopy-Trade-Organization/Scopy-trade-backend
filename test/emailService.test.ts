import test from "node:test";
import assert from "node:assert/strict";
import nodemailer from "nodemailer";
import { sendEmail } from "../src/services/emailService.js";

const message = { to: "recipient@example.com", subject: "Verification", text: "123456", html: "<p>123456</p>" };

test("Google SMTP uses TLS on 465 and required STARTTLS on 587, preserving message content", async (t) => {
  const names = ["SMTP_HOST", "SMTP_PORT", "SMTP_USER", "SMTP_PASS", "SMTP_FROM_EMAIL", "SMTP_FROM_NAME"];
  const previous = names.map(name => process.env[name]);
  t.after(() => names.forEach((name, i) => {
    if (previous[i] === undefined) delete process.env[name];
    else process.env[name] = previous[i];
  }));
  names.forEach(name => delete process.env[name]);
  process.env.SMTP_USER = "sender@gmail.com";
  process.env.SMTP_PASS = "abcd efgh ijkl mnop";
  let options: any, sent: any;
  t.mock.method(nodemailer, "createTransport", (config: any) => {
    options = config;
    return { sendMail: async (mail: any) => { sent = mail; } } as any;
  });
  await sendEmail(message);
  assert.equal(options.host, "smtp.gmail.com");
  assert.equal(options.port, 465);
  assert.equal(options.secure, true);
  assert.equal(options.requireTLS, true);
  assert.deepEqual(options.auth, { user: "sender@gmail.com", pass: "abcdefghijklmnop" });
  assert.deepEqual(sent, { ...message, from: { name: "SCopyTrade", address: "sender@gmail.com" } });
  process.env.SMTP_PORT = "587";
  process.env.SMTP_FROM_EMAIL = "alias@example.com";
  process.env.SMTP_FROM_NAME = "Trading support";
  await sendEmail(message);
  assert.equal(options.port, 587);
  assert.equal(options.secure, false);
  assert.equal(options.requireTLS, true);
  assert.deepEqual(sent.from, { name: "Trading support", address: "alias@example.com" });
  process.env.SMTP_PORT = "25";
  await assert.rejects(sendEmail(message), /SMTP_PORT/);
  delete process.env.SMTP_PASS;
  await assert.rejects(sendEmail(message), /SMTP_PASS/);
  delete process.env.SMTP_USER;
  await assert.rejects(sendEmail(message), /SMTP_USER/);
});

test("SMTP delivery errors reach callers so notifications can be retried", async (t) => {
  const previousUser = process.env.SMTP_USER, previousPass = process.env.SMTP_PASS;
  process.env.SMTP_USER = "sender@gmail.com";
  process.env.SMTP_PASS = "test-only";
  t.after(() => {
    if (previousUser === undefined) delete process.env.SMTP_USER; else process.env.SMTP_USER = previousUser;
    if (previousPass === undefined) delete process.env.SMTP_PASS; else process.env.SMTP_PASS = previousPass;
  });
  const failure = new Error("SMTP authentication failed");
  t.mock.method(nodemailer, "createTransport", () => ({ sendMail: async () => { throw failure; } }) as any);
  await assert.rejects(sendEmail(message), error => error === failure);
});
