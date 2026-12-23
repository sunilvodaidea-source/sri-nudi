// api/posts.js
const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const ALLOWED_UID = process.env.ADMIN_UID || "6EayAZ7ZVXbAAob3hUtCCxgD44h1";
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

async function redisPipeline(commands) {
  const res = await fetch(`${REDIS_URL}/pipeline`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(commands),
  });
  const rows = await res.json();
  if (!res.ok || !Array.isArray(rows)) {
    throw new Error("Redis pipeline error");
  }
  return rows;
}

async function verifyAdminToken(authHeader) {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return { uid: null, reason: "missing_bearer" };
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken || !FIREBASE_API_KEY) {
    return { uid: null, reason: "missing_token_or_key" };
  }

  const res = await fetch(
    `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ idToken }),
    }
  );
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    return {
      uid: null,
      reason: data?.error?.message || `lookup_http_${res.status}`,
    };
  }
  const uid = data?.users?.[0]?.localId || null;
  if (!uid) return { uid: null, reason: "no_user_in_lookup" };
  if (!ALLOWED_UIDS.has(uid)) return { uid: null, reason: `uid_not_allowed:${uid}` };
  return { uid, reason: "ok" };
}
function safeParse(str) {
  try {
    return str ? JSON.parse(str) : null;
  } catch {
    return null;
  }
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
    // GET: ಪೋಸ್ಟ್‌ಗಳು + Likes + Comments
    if (req.method === "GET") {
      const ids =
        (await redisCmd(["ZREVRANGE", "srinudi:posts:index", 0, -1])) || [];
      if (!ids.length) return res.status(200).json({ posts: [] });

      const commands = [];
      for (const id of ids) {
        commands.push(["GET", `srinudi:post:${id}`]);
        commands.push(["LRANGE", `srinudi:post:${id}:cmts`, 0, -1]);
        commands.push(["GET", `srinudi:post:${id}:likes`]);
      }

      const rows = await redisPipeline(commands);
      const posts = [];

      for (let i = 0; i < ids.length; i++) {
        const postRow = rows[i * 3];
        const cmtsRow = rows[i * 3 + 1];
        const likesRow = rows[i * 3 + 2];

        const post = safeParse(postRow?.result);
        if (!post) continue;

        const redisCmts = Array.isArray(cmtsRow?.result)
          ? cmtsRow.result.map(safeParse).filter(Boolean)
          : [];

        post.cmts = redisCmts.length ? redisCmts : post.cmts || [];

        if (likesRow?.result !== null && likesRow?.result !== undefined) {
          post.likes = Number(likesRow.result) || 0;
        }

        posts.push(post);
      }

      return res.status(200).json({ posts });
    }

    // POST: ಹೊಸ ಪೋಸ್ಟ್ ಪ್ರಕಟಿಸಲು (Admin ಮಾತ್ರ)
    if (req.method === "POST") {
      const uid = await verifyAdminToken(req.headers.authorization);
      if (!uid) return res.status(401).json({ error: "Admin auth required" });

      const { text = "", photo = "" } = req.body || {};
      const cleanText = String(text).trim();
      const cleanPhoto = String(photo).trim();

      if (!cleanText && !cleanPhoto) {
        return res.status(400).json({ error: "Empty post" });
      }
      if (cleanPhoto && !/^https:\/\//i.test(cleanPhoto)) {
        return res.status(400).json({ error: "Photo must be a valid HTTPS URL" });
      }

      const now = Date.now();
      const id = `post_${now}_${Math.random().toString(36).slice(2, 7)}`;
      const post = {
        id,
        source: "new",
        text: cleanText,
        photo: cleanPhoto,
        likes: 0,
        cmts: [],
        createdAtMs: now,
        date: new Date(now).toLocaleString("kn-IN", { timeZone: "Asia/Kolkata" }),
      };

      await redisPipeline([
        ["SET", `srinudi:post:${id}`, JSON.stringify(post)],
        ["SET", `srinudi:post:${id}:likes`, 0],
        ["ZADD", "srinudi:posts:index", now, id],
      ]);

      return res.status(201).json({ post });
    }

    // PATCH: Like increment ಅಥವಾ Comment ಸೇರಿಸಲು
    if (req.method === "PATCH") {
      const { id, action = "like", name = "", text = "" } = req.body || {};
      if (!id) return res.status(400).json({ error: "Missing id" });

      const exists = await redisCmd(["EXISTS", `srinudi:post:${id}`]);
      if (!exists) return res.status(404).json({ error: "Post not found" });

      if (action === "comment") {
        const cleanText = String(text).trim();
        const cleanName = String(name).trim().slice(0, 50) || "ಅತಿಥಿ";
        if (!cleanText) {
          return res.status(400).json({ error: "Empty comment" });
        }
        if (cleanText.length > 500) {
          return res
            .status(400)
            .json({ error: "Comment too long (max 500 chars)" });
        }

        const now = Date.now();
        const comment = {
          id: `cmt_${now}_${Math.random().toString(36).slice(2, 6)}`,
          name: cleanName,
          text: cleanText,
          createdAtMs: now,
          date: new Date(now).toLocaleString("kn-IN", {
            timeZone: "Asia/Kolkata",
          }),
        };

        await redisCmd([
          "RPUSH",
          `srinudi:post:${id}:cmts`,
          JSON.stringify(comment),
        ]);
        return res.status(201).json({ comment });
      }

      const likes = await redisCmd(["INCR", `srinudi:post:${id}:likes`]);
      return res.status(200).json({ likes: Number(likes) || 0 });
    }

    // DELETE: ಪೋಸ್ಟ್ ಅಥವಾ ನಿರ್ದಿಷ್ಟ ಕಾಮೆಂಟ್ ಡಿಲೀಟ್ ಮಾಡಲು (Admin ಮಾತ್ರ)
    if (req.method === "DELETE") {
      const uid = await verifyAdminToken(req.headers.authorization);
      if (!uid) return res.status(401).json({ error: "Admin auth required" });

      const id = req.query?.id || req.body?.id;
      const commentId = req.query?.commentId || req.body?.commentId;
      if (!id) return res.status(400).json({ error: "Missing id" });

      if (commentId) {
        const rawList =
          (await redisCmd(["LRANGE", `srinudi:post:${id}:cmts`, 0, -1])) || [];
        const target = rawList.find((item) => {
          const parsed = safeParse(item);
          return parsed?.id === commentId;
        });
        if (!target) {
          return res.status(404).json({ error: "Comment not found" });
        }
        await redisCmd(["LREM", `srinudi:post:${id}:cmts`, 1, target]);
        return res.status(200).json({ ok: true });
      }

      await redisPipeline([
        ["DEL", `srinudi:post:${id}`],
        ["DEL", `srinudi:post:${id}:likes`],
        ["DEL", `srinudi:post:${id}:cmts`],
        ["ZREM", "srinudi:posts:index", id],
      ]);

      return res.status(200).json({ ok: true });
    }

    return res.status(405).json({ error: "Method not allowed" });
  } catch (err) {
    return res.status(500).json({ error: err.message || "Server error" });
  }
}
