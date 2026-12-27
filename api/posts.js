// api/posts.js
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const ALLOWED_UIDS = new Set((process.env.ADMIN_UIDS || process.env.ADMIN_UID || "6EayAZ7ZVXbAAob3hUtCCxgD44h1,3S0jV0GfKrOgTf3x1xvYfS36RFJ2").split(",").map(x => x.trim()).filter(Boolean));
const FIREBASE_API_KEY = process.env.FIREBASE_WEB_API_KEY || "AIzaSyBysB7M72fiuOQq6-pEJZXsVwhf3lStgmU";

async function redisCmd(command) {
  const res = await fetch(REDIS_URL, {method:"POST",headers:{Authorization:`Bearer ${REDIS_TOKEN}`,"Content-Type":"application/json"},body:JSON.stringify(command)});
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(json.error || "Redis error");
  return json.result;
}
async function redisPipeline(commands) {
  const res = await fetch(`${REDIS_URL}/pipeline`, {method:"POST",headers:{Authorization:`Bearer ${REDIS_TOKEN}`,"Content-Type":"application/json"},body:JSON.stringify(commands)});
  const rows = await res.json();
  if (!res.ok || !Array.isArray(rows) || rows.some(row => row.error)) throw new Error(rows.find(row => row.error)?.error || "Redis pipeline error");
  return rows;
}
async function verifyAdminToken(authHeader) {
  if (!authHeader?.startsWith("Bearer ")) return false;
  const idToken = authHeader.slice(7).trim();
  if (!idToken) return false;
  const res = await fetch(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`, {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({idToken})});
  if (!res.ok) return false;
  const data = await res.json();
  return ALLOWED_UIDS.has(data?.users?.[0]?.localId);
}
function safeParse(str) { try { return str ? JSON.parse(str) : null; } catch { return null; } }
function validId(id) {
  return typeof id === "string" &&
         id.length > 0 &&
         id.length <= 200 &&
         !/[\x00-\x1f:]/.test(id);
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();
  if (!REDIS_URL || !REDIS_TOKEN) return res.status(500).json({error:"Redis env variables missing"});
  try {
    if (req.method === "GET") {
      const ids = (await redisCmd(["ZREVRANGE","srinudi:posts:index",0,-1])) || [];
      if (!ids.length) return res.status(200).json({posts:[]});
      const commands = [];
      for (const id of ids) commands.push(["GET",`srinudi:post:${id}`],["LRANGE",`srinudi:post:${id}:cmts`,0,-1],["GET",`srinudi:post:${id}:likes`]);
      const rows = await redisPipeline(commands);
      const posts = [];
      for (let i=0;i<ids.length;i++) {
        const post = safeParse(rows[i*3]?.result);
        if (!post) continue;
        const cmts = Array.isArray(rows[i*3+1]?.result) ? rows[i*3+1].result.map(safeParse).filter(Boolean) : [];
        post.cmts = cmts.length ? cmts : (post.cmts || []);
        if (rows[i*3+2]?.result != null) post.likes = Number(rows[i*3+2].result) || 0;
        posts.push(post);
      }
      return res.status(200).json({posts});
    }

    if (req.method === "POST") {
      if (!(await verifyAdminToken(req.headers.authorization))) return res.status(401).json({error:"Admin auth required"});
      const {text="",photo=""} = req.body || {};
      const cleanText = String(text).trim(), cleanPhoto = String(photo).trim();
      if (!cleanText && !cleanPhoto) return res.status(400).json({error:"Empty post"});
      if (cleanPhoto && !/^https:\/\//i.test(cleanPhoto)) return res.status(400).json({error:"Photo must be a valid HTTPS URL"});
      const now=Date.now(), id=`post_${now}_${Math.random().toString(36).slice(2,7)}`;
      const post={id,source:"new",text:cleanText,photo:cleanPhoto,likes:0,cmts:[],createdAtMs:now,date:new Date(now).toLocaleString("kn-IN",{timeZone:"Asia/Kolkata"})};
      await redisPipeline([["SET",`srinudi:post:${id}`,JSON.stringify(post)],["SET",`srinudi:post:${id}:likes`,0],["ZADD","srinudi:posts:index",now,id]]);
      return res.status(201).json({post});
    }

    if (req.method === "PATCH") {
      const {id,action="like",name="",text=""}=req.body || {};
      if (!validId(id)) return res.status(400).json({error:"Invalid or missing id"});
      const key=`srinudi:post:${id}`;
      const raw=await redisCmd(["GET",key]);
      if (!raw) return res.status(404).json({error:"Post not found"});
      if (action === "edit" || action === "deletePhoto") {
        if (!(await verifyAdminToken(req.headers.authorization))) return res.status(401).json({error:"Admin auth required"});
        const post=safeParse(raw);
        if (!post) return res.status(500).json({error:"Post data invalid"});
        if (action === "edit") {
          if (typeof text !== "string") return res.status(400).json({error:"Invalid text"});
          if (!text.trim() && !post.photo) return res.status(400).json({error:"Post cannot be empty"});
          post.text=text.trim();
        } else {
          if (!post.text?.trim()) return res.status(400).json({error:"Cannot remove the only content of post"});
          post.photo=""; // Only remove the link from this post, not the actual MEGA file.
        }
        await redisCmd(["SET",key,JSON.stringify(post)]);
        return res.status(200).json({ok:true,post});
      }
      if (action === "comment") {
        const cleanText=String(text).trim(), cleanName=String(name).trim().slice(0,50)||"ಅತಿಥಿ";
        if (!cleanText) return res.status(400).json({error:"Empty comment"});
        if (cleanText.length>500) return res.status(400).json({error:"Comment too long (max 500 chars)"});
        const now=Date.now();
        const comment={id:`cmt_${now}_${Math.random().toString(36).slice(2,6)}`,name:cleanName,text:cleanText,createdAtMs:now,date:new Date(now).toLocaleString("kn-IN",{timeZone:"Asia/Kolkata"})};
        await redisCmd(["RPUSH",`srinudi:post:${id}:cmts`,JSON.stringify(comment)]);
        return res.status(201).json({comment});
      }
      if (action === "like") {
        const likes=await redisCmd(["INCR",`srinudi:post:${id}:likes`]);
        return res.status(200).json({likes:Number(likes)||0});
      }
      return res.status(400).json({error:"Unknown action"});
    }

    if (req.method === "DELETE") {
      if (!(await verifyAdminToken(req.headers.authorization))) return res.status(401).json({error:"Admin auth required"});
      const id=req.query?.id || req.body?.id;
      const commentId=req.query?.commentId || req.body?.commentId;
      if (!validId(id)) return res.status(400).json({error:"Invalid or missing id"});
      if (commentId) {
        const rawList=(await redisCmd(["LRANGE",`srinudi:post:${id}:cmts`,0,-1]))||[];
        const target=rawList.find(item=>safeParse(item)?.id===commentId);
        if (!target) return res.status(404).json({error:"Comment not found"});
        await redisCmd(["LREM",`srinudi:post:${id}:cmts`,1,target]);
        return res.status(200).json({ok:true});
      }
      await redisPipeline([["DEL",`srinudi:post:${id}`],["DEL",`srinudi:post:${id}:likes`],["DEL",`srinudi:post:${id}:cmts`],["ZREM","srinudi:posts:index",id]]);
      return res.status(200).json({ok:true});
    }
    return res.status(405).json({error:"Method not allowed"});
  } catch(err) { console.error("posts API:",err); return res.status(500).json({error:err.message||"Server error"}); }
}
