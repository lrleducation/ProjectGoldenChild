const {json,readBody,getIp,cleanText}=require('../lib/http');
const {rateLimit}=require('../lib/rate-limit');
const {authenticate,createSession,setSessionCookie}=require('../lib/security');
const {managedLogin,completeSetup,AuthError}=require('../lib/managed-admin');

module.exports=async function(req,res){
  if(req.method!=='POST') return json(res,405,{message:'Method not allowed.'});
  // Reject cross-origin browser requests; same-origin clients and direct API callers remain supported.
  const origin=req.headers.origin;
  if(origin) {
    try { if(new URL(origin).host !== req.headers.host) return json(res,403,{message:'Invalid origin.'}); }
    catch { return json(res,403,{message:'Invalid origin.'}); }
  }
  if(!rateLimit('login:'+getIp(req),{limit:12,windowMs:15*60*1000}).ok) return json(res,429,{message:'Too many sign-in attempts. Please wait and try again.'});
  try {
    const b=await readBody(req,16384);
    if(typeof b.password!=='string' || b.password.length>128 || !b.password.length) return json(res,401,{message:'Email, password or authenticator code is incorrect.'});
    let result;
    if(b.action==='complete-setup') {
      result=await completeSetup(b.setupToken,b.password,cleanText(b.otp,10));
    } else {
      const email=cleanText(b.email,180).toLowerCase();
      // Existing environment-configured admins stay unchanged. No access is granted on password alone.
      const legacy=authenticate(email,b.password,cleanText(b.otp,10));
      result=legacy ? {user:legacy} : await managedLogin(email,b.password,cleanText(b.otp,10));
    }
    if(result.setupRequired) return json(res,200,result);
    if(!result.user) return json(res,401,{message:'Email, password or authenticator code is incorrect.'});
    setSessionCookie(res,createSession(result.user));
    return json(res,200,{ok:true,user:result.user});
  } catch(err) {
    if(err instanceof AuthError) return json(res,401,{message:err.message});
    console.error('Admin sign-in failed:',err.name);
    return json(res,500,{message:'Sign in is not available.'});
  }
};
