// api/import.js (ತಾತ್ಕಾಲಿಕ - 17 ಪೋಸ್ಟ್‌ಗಳನ್ನು Redis ಗೆ ಹಾಕಲು ಮಾತ್ರ)
export default async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "POST ಮಾತ್ರ ಬಳಸಿ" });
  }

  const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
  const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

  if (!REDIS_URL || !REDIS_TOKEN) {
    return res.status(500).json({ error: "Upstash Redis env variables ಸಿಗಲಿಲ್ಲ" });
  }

  try {
    const { posts } = req.body || {};
    if (!Array.isArray(posts) || posts.length === 0) {
      return res.status(400).json({ error: "posts array ಖಾಲಿ ಇದೆ" });
    }

    async function redisCmd(command) {
      const r = await fetch(REDIS_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${REDIS_TOKEN}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(command),
      });
      const data = await r.json();
      if (!r.ok || data.error) throw new Error(data.error || "Redis error");
      return data.result;
    }

    let count = 0;
    for (const p of posts) {
      if (!p || !p.id) continue;
      const score = Number(p.createdAtMs) || Date.now();
      await redisCmd(["SET", `srinudi:post:${p.id}`, JSON.stringify(p)]);
      await redisCmd(["ZADD", "srinudi:posts:index", score, p.id]);
      count++;
    }

    return res.status(200).json({ ok: true, imported: count });
  } catch (err) {
    return res.status(500).json({ error: err.message });
  }
}
