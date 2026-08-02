import { VERIFY_EMAIL_TEMPLATE } from "./verify-email-template.js";

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,Authorization",
};

const SESSION_DAYS = 30;
const RECOVERY_CODE_COUNT = 10;
const RECOVERY_CODE_LENGTH = 10;
const PBKDF2_ITERATIONS = 100000;
const EMAIL_VERIFY_MINUTES = 60 * 24;
const PASSWORD_RESET_MINUTES = 60;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: CORS_HEADERS });
    }

    try {
      if (request.method === "POST" && url.pathname === "/signup") {
        return withCors(await signup(request, env));
      }
      if (request.method === "POST" && url.pathname === "/login") {
        return withCors(await login(request, env));
      }
      if (request.method === "POST" && url.pathname === "/logout") {
        return withCors(await logout(request, env));
      }
      if (request.method === "GET" && url.pathname === "/me") {
        return withCors(await me(request, env));
      }
      if (request.method === "POST" && url.pathname === "/recover-password") {
        return withCors(await recoverPassword(request, env));
      }
      if (request.method === "POST" && url.pathname === "/request-password-reset") {
        return withCors(await requestPasswordReset(request, env, url));
      }
      if (request.method === "POST" && url.pathname === "/reset-password") {
        return withCors(await resetPassword(request, env));
      }
      if (request.method === "POST" && url.pathname === "/resend-verification") {
        return withCors(await resendVerification(request, env, url));
      }
      if (request.method === "GET" && url.pathname === "/verify-email") {
        return verifyEmail(url, env);
      }

      return json({ ok: true, service: "LowFrame Account Worker (eagler.lowframe.site)" });
    } catch (error) {
      return json({ error: error.message || "Auth worker error" }, error.status || 500);
    }
  },
};

async function signup(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = normalizeEmail(body.email);
  const username = cleanUsername(body.username || email.split("@")[0]);
  const password = String(body.password || "");

  if (!validEmail(email)) return json({ error: "Valid email is required." }, 400);
  if (password.length < 8) return json({ error: "Password must be at least 8 characters." }, 400);
  ensureEmailConfigured(env);

  const existing = await env.DB.prepare("SELECT id FROM users WHERE email = ?").bind(email).first();
  if (existing) return json({ error: "That email already has an account." }, 409);

  const userId = crypto.randomUUID();
  const salt = randomToken(24);
  const passwordHash = await hashPassword(password, salt);
  const now = Date.now();
  const verificationToken = randomToken(32);
  const verificationHash = await hashToken(verificationToken);
  const verificationExpires = now + EMAIL_VERIFY_MINUTES * 60 * 1000;
  const recoveryCodes = Array.from({ length: RECOVERY_CODE_COUNT }, () => randomReadableCode(RECOVERY_CODE_LENGTH));
  const recoveryRows = await Promise.all(recoveryCodes.map(async (code) => ({
    hash: await hashToken(code),
    code,
  })));

  const statements = [
    env.DB.prepare(
      "INSERT INTO users (id, email, username, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).bind(userId, email, username, passwordHash, salt, now),
    ...recoveryRows.map((row) => env.DB.prepare(
      "INSERT INTO recovery_codes (code_hash, user_id, used_at, created_at) VALUES (?, ?, NULL, ?)",
    ).bind(row.hash, userId, now)),
    env.DB.prepare(
      "INSERT INTO email_verifications (token_hash, user_id, email, expires_at, verified_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
    ).bind(verificationHash, userId, email, verificationExpires, now),
  ];
  await env.DB.batch(statements);
  try {
    await sendVerificationEmail(env, email, username, verificationUrl(urlFromRequest(request), verificationToken));
  } catch (error) {
    await rollbackUnverifiedSignup(env, userId);
    throw error;
  }

  return json({
    user: publicUser({ id: userId, email, username }),
    verificationRequired: true,
    recoveryCodes,
  }, 201);
}

async function login(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = normalizeEmail(body.email);
  const password = String(body.password || "");
  const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();

  if (!user?.password_hash || !user.password_salt) return json({ error: "Invalid email or password." }, 401);
  const passwordHash = await hashPassword(password, user.password_salt);
  if (!timingSafeEqual(passwordHash, user.password_hash)) return json({ error: "Invalid email or password." }, 401);
  if (!(await isEmailVerified(env, user.id))) {
    await issueVerificationEmail(env, user, urlFromRequest(request));
    return json({ error: "Please verify your email before logging in. I sent you a new verification email." }, 403);
  }

  const session = await createSession(env, user.id);
  return json({ user: publicUser(user), sessionToken: session.token });
}

async function logout(request, env) {
  const token = authToken(request);
  if (token) {
    await env.DB.prepare("DELETE FROM sessions WHERE token_hash = ?").bind(await hashToken(token)).run();
  }
  return json({ ok: true });
}

async function me(request, env) {
  const user = await requireUser(request, env);
  return json({ user: publicUser(user) });
}

async function recoverPassword(request, env) {
  const body = await request.json().catch(() => ({}));
  const email = normalizeEmail(body.email);
  const recoveryCode = String(body.recoveryCode || "").trim();
  const newPassword = String(body.newPassword || "");

  if (newPassword.length < 8) return json({ error: "New password must be at least 8 characters." }, 400);

  const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  if (!user) return json({ error: "Invalid email or recovery code." }, 401);

  const codeHash = await hashToken(recoveryCode);
  const code = await env.DB.prepare(
    "SELECT code_hash FROM recovery_codes WHERE code_hash = ? AND user_id = ? AND used_at IS NULL",
  ).bind(codeHash, user.id).first();
  if (!code) return json({ error: "Invalid email or recovery code." }, 401);

  const salt = randomToken(24);
  const passwordHash = await hashPassword(newPassword, salt);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?").bind(passwordHash, salt, user.id),
    env.DB.prepare("UPDATE recovery_codes SET used_at = ? WHERE code_hash = ?").bind(now, codeHash),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(user.id),
  ]);

  return json({ ok: true });
}

async function requestPasswordReset(request, env, url) {
  const body = await request.json().catch(() => ({}));
  const email = normalizeEmail(body.email);
  if (!validEmail(email)) return json({ error: "Valid email is required." }, 400);
  ensureEmailConfigured(env);

  const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  if (!user) return json({ ok: true });

  const now = Date.now();
  const token = randomToken(32);
  await env.DB.prepare(
    "INSERT INTO password_resets (token_hash, user_id, email, expires_at, used_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
  ).bind(await hashToken(token), user.id, email, now + PASSWORD_RESET_MINUTES * 60 * 1000, now).run();

  await sendPasswordResetEmail(env, email, user.username || email.split("@")[0], passwordResetUrl(url, env, token));
  return json({ ok: true });
}

async function resetPassword(request, env) {
  const body = await request.json().catch(() => ({}));
  const token = String(body.token || "").trim();
  const newPassword = String(body.newPassword || "");
  if (!token) return json({ error: "Reset token is required." }, 400);
  if (newPassword.length < 8) return json({ error: "New password must be at least 8 characters." }, 400);

  const tokenHash = await hashToken(token);
  const reset = await env.DB.prepare(
    "SELECT * FROM password_resets WHERE token_hash = ? AND used_at IS NULL",
  ).bind(tokenHash).first();
  if (!reset || reset.expires_at <= Date.now()) return json({ error: "This password reset link is invalid or expired." }, 401);

  const salt = randomToken(24);
  const passwordHash = await hashPassword(newPassword, salt);
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("UPDATE users SET password_hash = ?, password_salt = ? WHERE id = ?").bind(passwordHash, salt, reset.user_id),
    env.DB.prepare("UPDATE password_resets SET used_at = ? WHERE token_hash = ?").bind(now, tokenHash),
    env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(reset.user_id),
  ]);
  return json({ ok: true });
}

async function resendVerification(request, env, url) {
  const body = await request.json().catch(() => ({}));
  const email = normalizeEmail(body.email);
  if (!validEmail(email)) return json({ error: "Valid email is required." }, 400);
  ensureEmailConfigured(env);

  const user = await env.DB.prepare("SELECT * FROM users WHERE email = ?").bind(email).first();
  if (!user) return json({ ok: true });
  if (await isEmailVerified(env, user.id)) return json({ ok: true, verified: true });

  await issueVerificationEmail(env, user, url);
  return json({ ok: true });
}

async function verifyEmail(url, env) {
  const token = url.searchParams.get("token") || "";
  if (!token) return redirectToSite(env, "verified=missing_token");

  const tokenHash = await hashToken(token);
  const row = await env.DB.prepare(
    "SELECT * FROM email_verifications WHERE token_hash = ? AND verified_at IS NULL",
  ).bind(tokenHash).first();
  if (!row) return redirectToSite(env, "verified=invalid");
  if (row.expires_at <= Date.now()) return redirectToSite(env, "verified=expired");

  const now = Date.now();
  await env.DB.prepare(
    "UPDATE email_verifications SET verified_at = ? WHERE user_id = ? AND email = ? AND verified_at IS NULL",
  ).bind(now, row.user_id, row.email).run();
  return redirectToSite(env, "verified=1");
}

async function isEmailVerified(env, userId) {
  const row = await env.DB.prepare(
    "SELECT verified_at FROM email_verifications WHERE user_id = ? AND verified_at IS NOT NULL ORDER BY verified_at DESC LIMIT 1",
  ).bind(userId).first();
  return Boolean(row?.verified_at);
}

async function issueVerificationEmail(env, user, url) {
  ensureEmailConfigured(env);
  const email = normalizeEmail(user.email);
  if (!validEmail(email)) throw new HttpError("This account does not have a valid email address.", 400);

  const now = Date.now();
  const token = randomToken(32);
  await env.DB.prepare(
    "INSERT INTO email_verifications (token_hash, user_id, email, expires_at, verified_at, created_at) VALUES (?, ?, ?, ?, NULL, ?)",
  ).bind(await hashToken(token), user.id, email, now + EMAIL_VERIFY_MINUTES * 60 * 1000, now).run();
  await sendVerificationEmail(env, email, user.username || email.split("@")[0], verificationUrl(url, token));
}

function urlFromRequest(request) {
  return new URL(request.url);
}

function verificationUrl(url, token) {
  const verify = new URL(`${url.origin}/verify-email`);
  verify.searchParams.set("token", token);
  return verify.toString();
}

function passwordResetUrl(url, env, token) {
  const site = new URL(env.SITE_URL || "https://eagler.lowframe.site");
  site.searchParams.set("reset", token);
  return site.toString();
}

async function sendVerificationEmail(env, email, username, verifyUrl) {
  ensureEmailConfigured(env);

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: email,
      subject: "Confirm your LowFrame Account email",
      html: verificationEmailHtml(username, verifyUrl),
    }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new HttpError(`Could not send verification email: ${text || response.status}`, 502);
  }
}

async function sendPasswordResetEmail(env, email, username, resetUrl) {
  ensureEmailConfigured(env);

  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: env.EMAIL_FROM,
      to: email,
      subject: "Reset your LowFrame Account password",
      html: passwordResetEmailHtml(username, resetUrl),
    }),
  });
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    throw new HttpError(`Could not send password reset email: ${text || response.status}`, 502);
  }
}

function ensureEmailConfigured(env) {
  if (!env.RESEND_API_KEY || !env.EMAIL_FROM) {
    throw new HttpError("Email sending is not configured. Add RESEND_API_KEY secret and EMAIL_FROM text variable.", 500);
  }
}

async function rollbackUnverifiedSignup(env, userId) {
  await env.DB.batch([
    env.DB.prepare("DELETE FROM email_verifications WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM recovery_codes WHERE user_id = ?").bind(userId),
    env.DB.prepare("DELETE FROM users WHERE id = ?").bind(userId),
  ]);
}

function verificationEmailHtml(username, verifyUrl) {
  const safeName = escapeHtml(username || "there");
  const safeUrl = escapeHtml(verifyUrl);
  const verifyBlock = `
    <table class="row row-lowframe-verify" align="center" width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation" style="mso-table-lspace:0pt;mso-table-rspace:0pt;">
      <tbody>
        <tr>
          <td>
            <table class="row-content stack" align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="mso-table-lspace:0pt;mso-table-rspace:0pt;border-radius:0;color:#000000;width:700px;margin:0 auto;" width="700">
              <tbody>
                <tr>
                  <td class="column column-1" width="100%" style="mso-table-lspace:0pt;mso-table-rspace:0pt;font-weight:400;text-align:left;vertical-align:top;padding:32px 24px;">
                    <p style="margin:0 0 12px;color:#000000;font-family:'Inter','Helvetica',Arial,sans-serif;font-size:18px;font-weight:700;line-height:1.5;">Hi ${safeName},</p>
                    <p style="margin:0 0 20px;color:#333333;font-family:'Inter','Helvetica',Arial,sans-serif;font-size:16px;line-height:1.6;">Confirm this email to finish creating your LowFrame Account.</p>
                    <a href="${safeUrl}" style="display:inline-block;background:#000000;color:#ffffff;font-family:'Inter','Helvetica',Arial,sans-serif;font-size:16px;font-weight:700;line-height:32px;text-decoration:none;border-radius:6px;padding:8px 18px;">Confirm Email</a>
                    <p style="margin:20px 0 0;color:#666666;font-family:'Inter','Helvetica',Arial,sans-serif;font-size:12px;line-height:1.5;">If the button does not work, copy and paste this link into your browser:<br><a href="${safeUrl}" style="color:#000000;word-break:break-all;">${safeUrl}</a></p>
                  </td>
                </tr>
              </tbody>
            </table>
          </td>
        </tr>
      </tbody>
    </table>`;
  return VERIFY_EMAIL_TEMPLATE.replace("</body>", `${verifyBlock}\n</body>`);
}

function passwordResetEmailHtml(username, resetUrl) {
  const safeName = escapeHtml(username || "there");
  const safeUrl = escapeHtml(resetUrl);
  return `<!DOCTYPE html>
<html xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office" lang="en">

<head>
	<title></title>
	<meta http-equiv="Content-Type" content="text/html; charset=utf-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0"><!--[if mso]>
<xml><w:WordDocument xmlns:w="urn:schemas-microsoft-com:office:word"><w:DontUseAdvancedTypographyReadingMail/></w:WordDocument>
<o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch><o:AllowPNG/></o:OfficeDocumentSettings></xml>
<![endif]--><!--[if !mso]><!--><!--<![endif]-->
	<style>
		* {
			box-sizing: border-box;
		}

		body {
			margin: 0;
			padding: 0;
		}

		a[x-apple-data-detectors] {
			color: inherit !important;
			text-decoration: inherit !important;
		}

		#MessageViewBody a {
			color: inherit;
			text-decoration: none;
		}

		p {
			line-height: inherit
		}

		.desktop_hide,
		.desktop_hide table {
			mso-hide: all;
			display: none;
			max-height: 0px;
			overflow: hidden;
		}

		.image_block img+div {
			display: none;
		}

		sup,
		sub {
			font-size: 75%;
			line-height: 0;
		}

		@media (max-width: 620px) {
			.icons-inner {
				text-align: center;
			}

			.icons-inner td {
				margin: 0 auto;
			}

			.row-content {
				width: 100% !important;
			}

			.stack .column {
				width: 100%;
				display: block;
			}

			.mobile_hide {
				min-height: 0;
				max-height: 0;
				max-width: 0;
				display: none;
				overflow: hidden;
				font-size: 0;
			}

			.desktop_hide,
			.desktop_hide table {
				display: table !important;
				max-height: none !important;
			}

			.desktop_hide table.icons-inner {
				display: inline-block !important;
			}
		}
	</style><!--[if mso ]><style>sup, sub { font-size: 100% !important; } sup { mso-text-raise:10% } sub { mso-text-raise:-10% }</style> <![endif]-->
</head>

<body class="body" style="margin: 0; padding: 0; -webkit-text-size-adjust: none; text-size-adjust: none; background-color: #ffffff;">
	<table class="nl-container" width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt; background-color: #ffffff;">
		<tbody>
			<tr>
				<td>
					<table class="row row-1" align="center" width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt;">
						<tbody>
							<tr>
								<td>
									<table class="row-content stack" align="center" border="0" cellpadding="0" cellspacing="0" role="presentation" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt; color: #000000; width: 600px; margin: 0 auto;" width="600">
										<tbody>
											<tr>
												<td class="column column-1" width="100%" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt; font-weight: 400; text-align: left; vertical-align: top;">
													<table width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt;">
														<tr>
															<td class="col-pad" style="padding-bottom:5px;padding-top:5px;">
																<table class="image_block block-1" width="100%" border="0" cellpadding="0" cellspacing="0" role="presentation" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt;">
																	<tr>
																		<td class="pad" style="width:100%;" align="center">
																			<div style="max-width: 600px;"><img src="https://554d058c8c.imgdist.com/pub/bfra/dthj3n9j/i19/z0d/07f/ChatGPT%20Image%20Jul%207%2C%202026%2C%2011_25_03%20PM.png" style="display: block; height: auto; border: 0; width: 100%;" width="600" alt="" title="" height="auto"></div>
																		</td>
																	</tr>
																</table>
																<table class="heading_block block-2" width="100%" border="0" cellpadding="10" cellspacing="0" role="presentation" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt;">
																	<tr>
																		<td class="pad" style="width:100%;" align="center">
																			<h1 style="margin: 0; color: #7747FF; direction: ltr; font-family: Arial, Helvetica, sans-serif; font-size: 38px; font-weight: 700; letter-spacing: normal; line-height: 1.2; text-align: left; margin-top: 0; margin-bottom: 0; mso-line-height-alt: 46px;"><span class="tinyMce-placeholder" style="word-break: break-word;">Password Reset</span></h1>
																		</td>
																	</tr>
																</table>
																<table class="paragraph_block block-3" width="100%" border="0" cellpadding="10" cellspacing="0" role="presentation" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt; word-break: break-word;">
																	<tr>
																		<td class="pad">
																			<div style="color:#101112;direction:ltr;font-family:Arial, Helvetica, sans-serif;font-size:16px;font-weight:400;letter-spacing:0px;line-height:1.2;text-align:left;mso-line-height-alt:19px;">
																				<p style="margin: 0 0 12px;">Hi ${safeName},</p>
																				<p style="margin: 0;">You have requested a password change request. If this was not you, you can safely ignore this email.</p>
																			</div>
																		</td>
																	</tr>
																</table>
																<table class="button_block block-4" width="100%" border="0" cellpadding="10" cellspacing="0" role="presentation" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt;">
																	<tr>
																		<td class="pad" align="center"><!--[if mso]>
<v:roundrect xmlns:v="urn:schemas-microsoft-com:vml" xmlns:w="urn:schemas-microsoft-com:office:word" href="${safeUrl}" style="height:42px;width:196px;v-text-anchor:middle;" arcsize="10%" fillcolor="#7747FF">
<v:stroke dashstyle="Solid" weight="0px" color="#7747FF"/>
<w:anchorlock/>
<v:textbox inset="0px,0px,0px,0px">
<center dir="false" style="color:#ffffff;font-family:sans-serif;font-size:16px">
<![endif]--><a href="${safeUrl}" target="_blank" class="button" style="background-color: #7747FF; border-bottom: 0px solid transparent; border-left: 0px solid transparent; border-radius: 4px; border-right: 0px solid transparent; border-top: 0px solid transparent; color: #ffffff; display: inline-block; font-family: Arial, Helvetica, sans-serif; font-size: 16px; font-weight: 400; mso-border-alt: none; text-align: center; width: auto; word-break: keep-all; letter-spacing: normal; text-decoration: none;"><span class="btn-pad" style="word-break: break-word; padding-left: 20px; padding-right: 20px; padding-top: 5px; padding-bottom: 5px; display: block;"><span style="word-break: break-word; line-height: 32px;">Change My Password</span></span></a><!--[if mso]></center></v:textbox></v:roundrect><![endif]--></td>
																	</tr>
																</table>
																<table class="paragraph_block block-5" width="100%" border="0" cellpadding="10" cellspacing="0" role="presentation" style="mso-table-lspace: 0pt; mso-table-rspace: 0pt; word-break: break-word;">
																	<tr>
																		<td class="pad">
																			<div style="color:#555555;direction:ltr;font-family:Arial, Helvetica, sans-serif;font-size:12px;font-weight:400;letter-spacing:0px;line-height:1.3;text-align:left;mso-line-height-alt:16px;">
																				<p style="margin: 0;">If the button does not work, copy this link into your browser:<br><a href="${safeUrl}" style="color:#7747FF;word-break:break-all;">${safeUrl}</a></p>
																			</div>
																		</td>
																	</tr>
																</table>
															</td>
														</tr>
													</table>
												</td>
											</tr>
										</tbody>
									</table>
								</td>
							</tr>
						</tbody>
					</table>
				</td>
			</tr>
		</tbody>
	</table>
</body>

</html>`;
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function createSession(env, userId) {
  const token = randomToken(32);
  const tokenHash = await hashToken(token);
  const now = Date.now();
  const expiresAt = now + SESSION_DAYS * 24 * 60 * 60 * 1000;
  await env.DB.prepare(
    "INSERT INTO sessions (token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
  ).bind(tokenHash, userId, expiresAt, now).run();
  return { token, expiresAt };
}

async function requireUser(request, env) {
  const token = authToken(request);
  if (!token) throw new HttpError("Not logged in.", 401);
  const tokenHash = await hashToken(token);
  const row = await env.DB.prepare(
    "SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE sessions.token_hash = ? AND sessions.expires_at > ?",
  ).bind(tokenHash, Date.now()).first();
  if (!row) throw new HttpError("Session expired or invalid.", 401);
  if (row.password_hash && !(await isEmailVerified(env, row.id))) {
    await env.DB.prepare("DELETE FROM sessions WHERE user_id = ?").bind(row.id).run();
    throw new HttpError("Please verify your email before logging in.", 403);
  }
  return row;
}

function publicUser(user) {
  return {
    id: user.id,
    email: user.email || "",
    username: user.username || "",
    hasGithub: Boolean(user.github_id),
  };
}

async function hashPassword(password, salt) {
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    utf8(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits({
    name: "PBKDF2",
    salt: utf8(salt),
    iterations: PBKDF2_ITERATIONS,
    hash: "SHA-256",
  }, keyMaterial, 256);
  return base64Url(new Uint8Array(bits));
}

async function hashToken(token) {
  const digest = await crypto.subtle.digest("SHA-256", utf8(token));
  return base64Url(new Uint8Array(digest));
}

function authToken(request) {
  const header = request.headers.get("Authorization") || "";
  if (header.startsWith("Bearer ")) return header.slice(7).trim();
  const cookieHeader = request.headers.get("Cookie") || "";
  return cookieHeader.match(/(?:^|;\s*)lf_session=([^;]+)/)?.[1] || "";
}

function cookie(name, value, maxAge) {
  return `${name}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; Secure; SameSite=Lax`;
}

function redirectToSite(env, query) {
  const site = new URL(env.SITE_URL || "https://eagler.lowframe.site");
  for (const [key, value] of new URLSearchParams(query)) site.searchParams.set(key, value);
  return redirectResponse(site.toString());
}

function redirectResponse(location, headers = {}) {
  return new Response(null, {
    status: 302,
    headers: {
      Location: location,
      ...headers,
    },
  });
}

function normalizeEmail(email) {
  return String(email || "").trim().toLowerCase();
}

function validEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function cleanUsername(username) {
  return String(username || "user").trim().replace(/[^\w.-]+/g, "-").slice(0, 40) || "user";
}

function randomReadableCode(length) {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  return [...bytes].map((byte) => alphabet[byte % alphabet.length]).join("");
}

function randomToken(bytes) {
  return base64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

function base64Url(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function utf8(value) {
  return new TextEncoder().encode(value);
}

function timingSafeEqual(a, b) {
  const left = utf8(a);
  const right = utf8(b);
  if (left.length !== right.length) return false;
  let diff = 0;
  for (let index = 0; index < left.length; index += 1) diff |= left[index] ^ right[index];
  return diff === 0;
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
    },
  });
}

function withCors(response) {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(CORS_HEADERS)) headers.set(key, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

class HttpError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
