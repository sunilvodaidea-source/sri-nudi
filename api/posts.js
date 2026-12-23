// api/posts.js
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const ALLOWED_UID = "6EayAZ7ZVXbAAob3hUtCCxgD44h1";
const FIREBASE_API_KEY =
  process.env.FIREBASE_WEB_API_KEY ||
  "AIzaSyBysB7M72fiuOQq6-pEJZXsVwhf3lStgmU";

async function redisCmd(command) {
  const res = await fetch(REDIS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  const json = await res.json();
  if (!res.ok || json.error) throw new Error(json.error || "Redis error");
  return json.result;
}

async function verifyAdminToken(authHeader) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) return null;
  const idToken = authHeader.slice(7).trim();
  if (!idToken || !FIREBASE_API_KEY) return null;

  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }),
    }
  );
  const data = await res.json();
  const uid = data?.users?.[0]?.localId;
  return uid === ALLOWED_UID ? uid : null;
}

export default async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,PATCH,DELETE,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type,Authorization");
  if (req.method === "OPTIONS") return res.status(200).end();

  if (!REDIS_URL || !REDIS_TOKEN) {
    return res.status(500).json({ error: "Redis env variables missing" });
  }

  try {
    // ಪೋಸ್ಟ್‌ಗಳನ್ನು ಓದಲು (Master & Slave ಇಬ್ಬರಿಗೂ)
    if (req.method === "GET") {
      const ids = (await redisCmd(["ZREVRANGE", "srinudi:posts:index", 0, -1])) || [];
      if (!ids.length) return res.status(200).json({ posts: [] });

      const pipeline = ids.map((id) => ["GET", `srinudi:post:${id}`]);
      const r = await fetch(`${REDIS_URL}/pipeline`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${REDIS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(pipeline),
      });
      const rows = await r.json();
      const posts = (Array.isArray(rows) ? rows : [])
        .map((x) => {
          try {
            return x?.result ? JSON.parse(x.result) : null;
          } catch {
            return null;
          }
        })
        .filter(Boolean);

      return res.status(200).json({ posts });
    }

    // ಹೊಸ ಪೋಸ್ಟ್ ಪ್ರಕಟಿಸಲು (Admin ಮಾತ್ರ)
    if (req.method === "POST") {
      const uid = await verifyAdminToken(req.headers.authorization);
      if (!uid) return res.status(401).json({ error: "Admin auth required" });

      const { text = "", photo = "" } = req.body || {};
      if (!String(text).trim() && !String(photo).trim()) {
        return res.status(400).json({ error: "Empty post" });
      }

      const now = Date.now();
      const id = `post_${now}_${Math.random().toString(36).slice(2, 7)}`;
      const post = {
        id,
        source: "new",
        text: String(text).trim(),
        photo: String(photo).trim(),
        likes: 0,
        cmts: [],
        createdAtMs: now,
        date: new Date(now).toLocaleString("kn-IN"),
      };

      await redisCmd(["SET", `srinudi:post:${id}`, JSON.stringify(post)]);
      await redisCmd(["ZADD", "srinudi:posts:index", now, id]);
      return res.status(201).json({ post });
    }

    // Like increment
    if (req.method === "PATCH") {
      const { id } = req.body || {};
      if (!id) return res.status(400).json({ error: "Missing id" });

      const raw = await redisCmd(["GET", `srinudi:post:${id}`]);
      if (!raw) return res.status(404).json({ error: "Post not found" });

      const post = JSON.parse(raw);
      post.likes = (Number(post.likes) || 0) + 1;
      await redisCmd(["SET", `srinudi:post:${id}`, JSON.stringify(post)]);
      return res.status(200).json({ likes: post.likes });
    }

    // Delete post (Admin ಮಾತ್ರ)
    if (req.method === "DELETE") {
      const uid = await verifyAdminToken(req.headers.authorization);
      if (!uid) return res.status(401).json({ error: "Admin auth required" });

      const id = req.query?.id || req.body?.id;
      if (!id) return res.status(400).json({ error: "Missing id" });

      await redisCmd(["DEL", `srinudi:post:${id}`]);
      await redisCmd(["ZREM", "srinudi:posts:index", id]);
      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Server error" });
  }
}
