require("dotenv").config();
const express=require("express"),axios=require("axios"),path=require("path"),crypto=require("crypto"),session=require("express-session"),PgSession=require("connect-pg-simple")(session),helmet=require("helmet"),{Pool}=require("pg");
const app=express(),PORT=process.env.PORT||3000;
const GRAPH_VERSION=(process.env.META_GRAPH_VERSION||"v25.0").replace(/^\/?/,"v").replace(/^vv/,"v"),GRAPH_BASE="https://graph.facebook.com/"+GRAPH_VERSION;
const LEGACY_PAGE_ID=String(process.env.PAGE_ID||"").trim();
function configuredPageCredentials(){
 // Optional legacy Page ID is retained only for backward compatibility; Facebook Login may connect any Page the owner manages.
 return LEGACY_PAGE_ID?[{id:LEGACY_PAGE_ID,name:"Connected Facebook Page"}]:[];
}
const PLATFORM_ADMIN_PASSWORD=process.env.PLATFORM_ADMIN_PASSWORD||"";
const FREE_SUBSCRIBER_LIMIT=null; // IchaBot is temporarily free with no in-app subscriber cap.
const APP_SECRET=process.env.META_APP_SECRET||"",VERIFY_TOKEN=process.env.META_WEBHOOK_VERIFY_TOKEN||"",ADMIN_PASSWORD=process.env.ADMIN_PASSWORD||"",SESSION_SECRET=process.env.SESSION_SECRET||"",META_APP_ID=String(process.env.META_APP_ID||"").trim();
const APP_BASE_URL=(process.env.APP_BASE_URL||process.env.RENDER_EXTERNAL_URL||"https://ichabotnd.onrender.com").replace(/\/+$/,"");
if(!process.env.DATABASE_URL)throw new Error("DATABASE_URL is missing.");
if(SESSION_SECRET.length<32)throw new Error("SESSION_SECRET must be at least 32 characters.");
if(!APP_SECRET)console.warn("META_APP_SECRET is not configured.");
if(!VERIFY_TOKEN)console.warn("META_WEBHOOK_VERIFY_TOKEN is not configured.");
if(!ADMIN_PASSWORD)console.warn("ADMIN_PASSWORD is not configured; dashboard login will remain locked.");
if(!LEGACY_PAGE_ID)console.warn("PAGE_ID is missing from Render Environment; Facebook Page connection is unavailable.");
const pool=new Pool({connectionString:process.env.DATABASE_URL,ssl:process.env.DATABASE_SSL==="true"?{rejectUnauthorized:false}:undefined});
function personalizeMessage(message,names={}){const first=String(names.first_name||"").trim(),middle=String(names.middle_name||"").trim(),last=String(names.last_name||"").trim(),full=String(names.full_name||[first,middle,last].filter(Boolean).join(" ")).trim();return String(message||"").replace(/\{\s*(first_name|middle_name|last_name|full_name)\s*\}/gi,(_,key)=>({first_name:first,middle_name:middle,last_name:last,full_name:full}[key.toLowerCase()]||""));}
pool.on("error",e=>console.error("Database error:",e.message));
const safeEqual=(a,b)=>{const x=Buffer.from(String(a||"")),y=Buffer.from(String(b||""));return x.length===y.length&&crypto.timingSafeEqual(x,y);};
app.set("trust proxy",1);app.use(helmet({contentSecurityPolicy:false}));
app.use(express.json({limit:"1mb",verify:(req,res,b)=>{if(req.path==="/webhook")req.rawBody=Buffer.from(b);}}));
app.use(express.urlencoded({extended:true}));
app.use(session({store:new PgSession({pool,tableName:"user_sessions",createTableIfMissing:true}),secret:SESSION_SECRET,resave:false,saveUninitialized:false,cookie:{httpOnly:true,sameSite:"lax",secure:process.env.NODE_ENV==="production",maxAge:8*60*60*1000}}));
app.use(express.static(path.join(__dirname,"public"),{setHeaders:(res)=>res.setHeader("Cache-Control","no-cache, no-store, must-revalidate")}));
app.use((req,res,next)=>{if(req.path.startsWith("/api/")){res.setHeader("Cache-Control","no-store, no-cache, must-revalidate, private");res.setHeader("Pragma","no-cache");res.setHeader("Expires","0");}next();});
const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
const requireAdmin=(req,res,next)=>req.session.adminAuthenticated&&req.session.userId?next():res.status(401).json({error:"Please sign in with the IchaBot owner account."});
const requirePlatformAdmin=(req,res,next)=>req.session.platformAdminAuthenticated?next():res.status(401).json({error:"Platform administrator sign-in required."});
const facebookLoginReady=()=>Boolean(META_APP_ID&&APP_SECRET&&APP_BASE_URL); // Owner-only Facebook Login; Page selection is based on Pages returned by Meta.
const tokenKey=()=>crypto.createHash("sha256").update("ichabot-facebook-pages:"+SESSION_SECRET).digest();
function encryptToken(token){const iv=crypto.randomBytes(12),c=crypto.createCipheriv("aes-256-gcm",tokenKey(),iv),data=Buffer.concat([c.update(String(token),"utf8"),c.final()]);return [iv.toString("base64"),c.getAuthTag().toString("base64"),data.toString("base64")].join(".");}
function decryptToken(value){const [iv,tag,data]=String(value||"").split(".");if(!iv||!tag||!data)throw new Error("Stored Page token is invalid.");const d=crypto.createDecipheriv("aes-256-gcm",tokenKey(),Buffer.from(iv,"base64"));d.setAuthTag(Buffer.from(tag,"base64"));return Buffer.concat([d.update(Buffer.from(data,"base64")),d.final()]).toString("utf8");}
async function getPage(id){if(!id)return null;const r=await pool.query("SELECT page_id,page_name,access_token_encrypted FROM facebook_pages WHERE page_id=$1 AND active=TRUE",[String(id)]);if(!r.rowCount)return null;return{page_id:r.rows[0].page_id,page_name:r.rows[0].page_name,accessToken:decryptToken(r.rows[0].access_token_encrypted)};}
async function getPages(ownerUserId=null){if(!ownerUserId)return[];return(await pool.query("SELECT page_id,page_name,created_at FROM facebook_pages WHERE owner_user_id=$1 AND active=TRUE ORDER BY created_at",[ownerUserId])).rows;}
async function subscriptionForUser(userId){if(!userId)return null;const r=await pool.query(`SELECT u.id,u.paid_until,u.lifetime_access,u.paywall_notified_at,COUNT(c.psid)::int AS subscribers FROM ichabot_users u LEFT JOIN facebook_pages p ON p.owner_user_id=u.id AND p.active=TRUE LEFT JOIN contacts c ON c.page_id=p.page_id WHERE u.id=$1 GROUP BY u.id`,[userId]);return r.rows[0]||null;}
async function subscriptionForPage(pageId){const r=await pool.query(`SELECT u.id,u.paid_until,u.lifetime_access,u.paywall_notified_at,COUNT(c.psid)::int AS subscribers FROM facebook_pages p JOIN ichabot_users u ON u.id=p.owner_user_id LEFT JOIN facebook_pages allp ON allp.owner_user_id=u.id AND allp.active=TRUE LEFT JOIN contacts c ON c.page_id=allp.page_id WHERE p.page_id=$1 GROUP BY u.id`,[String(pageId)]);return r.rows[0]||null;}
function premiumActive(sub){return !!(sub?.lifetime_access||(sub?.paid_until&&new Date(sub.paid_until).getTime()>Date.now()));}
function requirePaidSubscription(req,res,next){next();}
async function pageFor(req){const owner=req.session.userId||null,id=String(req.query.pageId||req.body?.pageId||"").trim();if(id){const configuredIds=configuredPageCredentials().map(p=>p.id);const allowed=await pool.query("SELECT page_id FROM facebook_pages WHERE page_id=$1 AND active=TRUE AND (owner_user_id=$2 OR owner_user_id IS NULL OR page_id=ANY($3::text[]))",[id,owner,configuredIds]);if(!allowed.rowCount)throw Object.assign(new Error("Selected Facebook Page is not connected to this account."),{status:404});return getPage(id);}const pages=await getPages(owner);return pages.length?getPage(pages[0].page_id):null;}
const pageReady=p=>Boolean(p&&p.page_id&&p.accessToken);
async function graphPost(page,endpoint,data){const r=await axios.post(GRAPH_BASE+"/"+endpoint,data,{params:{access_token:page.accessToken},timeout:20000});return r.data;}
const PAGE_WEBHOOK_REFRESH_INTERVAL_MS=6*60*60*1000;
let pageWebhookRefreshRunning=false;
async function refreshPageWebhookSubscriptions(){
 if(pageWebhookRefreshRunning)return;
 pageWebhookRefreshRunning=true;
 try{
  const connectedPages=await pool.query("SELECT page_id,page_name,access_token_encrypted FROM facebook_pages WHERE active=TRUE");
  let refreshed=0,failed=0;
  for(const savedPage of connectedPages.rows){
   try{
    const pageToken=decryptToken(savedPage.access_token_encrypted);
    await axios.post(GRAPH_BASE+"/"+savedPage.page_id+"/subscribed_apps",{},{
     params:{subscribed_fields:"messages,messaging_postbacks,feed",access_token:pageToken},
     timeout:15000
    });
    refreshed++;
    console.log("Page webhook subscriptions refreshed:",{pageId:savedPage.page_id,pageName:savedPage.page_name,fields:["messages","messaging_postbacks","feed"]});
   }catch(e){
    failed++;
    const graphError=e.response?.data?.error||{};
    console.error("Could not refresh Page webhook subscriptions:",{pageId:savedPage.page_id,pageName:savedPage.page_name,code:graphError.code||null,subcode:graphError.error_subcode||null,message:graphError.message||e.message});
   }
  }
  console.log("Page webhook refresh cycle finished:",{connectedPages:connectedPages.rowCount,refreshed,failed});
 }catch(e){
  console.error("Page webhook refresh cycle failed:",e.message);
 }finally{
  pageWebhookRefreshRunning=false;
 }
}
async function initDatabase(){
 await pool.query(`CREATE TABLE IF NOT EXISTS ichabot_users(id BIGSERIAL PRIMARY KEY,facebook_id TEXT UNIQUE NOT NULL,display_name TEXT,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW())`);
 await pool.query(`CREATE TABLE IF NOT EXISTS ichabot_owner(singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK(singleton=TRUE),facebook_id TEXT UNIQUE NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`);
 await pool.query(`CREATE TABLE IF NOT EXISTS facebook_oauth_states(state_hash TEXT PRIMARY KEY,expires_at TIMESTAMPTZ NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW())`);
 await pool.query(`ALTER TABLE facebook_oauth_states ADD COLUMN IF NOT EXISTS redirect_uri TEXT`);
 await pool.query(`DELETE FROM facebook_oauth_states WHERE expires_at<NOW()`);
 await pool.query(`ALTER TABLE ichabot_users ADD COLUMN IF NOT EXISTS paid_until TIMESTAMPTZ`);
 await pool.query(`ALTER TABLE ichabot_users ADD COLUMN IF NOT EXISTS lifetime_access BOOLEAN NOT NULL DEFAULT FALSE`);
 await pool.query(`ALTER TABLE ichabot_users ADD COLUMN IF NOT EXISTS paywall_notified_at TIMESTAMPTZ`);
 await pool.query(`CREATE TABLE IF NOT EXISTS facebook_pages(page_id TEXT PRIMARY KEY,page_name TEXT NOT NULL,access_token_encrypted TEXT NOT NULL,owner_user_id BIGINT REFERENCES ichabot_users(id) ON DELETE CASCADE,active BOOLEAN NOT NULL DEFAULT TRUE,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW())`);
 await pool.query(`ALTER TABLE facebook_pages ADD COLUMN IF NOT EXISTS owner_user_id BIGINT REFERENCES ichabot_users(id) ON DELETE CASCADE`);
 await pool.query(`CREATE TABLE IF NOT EXISTS facebook_page_exclusions(page_id TEXT PRIMARY KEY,page_name TEXT NOT NULL,owner_user_id BIGINT REFERENCES ichabot_users(id) ON DELETE CASCADE,created_at TIMESTAMPTZ DEFAULT NOW())`);
 await pool.query(`CREATE TABLE IF NOT EXISTS settings(page_id TEXT PRIMARY KEY,welcome_enabled BOOLEAN NOT NULL DEFAULT TRUE,welcome_message TEXT NOT NULL DEFAULT 'Hello! Thanks for messaging us. How can we help you today?',default_enabled BOOLEAN NOT NULL DEFAULT TRUE,default_reply TEXT NOT NULL DEFAULT 'Thanks for your message. We will get back to you shortly.',default_reply_mode TEXT NOT NULL DEFAULT 'always',comment_enabled BOOLEAN NOT NULL DEFAULT TRUE,comment_reply TEXT NOT NULL DEFAULT 'Thanks for your comment!',updated_at TIMESTAMPTZ DEFAULT NOW())`);
 for(const configured of configuredPageCredentials()){
  if(!configured.token){console.log("Waiting for the owner to connect the Facebook Page through Facebook Login:",configured.id);continue;}
  try{
   // Render is the configured source of truth for this Page. Validate the supplied
   // token against the exact Page before saving it; never log or expose the token.
   const verified=await axios.get(GRAPH_BASE+"/"+configured.id,{params:{fields:"id,name",access_token:configured.token},timeout:15000});
   if(String(verified.data?.id||"")!==String(configured.id))throw new Error("Render Page token did not verify against the configured Page ID.");
   // Inspect the exact Render Page token without ever logging its value.
   try{
    const debug=await axios.get(GRAPH_BASE+"/debug_token",{params:{input_token:configured.token,access_token:META_APP_ID+"|"+APP_SECRET},timeout:15000});
    const info=debug.data?.data||{},grants=Array.isArray(info.scopes)?info.scopes:[],needed=["pages_messaging","pages_manage_metadata"];
    console.log("Page token permission diagnostic:",{pageId:configured.id,valid:info.is_valid===true,grantedPermissions:grants,missingPermissions:needed.filter(s=>!grants.includes(s))});
   }catch(e){console.warn("Page token permission diagnostic unavailable:",e.response?.data?.error?.message||e.message);}
   await axios.post(GRAPH_BASE+"/"+configured.id+"/subscribed_apps",{}, {params:{subscribed_fields:"messages,messaging_postbacks,feed",access_token:configured.token},timeout:15000});
   // Legacy token mode: synchronize the verified Page token into encrypted storage.
   // Facebook Login mode skips this block when no legacy token is configured.
   const saved=await pool.query(`INSERT INTO facebook_pages(page_id,page_name,access_token_encrypted) VALUES($1,$2,$3) ON CONFLICT(page_id) DO UPDATE SET page_name=EXCLUDED.page_name,access_token_encrypted=EXCLUDED.access_token_encrypted,active=TRUE,updated_at=NOW() RETURNING page_id`,[configured.id,String(verified.data.name||configured.name),encryptToken(configured.token)]);
   await pool.query("INSERT INTO settings(page_id) VALUES($1) ON CONFLICT(page_id) DO NOTHING",[configured.id]);
   console.log("Verified and synchronized the Render Page access token into encrypted storage:",configured.id);
   console.log("Subscribed IchaBot to Page webhooks:",configured.id);
  }catch(e){console.error("Could not verify or connect Render Page credentials for "+configured.id+":",e.response?.data?.error?.message||e.message);}
 }
 await pool.query(`CREATE TABLE IF NOT EXISTS saved_messages(id BIGSERIAL PRIMARY KEY,page_id TEXT NOT NULL,title TEXT NOT NULL,message TEXT NOT NULL,created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW())`);
 await pool.query(`CREATE INDEX IF NOT EXISTS saved_messages_page_idx ON saved_messages(page_id,updated_at DESC)`);
 await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS default_reply_mode TEXT NOT NULL DEFAULT 'always'`);
 await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS comment_public_reply TEXT NOT NULL DEFAULT 'Thanks for your comment! Please send us a message on Messenger so we can help you.'`);
 await pool.query(`ALTER TABLE settings ADD COLUMN IF NOT EXISTS comment_private_reply TEXT NOT NULL DEFAULT 'Hello {first_name}! Thanks for your comment. How can we help you?'`);
 await pool.query(`CREATE TABLE IF NOT EXISTS contacts(page_id TEXT NOT NULL,psid TEXT NOT NULL,last_interaction TIMESTAMPTZ DEFAULT NOW(),first_message BOOLEAN NOT NULL DEFAULT TRUE,welcome_claimed_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT NOW(),PRIMARY KEY(page_id,psid))`);
 await pool.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS first_message BOOLEAN NOT NULL DEFAULT TRUE`);
 await pool.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS default_reply_sent BOOLEAN NOT NULL DEFAULT FALSE`);
 await pool.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS welcome_claimed_at TIMESTAMPTZ`);
 await pool.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS first_name TEXT`);
 await pool.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS middle_name TEXT`);
 await pool.query(`ALTER TABLE contacts ADD COLUMN IF NOT EXISTS last_name TEXT`);
 await pool.query(`CREATE TABLE IF NOT EXISTS broadcasts(id BIGSERIAL PRIMARY KEY,page_id TEXT NOT NULL,message TEXT NOT NULL,scheduled_at TIMESTAMPTZ,status TEXT NOT NULL DEFAULT 'scheduled',sent_count INTEGER NOT NULL DEFAULT 0,failed_count INTEGER NOT NULL DEFAULT 0,eligible_count INTEGER NOT NULL DEFAULT 0,locked_at TIMESTAMPTZ,created_at TIMESTAMPTZ DEFAULT NOW(),completed_at TIMESTAMPTZ)`);
 await pool.query(`ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS eligible_count INTEGER NOT NULL DEFAULT 0`);
 await pool.query(`ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ`);
 await pool.query(`ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS error_message TEXT`);
 await pool.query(`ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS sent_count INTEGER NOT NULL DEFAULT 0`);
 await pool.query(`ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS failed_count INTEGER NOT NULL DEFAULT 0`);
 await pool.query(`ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS locked_at TIMESTAMPTZ`);
 await pool.query(`ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS completed_at TIMESTAMPTZ`);
 await pool.query("ALTER TABLE broadcasts ADD COLUMN IF NOT EXISTS audience_snapshotted BOOLEAN NOT NULL DEFAULT FALSE");
 await pool.query("CREATE TABLE IF NOT EXISTS broadcast_recipients(broadcast_id BIGINT NOT NULL REFERENCES broadcasts(id) ON DELETE CASCADE,psid TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',error_message TEXT,sent_at TIMESTAMPTZ,PRIMARY KEY(broadcast_id,psid))");
 await pool.query("CREATE INDEX IF NOT EXISTS broadcast_recipients_pending_idx ON broadcast_recipients(broadcast_id,status)");
 await pool.query(`CREATE TABLE IF NOT EXISTS processed_events(event_id TEXT PRIMARY KEY,status TEXT NOT NULL DEFAULT 'processing',created_at TIMESTAMPTZ DEFAULT NOW(),updated_at TIMESTAMPTZ DEFAULT NOW())`);
 await pool.query(`CREATE INDEX IF NOT EXISTS contacts_activity_idx ON contacts(page_id,last_interaction)`);
 await pool.query(`CREATE INDEX IF NOT EXISTS broadcasts_due_idx ON broadcasts(status,scheduled_at)`);
 // Restore subscriptions at startup; the same helper also runs on a recurring schedule.
 await refreshPageWebhookSubscriptions();
 console.log("Multi-user database is ready.");
 console.log("IchaBot database is ready.");
}
async function getSettings(pageId){if(!pageId)return null;await pool.query(`INSERT INTO settings(page_id) VALUES($1) ON CONFLICT(page_id) DO NOTHING`,[pageId]);return(await pool.query(`SELECT * FROM settings WHERE page_id=$1`,[pageId])).rows[0];}
async function sendMessage(page,psid,message){if(!pageReady(page))throw new Error("Facebook Page connection is not configured.");const r=await pool.query("SELECT first_name,middle_name,last_name FROM contacts WHERE page_id=$1 AND psid=$2",[page.page_id,String(psid)]),n=r.rows[0]||{},full=[n.first_name,n.middle_name,n.last_name].filter(Boolean).join(" ");let body=String(message||"");const match=body.match(/\[\[ICHABOT_URL_BUTTON:([^|\]]+)\|(https?:\/\/[^\s\]]+)\]\]/i);if(match){let label="";try{label=decodeURIComponent(match[1]);}catch{}body=body.replace(match[0],(label?label+": ":"")+match[2]).trim();}return graphPost(page,page.page_id+"/messages",{recipient:{id:psid},messaging_type:"RESPONSE",message:{text:personalizeMessage(body,{...n,full_name:full})}});}
async function claimEvent(id){const r=await pool.query(`INSERT INTO processed_events(event_id,status,updated_at) VALUES($1,'processing',NOW()) ON CONFLICT(event_id) DO UPDATE SET status='processing',updated_at=NOW() WHERE processed_events.status='failed' OR (processed_events.status='processing' AND processed_events.updated_at<NOW()-INTERVAL '5 minutes') RETURNING event_id`,[id]);return r.rowCount>0;}
async function finishEvent(id,ok){await pool.query(`UPDATE processed_events SET status=$2,updated_at=NOW() WHERE event_id=$1`,[id,ok?"processed":"failed"]);}
async function processMessage(event,page){
 // Only a real inbound Messenger message makes someone a subscriber. Ignore delivery/read events and Page echoes.
 if(!event.sender?.id||!event.message||event.message.is_echo||!pageReady(page)){
  console.log("Messenger event ignored:",{hasSender:!!event.sender?.id,hasMessage:!!event.message,isEcho:!!event.message?.is_echo,pageReady:pageReady(page),hasPostback:!!event.postback});
  return;
 }
 console.log("Inbound Messenger message accepted:",{pageId:page.page_id,hasSender:true,hasText:typeof event.message.text==="string",textLength:String(event.message.text||"").length,hasAttachments:!!event.message.attachments?.length});
 const pageId=page.page_id,psid=String(event.sender.id),mid=event.message?.mid,eventId=mid?"message:"+pageId+":"+mid:null;
 if(eventId&&!(await claimEvent(eventId)))return;
 try{const settings=await getSettings(pageId);
  await pool.query(`INSERT INTO contacts(page_id,psid,last_interaction,first_message) VALUES($1,$2,NOW(),TRUE) ON CONFLICT(page_id,psid) DO UPDATE SET last_interaction=NOW()`,[pageId,psid]);
  // All subscriber counts are currently free; continue normal Messenger automation.
  try{const profile=await axios.get(GRAPH_BASE+"/"+psid,{params:{fields:"first_name,last_name",access_token:page.accessToken},timeout:12000});await pool.query("UPDATE contacts SET first_name=COALESCE(NULLIF($1,''),first_name),last_name=COALESCE(NULLIF($2,''),last_name) WHERE page_id=$3 AND psid=$4",[String(profile.data.first_name||""),String(profile.data.last_name||""),pageId,psid]);}catch(e){const x=e.response?.data?.error||{};console.warn("Messenger profile lookup failed:",{status:e.response?.status||null,code:x.code||null,message:x.message||e.message});}
  const claim=await pool.query(`UPDATE contacts SET welcome_claimed_at=NOW() WHERE page_id=$1 AND psid=$2 AND first_message=TRUE AND (welcome_claimed_at IS NULL OR welcome_claimed_at<NOW()-INTERVAL '5 minutes') RETURNING psid`,[pageId,psid]);
  const first=claim.rowCount>0;
  if(!first){
   const state=await pool.query(`SELECT first_message,welcome_claimed_at FROM contacts WHERE page_id=$1 AND psid=$2`,[pageId,psid]);
   // A concurrent first-message webhook must not trigger the default reply.
   if(state.rows[0]?.first_message===true&&state.rows[0]?.welcome_claimed_at)return;
  }
  let reply="";
  // Existing settings rows can contain empty reply text if the dashboard was saved blank.
  // Keep enabled automatic replies working by falling back to the original safe defaults.
  const welcomeText=String(settings.welcome_message||"").trim()||"Hello! Thanks for messaging us. How can we help you today?";
  const defaultText=String(settings.default_reply||"").trim()||"Thanks for your message. We will get back to you shortly.";
  if(first)reply=settings.welcome_enabled?welcomeText:"";
  else if(settings.default_enabled&&defaultText){
   if(settings.default_reply_mode==="once"){
    const once=await pool.query(`UPDATE contacts SET default_reply_sent=TRUE WHERE page_id=$1 AND psid=$2 AND default_reply_sent=FALSE RETURNING psid`,[pageId,psid]);
    if(once.rowCount)reply=defaultText;
   }else reply=defaultText;
  }
  console.log("Messenger reply decision:",{pageId,first,welcomeEnabled:settings.welcome_enabled,defaultEnabled:settings.default_enabled,defaultMode:settings.default_reply_mode,replySelected:!!reply,replyLength:reply.length});
  if(reply){try{const result=await sendMessage(page,psid,reply);console.log("Messenger reply sent:",{pageId,first,messageId:result?.message_id||null});}catch(e){console.error("Messenger reply send failed:",e.response?.data?.error||e.message);if(first)await pool.query(`UPDATE contacts SET welcome_claimed_at=NULL WHERE page_id=$1 AND psid=$2`,[pageId,psid]);else if(settings.default_reply_mode==="once")await pool.query(`UPDATE contacts SET default_reply_sent=FALSE WHERE page_id=$1 AND psid=$2`,[pageId,psid]);throw e;}}
  if(first)await pool.query(`UPDATE contacts SET first_message=FALSE,welcome_claimed_at=NULL WHERE page_id=$1 AND psid=$2`,[pageId,psid]);
  if(eventId)await finishEvent(eventId,true);
 }catch(e){if(eventId)await finishEvent(eventId,false);throw e;}
}
async function processComment(v,page){
 if(!pageReady(page)||!v||v.item!=="comment"||v.verb!=="add")return;
 const id=String(v.comment_id||v.id||"");
 if(!id||(v.from&&String(v.from.id)===page.page_id))return;
 try{
  const settings=await getSettings(page.page_id);
  if(!settings||!settings.comment_enabled)return;
  const name=String(v.from?.name||"").trim();
  const firstName=name.split(/\s+/)[0]||"";
  const names={first_name:firstName,full_name:name};
  const publicMessage=String(settings.comment_public_reply||"").trim();
  const privateMessage=String(settings.comment_private_reply||"").trim();

  // Public replies and private Messenger replies are independent. A failure in
  // one channel must not prevent the other channel from being attempted.
  if(publicMessage){
   const publicEventId="comment-public:"+page.page_id+":"+id;
   if(await claimEvent(publicEventId)){
    try{
     const result=await axios.post(GRAPH_BASE+"/"+encodeURIComponent(id)+"/comments",
      {message:personalizeMessage(publicMessage,names)},
      {params:{access_token:page.accessToken},timeout:20000});
     console.log("Public comment reply sent:",{pageId:page.page_id,commentId:id,replyId:result.data?.id||null});
     await finishEvent(publicEventId,true);
    }catch(e){
     const x=e.response?.data?.error||{};
     console.error("Public comment reply failed:",{pageId:page.page_id,commentId:id,code:x.code||null,subcode:x.error_subcode||null,message:x.message||e.message,fbtraceId:x.fbtrace_id||null});
     await finishEvent(publicEventId,false);
    }
   }
  }

  if(privateMessage){
   const privateEventId="comment-private:"+page.page_id+":"+id;
   if(await claimEvent(privateEventId)){
    try{
     // Do not gate the send on a separate can_reply_privately read. Meta can
     // reject that read even when the private-replies edge is independently usable.
     const result=await graphPost(page,page.page_id+"/messages",{
      recipient:{comment_id:id},
      messaging_type:"RESPONSE",
      message:{text:personalizeMessage(privateMessage,names)}
     });
     console.log("Private comment reply sent through Messenger Send API:",{pageId:page.page_id,commentId:id,messageId:result?.message_id||null,recipientId:result?.recipient_id||null});
     await finishEvent(privateEventId,true);
    }catch(e){
     const x=e.response?.data?.error||{};
     console.error("Private comment reply failed:",{pageId:page.page_id,commentId:id,code:x.code||null,subcode:x.error_subcode||null,type:x.type||null,message:x.message||e.message,errorUserTitle:x.error_user_title||null,errorUserMessage:x.error_user_msg||null,fbtraceId:x.fbtrace_id||null});
     await finishEvent(privateEventId,false);
    }
   }
  }
 }catch(e){
  console.error("Comment automation failed:",{pageId:page.page_id,commentId:id,message:e.message});
 }
}
app.get("/auth/facebook",asyncRoute(async(req,res)=>{
 if(!facebookLoginReady())return res.status(403).send("Facebook Login is not configured. Please check META_APP_ID, META_APP_SECRET, and APP_BASE_URL in Render.");
 const state=crypto.randomBytes(32).toString("hex");
 const stateHash=crypto.createHash("sha256").update(state).digest("hex");
 // Persist OAuth state in PostgreSQL so Facebook's cross-site redirect does not
 // depend on a browser session cookie or a particular Render instance.
 await pool.query("DELETE FROM facebook_oauth_states WHERE expires_at<NOW()");
 // Use one canonical callback URL for every login entry point. Facebook requires
 // the redirect_uri used at authorization and token exchange to match exactly.
 const redirectUri="https://tanphat.shop/auth/facebook/callback";
 await pool.query("INSERT INTO facebook_oauth_states(state_hash,expires_at,redirect_uri) VALUES($1,NOW()+INTERVAL '10 minutes',$2)",[stateHash,redirectUri]);
 // Request comment-management and private-reply permissions as well as Messenger access.
 // Meta may withhold advanced permissions until App Review; missing optional scopes
 // must not lock the owner out of the dashboard.
 const requestedScopes=["pages_show_list","pages_messaging","pages_manage_metadata","pages_read_engagement"];
 const params=new URLSearchParams({client_id:META_APP_ID,redirect_uri:redirectUri,state,response_type:"code",scope:requestedScopes.join(","),auth_type:"rerequest"});
 res.redirect("https://www.facebook.com/"+GRAPH_VERSION+"/dialog/oauth?"+params.toString());
}));
app.get("/auth/facebook/callback",asyncRoute(async(req,res)=>{
 const state=String(req.query.state||"");
 if(!/^[a-f0-9]{64}$/i.test(state))return res.status(400).send("Facebook Login could not be verified. Please start again from the IchaBot dashboard.");
 const stateHash=crypto.createHash("sha256").update(state).digest("hex");
 const verifiedState=await pool.query("DELETE FROM facebook_oauth_states WHERE state_hash=$1 AND expires_at>NOW() RETURNING redirect_uri",[stateHash]);
 if(!verifiedState.rowCount)return res.status(400).send("Facebook Login could not be verified or has expired. Please start again from the IchaBot dashboard.");
 if(req.query.error)return res.redirect("/?facebook_login_error=cancelled");
 const code=String(req.query.code||"");
 if(!code)return res.status(400).send("Facebook did not return a login code.");
 const redirectUri=String(verifiedState.rows[0].redirect_uri||APP_BASE_URL+"/auth/facebook/callback");
 const token=await axios.get("https://graph.facebook.com/"+GRAPH_VERSION+"/oauth/access_token",{params:{client_id:META_APP_ID,client_secret:APP_SECRET,redirect_uri:redirectUri,code},timeout:20000});
 // Never fall back to the short-lived login token: its Page token may expire quickly.
 const extended=await axios.get("https://graph.facebook.com/"+GRAPH_VERSION+"/oauth/access_token",{params:{grant_type:"fb_exchange_token",client_id:META_APP_ID,client_secret:APP_SECRET,fb_exchange_token:token.data.access_token},timeout:20000});
 const userToken=String(extended.data.access_token||"");
 if(!userToken)throw new Error("Meta did not return a long-lived user access token. Please try Facebook Login again.");
 const permissionResponse=await axios.get(GRAPH_BASE+"/me/permissions",{params:{access_token:userToken},timeout:15000});
 const granted=new Set((permissionResponse.data.data||[]).filter(p=>p.status==="granted").map(p=>String(p.permission)));
 const requiredPermissions=["pages_show_list","pages_messaging","pages_manage_metadata","pages_read_engagement"];
 const missingPermissions=requiredPermissions.filter(p=>!granted.has(p));
 if(missingPermissions.length)return res.status(403).send("Facebook Login did not grant the basic Page and Messenger permissions. Missing: "+missingPermissions.join(", ")+". Please reconnect and approve these permissions.");
 const commentPermissions=["pages_manage_engagement","pages_read_user_content"];
 console.log("Comment-reply permissions on long-lived USER token:",{granted:commentPermissions.filter(p=>granted.has(p)),notGranted:commentPermissions.filter(p=>!granted.has(p))});
 const profile=await axios.get("https://graph.facebook.com/"+GRAPH_VERSION+"/me",{params:{fields:"id,name",access_token:userToken},timeout:20000});
 const facebookId=String(profile.data.id||"");if(!facebookId)return res.status(400).send("Facebook did not return your account ID.");
 const ownerLock=await pool.query(`INSERT INTO ichabot_owner(singleton,facebook_id) VALUES(TRUE,$1) ON CONFLICT(singleton) DO NOTHING RETURNING facebook_id`,[facebookId]);
 const ownerRecord=await pool.query("SELECT facebook_id FROM ichabot_owner WHERE singleton=TRUE");
 if(!ownerRecord.rowCount||String(ownerRecord.rows[0].facebook_id)!==facebookId)return res.status(403).send("This IchaBot is already linked to its owner Facebook account. Other Facebook accounts are not allowed.");
 const user=await pool.query(`INSERT INTO ichabot_users(facebook_id,display_name,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(facebook_id) DO UPDATE SET display_name=EXCLUDED.display_name,updated_at=NOW() RETURNING id`,[facebookId,String(profile.data.name||"Facebook user")]);
 const pageList=await axios.get("https://graph.facebook.com/"+GRAPH_VERSION+"/me/accounts",{params:{fields:"id,name,access_token,tasks",limit:100,access_token:userToken},timeout:20000});
 let connected=0;for(const item of pageList.data.data||[]){if(!item.id||!item.access_token)continue;
  // Inspect the exact Page token used by Messenger sends and comment replies.
  try{const tokenCheck=await axios.get(GRAPH_BASE+"/debug_token",{params:{input_token:item.access_token,access_token:META_APP_ID+"|"+APP_SECRET},timeout:15000});const tokenInfo=tokenCheck.data?.data||{},pageScopes=Array.isArray(tokenInfo.scopes)?tokenInfo.scopes:[];console.log("Connected Page token diagnostic:",{pageId:String(item.id),valid:tokenInfo.is_valid===true,scopes:pageScopes});}catch(debugError){const debugGraphError=debugError.response?.data?.error||{};console.warn("Connected Page token diagnostic unavailable:",{pageId:String(item.id),code:debugGraphError.code||null,message:debugGraphError.message||debugError.message});}
  await pool.query("DELETE FROM facebook_page_exclusions WHERE page_id=$1 AND owner_user_id=$2",[String(item.id),user.rows[0].id]);const tasks=Array.isArray(item.tasks)?item.tasks:[];const canManage=tasks.some(t=>["MODERATE","PROFILE_PLUS_MODERATE","MANAGE","READ_PAGE_MAILBOXES","MESSAGING","PROFILE_PLUS_MESSAGING"].includes(String(t).toUpperCase()));if(!canManage){console.warn("Facebook Page skipped: the logged-in Facebook user needs Page management or messaging access.",{pageId:item.id,tasks});continue;}try{await axios.post(GRAPH_BASE+"/"+item.id+"/subscribed_apps",{}, {params:{subscribed_fields:"messages,messaging_postbacks,feed",access_token:item.access_token},timeout:15000});const saved=await pool.query(`INSERT INTO facebook_pages(page_id,page_name,access_token_encrypted,owner_user_id) VALUES($1,$2,$3,$4) ON CONFLICT(page_id) DO UPDATE SET page_name=EXCLUDED.page_name,access_token_encrypted=EXCLUDED.access_token_encrypted,owner_user_id=EXCLUDED.owner_user_id,active=TRUE,updated_at=NOW() WHERE facebook_pages.owner_user_id=EXCLUDED.owner_user_id OR facebook_pages.owner_user_id IS NULL RETURNING page_id`,[String(item.id),String(item.name||"Facebook Page"),encryptToken(item.access_token),user.rows[0].id]);if(saved.rowCount){await pool.query("INSERT INTO settings(page_id) VALUES($1) ON CONFLICT(page_id) DO NOTHING",[String(item.id)]);connected++;}}catch(e){console.error("Page connection failed:",item.id,e.response?.data?.error?.message||e.message);}}
 const existingOwnedPages=await pool.query("SELECT COUNT(*)::int AS count FROM facebook_pages WHERE owner_user_id=$1 AND active=TRUE",[user.rows[0].id]);
 if(!connected&&Number(existingOwnedPages.rows[0]?.count||0)===0)return res.status(400).send("Facebook login succeeded, but no eligible Page was returned and this owner account has no previously connected Pages. Check your Page access and approve the requested permissions.");
 req.session.regenerate(err=>{if(err)return res.status(500).send("Could not start secure session.");req.session.adminAuthenticated=true;req.session.userId=user.rows[0].id;req.session.facebookUserId=facebookId;req.session.save(e=>e?res.status(500).send("Could not save your login session."):res.redirect("/"));});
}));

app.post("/api/login",asyncRoute(async(req,res)=>{
 if(!ADMIN_PASSWORD)return res.status(503).json({error:"ADMIN_PASSWORD must be configured in Render Environment before sign-in."});
 const submittedPassword=String(req.body?.password??"");
 if(!safeEqual(submittedPassword,ADMIN_PASSWORD))return res.status(401).json({error:"Incorrect dashboard password."});
 // Bind password login to the one Facebook account that owns this IchaBot.
 const owner=await pool.query("SELECT u.id,u.facebook_id FROM ichabot_owner o JOIN ichabot_users u ON u.facebook_id=o.facebook_id WHERE o.singleton=TRUE");
 if(!owner.rowCount)return res.status(409).json({error:"Complete the one-time Continue with Facebook owner connection first. Then use your dashboard password for future logins."});
 req.session.regenerate(err=>{if(err)return res.status(500).json({error:"Could not start secure session."});req.session.adminAuthenticated=true;req.session.userId=owner.rows[0].id;req.session.facebookUserId=owner.rows[0].facebook_id;req.session.save(e=>e?res.status(500).json({error:"Could not save session."}):res.json({success:true}));});
}));
app.post("/api/logout",(req,res)=>req.session.destroy(()=>res.json({success:true})));
app.get("/api/me",asyncRoute(async(req,res)=>{const authenticated=!!(req.session.adminAuthenticated&&req.session.userId),pages=await getPages(authenticated?req.session.userId:null),subscription=await subscriptionForUser(authenticated?req.session.userId:null);res.json({authenticated,pageConnected:pages.length>0,pages:pages.map(p=>({pageId:p.page_id,pageName:p.page_name})),pageName:pages[0]?.page_name||null,pageId:pages[0]?.page_id||null,facebookLoginEnabled:facebookLoginReady(),needsSetup:!ADMIN_PASSWORD||!APP_SECRET||!VERIFY_TOKEN,subscription:subscription?{subscribers:Number(subscription.subscribers),limit:null,paidUntil:null,active:true,paymentRequired:false,free:true}:null});}));

app.post("/api/platform-admin/login",(req,res)=>{if(!PLATFORM_ADMIN_PASSWORD)return res.status(503).json({error:"Set PLATFORM_ADMIN_PASSWORD in Render Environment first."});if(!safeEqual(req.body?.password,PLATFORM_ADMIN_PASSWORD))return res.status(401).json({error:"Incorrect administrator password."});req.session.regenerate(err=>{if(err)return res.status(500).json({error:"Could not start secure session."});req.session.platformAdminAuthenticated=true;req.session.save(e=>e?res.status(500).json({error:"Could not save session."}):res.json({success:true}));});});
app.get("/api/platform-admin/me",(req,res)=>res.json({authenticated:!!req.session.platformAdminAuthenticated,configured:!!PLATFORM_ADMIN_PASSWORD}));
app.post("/api/platform-admin/logout",(req,res)=>{req.session.platformAdminAuthenticated=false;req.session.save(()=>res.json({success:true}));});
app.get("/api/admin/overview",requirePlatformAdmin,asyncRoute(async(req,res)=>{const [summary,users]=await Promise.all([pool.query(`SELECT (SELECT COUNT(*)::int FROM ichabot_users) AS total_users,(SELECT COUNT(*)::int FROM facebook_pages WHERE active=TRUE) AS connected_pages,(SELECT COUNT(DISTINCT psid)::int FROM contacts) AS messenger_contacts`),pool.query(`SELECT u.id,u.facebook_id,u.display_name,u.created_at,u.paid_until,u.lifetime_access,COUNT(DISTINCT p.page_id)::int AS connected_pages,COUNT(DISTINCT (c.page_id || ':' || c.psid))::int AS messenger_contacts,COALESCE(STRING_AGG(DISTINCT p.page_name, ', ' ORDER BY p.page_name), '—') AS page_names FROM ichabot_users u LEFT JOIN facebook_pages p ON p.owner_user_id=u.id AND p.active=TRUE LEFT JOIN contacts c ON c.page_id=p.page_id GROUP BY u.id ORDER BY u.created_at DESC`)]);res.json({summary:summary.rows[0],users:users.rows.map(u=>({...u,paid_active:!!(u.lifetime_access||(u.paid_until&&new Date(u.paid_until).getTime()>Date.now()))}))});}));
app.post("/api/platform-admin/customers/:id/access",(req,res,next)=>{if(!req.session.platformAdminAuthenticated)return res.status(401).json({error:"Platform administrator sign-in required."});next();},asyncRoute(async(req,res)=>{const id=Number(req.params.id),plan=String(req.body?.plan||"");if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid customer ID."});if(!["monthly","lifetime","off"].includes(plan))return res.status(400).json({error:"Choose monthly, lifetime, or off."});let sql;if(plan==="monthly")sql="UPDATE ichabot_users SET paid_until=NOW()+INTERVAL '30 days',lifetime_access=FALSE,paywall_notified_at=NULL,updated_at=NOW() WHERE id=$1 RETURNING paid_until,lifetime_access";else if(plan==="lifetime")sql="UPDATE ichabot_users SET paid_until=NULL,lifetime_access=TRUE,paywall_notified_at=NULL,updated_at=NOW() WHERE id=$1 RETURNING paid_until,lifetime_access";else sql="UPDATE ichabot_users SET paid_until=NOW(),lifetime_access=FALSE,updated_at=NOW() WHERE id=$1 RETURNING paid_until,lifetime_access";const r=await pool.query(sql,[id]);if(!r.rowCount)return res.status(404).json({error:"Customer not found."});res.json({success:true,plan,paid_until:r.rows[0].paid_until,lifetime_access:r.rows[0].lifetime_access,message:plan==="monthly"?"Monthly access enabled for 30 days.":plan==="lifetime"?"Lifetime access enabled.":"Premium access turned off."});}));
function csvCell(value){const v=String(value??"");return '"'+v.replace(/"/g,'""')+'"';}
app.get("/api/admin/export.csv",requirePlatformAdmin,asyncRoute(async(req,res)=>{const r=await pool.query(`SELECT u.id,u.display_name,u.created_at,COUNT(DISTINCT p.page_id)::int AS connected_pages,COUNT(DISTINCT c.psid)::int AS messenger_contacts FROM ichabot_users u LEFT JOIN facebook_pages p ON p.owner_user_id=u.id AND p.active=TRUE LEFT JOIN contacts c ON c.page_id=p.page_id GROUP BY u.id ORDER BY u.created_at DESC`);const rows=[["customer_id","display_name","joined_at","connected_pages","messenger_contacts"],...r.rows.map(x=>[x.id,x.display_name,x.created_at?.toISOString?.()||"",x.connected_pages,x.messenger_contacts])];res.setHeader("Content-Type","text/csv; charset=utf-8");res.setHeader("Content-Disposition",'attachment; filename="ichabot-customers.csv"');res.send(rows.map(row=>row.map(csvCell).join(",")).join("\r\n"));}));
app.get("/api/pages",requireAdmin,asyncRoute(async(req,res)=>res.json(await getPages(req.session.userId||null))));
app.post("/api/pages",requireAdmin,(req,res)=>res.status(403).json({error:"Page connection is managed securely through Continue with Facebook. Please use Facebook Login."}));
app.delete("/api/pages/:id",requireAdmin,asyncRoute(async(req,res)=>{const id=String(req.params.id||"").trim();if(!id)return res.status(400).json({error:"Invalid Page ID."});const found=await pool.query("SELECT page_id,page_name,access_token_encrypted FROM facebook_pages WHERE page_id=$1 AND owner_user_id=$2 AND active=TRUE",[id,req.session.userId]);if(!found.rowCount)return res.status(404).json({error:"That Facebook Page is not connected to your account."});const row=found.rows[0];await pool.query("INSERT INTO facebook_page_exclusions(page_id,page_name,owner_user_id) VALUES($1,$2,$3) ON CONFLICT(page_id) DO UPDATE SET page_name=EXCLUDED.page_name,owner_user_id=EXCLUDED.owner_user_id",[row.page_id,row.page_name,req.session.userId]);try{await axios.delete(GRAPH_BASE+"/"+encodeURIComponent(id)+"/subscribed_apps",{params:{access_token:decryptToken(row.access_token_encrypted)},timeout:15000});}catch(e){const x=e.response?.data?.error||{};console.warn("Facebook Page webhook unsubscribe did not complete:",{pageId:id,code:x.code||null,message:x.message||e.message});}await pool.query("UPDATE facebook_pages SET active=FALSE,updated_at=NOW() WHERE page_id=$1 AND owner_user_id=$2",[id,req.session.userId]);res.json({success:true,message:"Facebook Page disconnected. Other connected Pages and Facebook Login were left unchanged."});}));
app.get("/api/audience/export.csv",requireAdmin,asyncRoute(async(req,res)=>{const p=await pageFor(req);if(!p)return res.status(503).json({error:"Connect a Page first."});const r=await pool.query(`SELECT psid,first_name,middle_name,last_name,last_interaction,created_at FROM contacts WHERE page_id=$1 ORDER BY last_interaction DESC`,[p.page_id]);const rows=[["page_id","page_scoped_messenger_id","first_name","middle_name","last_name","last_interaction","first_seen"],...r.rows.map(x=>[p.page_id,x.psid,x.first_name,x.middle_name,x.last_name,x.last_interaction?.toISOString?.()||"",x.created_at?.toISOString?.()||""])];res.setHeader("Content-Type","text/csv; charset=utf-8");res.setHeader("Content-Disposition",'attachment; filename="ichabot-page-subscribers.csv"');res.send(rows.map(row=>row.map(csvCell).join(",")).join("\r\n"));}));
app.get("/api/audience",requireAdmin,asyncRoute(async(req,res)=>{const p=await pageFor(req);if(!p)return res.status(503).json({error:"Connect a Page first."});const r=await pool.query(`SELECT COUNT(*)::int AS total,COUNT(*) FILTER (WHERE last_interaction>NOW()-INTERVAL '24 hours')::int AS eligible FROM contacts WHERE page_id=$1`,[p.page_id]);res.json({total:Number(r.rows[0].total||0),eligible:Number(r.rows[0].eligible||0),windowHours:24});}));

// Saved-message management. Historical comment recovery has been removed.
app.get("/api/saved-messages",requireAdmin,asyncRoute(async(req,res)=>{const p=await pageFor(req);if(!p)return res.json([]);const r=await pool.query("SELECT id,title,message,created_at,updated_at FROM saved_messages WHERE page_id=$1 ORDER BY updated_at DESC,id DESC",[p.page_id]);res.json(r.rows);}));
app.post("/api/saved-messages",requireAdmin,requirePaidSubscription,asyncRoute(async(req,res)=>{
 const p=await pageFor(req);
 if(!p)return res.status(503).json({error:"Connect a Page first."});
 const title=String(req.body.title||"").trim();
 const message=String(req.body.message||"").trim();
 const id=Number(req.body.id||0);
 if(!title||!message)return res.status(400).json({error:"Enter a title and message."});
 if(title.length>80||message.length>2000)return res.status(400).json({error:"Title or message is too long."});
 if(id>0){
  const r=await pool.query(`UPDATE saved_messages SET title=$1,message=$2,updated_at=NOW() WHERE id=$3 AND page_id=$4 RETURNING id,title,message,created_at,updated_at`,[title,message,id,p.page_id]);
  if(!r.rowCount)return res.status(404).json({error:"Saved message not found."});
  return res.json({success:true,message:"Saved message updated.",savedMessage:r.rows[0]});
 }
 const r=await pool.query(`INSERT INTO saved_messages(page_id,title,message) VALUES($1,$2,$3) RETURNING id,title,message,created_at,updated_at`,[p.page_id,title,message]);
 res.status(201).json({success:true,message:"Saved message created.",savedMessage:r.rows[0]});
}));
app.delete("/api/saved-messages/:id",requireAdmin,requirePaidSubscription,asyncRoute(async(req,res)=>{const p=await pageFor(req);if(!p)return res.status(503).json({error:"Connect a Page first."});const r=await pool.query("DELETE FROM saved_messages WHERE id=$1 AND page_id=$2 RETURNING id",[Number(req.params.id),p.page_id]);if(!r.rowCount)return res.status(404).json({error:"Saved message not found."});res.json({success:true});}));
app.get("/api/settings",requireAdmin,asyncRoute(async(req,res)=>{const p=await pageFor(req);if(!p)return res.status(503).json({error:"Connect a Page first."});const s=await getSettings(p.page_id);res.json({...s,comment_reply:s.comment_private_reply});}));
app.post("/api/settings",requireAdmin,requirePaidSubscription,asyncRoute(async(req,res)=>{const p=await pageFor(req);if(!p)return res.status(503).json({error:"Connect a Page first."});const w=String(req.body.welcome_message||"").trim(),d=String(req.body.default_reply||"").trim(),c=String(req.body.comment_reply||"").trim(),cp=String(req.body.comment_public_reply||"").trim(),mode=req.body.default_reply_mode==="once"?"once":"always";if([w,d,c,cp].some(x=>x.length>2000))return res.status(400).json({error:"Replies must be 2,000 characters or less."});await pool.query(`INSERT INTO settings(page_id,welcome_enabled,welcome_message,default_enabled,default_reply,default_reply_mode,comment_enabled,comment_private_reply,comment_public_reply,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,NOW()) ON CONFLICT(page_id) DO UPDATE SET welcome_enabled=EXCLUDED.welcome_enabled,welcome_message=EXCLUDED.welcome_message,default_enabled=EXCLUDED.default_enabled,default_reply=EXCLUDED.default_reply,default_reply_mode=EXCLUDED.default_reply_mode,comment_enabled=EXCLUDED.comment_enabled,comment_private_reply=EXCLUDED.comment_private_reply,comment_public_reply=EXCLUDED.comment_public_reply,updated_at=NOW()`,[p.page_id,req.body.welcome_enabled===true,w,req.body.default_enabled===true,d,mode,req.body.comment_enabled===true,c,cp]);res.json({success:true,message:"Private comment reply settings saved."});}));
function broadcastError(e){const x=e.response?.data?.error||{},code=Number(x.code||0),sub=Number(x.error_subcode||0),raw=String(x.error_user_msg||x.message||e.message||"Unknown Facebook delivery error");if(sub===1893063)return "Meta temporarily restricted this Facebook Page from sending messages (error 1893063). The broadcast is paused. Check the Page Support Inbox and Account Quality; resume only after Meta lifts the restriction.";if(/temporarily restricted from sending messages|messaging feature.*restricted|messaging.*temporarily restricted/i.test(raw))return "Meta returned a Page-level messaging restriction. The campaign was paused to protect the Page. Verify the restriction in Meta Account Quality before resuming.";if(code===190&&sub===463)return "Facebook Page access token has expired. Reconnect this Page using Continue with Facebook to obtain a fresh token.";if(code===190)return "Facebook rejected the Page access token. Reconnect this Page using Continue with Facebook.";return raw.slice(0,1000);}
const BROADCAST_DELAY_MS=1000;
function shouldStopBroadcast(e){const x=e.response?.data?.error||{},c=Number(x.code||0),sub=Number(x.error_subcode||0),raw=String(x.error_user_msg||x.message||e.message||"");if(sub===1893063)return true;const pageRestriction=/temporarily restricted from sending messages|messaging feature.*restricted|messaging.*temporarily restricted/i.test(raw);const pagePermissionFailure=c===200&&/missing permissions|permission.*denied|does not have permission/i.test(raw);return pageRestriction||[190,4,17,32,613].includes(c)||pagePermissionFailure||sub===2446079||c===80001;}
async function snapshotBroadcast(job){
 const check=await pool.query("SELECT audience_snapshotted FROM broadcasts WHERE id=$1",[job.id]);
 if(check.rows[0]?.audience_snapshotted)return;
 await pool.query("INSERT INTO broadcast_recipients(broadcast_id,psid) SELECT $1,psid FROM contacts WHERE page_id=$2 AND last_interaction>NOW()-INTERVAL '24 hours' ORDER BY last_interaction DESC ON CONFLICT(broadcast_id,psid) DO NOTHING",[job.id,job.page_id]);
 await pool.query("UPDATE broadcasts SET audience_snapshotted=TRUE,eligible_count=(SELECT COUNT(*)::int FROM broadcast_recipients WHERE broadcast_id=$1) WHERE id=$1",[job.id]);
}
async function sendBroadcastBatch(job,page){
 // Broadcast access is free; Meta delivery eligibility and rate limits still apply.
 await snapshotBroadcast(job);
 const pending=await pool.query("SELECT psid FROM broadcast_recipients WHERE broadcast_id=$1 AND status='pending' ORDER BY psid",[job.id]);
 let sent=0,failed=0,firstError="",paused=false;
 for(let i=0;i<pending.rows.length;i++){
  const psid=pending.rows[i].psid;
  try{
   await sendMessage(page,psid,job.message);
   await pool.query("UPDATE broadcast_recipients SET status='sent',sent_at=NOW(),error_message=NULL WHERE broadcast_id=$1 AND psid=$2",[job.id,psid]);
   sent++;
  }catch(e){
   const detail=broadcastError(e);
   firstError=firstError||detail;
   const stopCampaign=shouldStopBroadcast(e);
   await pool.query("UPDATE broadcast_recipients SET status=$3,error_message=$4 WHERE broadcast_id=$1 AND psid=$2",[job.id,psid,stopCampaign?"pending":"failed",detail]);
   if(stopCampaign){
    // Earlier builds incorrectly classified Page-wide 1893063 restrictions as single-recipient failures.
    // Restore those recipients to pending so they can be retried only after the Page restriction is lifted.
    if(Number(e.response?.data?.error?.error_subcode||0)===1893063){
     await pool.query("UPDATE broadcast_recipients SET status='pending',error_message=NULL WHERE broadcast_id=$1 AND status='failed' AND error_message LIKE '%Meta refused this specific recipient conversation (error 1893063)%'",[job.id]);
    }
    paused=true;break;
   }
   failed++;
   console.error("Broadcast recipient failed:",{broadcastId:job.id,code:e.response?.data?.error?.code||null,subcode:e.response?.data?.error?.error_subcode||null,message:detail});
  }
  if(i<pending.rows.length-1&&!paused)await new Promise(resolve=>setTimeout(resolve,BROADCAST_DELAY_MS));
 }
 const counts=await pool.query("SELECT COUNT(*)::int AS eligible,COUNT(*) FILTER(WHERE status='sent')::int AS sent,COUNT(*) FILTER(WHERE status='failed')::int AS failed,COUNT(*) FILTER(WHERE status='pending')::int AS remaining FROM broadcast_recipients WHERE broadcast_id=$1",[job.id]);
 return{sent:Number(counts.rows[0].sent||0),failed:Number(counts.rows[0].failed||0),eligible:Number(counts.rows[0].eligible||0),remaining:Number(counts.rows[0].remaining||0),errorMessage:paused?"Broadcast paused automatically after a Facebook permission, policy, token, or rate-limit error. "+firstError:firstError,paused};
}
app.post("/api/broadcasts",requireAdmin,requirePaidSubscription,asyncRoute(async(req,res)=>{
 const p=await pageFor(req);
 if(!pageReady(p))return res.status(503).json({error:"Connect a Page first."});
 const message=String(req.body.message||"").trim();
 if(!message||message.length>2000)return res.status(400).json({error:"Enter a message up to 2,000 characters."});
 let at=null;
 if(req.body.scheduledAt){at=new Date(req.body.scheduledAt);if(Number.isNaN(at.getTime())||at.getTime()<=Date.now())return res.status(400).json({error:"Choose a valid future date and time."});}
 const created=await pool.query("INSERT INTO broadcasts(page_id,message,scheduled_at,status) VALUES($1,$2,$3,'scheduled') RETURNING *",[p.page_id,message,at||new Date()]);
 res.json({success:true,message:at?"Broadcast scheduled.":"Broadcast queued for all eligible contacts, with no fixed recipient cap. Delivery continues automatically until all eligible recipients are processed; Meta messaging eligibility and rate limits apply.",broadcast:created.rows[0]});
}));
app.get("/api/broadcasts",requireAdmin,asyncRoute(async(req,res)=>{
 const p=await pageFor(req);
 if(!p)return res.json([]);
 const r=await pool.query("SELECT id,message,scheduled_at,status,sent_count,failed_count,eligible_count,error_message,created_at,completed_at,(SELECT COUNT(*)::int FROM broadcast_recipients br WHERE br.broadcast_id=broadcasts.id AND br.status='pending') AS pending_count FROM broadcasts WHERE page_id=$1 ORDER BY created_at DESC LIMIT 50",[p.page_id]);
 res.json(r.rows);
}));
app.post("/api/broadcasts/:id/resume",requireAdmin,asyncRoute(async(req,res)=>{
 const p=await pageFor(req);
 if(!pageReady(p))return res.status(503).json({error:"Connect a Page first."});
 const id=Number(req.params.id);
 if(!Number.isSafeInteger(id)||id<1)return res.status(400).json({error:"Invalid broadcast ID."});
 const job=await pool.query("SELECT id,status FROM broadcasts WHERE id=$1 AND page_id=$2",[id,p.page_id]);
 if(!job.rowCount)return res.status(404).json({error:"Broadcast not found for this Page."});
 if(job.rows[0].status!=="paused")return res.status(409).json({error:"Only a paused broadcast can be resumed."});
 const pending=await pool.query("SELECT COUNT(*)::int AS count FROM broadcast_recipients WHERE broadcast_id=$1 AND status='pending'",[id]);
 if(!Number(pending.rows[0].count))return res.status(409).json({error:"This broadcast has no pending recipients left."});
 // Check that the saved Page token still resolves to this Page. Meta still decides
 // whether messaging is permitted; any delivery restriction will pause the campaign again.
 try{
  const check=await axios.get(GRAPH_BASE+"/"+encodeURIComponent(p.page_id),{params:{fields:"id",access_token:p.accessToken},timeout:15000});
  if(String(check.data?.id||"")!==String(p.page_id))throw new Error("The connected Page token did not match this Page.");
 }catch(e){
  return res.status(409).json({error:"Facebook could not validate this Page token. Reconnect the Page with Facebook Login before resuming."});
 }
 await pool.query("UPDATE broadcasts SET status='scheduled',scheduled_at=NOW(),completed_at=NULL,locked_at=NULL,error_message=NULL WHERE id=$1 AND page_id=$2 AND status='paused'",[id,p.page_id]);
 res.json({success:true,message:"Broadcast resumed for its remaining pending recipients. Meta messaging eligibility and restrictions still apply."});
}));
let workerRunning=false;
async function processDue(){
 if(workerRunning)return;
 workerRunning=true;
 try{
  // Migrate campaigns affected by the old 1893063 misclassification: pause the Page-wide restriction and restore failed recipients.
  await pool.query("UPDATE broadcast_recipients br SET status='pending',error_message=NULL FROM broadcasts b WHERE br.broadcast_id=b.id AND b.status IN ('sending','scheduled') AND br.status='failed' AND br.error_message LIKE '%Meta refused this specific recipient conversation (error 1893063)%'");
  await pool.query("UPDATE broadcasts b SET status='paused',locked_at=NULL,completed_at=NOW(),error_message='Meta temporarily restricted this Facebook Page from sending messages (error 1893063). Check the Page Support Inbox and Account Quality; resume only after Meta lifts the restriction.' WHERE b.status IN ('sending','scheduled') AND EXISTS(SELECT 1 FROM broadcast_recipients br WHERE br.broadcast_id=b.id AND br.status='pending' AND br.error_message IS NULL) AND EXISTS(SELECT 1 FROM broadcast_recipients br WHERE br.broadcast_id=b.id AND br.error_message LIKE '%Meta refused this specific recipient conversation (error 1893063)%')");
  await pool.query("UPDATE broadcasts SET status='scheduled',locked_at=NULL WHERE status='sending' AND locked_at<NOW()-INTERVAL '10 minutes'");
  for(let i=0;i<5;i++){
   const client=await pool.connect();let job=null;
   try{
    await client.query("BEGIN");
    const r=await client.query("WITH next_job AS(SELECT id FROM broadcasts WHERE status='scheduled' AND scheduled_at<=NOW() ORDER BY scheduled_at FOR UPDATE SKIP LOCKED LIMIT 1) UPDATE broadcasts b SET status='sending',locked_at=NOW() FROM next_job WHERE b.id=next_job.id RETURNING b.*");
    job=r.rows[0]||null;await client.query("COMMIT");
   }catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}
   if(!job)break;
   const p=await getPage(job.page_id);
   if(!p){await pool.query("UPDATE broadcasts SET status='failed',error_message='Connected Facebook Page not found.',completed_at=NOW(),locked_at=NULL WHERE id=$1",[job.id]);continue;}
   try{
    const x=await sendBroadcastBatch(job,p);
    const status=x.paused?"paused":x.remaining>0?"scheduled":x.failed>0?"partial":"completed";
    await pool.query("UPDATE broadcasts SET status=$1,sent_count=$2,failed_count=$3,eligible_count=$4,error_message=$5,completed_at=CASE WHEN $1 IN ('completed','partial','paused') THEN NOW() ELSE NULL END,locked_at=NULL,scheduled_at=CASE WHEN $1='scheduled' THEN NOW()+INTERVAL '5 seconds' ELSE scheduled_at END WHERE id=$6",[status,x.sent,x.failed,x.eligible,x.errorMessage||null,job.id]);
   }catch(e){
    const detail=broadcastError(e);
    console.error("Broadcast campaign paused:",{broadcastId:job.id,message:detail});
    await pool.query("UPDATE broadcasts SET status='paused',error_message=$1,completed_at=NOW(),locked_at=NULL WHERE id=$2",[detail,job.id]);
   }
  }
 }catch(e){console.error("Broadcast worker error:",e.message);}
 finally{workerRunning=false;}
}
app.get("/webhook",(req,res)=>{const mode=req.query["hub.mode"],token=req.query["hub.verify_token"],challenge=req.query["hub.challenge"];if(mode==="subscribe"&&VERIFY_TOKEN&&safeEqual(token,VERIFY_TOKEN))return res.status(200).send(challenge);res.sendStatus(403);});
app.post("/webhook",(req,res)=>{
 const sig=req.headers["x-hub-signature-256"];
 console.log("Meta webhook POST received:",{signaturePresent:!!sig,rawBodyPresent:Buffer.isBuffer(req.rawBody),appSecretConfigured:!!APP_SECRET});
 if(!APP_SECRET||!sig||!Buffer.isBuffer(req.rawBody)){console.error("Webhook rejected: missing app secret, signature, or raw request body.");return res.sendStatus(401);}
 const expected="sha256="+crypto.createHmac("sha256",APP_SECRET).update(req.rawBody).digest("hex");
 if(!safeEqual(sig,expected)){console.error("Webhook rejected: Meta signature does not match META_APP_SECRET.");return res.sendStatus(401);}
 let payload;try{payload=JSON.parse(req.rawBody.toString("utf8"));}catch{console.error("Webhook rejected: request body is not valid JSON.");return res.sendStatus(400);}
 const entries=payload.entry||[];
 console.log("Meta webhook signature accepted:",{object:payload.object||null,entries:entries.length,matchingPageEntries:entries.length,messagingEvents:entries.reduce((n,e)=>n+(Array.isArray(e.messaging)?e.messaging.length:0),0),changes:entries.flatMap(e=>(Array.isArray(e.changes)?e.changes:[]).map(c=>({field:c.field||null,item:c.value?.item||null,verb:c.value?.verb||null,hasCommentId:!!(c.value?.comment_id||c.value?.id)}))),webhookEntryCount:entries.length});
 res.sendStatus(200);processPayload(payload).catch(e=>console.error("Webhook handler failed:",e.message));
});
app.get("/health",asyncRoute(async(req,res)=>{const pageCheck=await pool.query("SELECT EXISTS(SELECT 1 FROM facebook_pages WHERE active=TRUE) AS connected");res.json({status:"ok",app:"IchaBot",adminConfigured:!!ADMIN_PASSWORD,pageConfigured:pageCheck.rows[0].connected,webhookConfigured:!!(APP_SECRET&&VERIFY_TOKEN)});}));
app.get("/",(req,res)=>{res.setHeader("Cache-Control","no-cache, no-store, must-revalidate");res.sendFile(path.join(__dirname,"public","index.html"));});
app.use("/api",(req,res)=>res.status(404).json({error:"API endpoint not found. Please refresh the IchaBot dashboard."}));
app.use((e,req,res,next)=>{console.error("Application error:",e.response?.data||e.stack||e.message);if(res.headersSent)return next(e);res.status(500).json({error:"Something went wrong. Check Render logs."});});
initDatabase().then(()=>app.listen(PORT,()=>{
 console.log("IchaBot listening at "+APP_BASE_URL);
 processDue();
 setInterval(processDue,15000);
 setInterval(()=>refreshPageWebhookSubscriptions(),PAGE_WEBHOOK_REFRESH_INTERVAL_MS);
 console.log("Automatic Page webhook refresh scheduled every 6 hours.");
})).catch(e=>{console.error("IchaBot startup failed:",e);process.exit(1);});
 async function processPayload(payload){for(const entry of(Array.isArray(payload?.entry)?payload.entry:[])){const page=await getPage(String(entry.id||""));if(!page){console.warn("Webhook Page not connected:",String(entry.id||""));continue;}for(const event of entry.messaging||[]){try{await processMessage(event,page);}catch(e){console.error("Messenger event failed:",e.response?.data||e.message);}}for(const change of entry.changes||[]){if(change.field==="feed"){const value=change.value||{};try{await processComment(value,page);}catch(e){console.error("Comment event failed:",e.response?.data||e.message);}}}}}
