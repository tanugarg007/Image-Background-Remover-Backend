import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { Request, Response } from "express";
import { Types } from "mongoose";
import { google } from "googleapis";
import LoginModel from "../models/loginmodel";
import RolePermissionConfig, { DEFAULT_ROLE_PERMISSIONS } from "../models/rolepermissionmodel";
import {
  isFixedSuperadminAccount,
  isValidSuperadminIdentity,
  SUPERADMIN_EMAIL,
} from "../config/auth";

const COOKIE_NAME = "citc_session";
const REMEMBER_SESSION_MS = 7 * 24 * 60 * 60 * 1000;
const TEMP_SESSION_MS = 12 * 60 * 60 * 1000;
const PASSWORD_BYTES = 64;
const MAX_LOGIN_FAILURES = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const loginFailures = new Map<string, { count: number; resetAt: number }>();
const DUMMY_SALT = "4d1e09a00f14a7ba36b9d480b182f7c1";
const DUMMY_HASH = Buffer.alloc(PASSWORD_BYTES);
const ALLOWED_STATUSES = ["active", "disabled"] as const;

const getAssignableRoles = async (): Promise<string[]> => {
  const config = await RolePermissionConfig.findOne({ key: "main" }).lean();
  const configured = config?.permissions && typeof config.permissions === "object"
    ? Object.keys(config.permissions as Record<string, unknown>)
    : [];
  const deletedRoles = Array.isArray(config?.deletedRoles) ? config.deletedRoles : [];
  return [...new Set([...Object.keys(DEFAULT_ROLE_PERMISSIONS), ...configured])]
    .filter((role) => !deletedRoles.includes(role));
};

const isValidEmail = (email: unknown): email is string =>
  typeof email === "string" && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
const isValidName = (name: unknown): name is string =>
  typeof name === "string" && name.trim().length >= 1 && name.trim().length <= 80;

const derivePasswordHash = (password: string, salt: string): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    scrypt(password, salt, PASSWORD_BYTES, (error, derivedKey) => {
      if (error) reject(error);
      else resolve(derivedKey);
    });
  });

const hashSessionToken = (token: string): string =>
  createHash("sha256").update(token).digest("hex");

const readSessionToken = (req: Request): string | undefined => {
  const cookieHeader = req.headers.cookie;
  if (!cookieHeader) return undefined;

  const cookie = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${COOKIE_NAME}=`));

  return cookie ? decodeURIComponent(cookie.slice(COOKIE_NAME.length + 1)) : undefined;
};

const setSessionCookie = (res: Response, token: string, remember: boolean): void => {
  const maxAge = remember ? `; Max-Age=${Math.floor(REMEMBER_SESSION_MS / 1000)}` : "";
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/${maxAge}${secure}`
  );
};

const clearSessionCookie = (res: Response): void => {
  const secure = process.env.NODE_ENV === "production" ? "; Secure" : "";
  res.setHeader(
    "Set-Cookie",
    `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${secure}`
  );
};

const validCredentials = (email: unknown, password: unknown):
  email is string =>
  isValidEmail(email) &&
  typeof password === "string" &&
  password.length >= 8 &&
  password.length <= 128;

const createSession = async (
  userId: Types.ObjectId,
  res: Response,
  remember: boolean
): Promise<void> => {
  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + (remember ? REMEMBER_SESSION_MS : TEMP_SESSION_MS));
  const user = await LoginModel.findById(userId);
  if (!user) throw new Error("Login account disappeared while creating a session.");

  const now = new Date();
  for (let index = user.sessions.length - 1; index >= 0; index -= 1) {
    const session = user.sessions[index];
    if (session && session.expiresAt <= now) user.sessions.splice(index, 1);
  }
  user.sessions.push({ tokenHash: hashSessionToken(token), expiresAt });
  if (user.sessions.length > 10) user.sessions.splice(0, user.sessions.length - 10);
  await user.save();
  setSessionCookie(res, token, remember);
};

const GOOGLE_LOGIN_STATE_COOKIE = "pixelcraft_google_login_state";
const getGoogleLoginClient = () => {
  const clientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const configuredRedirect = process.env.GOOGLE_LOGIN_REDIRECT_URI?.trim();
  const gmailRedirect = process.env.GOOGLE_REDIRECT_URI?.trim();
  let redirectUri = configuredRedirect;

  if (!redirectUri && gmailRedirect) {
    const callbackUrl = new URL(gmailRedirect);
    callbackUrl.pathname = callbackUrl.pathname.replace(/\/google\/callback\/?$/, "/google/login/callback");
    redirectUri = callbackUrl.toString();
  }

  if (!clientId || !clientSecret || !redirectUri) {
    throw new Error("Google login OAuth settings are missing.");
  }

  return {
    clientId,
    client: new google.auth.OAuth2(clientId, clientSecret, redirectUri),
  };
};

const googleLoginCookieOptions = process.env.NODE_ENV === "production"
  ? "HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600"
  : "HttpOnly; SameSite=Lax; Path=/; Max-Age=600";

const getGoogleLoginFrontendUrl = (): URL => {
  const configured = process.env.FRONTEND_URL?.trim();
  return new URL(configured || (process.env.NODE_ENV === "production"
    ? "https://image-background-remover-frontend-z.vercel.app"
    : "http://localhost:5173"));
};

const safeGoogleReturnTo = (value: unknown): string => {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//")) return "";
  try {
    const target = new URL(value, "https://pixelcraft.invalid");
    if (target.origin !== "https://pixelcraft.invalid" || target.pathname === "/login") return "";
    return `${target.pathname}${target.search}${target.hash}`;
  } catch {
    return "";
  }
};

const applyFrontendReturnTo = (frontendUrl: URL, returnTo: string): void => {
  if (!returnTo) {
    frontendUrl.pathname = "/login";
    frontendUrl.search = "";
    frontendUrl.hash = "";
    return;
  }

  const target = new URL(returnTo, frontendUrl.origin);
  frontendUrl.pathname = target.pathname;
  frontendUrl.search = target.search;
  frontendUrl.hash = target.hash;
};

export const startGoogleLogin = (req: Request, res: Response): void => {
  try {
    const { client } = getGoogleLoginClient();
    const state = randomBytes(32).toString("base64url");
    const context = Buffer.from(JSON.stringify({
      state,
      returnTo: safeGoogleReturnTo(req.query.returnTo),
      popup: req.query.popup === "1",
    })).toString("base64url");

    res.setHeader("Set-Cookie", `${GOOGLE_LOGIN_STATE_COOKIE}=${context}; ${googleLoginCookieOptions}`);
    res.redirect(client.generateAuthUrl({
      access_type: "online",
      prompt: "select_account",
      scope: ["openid", "email", "profile"],
      state,
    }));
  } catch (error) {
    console.error("[Google Login] Could not start OAuth:", error);
    res.redirect(`${getGoogleLoginFrontendUrl().origin}/login?google=error`);
  }
};

export const googleLoginCallback = async (req: Request, res: Response): Promise<void> => {
  const clearStateCookie = `${GOOGLE_LOGIN_STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${process.env.NODE_ENV === "production" ? "; Secure" : ""}`;
  const frontendUrl = getGoogleLoginFrontendUrl();
  const fail = (popup = false) => {
    res.setHeader("Set-Cookie", clearStateCookie);
    frontendUrl.pathname = "/login";
    frontendUrl.search = new URLSearchParams({ google: "error", ...(popup ? { popup: "1" } : {}) }).toString();
    res.redirect(frontendUrl.toString());
  };

  try {
    const cookie = req.headers.cookie?.split(";").map((part) => part.trim())
      .find((part) => part.startsWith(`${GOOGLE_LOGIN_STATE_COOKIE}=`))
      ?.slice(GOOGLE_LOGIN_STATE_COOKIE.length + 1);
    let context: { state: string; returnTo: string; popup: boolean } | undefined;
    try {
      if (cookie) context = JSON.parse(Buffer.from(decodeURIComponent(cookie), "base64url").toString("utf8"));
    } catch {
      context = undefined;
    }

    const returnedState = typeof req.query.state === "string" ? req.query.state : "";
    const code = typeof req.query.code === "string" ? req.query.code : "";
    if (!context?.state || !returnedState || !code || context.state.length !== returnedState.length ||
      !timingSafeEqual(Buffer.from(context.state), Buffer.from(returnedState))) {
      fail(context?.popup === true);
      return;
    }

    res.setHeader("Set-Cookie", clearStateCookie);
    const { client, clientId } = getGoogleLoginClient();
    const { tokens } = await client.getToken(code);
    if (!tokens.id_token) {
      fail(context.popup);
      return;
    }
    const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: clientId });
    const profile = ticket.getPayload();
    if (!profile?.email || profile.email_verified !== true) {
      fail(context.popup);
      return;
    }

    const email = profile.email.trim().toLowerCase();
    let user = await LoginModel.findOne({ email });
    if (!user) {
      if (email === SUPERADMIN_EMAIL) {
        fail(context.popup);
        return;
      }
      const passwordSalt = randomBytes(16).toString("hex");
      const passwordHash = (await derivePasswordHash(randomBytes(48).toString("hex"), passwordSalt)).toString("hex");
      user = await LoginModel.create({
        email,
        name: (profile.name || email).slice(0, 80),
        passwordSalt,
        passwordHash,
      });
    }

    if (user.status === "disabled" || !isValidSuperadminIdentity(email, user.role || "user")) {
      fail(context.popup);
      return;
    }

    await createSession(user._id, res, true);
    res.append("Set-Cookie", clearStateCookie);
    frontendUrl.pathname = "/login";
    const params = new URLSearchParams({ google: "success" });
    if (context.returnTo) params.set("returnTo", context.returnTo);
    if (context.popup) params.set("popup", "1");
    frontendUrl.search = params.toString();
    res.redirect(frontendUrl.toString());
  } catch (error) {
    console.error("[Google Login] OAuth callback failed:", error);
    fail();
  }
};

const APPLE_STATE_COOKIE = "pixelcraft_apple_login_state";

const getAppleLoginConfig = () => {
  const clientId = process.env.APPLE_CLIENT_ID?.trim();
  const teamId = process.env.APPLE_TEAM_ID?.trim();
  const keyId = process.env.APPLE_KEY_ID?.trim();
  const privateKey = process.env.APPLE_PRIVATE_KEY?.replace(/\\n/g, "\n").trim();
  const redirectUri = process.env.APPLE_LOGIN_REDIRECT_URI?.trim();

  if (!clientId || !teamId || !keyId || !privateKey || !redirectUri) {
    throw new Error("Apple login OAuth settings are missing.");
  }

  return { clientId, teamId, keyId, privateKey, redirectUri };
};

const appleStateCookieOptions =
  process.env.NODE_ENV === "production"
    ? "HttpOnly; Secure; SameSite=None; Path=/; Max-Age=600"
    : "HttpOnly; SameSite=Lax; Path=/; Max-Age=600";

const getAppleClientSecret = async (
  config: ReturnType<typeof getAppleLoginConfig>
): Promise<string> => {
  const { SignJWT, importPKCS8 } = await import("jose");

  const privateKey = await importPKCS8(config.privateKey, "ES256");

  return new SignJWT({})
    .setProtectedHeader({ alg: "ES256", kid: config.keyId })
    .setIssuer(config.teamId)
    .setSubject(config.clientId)
    .setAudience("https://appleid.apple.com")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
};

export const startAppleLogin = (req: Request, res: Response): void => {
  try {
    const config = getAppleLoginConfig();

    const state = randomBytes(32).toString("base64url");
    const nonce = randomBytes(32).toString("base64url");

    const context = Buffer.from(
      JSON.stringify({
        state,
        nonce,
        returnTo: safeGoogleReturnTo(req.query.returnTo),
        popup: req.query.popup === "1",
      })
    ).toString("base64url");

    res.setHeader(
      "Set-Cookie",
      `${APPLE_STATE_COOKIE}=${context}; ${appleStateCookieOptions}`
    );

    const authorizationUrl = new URL(
      "https://appleid.apple.com/auth/authorize"
    );

    authorizationUrl.search = new URLSearchParams({
      client_id: config.clientId,
      redirect_uri: config.redirectUri,
      response_type: "code",
      response_mode: "form_post",
      scope: "name email",
      state,
      nonce,
    }).toString();

    res.redirect(authorizationUrl.toString());
  } catch (error) {
    console.error("[Apple Login] Could not start OAuth:", error);
    res.redirect(`${getGoogleLoginFrontendUrl().origin}/login?apple=error`);
  }
};

export const appleLoginCallback = async (
  req: Request,
  res: Response
): Promise<void> => {
  const secureCookie =
    process.env.NODE_ENV === "production" ? "; Secure" : "";

  const clearStateCookie =
    `${APPLE_STATE_COOKIE}=; HttpOnly; SameSite=None; Path=/; Max-Age=0${secureCookie}`;

  const frontendUrl = getGoogleLoginFrontendUrl();

  let popup = false;

  const fail = (): void => {
    res.setHeader("Set-Cookie", clearStateCookie);
    frontendUrl.pathname = "/login";
    frontendUrl.search = new URLSearchParams({
      apple: "error",
      ...(popup ? { popup: "1" } : {}),
    }).toString();

    res.redirect(frontendUrl.toString());
  };

  try {
    const cookie = req.headers.cookie
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${APPLE_STATE_COOKIE}=`))
      ?.slice(APPLE_STATE_COOKIE.length + 1);

    let context:
      | {
          state: string;
          nonce: string;
          returnTo: string;
          popup: boolean;
        }
      | undefined;

    try {
      if (cookie) {
        context = JSON.parse(
          Buffer.from(
            decodeURIComponent(cookie),
            "base64url"
          ).toString("utf8")
        );
      }
    } catch {
      context = undefined;
    }

    popup = context?.popup === true;

    const body = req.body as {
      state?: unknown;
      code?: unknown;
      error?: unknown;
      user?: unknown;
    };

    const returnedState =
      typeof body.state === "string" ? body.state : "";

    const code =
      typeof body.code === "string" ? body.code : "";

    if (
      !context?.state ||
      !context.nonce ||
      !returnedState ||
      !code ||
      context.state.length !== returnedState.length ||
      !timingSafeEqual(
        Buffer.from(context.state),
        Buffer.from(returnedState)
      )
    ) {
      console.error("[Apple Login] State validation failed:", body.error);
      fail();
      return;
    }

    const config = getAppleLoginConfig();
    const clientSecret = await getAppleClientSecret(config);

    // Exchange Apple authorization code for tokens.
    const tokenResponse = await fetch(
      "https://appleid.apple.com/auth/token",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: clientSecret,
          code,
          grant_type: "authorization_code",
          redirect_uri: config.redirectUri,
        }),
      }
    );

    const tokenData = await tokenResponse.json() as {
      id_token?: string;
      error?: string;
    };

    if (!tokenResponse.ok || !tokenData.id_token) {
      console.error("[Apple Login] Token exchange failed:", tokenData.error);
      fail();
      return;
    }

    // Verify Apple's ID token signature and claims.
    const { createRemoteJWKSet, jwtVerify } = await import("jose");

    const appleKeys = createRemoteJWKSet(
      new URL("https://appleid.apple.com/auth/keys")
    );

    const { payload } = await jwtVerify(tokenData.id_token, appleKeys, {
      issuer: "https://appleid.apple.com",
      audience: config.clientId,
    });

    if (
      typeof payload.sub !== "string" ||
      payload.sub.length === 0 ||
      payload.nonce !== context.nonce
    ) {
      console.error("[Apple Login] Invalid Apple identity or nonce.");
      fail();
      return;
    }

    const appleId = payload.sub;

    const appleEmail =
      typeof payload.email === "string"
        ? payload.email.trim().toLowerCase()
        : "";

    const emailVerified =
      payload.email_verified === true ||
      payload.email_verified === "true";

    // Find an existing Apple-linked account first.
    let user = await LoginModel.findOne({ appleId });

    if (!user) {
      if (!isValidEmail(appleEmail) || !emailVerified) {
        console.error("[Apple Login] Verified email is missing.");
        fail();
        return;
      }

      if (appleEmail === SUPERADMIN_EMAIL) {
        console.error("[Apple Login] Superadmin cannot be created through Apple.");
        fail();
        return;
      }

      // Link Apple to an existing account with the same verified email,
      // or create a new account.
      user = await LoginModel.findOne({ email: appleEmail });

      if (user) {
        if (user.appleId && user.appleId !== appleId) {
          console.error("[Apple Login] Email linked to another Apple account.");
          fail();
          return;
        }

        user.appleId = appleId;
        await user.save();
      } else {
        const passwordSalt = randomBytes(16).toString("hex");

        const passwordHash = (
          await derivePasswordHash(
            randomBytes(48).toString("hex"),
            passwordSalt
          )
        ).toString("hex");

        let appleName = "";

        if (typeof body.user === "string") {
          try {
            const appleUser = JSON.parse(body.user) as {
              name?: {
                firstName?: string;
                lastName?: string;
              };
            };

            appleName = [
              appleUser.name?.firstName,
              appleUser.name?.lastName,
            ]
              .filter((part): part is string =>
                typeof part === "string" && part.trim().length > 0
              )
              .join(" ")
              .trim();
          } catch {
            appleName = "";
          }
        }

        user = await LoginModel.create({
          appleId,
          email: appleEmail,
          name: (appleName || appleEmail).slice(0, 80),
          passwordSalt,
          passwordHash,
        });
      }
    }

    if (
      user.status === "disabled" ||
      !isValidSuperadminIdentity(user.email, user.role || "user")
    ) {
      fail();
      return;
    }

    // Create the same session used by email, Google and Facebook login.
    await createSession(user._id, res, true);

    res.append("Set-Cookie", clearStateCookie);

    applyFrontendReturnTo(frontendUrl, context.returnTo);

    frontendUrl.searchParams.set("apple", "success");
    if (context.returnTo) frontendUrl.searchParams.set("returnTo", context.returnTo);
    if (context.popup) frontendUrl.searchParams.set("popup", "1");

    res.redirect(frontendUrl.toString());
  } catch (error) {
    console.error("[Apple Login] OAuth callback failed:", error);
    fail();
  }
};

const FACEBOOK_STATE_COOKIE = "pixelcraft_facebook_login_state";
const getFacebookLoginConfig = () => {
  const appId = process.env.FACEBOOK_APP_ID?.trim();
  const appSecret = process.env.FACEBOOK_APP_SECRET?.trim();
  const redirectUri = process.env.FACEBOOK_LOGIN_REDIRECT_URI?.trim();
  if (!appId || !appSecret || !redirectUri) throw new Error("Facebook login OAuth settings are missing.");
  return { appId, appSecret, redirectUri, graphVersion: process.env.FACEBOOK_GRAPH_API_VERSION?.trim() || "v27.0" };
};

const facebookStateCookieOptions = process.env.NODE_ENV === "production"
  ? "HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=600"
  : "HttpOnly; SameSite=Lax; Path=/; Max-Age=600";

export const startFacebookLogin = (req: Request, res: Response): void => {
  console.log("[FACEBOOK LOGIN] Handler reached");
  try {
    const config = getFacebookLoginConfig();
    console.log("[FACEBOOK LOGIN] Config loaded successfully");
console.log("[FACEBOOK LOGIN] Redirect URI:", config.redirectUri);
console.log("[FACEBOOK LOGIN] Graph version:", config.graphVersion);
    const state = randomBytes(32).toString("base64url");
    const context = Buffer.from(JSON.stringify({
      state,
      returnTo: safeGoogleReturnTo(req.query.returnTo),
      popup: req.query.popup === "1",
    })).toString("base64url");
    res.setHeader("Set-Cookie", `${FACEBOOK_STATE_COOKIE}=${context}; ${facebookStateCookieOptions}`);

  const authorization = new URL(`https://www.facebook.com/${config.graphVersion}/dialog/oauth`);

authorization.search = new URLSearchParams({
  client_id: config.appId,
  redirect_uri: config.redirectUri,
  state,
  scope: "email,public_profile",
  response_type: "code",
  auth_type: "reauthenticate",
}).toString();
    console.log("[FACEBOOK LOGIN] Authorization URL created");
console.log("[FACEBOOK LOGIN] Redirecting to Facebook...");
    res.redirect(authorization.toString());
  }  catch (error) {
  console.error("[FACEBOOK LOGIN] ACTUAL ERROR:", error);
  console.error("[FACEBOOK LOGIN] ERROR MESSAGE:", error instanceof Error ? error.message : error);
  console.error("[FACEBOOK LOGIN] ERROR STACK:", error instanceof Error ? error.stack : "No stack");

  res.redirect(`${getGoogleLoginFrontendUrl().origin}/login?facebook=error`);
}
};


export const facebookLoginCallback = async (
  req: Request,
  res: Response
): Promise<void> => {
  const clearStateCookie = `${FACEBOOK_STATE_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0${
    process.env.NODE_ENV === "production" ? "; Secure" : ""
  }`;

  const frontendUrl = getGoogleLoginFrontendUrl();

  const fail = (reason: string, popup = false): void => {
    console.error("[FACEBOOK CALLBACK] Failed:", reason);

    res.setHeader("Set-Cookie", clearStateCookie);
    frontendUrl.pathname = "/login";
    frontendUrl.search = new URLSearchParams({
      facebook: "error",
      ...(popup ? { popup: "1" } : {}),
    }).toString();

    res.redirect(frontendUrl.toString());
  };

  try {
    // 1. Read Facebook state cookie
    const cookie = req.headers.cookie
      ?.split(";")
      .map((part) => part.trim())
      .find((part) => part.startsWith(`${FACEBOOK_STATE_COOKIE}=`))
      ?.slice(FACEBOOK_STATE_COOKIE.length + 1);

    let context:
      | { state: string; returnTo: string; popup: boolean }
      | undefined;

    try {
      if (cookie) {
        context = JSON.parse(
          Buffer.from(
            decodeURIComponent(cookie),
            "base64url"
          ).toString("utf8")
        );
      }
    } catch {
      context = undefined;
    }

    // 2. Validate state and authorization code
    const returnedState =
      typeof req.query.state === "string" ? req.query.state : "";

    const code =
      typeof req.query.code === "string" ? req.query.code : "";

    if (
      !context?.state ||
      !returnedState ||
      !code ||
      context.state.length !== returnedState.length ||
      !timingSafeEqual(
        Buffer.from(context.state),
        Buffer.from(returnedState)
      )
    ) {
      fail("State validation failed or authorization code missing.", context?.popup === true);
      return;
    }

    console.log("[FACEBOOK CALLBACK] State validation passed");

    const config = getFacebookLoginConfig();

    // 3. Exchange authorization code for access token
    const tokenUrl = new URL(
      `https://graph.facebook.com/${config.graphVersion}/oauth/access_token`
    );

    tokenUrl.search = new URLSearchParams({
      client_id: config.appId,
      client_secret: config.appSecret,
      redirect_uri: config.redirectUri,
      code,
    }).toString();

    const tokenResponse = await fetch(tokenUrl);

    const tokenData = await tokenResponse.json() as {
      access_token?: string;
      error?: { message?: string; type?: string; code?: number };
    };

    console.log("[FACEBOOK CALLBACK] Token response:", {
      status: tokenResponse.status,
      success: tokenResponse.ok,
      hasAccessToken: Boolean(tokenData.access_token),
      error: tokenData.error?.message,
    });

    if (!tokenResponse.ok || !tokenData.access_token) {
      fail("Facebook access token exchange failed.", context.popup);
      return;
    }

    // 4. Fetch Facebook profile
    const profileUrl = new URL(
      `https://graph.facebook.com/${config.graphVersion}/me`
    );

    profileUrl.search = new URLSearchParams({
      fields: "id,name,email",
      access_token: tokenData.access_token,
    }).toString();

    const profileResponse = await fetch(profileUrl);

    const profile = await profileResponse.json() as {
      id?: string;
      name?: string;
      email?: string;
      error?: { message?: string };
    };

    console.log("[FACEBOOK CALLBACK] Profile response:", {
      status: profileResponse.status,
      success: profileResponse.ok,
      hasId: Boolean(profile.id),
      hasName: Boolean(profile.name),
      hasEmail: Boolean(profile.email),
      error: profile.error?.message,
    });

    if (
      !profileResponse.ok ||
      !profile.id ||
      !profile.email ||
      !isValidEmail(profile.email)
    ) {
      fail("Facebook profile is missing a valid email or ID.", context.popup);
      return;
    }

    // 5. Find or create account
    const email = profile.email.trim().toLowerCase();

    let user = await LoginModel.findOne({
      facebookId: profile.id,
    });

    if (!user) {
      user = await LoginModel.findOne({ email });

      if (user && user.facebookId && user.facebookId !== profile.id) {
        fail("This email is linked to another Facebook account.", context.popup);
        return;
      }

      if (!user) {
        if (email === SUPERADMIN_EMAIL) {
          fail("Superadmin account cannot be created using Facebook login.", context.popup);
          return;
        }

        const passwordSalt = randomBytes(16).toString("hex");

        const passwordHash = (
          await derivePasswordHash(
            randomBytes(48).toString("hex"),
            passwordSalt
          )
        ).toString("hex");

        user = await LoginModel.create({
          facebookId: profile.id,
          email,
          name: (profile.name || email).slice(0, 80),
          passwordSalt,
          passwordHash,
        });

        console.log("[FACEBOOK CALLBACK] New account created");
      } else {
        user.facebookId = profile.id;
        await user.save();

        console.log("[FACEBOOK CALLBACK] Facebook account linked");
      }
    }

    // 6. Check account status and role
    if (
      user.status === "disabled" ||
      !isValidSuperadminIdentity(email, user.role || "user")
    ) {
      fail("Account is disabled or account role is invalid.", context.popup);
      return;
    }

    // 7. Create login session
    await createSession(user._id, res, true);

    res.append("Set-Cookie", clearStateCookie);

    console.log("[FACEBOOK CALLBACK] Session created successfully");

    // 8. Redirect back to frontend
    applyFrontendReturnTo(frontendUrl, context.returnTo);

    const params = new URLSearchParams({
      facebook: "success",
    });

    if (context.returnTo) {
      frontendUrl.searchParams.set("facebook", "success");
      frontendUrl.searchParams.set("returnTo", context.returnTo);
    } else {
      frontendUrl.search = params.toString();
    }

    if (context.popup) {
      frontendUrl.searchParams.set("popup", "1");
    }

    res.redirect(frontendUrl.toString());

  } catch (error) {
    console.error("[FACEBOOK CALLBACK] OAuth callback failed:", error);
    fail("Unexpected server error.");
  }
};


const userResponse = (user: { _id: unknown; email: string; name?: string | null; role?: string }) => ({
  id: String(user._id),
  email: user.email,
  name: user.name || user.email,
  role: user.role || "user",
});

export const register = async (req: Request, res: Response): Promise<void> => {
  const { name, email, password, remember } = req.body as {
    name?: unknown;
    email?: unknown;
    password?: unknown;
    remember?: unknown;
  };

  if (!isValidName(name) || !validCredentials(email, password)) {
    res.status(400).json({
      success: false,
      message: "Enter your name, a valid email, and a password between 8 and 128 characters.",
    });
    return;
  }

  try {
    const validEmail = email as string;
    const validPassword = password as string;
    const normalizedEmail = validEmail.trim().toLowerCase();
    if (normalizedEmail === SUPERADMIN_EMAIL) {
      res.status(409).json({ success: false, message: "This email is reserved for the seeded Superadmin account." });
      return;
    }

    const existingUser = await LoginModel.findOne({ email: normalizedEmail }).lean();
    if (existingUser) {
      res.status(409).json({ success: false, message: "An account with this email already exists." });
      return;
    }

    const passwordSalt = randomBytes(16).toString("hex");
    const passwordHash = (await derivePasswordHash(validPassword, passwordSalt)).toString("hex");
    const user = await LoginModel.create({ name: name.trim(), email: normalizedEmail, passwordSalt, passwordHash });
    await createSession(user._id, res, remember === true);

    res.status(201).json({ success: true, user: userResponse(user) });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
      res.status(409).json({ success: false, message: "An account with this email already exists." });
      return;
    }
    console.error("[Auth] Registration failed:", error);
    res.status(500).json({ success: false, message: "Could not create the account right now." });
  }
};

export const login = async (req: Request, res: Response): Promise<void> => {
  const { email, password, remember } = req.body as {
    email?: unknown;
    password?: unknown;
    remember?: unknown;
  };

  if (!validCredentials(email, password)) {
    res.status(400).json({ success: false, message: "Enter a valid email and password." });
    return;
  }

  const clientKey = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  for (const [key, value] of loginFailures) {
    if (value.resetAt <= now) loginFailures.delete(key);
  }
  const attempts = loginFailures.get(clientKey);
  const isLocalDevelopment = process.env.NODE_ENV !== "production"
    && ["localhost", "127.0.0.1", "::1"].includes(req.hostname);
  if (!isLocalDevelopment && attempts && attempts.resetAt > now && attempts.count >= MAX_LOGIN_FAILURES) {
    res.setHeader("Retry-After", String(Math.ceil((attempts.resetAt - now) / 1000)));
    res.status(429).json({ success: false, message: "Too many attempts. Please try again later." });
    return;
  }

 
try {
  const validEmail = email as string;
  const validPassword = password as string;
  const normalizedEmail = validEmail.trim().toLowerCase();

  const user = await LoginModel.findOne({
    email: normalizedEmail,
  });

  const suppliedHash = await derivePasswordHash(
    validPassword,
    user?.passwordSalt || DUMMY_SALT
  );

  const storedHash = user
    ? Buffer.from(user.passwordHash, "hex")
    : DUMMY_HASH;

  const passwordMatches =
    suppliedHash.length === storedHash.length &&
    timingSafeEqual(suppliedHash, storedHash);

  if (!user || !passwordMatches) {
    const current = loginFailures.get(clientKey);

    if (!current || current.resetAt <= Date.now()) {
      loginFailures.set(clientKey, {
        count: 1,
        resetAt: Date.now() + LOGIN_WINDOW_MS,
      });
    } else {
      current.count += 1;
    }

    res.status(401).json({
      success: false,
      message: "Email or password is incorrect.",
    });
    return;
  }

  if (!isValidSuperadminIdentity(normalizedEmail, user.role || "user")) {
    res.status(403).json({ success: false, message: "This email and account role are not permitted for Superadmin access." });
    return;
  }

  if (user.status === "disabled") {
    res.status(403).json({
      success: false,
      message: "This account is disabled. Contact an administrator.",
    });
    return;
  }

  loginFailures.delete(clientKey);

  await createSession(user._id, res, remember === true);

  res.status(200).json({
    success: true,
    user: userResponse(user),
  });

}    catch (error) {
    console.error("[Auth] Login failed:", error);

    res.status(500).json({
      success: false,
      message: "Could not sign in right now.",
    });
  }
}

export const currentUser = async (req: Request, res: Response): Promise<void> => {
  const token = readSessionToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: "Please sign in." });
    return;
  }

  try {
    const user = await LoginModel.findOne({
      sessions: {
        $elemMatch: {
          tokenHash: hashSessionToken(token),
          expiresAt: { $gt: new Date() },
        },
      },
    }).select("name email role status");

    if (!user) {
      res.status(401).json({ success: false, message: "Your session has expired. Please sign in again." });
      return;
    }

    if (user.status === "disabled") {
      res.status(401).json({ success: false, message: "This account is disabled. Contact an administrator." });
      return;
    }
    if (!isValidSuperadminIdentity(user.email, user.role || "user")) {
      res.status(401).json({ success: false, message: "This account is not permitted to use the current session." });
      return;
    }

    res.status(200).json({ success: true, user: userResponse(user) });
  } catch (error) {
    console.error("[Auth] Session lookup failed:", error);
    res.status(500).json({ success: false, message: "Could not check your session right now." });
  }
};

// Public, non-erroring session probe for UI features that need guest/member state.
export const sessionStatus = async (
  req: Request,
  res: Response
): Promise<void> => {
  const token = readSessionToken(req);

  if (!token) {
    res.status(200).json({
      success: true,
      authenticated: false,
    });
    return;
  }

  try {
    const user = await LoginModel.findOne({
      sessions: {
        $elemMatch: {
          tokenHash: hashSessionToken(token),
          expiresAt: { $gt: new Date() },
        },
      },
    }).select("email role status");

    res.status(200).json({
      success: true,
      authenticated: Boolean(
        user &&
        user.status !== "disabled" &&
        isValidSuperadminIdentity(user.email, user.role || "user")
      ),
    });
  } catch (error) {
    console.error("[Auth] Session status lookup failed:", error);

    res.status(500).json({
      success: false,
      authenticated: false,
      message: "Could not check session status.",
    });
  }
};
export const adminUsers = async (req: Request, res: Response): Promise<void> => {
  const token = readSessionToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: "Please sign in." });
    return;
  }

  try {
    const currentUser = await LoginModel.findOne({
      sessions: {
        $elemMatch: {
          tokenHash: hashSessionToken(token),
          expiresAt: { $gt: new Date() },
        },
      },
    }).select("email role status");

    if (!currentUser) {
      res.status(401).json({ success: false, message: "Your session has expired. Please sign in again." });
      return;
    }
    if (currentUser.status === "disabled") {
      res.status(401).json({ success: false, message: "This account is disabled." });
      return;
    }

    if (currentUser.role !== "admin" && !isFixedSuperadminAccount(currentUser.email, currentUser.role)) {
      res.status(403).json({ success: false, message: "Administrator access is required." });
      return;
    }

    const [users, total, admins, userRoleCount, adminRoleCount, superadminRoleCount] = await Promise.all([
      LoginModel.find({}).select("name email role status createdAt").sort({ createdAt: -1 }).lean(),
      LoginModel.countDocuments(),
      LoginModel.countDocuments({ role: { $in: ["admin", "superadmin"] } }),
      LoginModel.countDocuments({ role: "user" }),
      LoginModel.countDocuments({ role: "admin" }),
      LoginModel.countDocuments({ role: "superadmin" }),
    ]);

    res.status(200).json({
      success: true,
      total,
      admins,
      roleCounts: { user: userRoleCount, admin: adminRoleCount, superadmin: superadminRoleCount },
      users: users.map((user) => ({
        id: String(user._id),
        name: user.name || user.email,
        email: user.email,
        role: user.role || "user",
        status: user.status || "active",
        createdAt: user.createdAt,
      })),
    });
  } catch (error) {
    console.error("[Auth] Admin user list failed:", error);
    res.status(500).json({ success: false, message: "Could not load accounts right now." });
  }
};

export const createAdminAccount = async (req: Request, res: Response): Promise<void> => {
  const token = readSessionToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: "Please sign in." });
    return;
  }

  try {
    const currentUser = await LoginModel.findOne({
      sessions: {
        $elemMatch: {
          tokenHash: hashSessionToken(token),
          expiresAt: { $gt: new Date() },
        },
      },
    }).select("email role status");

    if (!currentUser) {
      res.status(401).json({ success: false, message: "Your session has expired. Please sign in again." });
      return;
    }
    if (currentUser.status === "disabled") {
      res.status(401).json({ success: false, message: "This account is disabled." });
      return;
    }

    if (currentUser.role !== "admin" && !isFixedSuperadminAccount(currentUser.email, currentUser.role)) {
      res.status(403).json({ success: false, message: "Administrator access is required." });
      return;
    }

    const { name, email, password, role, status } = req.body as {
      name?: unknown;
      email?: unknown;
      password?: unknown;
      role?: unknown;
      status?: unknown;
    };
    if (!isValidEmail(email) || typeof password !== "string" || password.length < 8 || password.length > 128) {
      res.status(400).json({ success: false, message: "Enter a valid email and a password between 8 and 128 characters." });
      return;
    }

    const accountRole = role ?? "user";
    const accountStatus = status ?? "active";
    const assignableRoles = await getAssignableRoles();
    if (typeof accountRole !== "string" || !assignableRoles.includes(accountRole)) {
      res.status(400).json({ success: false, message: "Choose a role that exists in role settings." });
      return;
    }
    if (typeof accountStatus !== "string" || !ALLOWED_STATUSES.includes(accountStatus as (typeof ALLOWED_STATUSES)[number])) {
      res.status(400).json({ success: false, message: "Choose active or disabled status." });
      return;
    }
    if (currentUser.role === "admin" && accountRole !== "user") {
      res.status(403).json({ success: false, message: "Only a superadmin can assign administrator roles." });
      return;
    }

    const normalizedEmail = email.trim().toLowerCase();
    if (normalizedEmail === SUPERADMIN_EMAIL || accountRole === "superadmin") {
      res.status(400).json({ success: false, message: "The Superadmin account can only be created by the seed process." });
      return;
    }
    if (name !== undefined && !isValidName(name)) {
      res.status(400).json({ success: false, message: "Enter a name between 1 and 80 characters." });
      return;
    }
    if (await LoginModel.exists({ email: normalizedEmail })) {
      res.status(409).json({ success: false, message: "An account with this email already exists." });
      return;
    }

    const passwordSalt = randomBytes(16).toString("hex");
    const passwordHash = (await derivePasswordHash(password, passwordSalt)).toString("hex");
    const accountName = isValidName(name) ? name.trim() : (normalizedEmail.split("@")[0] || normalizedEmail);
    const user = await LoginModel.create({
      email: normalizedEmail,
      name: accountName,
      passwordSalt,
      passwordHash,
      role: accountRole,
      status: accountStatus as "active" | "disabled",
    });

    res.status(201).json({
      success: true,
      user: {
        id: String(user._id),
        name: user.name || user.email,
        email: user.email,
        role: user.role,
        status: user.status,
        createdAt: user.createdAt,
      },
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
      res.status(409).json({ success: false, message: "An account with this email already exists." });
      return;
    }
    console.error("[Auth] Admin account creation failed:", error);
    res.status(500).json({ success: false, message: "Could not create the account right now." });
  }
};

export const updateAdminAccount = async (req: Request, res: Response): Promise<void> => {
  const token = readSessionToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: "Please sign in." });
    return;
  }

  try {
    const currentUser = await LoginModel.findOne({
      sessions: {
        $elemMatch: {
          tokenHash: hashSessionToken(token),
          expiresAt: { $gt: new Date() },
        },
      },
    }).select("email role status");

    if (!currentUser) {
      res.status(401).json({ success: false, message: "Your session has expired. Please sign in again." });
      return;
    }
    if (currentUser.status === "disabled") {
      res.status(401).json({ success: false, message: "This account is disabled." });
      return;
    }

    if (currentUser.role !== "admin" && !isFixedSuperadminAccount(currentUser.email, currentUser.role)) {
      res.status(403).json({ success: false, message: "Administrator access is required." });
      return;
    }

    const userId = req.params.id;
    if (typeof userId !== "string" || !Types.ObjectId.isValid(userId)) {
      res.status(400).json({ success: false, message: "Invalid account ID." });
      return;
    }

    const { name, email, role, status } = req.body as { name?: unknown; email?: unknown; role?: unknown; status?: unknown };
    if (name === undefined && email === undefined && role === undefined && status === undefined) {
      res.status(400).json({ success: false, message: "Provide a name, email, role, or status to update." });
      return;
    }
    if (name !== undefined && !isValidName(name)) {
      res.status(400).json({ success: false, message: "Enter a name between 1 and 80 characters." });
      return;
    }
    if (email !== undefined && !isValidEmail(email)) {
      res.status(400).json({ success: false, message: "Enter a valid email address." });
      return;
    }
    if (role !== undefined) {
      const assignableRoles = await getAssignableRoles();
      if (typeof role !== "string" || !assignableRoles.includes(role)) {
        res.status(400).json({ success: false, message: "Choose a role that exists in role settings." });
        return;
      }
    }
    if (status !== undefined && (typeof status !== "string" || !ALLOWED_STATUSES.includes(status as (typeof ALLOWED_STATUSES)[number]))) {
      res.status(400).json({ success: false, message: "Choose active or disabled status." });
      return;
    }

    const account = await LoginModel.findById(userId);
    if (!account) {
      res.status(404).json({ success: false, message: "Account not found." });
      return;
    }

    const updatedEmail = email === undefined
      ? account.email.trim().toLowerCase()
      : (email as string).trim().toLowerCase();
    const updatedRole = role === undefined ? account.role : role as string;
    if (!isValidSuperadminIdentity(updatedEmail, updatedRole)) {
      res.status(400).json({ success: false, message: "Only the seeded Superadmin email can have the Superadmin role." });
      return;
    }

    if (currentUser.role === "admin" && account.role !== "user") {
      res.status(403).json({ success: false, message: "Admins can only edit standard user accounts." });
      return;
    }
    if (currentUser.role === "admin" && role !== undefined && role !== account.role) {
      res.status(403).json({ success: false, message: "Only a superadmin can change account roles." });
      return;
    }

    if (String(account._id) === String(currentUser._id) && ((currentUser.role === "superadmin" && role !== undefined && role !== "superadmin") || (status !== undefined && status !== "active"))) {
      res.status(400).json({ success: false, message: "You cannot remove your own superadmin access or disable your account." });
      return;
    }

    if (name !== undefined) account.name = (name as string).trim();
    if (email !== undefined) account.email = (email as string).trim().toLowerCase();
    if (role !== undefined) account.role = role as string;
    if (status !== undefined) account.status = status as "active" | "disabled";
    await account.save();

    res.status(200).json({
      success: true,
      user: {
        id: String(account._id),
        name: account.name || account.email,
        email: account.email,
        role: account.role || "user",
        status: account.status || "active",
        createdAt: account.createdAt,
      },
    });
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === 11000) {
      res.status(409).json({ success: false, message: "An account with this email already exists." });
      return;
    }
    console.error("[Auth] Admin account update failed:", error);
    res.status(500).json({ success: false, message: "Could not update the account right now." });
  }
};

export const deleteAdminAccount = async (req: Request, res: Response): Promise<void> => {
  const token = readSessionToken(req);
  if (!token) {
    res.status(401).json({ success: false, message: "Please sign in." });
    return;
  }

  try {
    const currentUser = await LoginModel.findOne({
      sessions: {
        $elemMatch: {
          tokenHash: hashSessionToken(token),
          expiresAt: { $gt: new Date() },
        },
      },
    }).select("email role status");

    if (!currentUser) {
      res.status(401).json({ success: false, message: "Your session has expired. Please sign in again." });
      return;
    }
    if (currentUser.status === "disabled") {
      res.status(401).json({ success: false, message: "This account is disabled." });
      return;
    }
    if (currentUser.role !== "admin" && !isFixedSuperadminAccount(currentUser.email, currentUser.role)) {

      res.status(403).json({ success: false, message: "Administrator access is required." });
      return;
    }

    const userId = req.params.id;
    if (typeof userId !== "string" || !Types.ObjectId.isValid(userId)) {
      res.status(400).json({ success: false, message: "Invalid account ID." });
      return;
    }
    if (String(currentUser._id) === userId) {
      res.status(400).json({ success: false, message: "You cannot delete your own account." });
      return;
    }

    const account = await LoginModel.findById(userId);
    if (!account) {
      res.status(404).json({ success: false, message: "Account not found." });
      return;
    }
    if (currentUser.role === "admin" && account.role !== "user") {
      res.status(403).json({ success: false, message: "Admins can only delete standard user accounts." });
      return;
    }

    await account.deleteOne();
    res.status(200).json({ success: true, message: "Account deleted." });
  } catch (error) {
    console.error("[Auth] Admin account deletion failed:", error);
    res.status(500).json({ success: false, message: "Could not delete the account right now." });
  }
};

export const logout = async (req: Request, res: Response): Promise<void> => {
  const token = readSessionToken(req);
  clearSessionCookie(res);

  if (token) {
    try {
      await LoginModel.updateOne(
        { "sessions.tokenHash": hashSessionToken(token) },
        { $pull: { sessions: { tokenHash: hashSessionToken(token) } } }
      );
    } catch (error) {
      console.error("[Auth] Logout failed:", error);
      res.status(500).json({ success: false, message: "Could not sign out right now." });
      return;
    }
  }

  res.status(200).json({ success: true, message: "Signed out." });
};
