// Public (no login) endpoints for the online loan application form.
//   GET  /apply/branches             branches from Oracle (M_BRANCH + MD_BRANCH_TRACK)
//   GET  /apply/loan_types           loan products from Oracle (mm_acc_type, dep_loan_flag = 'L')
//   GET  /apply/loan_docs?loan_id=   document checklist from MySQL md_loan_document
//   POST /apply/member_lookup        { phone } -> existing member(s), only non-sensitive fields
//   POST /apply/submit               multipart: fields + one file per document (field name doc_<sl_no>)

const express = require("express"),
  applyRouter = express.Router(),
  path = require("path"),
  fs = require("fs"),
  crypto = require("crypto"),
  dateFormat = require("dateformat");

const db = require("../db/db");
const { O_Query, O_Transaction, oracledb } = require("../model/orclModel");

const ORCL = 1; // db/conString.js key
const UPLOAD_DIR = path.join(__dirname, "..", "assets", "uploads");
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const ALLOWED_EXT = [".pdf", ".jpg", ".jpeg", ".png"];
const ONLINE_FORWARDED_BY = "8"; // same "online applicant" id the old /sql/insert_loan_dtls used

const mysql = db.promise();

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

// Small in-memory rate limiter (per IP) so the public member lookup can't be used to scan phone numbers
const hits = new Map();
const rateLimit = (max, windowMs) => (req, res, next) => {
  const key = `${req.path}|${req.ip}`;
  const now = Date.now();
  const list = (hits.get(key) || []).filter((t) => now - t < windowMs);
  if (list.length >= max) {
    return res.status(429).send({ suc: 0, msg: "Too many attempts. Please try again after some time." });
  }
  list.push(now);
  hits.set(key, list);
  next();
};
setInterval(() => {
  const now = Date.now();
  for (const [k, list] of hits) if (!list.some((t) => now - t < 60 * 60 * 1000)) hits.delete(k);
}, 10 * 60 * 1000).unref();

const isPhone = (v) => /^[6-9]\d{9}$/.test(String(v || ""));
const maskPhone = (v) => {
  const s = String(v || "");
  return s.length > 4 ? `${"X".repeat(s.length - 4)}${s.slice(-4)}` : s;
};
const genderLabel = (sex) => ({ M: "Male", F: "Female" }[String(sex || "").toUpperCase()] || "Other");

const getBranches = async (brn_cd) => {
  const sql = `SELECT br.brn_cd, br.brn_name, br.brn_addr, br.contact_no, bt.lat_long
               FROM M_BRANCH br, MD_BRANCH_TRACK bt
               WHERE br.brn_cd = bt.BRANCH_ID ${brn_cd !== undefined ? "AND br.brn_cd = :brn_cd" : ""}
               ORDER BY br.brn_name`;
  const r = await O_Query(ORCL, sql, brn_cd !== undefined ? { brn_cd: String(brn_cd) } : {});
  if (r.suc > 0) {
    r.msg = r.msg.map((b) => ({
      brn_cd: b.BRN_CD,
      brn_name: b.BRN_NAME,
      brn_addr: b.BRN_ADDR,
      contact_no: b.CONTACT_NO,
      lat_long: b.LAT_LONG,
    }));
  }
  return r;
};

const getLoanTypes = async (loan_id) => {
  const sql = `SELECT acc_type_cd loan_id, acc_type_desc loan_name
               FROM mm_acc_type
               WHERE dep_loan_flag = 'L' AND trans_way='I' ${loan_id !== undefined ? "AND acc_type_cd = :loan_id" : ""}
               ORDER BY acc_type_desc`;
  const r = await O_Query(ORCL, sql, loan_id !== undefined ? { loan_id: String(loan_id) } : {});
  if (r.suc > 0) r.msg = r.msg.map((l) => ({ loan_id: l.LOAN_ID, loan_name: l.LOAN_NAME }));
  return r;
};

const MEMBER_COLS = `CUST_CD, CUST_NAME, GUARDIAN_NAME, SEX, DT_OF_BIRTH, CUST_DT, EMAIL, PHONE, PRESENT_ADDRESS`;

const getLoanDocs = async (loan_id) => {
  const [rows] = await mysql.query(
    `SELECT sl_no doc_id, doc_name, is_mandatory
     FROM md_loan_document
     WHERE loan_id = ? AND active_flag = 'Y'
     ORDER BY display_order, sl_no`,
    [loan_id]
  );
  return rows;
};

// ---------------------------------------------------------------------------------------------
// Master data
// ---------------------------------------------------------------------------------------------
applyRouter.get("/branches", async (req, res) => {
  const r = await getBranches();
  res.send(r.suc > 0 ? r : { suc: 0, msg: "Could not load branches" });
});

applyRouter.get("/loan_types", async (req, res) => {
  const r = await getLoanTypes();
  res.send(r.suc > 0 ? r : { suc: 0, msg: "Could not load loan types" });
});

applyRouter.get("/loan_docs", async (req, res) => {
  const loan_id = parseInt(req.query.loan_id, 10);
  if (!loan_id) return res.send({ suc: 0, msg: "loan_id is required" });
  try {
    res.send({ suc: 1, msg: await getLoanDocs(loan_id) });
  } catch (err) {
    console.log(err);
    res.send({ suc: 0, msg: "Could not load documents" });
  }
});

// ---------------------------------------------------------------------------------------------
// Existing member verification
// ---------------------------------------------------------------------------------------------
applyRouter.post("/member_lookup", rateLimit(10, 10 * 60 * 1000), async (req, res) => {
  const phone = String((req.body || {}).phone || "").trim();
  if (!isPhone(phone)) return res.send({ suc: 0, msg: "Enter a valid 10 digit mobile number" });

  const r = await O_Query(
    ORCL,
    `SELECT ${MEMBER_COLS} FROM MM_CUSTOMER WHERE PHONE = :phone AND ROWNUM <= 10`,
    { phone }
  );
  if (r.suc <= 0) return res.send({ suc: 0, msg: "Could not verify membership right now. Please try again." });
  if (r.msg.length === 0) return res.send({ suc: 0, not_found: true, msg: "No member found with this mobile number" });

  // Only what an applicant needs to recognise themselves; full details are re-read on submit
  res.send({
    suc: 1,
    msg: r.msg.map((m) => ({
      cust_cd: m.CUST_CD,
      name: m.CUST_NAME,
      guardian_name: m.GUARDIAN_NAME,
      gender: genderLabel(m.SEX),
      member_since: m.CUST_DT,
      phone_masked: maskPhone(m.PHONE),
    })),
  });
});

// ---------------------------------------------------------------------------------------------
// New membership request (applicant is not yet a member)
// Saved ONLY to Oracle PURI_CBS_VIEW.TD_LEADS (status defaults to 'L'); the bank approves and
// onboards it later. Nothing goes to td_loan_application. The customer gets LEAD_NO, shown in the
// UI as "reference number".
//   multipart fields: see MEMBERSHIP_FIELDS below; optional files: photo, signature (JPG/PNG <= 2 MB)
// ---------------------------------------------------------------------------------------------
const LEADS_TABLE = "PURI_CBS_VIEW.TD_LEADS";
const IMG_EXT = [".jpg", ".jpeg", ".png"];
const MAX_IMG_BYTES = 2 * 1024 * 1024;
const MEMBERSHIP_DIR = path.join(UPLOAD_DIR, "membership");

const TITLES = ["Mr", "Mrs", "Ms", "Miss", "Dr"];
const SEXES = ["M", "F", "O"];
const MARITAL = ["Single", "Married", "Widowed", "Divorced"];
const OCCUPATIONS = ["Salaried", "Self-employed / Business", "Farmer", "Labourer", "Homemaker", "Student", "Retired", "Others"];
const COMMUNITIES = ["Hindu", "Muslim", "Christian", "Sikh", "Buddhist", "Jain", "Others"];
const CASTES = ["General", "OBC", "SC", "ST"];

// Verhoeff checksum used by Aadhaar numbers
const VD = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const VP = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];
const isAadhaar = (v) => {
  if (!/^[2-9]\d{11}$/.test(v)) return false;
  let c = 0;
  v.split("").reverse().forEach((d, i) => { c = VD[c][VP[i % 8][+d]]; });
  return c === 0;
};
const isEmail = (v) => /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v);
const parseDate = (v) => {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v || ""));
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getMonth() === +m[2] - 1 ? d : null;
};
const randomReference = () => {
  const L = "ABCDEFGHJKLMNPQRSTUVWXYZ"; // no I / O, easy to read out over the phone
  let s = "";
  for (let i = 0; i < 3; i++) s += L[crypto.randomInt(L.length)];
  return s + String(crypto.randomInt(1000)).padStart(3, "0");
};

const validateMembership = (b, files) => {
  const t = (k, max) => {
    const v = String(b[k] ?? "").trim();
    return max ? v.slice(0, max + 1) : v;
  };
  const v = {
    title: t("title"), name: t("name", 100), sex: t("sex"), dob: parseDate(b.dob), marital: t("marital"),
    father_name: t("father_name", 100), guardian_name: t("guardian_name", 100), guardian_relation: t("guardian_relation", 100),
    occupation: t("occupation"), nationality: t("nationality", 100) || "Indian",
    community: t("community"), caste: t("caste"),
    phone: t("phone"), email: t("email", 100), address: t("address", 200), branch_code: t("branch_code"),
    visit_dt: b.visit_dt ? parseDate(b.visit_dt) : null,
    aadhaar: t("aadhaar").replace(/\s/g, ""), pan: t("pan").toUpperCase(), voter: t("voter").toUpperCase(),
    nominee_name: t("nominee_name", 100), nominee_relation: t("nominee_relation", 100),
  };
  const err = (msg) => ({ error: msg });
  if (!TITLES.includes(v.title)) return err("Please choose a title");
  if (!v.name || v.name.length > 100) return err("Full name is required (max 100 characters)");
  if (!SEXES.includes(v.sex)) return err("Please choose gender");
  if (!v.dob) return err("Date of birth is required");
  const age = (Date.now() - v.dob.getTime()) / (365.25 * 24 * 3600 * 1000);
  if (age < 18 || age > 100) return err("Applicant must be at least 18 years old");
  if (!MARITAL.includes(v.marital)) return err("Please choose marital status");
  if (!v.father_name || v.father_name.length > 100) return err("Father's name is required");
  if (v.guardian_name.length > 100 || v.guardian_relation.length > 100) return err("Guardian details are too long");
  if (v.guardian_name && !v.guardian_relation) return err("Please give the relation with the guardian");
  if (!OCCUPATIONS.includes(v.occupation)) return err("Please choose occupation");
  if (v.nationality.length > 100) return err("Nationality is too long");
  if (v.community && !COMMUNITIES.includes(v.community)) return err("Invalid religion");
  if (v.caste && !CASTES.includes(v.caste)) return err("Invalid caste category");
  if (!isPhone(v.phone)) return err("Enter a valid 10 digit mobile number");
  if (v.email && (v.email.length > 100 || !isEmail(v.email))) return err("Enter a valid email address");
  if (!v.address || v.address.length > 200) return err("Address is required (max 200 characters)");
  if (!v.branch_code) return err("Preferred branch is required");
  if (b.visit_dt) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const maxDt = new Date(today); maxDt.setDate(maxDt.getDate() + 60);
    if (!v.visit_dt || v.visit_dt < today || v.visit_dt > maxDt) return err("Branch visit date must be within the next 60 days");
  }
  if (!isAadhaar(v.aadhaar)) return err("Enter a valid 12 digit Aadhaar number");
  if (v.pan && !/^[A-Z]{5}\d{4}[A-Z]$/.test(v.pan)) return err("Enter a valid PAN (e.g. ABCDE1234F)");
  if (v.voter && !/^[A-Z0-9/]{6,20}$/.test(v.voter)) return err("Enter a valid Voter ID number");
  if (v.nominee_name.length > 100 || v.nominee_relation.length > 100) return err("Nominee details are too long");
  if (v.nominee_name && !v.nominee_relation) return err("Please give the relation with the nominee");
  for (const key of Object.keys(files)) {
    if (!["photo", "signature"].includes(key)) return err("Unexpected file in upload");
    const f = files[key];
    if (Array.isArray(f)) return err("Upload only one file each for photo and signature");
    if (!IMG_EXT.includes(path.extname(f.name || "").toLowerCase())) return err(`${key === "photo" ? "Photograph" : "Signature"}: only JPG or PNG images are allowed`);
    if (f.size > MAX_IMG_BYTES) return err(`${key === "photo" ? "Photograph" : "Signature"}: image must be 2 MB or smaller`);
  }
  return { value: v };
};

applyRouter.post("/membership_request", rateLimit(5, 10 * 60 * 1000), async (req, res) => {
  const files = req.files || {};
  const { error, value: v } = validateMembership(req.body || {}, files);
  if (error) return res.send({ suc: 0, msg: error });

  const saved = [];
  try {
    const branchR = await getBranches(v.branch_code);
    if (branchR.suc <= 0) return res.send({ suc: 0, msg: "Could not verify your details right now. Please try again." });
    const branch = branchR.msg[0];
    if (!branch) return res.send({ suc: 0, msg: "Selected branch is not valid" });

    // Already a member? -> should use the "Yes" path
    const memberR = await O_Query(ORCL, `SELECT COUNT(*) N FROM MM_CUSTOMER WHERE PHONE = :phone`, { phone: v.phone });
    if (memberR.suc <= 0) return res.send({ suc: 0, msg: "Could not verify your details right now. Please try again." });
    if (memberR.msg[0].N > 0)
      return res.send({ suc: 0, existing_member: true, msg: "This mobile number is already registered with a PURDCS member. Please choose 'Yes, I am a member'." });

    // A request from this number is still waiting for the bank
    const pendingR = await O_Query(
      ORCL,
      `SELECT MAX(LEAD_CREATED_AT) LAST_DT FROM ${LEADS_TABLE} WHERE LEAD_PHONE = :phone AND NVL(LEAD_STATUS, 'L') = 'L'`,
      { phone: Number(v.phone) }
    );
    if (pendingR.suc <= 0) return res.send({ suc: 0, msg: "Could not verify your details right now. Please try again." });
    if (pendingR.msg[0] && pendingR.msg[0].LAST_DT)
      return res.send({
        suc: 0,
        already_pending: true,
        msg: `A membership request from this mobile number (submitted on ${dateFormat(pendingR.msg[0].LAST_DT, "dd mmm yyyy")}) is already being processed. The branch will contact you.`,
      });

    // Photo / signature: saved on disk first, removed again if the insert fails
    if (Object.keys(files).length && !fs.existsSync(MEMBERSHIP_DIR)) fs.mkdirSync(MEMBERSHIP_DIR, { recursive: true });
    const stored = {};
    for (const key of ["photo", "signature"]) {
      const f = files[key];
      if (!f) continue;
      const name = `${key}_${Date.now()}_${crypto.randomBytes(6).toString("hex")}${path.extname(f.name).toLowerCase()}`;
      await f.mv(path.join(MEMBERSHIP_DIR, name));
      saved.push(path.join(MEMBERSHIP_DIR, name));
      stored[key] = `uploads/membership/${name}`;
    }

    const now = new Date();
    let reference_no = null;
    for (let attempt = 1; attempt <= 5 && !reference_no; attempt++) {
      try {
        reference_no = await O_Transaction(ORCL, async (exec) => {
          let refNo = null;
          for (let i = 0; i < 20 && !refNo; i++) {
            const cand = randomReference();
            const r = await exec(`SELECT COUNT(*) N FROM ${LEADS_TABLE} WHERE LEAD_NO = :n`, { n: cand });
            if (r.rows[0].N === 0) refNo = cand;
          }
          if (!refNo) throw new Error("Could not generate a unique reference number");

          const mx = await exec(`SELECT NVL(MAX(SL_NO), 0) + 1 NEXT_SL FROM ${LEADS_TABLE}`);
          const D = (d) => ({ val: d, type: oracledb.DATE });
          await exec(
            `INSERT INTO ${LEADS_TABLE}
              (SL_NO, LEAD_NO, LEAD_TITLE, LEAD_NAME, LEAD_SEX, LEAD_DOB, LEAD_MARITAL, LEAD_FATHER_NAME,
               LEAD_GUARDIAN_NAME, LEAD_GUARDIAN_RELATION, LEAD_OCCUPATION, LEAD_NATIONALITY, LEAD_COMMUNITY, LEAD_CAST,
               LEAD_PHONE, LEAD_EMAIL, LEAD_ADDRESS, BRN_CD, EXP_VISIT_DT,
               LEAD_AADHAR, LEAD_PAN, LEAD_VOTER, LEAD_NOMINEE_NAME, LEAD_NOMINEE_REL,
               LEAD_IMG, LEAD_SIGNATURE, REMARKS, LEAD_CUSTOMERTYPE, LEAD_TYPE, GEN_BY, LEAD_CREATED_BY, LEAD_CREATED_AT)
             VALUES
              (:sl_no, :ref_no, :title, :name, :sex, :dob, :marital, :father_name,
               :guardian_name, :guardian_relation, :occupation, :nationality, :community, :caste,
               :phone, :email, :address, :brn_cd, :visit_dt,
               :aadhaar, :pan, :voter, :nominee_name, :nominee_relation,
               :img, :signature, :remarks, 'Individual', 'Online', 'ONLINE', 'ONLINE', :created_at)`,
            {
              sl_no: mx.rows[0].NEXT_SL, ref_no: refNo, title: v.title, name: v.name, sex: v.sex, dob: D(v.dob),
              marital: v.marital, father_name: v.father_name, guardian_name: v.guardian_name || null,
              guardian_relation: v.guardian_relation || null, occupation: v.occupation, nationality: v.nationality,
              community: v.community || null, caste: v.caste || null, phone: Number(v.phone), email: v.email || null,
              address: v.address, brn_cd: Number(branch.brn_cd), visit_dt: D(v.visit_dt),
              aadhaar: v.aadhaar, pan: v.pan || null, voter: v.voter || null,
              nominee_name: v.nominee_name || null, nominee_relation: v.nominee_relation || null,
              img: stored.photo || null, signature: stored.signature || null,
              remarks: "Online membership request (loan application)", created_at: D(now),
            }
          );
          return refNo;
        });
      } catch (err) {
        // ORA-00001: another request took the same SL_NO at the same moment -> try again
        if (err && err.errorNum === 1 && attempt < 5) continue;
        throw err;
      }
    }

    res.send({
      suc: 1,
      msg: "Membership request submitted",
      request: {
        reference_no,
        submitted_at: now,
        name: `${v.title} ${v.name}`,
        phone_masked: maskPhone(v.phone),
        branch,
        visit_dt: v.visit_dt,
      },
    });
  } catch (err) {
    console.log(err);
    saved.forEach((p) => fs.unlink(p, () => {}));
    res.send({ suc: 0, msg: "Something went wrong while submitting. Please try again." });
  }
});

// ---------------------------------------------------------------------------------------------
// Submit application
// ---------------------------------------------------------------------------------------------
const nextApplicationNo = async (con) => {
  const [rows] = await con.query(
    `SELECT CONCAT(YEAR(NOW()), LPAD(IFNULL(MAX(CAST(SUBSTRING(application_no, -6) AS UNSIGNED)), 0) + 1, 6, '0')) app_no
     FROM td_loan_application
     WHERE SUBSTRING(application_no, 1, 4) = YEAR(NOW())`
  );
  return rows[0].app_no;
};

applyRouter.post("/submit", rateLimit(10, 10 * 60 * 1000), async (req, res) => {
  const b = req.body || {};
  const applicant_name = String(b.applicant_name || "").trim();
  const phone = String(b.phone || "").trim();
  const cust_cd = String(b.cust_cd || "").trim();
  const branch_code = String(b.branch_code || "").trim();
  const loan_type = String(b.loan_type || "").trim();
  const loan_amt = Number(b.loan_amt);
  const loan_period = Number(b.loan_period);
  const files = req.files || {};

  // ---- field validation
  if (!applicant_name || applicant_name.length > 100) return res.send({ suc: 0, msg: "Applicant name is required" });
  if (!isPhone(phone) || !cust_cd) return res.send({ suc: 0, msg: "Membership is not verified" });
  if (!branch_code) return res.send({ suc: 0, msg: "Preferred branch is required" });
  if (!loan_type) return res.send({ suc: 0, msg: "Loan type is required" });
  if (!Number.isInteger(loan_amt) || loan_amt < 1 || loan_amt > 99999999)
    return res.send({ suc: 0, msg: "Loan amount must be a whole number between 1 and 9,99,99,999" });
  if (!Number.isInteger(loan_period) || loan_period < 1 || loan_period > 600)
    return res.send({ suc: 0, msg: "Tenure must be between 1 and 600 months" });

  try {
    // ---- re-validate everything against the source systems (never trust the browser)
    const [memberR, branchR, loanR] = await Promise.all([
      O_Query(ORCL, `SELECT ${MEMBER_COLS} FROM MM_CUSTOMER WHERE CUST_CD = :cust_cd AND PHONE = :phone`, {
        cust_cd,
        phone,
      }),
      getBranches(branch_code),
      getLoanTypes(loan_type),
    ]);
    if (memberR.suc <= 0 || branchR.suc <= 0 || loanR.suc <= 0)
      return res.send({ suc: 0, msg: "Could not verify your details right now. Please try again." });
    const member = memberR.msg[0];
    const branch = branchR.msg[0];
    const loan = loanR.msg[0];
    if (!member) return res.send({ suc: 0, msg: "Membership could not be verified" });
    if (!branch) return res.send({ suc: 0, msg: "Selected branch is not valid" });
    if (!loan) return res.send({ suc: 0, msg: "Selected loan type is not valid" });

    // ---- documents
    const docs = await getLoanDocs(loan.loan_id);
    const docById = new Map(docs.map((d) => [`doc_${d.doc_id}`, d]));
    for (const key of Object.keys(files)) {
      if (!docById.has(key)) return res.send({ suc: 0, msg: "Unexpected document in upload" });
      const f = files[key];
      if (Array.isArray(f)) return res.send({ suc: 0, msg: "Upload only one file per document" });
      const ext = path.extname(f.name || "").toLowerCase();
      if (!ALLOWED_EXT.includes(ext))
        return res.send({ suc: 0, msg: `${docById.get(key).doc_name}: only PDF, JPG or PNG files are allowed` });
      if (f.size > MAX_FILE_BYTES)
        return res.send({ suc: 0, msg: `${docById.get(key).doc_name}: file must be 5 MB or smaller` });
    }
    const missing = docs.filter((d) => d.is_mandatory === "Y" && !files[`doc_${d.doc_id}`]);
    if (missing.length)
      return res.send({ suc: 0, msg: `Please upload: ${missing.map((d) => d.doc_name).join(", ")}` });

    // ---- the branch appraiser who receives the application
    const [appraisers] = await mysql.query(
      `SELECT id, branch_code FROM md_users WHERE user_type = '5' AND branch_code = ? AND user_approve = '1' LIMIT 1`,
      [branch_code]
    );
    if (!appraisers.length)
      return res.send({
        suc: 0,
        msg: "Online applications are not yet enabled for this branch. Please choose another branch or visit the branch.",
      });
    const appraiser = appraisers[0];

    // ---- save everything in one transaction (retry if two submissions race for the same number)
    // Store values exactly the way the old form (/sql/insert_loan_dtls) did, because the staff
    // screens read and re-save these rows: plain 'yyyy-mm-dd HH:MM:ss' strings (td_forward.forwarded_dt
    // is matched by its formatted value) and "" instead of NULL for empty text.
    const sex = String(member.SEX || "").toUpperCase();
    const gender = ["M", "F"].includes(sex) ? sex : "O";
    const now = new Date();
    const datetime = dateFormat(now, "yyyy-mm-dd HH:MM:ss");
    const toDate = (d) => (d && !isNaN(new Date(d)) ? dateFormat(new Date(d), "yyyy-mm-dd") : null);
    const text = (v) => (v === null || v === undefined ? "" : String(v).trim());
    const memberName = text(member.CUST_NAME);

    for (let attempt = 1; attempt <= 3; attempt++) {
      const con = await mysql.getConnection();
      const moved = [];
      try {
        await con.beginTransaction();

        // Staff screens INNER JOIN md_branch / md_loan_type on these codes. Make sure the Oracle
        // codes exist there, otherwise the application would be invisible to every staff user.
        // INSERT IGNORE: existing master rows are never changed.
        await con.query(
          `INSERT IGNORE INTO md_branch (sl_no, branch_name, created_by, created_at) VALUES (?, LEFT(?, 50), 'oracle-sync', ?)`,
          [branch_code, text(branch.brn_name), datetime]
        );
        await con.query(
          `INSERT IGNORE INTO md_loan_type (sl_no, loan_type, created_by, created_at) VALUES (?, LEFT(?, 50), 'oracle-sync', ?)`,
          [loan.loan_id, text(loan.loan_name), datetime]
        );

        const application_no = await nextApplicationNo(con);

        await con.query(
          `INSERT INTO td_loan_application
            (application_dt, application_no, member_id, member_name, father_name, gender, dob, member_dt,
             email, mobile_no, memb_address, branch_code, loan_type, loan_amt, loan_period, created_by, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [
            dateFormat(now, "yyyy-mm-dd"), application_no, text(member.CUST_CD), memberName,
            text(member.GUARDIAN_NAME), gender, toDate(member.DT_OF_BIRTH), toDate(member.CUST_DT),
            text(member.EMAIL), phone, text(member.PRESENT_ADDRESS),
            branch_code, loan.loan_id, loan_amt, loan_period, memberName, datetime,
          ]
        );

        if (!fs.existsSync(UPLOAD_DIR)) fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        const uploaded = [];
        for (const d of docs) {
          const f = files[`doc_${d.doc_id}`];
          if (!f) continue;
          const stored = `${application_no}_${d.doc_id}_${crypto.randomBytes(6).toString("hex")}${path
            .extname(f.name)
            .toLowerCase()}`;
          const dest = path.join(UPLOAD_DIR, stored);
          await f.mv(dest);
          moved.push(dest);
          await con.query(
            `INSERT INTO td_upload_file (application_no, member_id, doc_id, file_name, file_path, created_by, created_dt)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
            [application_no, member.CUST_CD, d.doc_id, d.doc_name, `uploads/${stored}`, "applicant", datetime]
          );
          uploaded.push(d.doc_name);
        }

        await con.query(
          `INSERT INTO td_forward
            (application_no, forwarded_dt, forwarded_by, by_brn, forwarded_to, to_brn, application_status, created_by, created_dt)
           VALUES (?, ?, ?, ?, ?, ?, 'P', ?, ?)`,
          [application_no, datetime, ONLINE_FORWARDED_BY, branch_code, appraiser.id, appraiser.branch_code, memberName, datetime]
        );

        await con.commit();
        con.release();

        return res.send({
          suc: 1,
          msg: "Application submitted successfully",
          application: {
            file_no: application_no,
            application_dt: now,
            applicant_name,
            member: { cust_cd: member.CUST_CD, name: member.CUST_NAME, phone_masked: maskPhone(phone) },
            branch,
            loan,
            loan_amt,
            loan_period,
            documents: uploaded,
          },
        });
      } catch (err) {
        try { await con.rollback(); } catch (e) { /* ignore */ }
        con.release();
        moved.forEach((p) => fs.unlink(p, () => {}));
        if (err.code === "ER_DUP_ENTRY" && attempt < 3) continue;
        throw err;
      }
    }
  } catch (err) {
    console.log(err);
    res.send({ suc: 0, msg: "Something went wrong while submitting. Please try again." });
  }
});

module.exports = { applyRouter };
