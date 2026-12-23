const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createHmac}=require('node:crypto');
const {hashPassword}=require('../lib/security');
process.env.SESSION_SECRET='test-only-secret-not-production';
process.env.SUPABASE_URL='https://local.invalid';
process.env.SUPABASE_SECRET_KEY='sb_secret_test_only';
process.env.PGC_LOCAL_DEV='0';
const alpha='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function otp(secret,when=Date.now()){
 let bits='';for(const c of secret)bits+=alpha.indexOf(c).toString(2).padStart(5,'0');
 const b=Buffer.from((bits.match(/.{8}/g)||[]).map(x=>parseInt(x,2)));const counter=Buffer.alloc(8);counter.writeBigUInt64BE(BigInt(Math.floor(when/30000)));const h=createHmac('sha1',b).update(counter).digest();
 return String((h.readUInt32BE(h.at(-1)&15)&0x7fffffff)%1000000).padStart(6,'0');
}
test('invite, password change, MFA setup, replay protection, legacy account, no session before enrolment',async()=>{
 const temp='Test012345678901', next='A unique test password with 123!';
 let row={email:'test@example.invalid',name:'Test',role:'director',status:'invited',invite_id:'test-id',temporary_password_hash:hashPassword(temp),invite_expires_at:new Date(Date.now()+3600000).toISOString(),last_totp_step:-1};
 global.fetch=async (url,opts)=>{
  assert.equal(opts.headers.apikey,'sb_secret_test_only');
  const u=new URL(url); const body=JSON.parse(opts.body);
  if(u.pathname.endsWith('/rpc/pgc_admin_auth_attempt')) return Response.json(body.p_email===row.email?[row]:[]);
  if(opts.method==='PATCH'){
   if(u.searchParams.get('status')!=='eq.'+row.status)return Response.json([]);
   if(u.searchParams.has('last_totp_step') && row.last_totp_step>=Number(u.searchParams.get('last_totp_step').slice(3)))return Response.json([]);
   row={...row,...body};return Response.json([row]);
  }
  throw new Error('Unexpected request');
 };
 const handler=require('../api/admin-login');
 async function req(body){
  const h={};let data;
  const res={setHeader(k,v){h[k]=v;},end(v){data=JSON.parse(v)}};
  await handler({method:'POST',headers:{host:'localhost','x-forwarded-for':Math.random().toString()},body},res);
  return {code:res.statusCode,data,headers:h};
 }
 const invalid=await req({email:row.email,password:'wrong',otp:''});assert.equal(invalid.code,401);assert.equal(invalid.headers['Set-Cookie'],undefined);
 const start=await req({email:row.email,password:temp,otp:''});assert.equal(start.code,200);assert.ok(start.data.setupRequired);assert.equal(start.headers['Set-Cookie'],undefined);assert.equal(row.status,'invited');
 const token=start.data.setupToken, secret=start.data.secret;
 const bad=await req({action:'complete-setup',setupToken:token,password:next,otp:'not-code'});assert.equal(bad.code,401);assert.equal(row.status,'invited');
 const same=await req({action:'complete-setup',setupToken:token,password:temp,otp:otp(secret)});assert.equal(same.code,401);
 const finish=await req({action:'complete-setup',setupToken:token,password:next,otp:otp(secret)});assert.equal(finish.code,200);assert.ok(finish.headers['Set-Cookie']);assert.equal(row.status,'active');assert.equal(row.temporary_password_hash,null);assert.notEqual(row.totp_ciphertext,secret);
 assert.equal((await req({action:'complete-setup',setupToken:token,password:next,otp:otp(secret)})).code,401);
 assert.equal((await req({email:row.email,password:temp,otp:otp(secret,Date.now()+30000)})).code,401);
 assert.equal((await req({email:row.email,password:next,otp:''})).code,401);
 let future=otp(secret,Date.now()+30000);
 assert.equal((await req({email:row.email,password:next,otp:future})).code,200);
 assert.equal((await req({email:row.email,password:next,otp:future})).code,401);
 const legacySecret='JBSWY3DPEHPK3PXP';
 process.env.ADMIN_USERS_JSON=JSON.stringify([{email:'legacy@example.invalid',name:'Legacy',role:'director',passwordHash:hashPassword('legacy-test-password'),totpSecret:legacySecret}]);
 assert.equal((await req({email:'legacy@example.invalid',password:'legacy-test-password',otp:otp(legacySecret)})).code,200);
 assert.equal((await req({email:'legacy@example.invalid',password:'legacy-test-password',otp:''})).code,401);
});
