const express = require("express"),
  authRouter = express.Router(),
  bcrypt = require("bcrypt"),
  crypto = require("crypto"),
  svgCaptcha = require("svg-captcha");

const db = require("../db/db");

// md_users.user_type codes used by the loan module -> role key understood by the frontend.
// Users with any other user_type (other modules sharing md_users) are not allowed in.
const LOAN_ROLES = {
  5: "APPRAISER",
  4: "BRANCH_MANAGER",
  3: "CREDIT_MANAGER",
  2: "CEO",
};

// ---------------------------------------------------------------------------------------------
// CAPTCHA (server-side, single use, short lived; kept in memory of this process)
// ---------------------------------------------------------------------------------------------
const CAPTCHA_TTL_MS = 5 * 60 * 1000;
const captchaStore = new Map(); // captcha_id -> { text, expires }

const purgeExpiredCaptchas = () => {
  const now = Date.now();
  for (const [id, entry] of captchaStore) {
    if (entry.expires <= now) captchaStore.delete(id);
  }
};
setInterval(purgeExpiredCaptchas, 60 * 1000).unref();

authRouter.get("/captcha", (req, res) => {
  const captcha = svgCaptcha.create({
    size: 5,
    ignoreChars: "0oO1iIlL",
    noise: 2,
    // No `background`: svg-captcha forces random (often pale) colours when one is set.
    // Without it, glyphs are near-black and noise lines grey -> high contrast on the light UI panel.
    color: false,
    width: 180,
    height: 60,
    fontSize: 58,
  });
  const captcha_id = crypto.randomUUID();
  captchaStore.set(captcha_id, {
    text: captcha.text.toLowerCase(),
    expires: Date.now() + CAPTCHA_TTL_MS,
  });
  res.send({ suc: 1, captcha_id, svg: captcha.data });
});

// Returns true only once per captcha_id (the entry is consumed whatever the outcome).
const verifyCaptcha = (captcha_id, value) => {
  const entry = captchaStore.get(captcha_id);
  captchaStore.delete(captcha_id);
  if (!entry || entry.expires <= Date.now()) return false;
  return entry.text === String(value || "").trim().toLowerCase();
};

// ---------------------------------------------------------------------------------------------
// LOGIN (single endpoint for every loan-module role)
// body: { user_id, password, captcha_id, captcha }
// resp: { suc: 1, msg, user_type, role, user_dtls } | { suc: 0, msg, captcha_failed? }
// ---------------------------------------------------------------------------------------------
authRouter.post("/login", async (req, res) => {
  const { user_id, password, captcha_id, captcha } = req.body || {};

  if (!user_id || !password || !captcha_id || !captcha) {
    return res.send({ suc: 0, msg: "User ID, password and captcha are required" });
  }

  if (!verifyCaptcha(captcha_id, captcha)) {
    return res.send({ suc: 0, captcha_failed: true, msg: "Invalid or expired captcha" });
  }

  db.query(
    "SELECT * FROM md_users WHERE email = ? LIMIT 1",
    [String(user_id).trim()],
    async (err, rows) => {
      if (err) {
        console.log(err);
        return res.send({ suc: 0, msg: "Something went wrong on the server" });
      }

      const user = rows && rows[0];
      const invalid = { suc: 0, msg: "Invalid user ID or password" };
      if (!user || !user.password) return res.send(invalid);

      let matched = false;
      try {
        matched = await bcrypt.compare(String(password), user.password);
      } catch (e) {
        console.log(e);
      }
      if (!matched) return res.send(invalid);

      const role = LOAN_ROLES[user.user_type];
      if (!role) {
        return res.send({ suc: 0, msg: "You do not have access to the loan module" });
      }

      // Never send credential fields to the browser
      const { password: _p, conifrm_pwd: _c, otp: _o, ...user_dtls } = user;

      res.send({
        suc: 1,
        msg: "Login successful",
        user_type: String(user.user_type),
        role,
        user_dtls,
      });
    }
  );
});

module.exports = { authRouter };
