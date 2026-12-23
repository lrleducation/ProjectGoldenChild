const crypto = require('node:crypto');
const { restBaseUrl, supabaseKey } = require('./supabase-config');
const { hashPassword, verifyPassword, generateTotpSecret, matchedTotpStep } = require('./security');

class AuthError extends Error {
  constructor(message = 'Email, password or authenticator code is incorrect.') {
    super(message); this.name = 'AuthError';
  }
}

function keyFor(purpose) {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error('SESSION_SECRET_MISSING');
  return crypto.createHmac('sha256', secret).update('pgc-managed-admin-v1:' + purpose).digest();
}

function seal(data, purpose) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyFor(purpose), iv);
  cipher.setAAD(Buffer.from('pgc-managed-admin-v1:' + purpose));
  const enc = Buffer.concat([cipher.update(JSON.stringify(data), 'utf8'), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]).toString('base64url');
}

function unseal(token, purpose) {
  if (typeof token !== 'string' || token.length > 4096) throw new AuthError('Setup has expired. Sign in again.');
  try {
    const raw = Buffer.from(token, 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', keyFor(purpose), raw.subarray(0,12));
    decipher.setAAD(Buffer.from('pgc-managed-admin-v1:' + purpose));
    decipher.setAuthTag(raw.subarray(12,28));
    return JSON.parse(Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8'));
  } catch { throw new AuthError('Setup has expired. Sign in again.'); }
}

async function db(path, method, body) {
  const key = supabaseKey(), base = restBaseUrl();
  if (!key || !base) throw new Error('MANAGED_ADMIN_DB_NOT_CONFIGURED');
  const headers = { apikey:key, 'Content-Type':'application/json', Accept:'application/json', Prefer:'return=representation' };
  if (!key.startsWith('sb_secret_')) headers.Authorization = 'Bearer ' + key;
  const response = await fetch(base + '/' + path, { method, headers, body:JSON.stringify(body), signal:AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error('MANAGED_ADMIN_DB_' + response.status);
  return response.json();
}
async function attempt(email) {
  const rows = await db('rpc/pgc_admin_auth_attempt','POST',{p_email:email});
  if (!Array.isArray(rows) || rows.length !== 1) throw new AuthError();
  return rows[0];
}
async function update(email, filters, body) {
  const params = new URLSearchParams({email:'eq.'+email, ...filters});
  const rows = await db('pgc_admin_accounts?' + params.toString(), 'PATCH', body);
  if (!Array.isArray(rows) || rows.length !== 1) throw new AuthError('Sign-in or setup has expired. Please try again.');
}
const profile = u => ({email:u.email, name:u.name, role:u.role});
function requirePassword(p) {
  if (typeof p !== 'string' || !p.length || p.length > 128) throw new AuthError();
}
function validInvite(row) { return row.status === 'invited' && Date.parse(row.invite_expires_at) > Date.now(); }

async function managedLogin(email,password,otp) {
  requirePassword(password);
  if (process.env.PGC_LOCAL_DEV === '1') throw new AuthError();
  const row = await attempt(email);
  if (validInvite(row)) {
    if (!verifyPassword(password,row.temporary_password_hash)) throw new AuthError();
    const secret = generateTotpSecret();
    const setupToken = seal({email:row.email,invite:row.invite_id,secret,exp:Math.min(Date.now()+15*60*1000,Date.parse(row.invite_expires_at))},'setup');
    return {setupRequired:true,setupToken,secret};
  }
  if (row.status !== 'active' || !verifyPassword(password,row.password_hash)) throw new AuthError();
  const secret = unseal(row.totp_ciphertext,'totp').secret;
  const step = matchedTotpStep(secret,otp);
  if (step === null || step <= row.last_totp_step) throw new AuthError();
  await update(row.email,{status:'eq.active',invite_id:'eq.'+row.invite_id,last_totp_step:'lt.'+step},{last_totp_step:step,attempts:0,attempt_window:new Date().toISOString()});
  return {user:profile(row)};
}

async function completeSetup(token,password,otp) {
  if (process.env.PGC_LOCAL_DEV === '1') throw new AuthError();
  const setup = unseal(token,'setup');
  if (!setup.exp || setup.exp <= Date.now()) throw new AuthError('Setup has expired. Sign in again.');
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) throw new AuthError('Choose a new password of 12 to 128 characters.');
  const row = await attempt(setup.email);
  if (!validInvite(row) || row.invite_id !== setup.invite) throw new AuthError('Setup has expired. Sign in again.');
  if (verifyPassword(password,row.temporary_password_hash)) throw new AuthError('Choose a password different from your temporary password.');
  const step = matchedTotpStep(setup.secret,otp);
  if (step === null) throw new AuthError('Enter the current six-digit authenticator code.');
  // Only the first valid request can consume this invitation.
  await update(row.email,{status:'eq.invited',invite_id:'eq.'+row.invite_id,invite_expires_at:'gt.'+new Date().toISOString()},{
    status:'active', temporary_password_hash:null, password_hash:hashPassword(password),
    totp_ciphertext:seal({secret:setup.secret},'totp'), enrolled_at:new Date().toISOString(),
    last_totp_step:step, attempts:0,attempt_window:new Date().toISOString()
  });
  return {user:profile(row)};
}
module.exports = { managedLogin, completeSetup, AuthError };
