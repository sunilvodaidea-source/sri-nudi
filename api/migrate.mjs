// migrate.mjs
import fs from "node:fs";
import admin from "firebase-admin";

const serviceAccount = JSON.parse(
  fs.readFileSync("./serviceAccountKey.json", "utf8")
);

admin.initializeApp({
  credential: admin.credential.cert(serviceAccount),
});

const db = admin.firestore();

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

if (!REDIS_URL || !REDIS_TOKEN) {
  console.error("UPSTASH_REDIS_REST_URL ಮತ್ತು UPSTASH_REDIS_REST_TOKEN ಹಾಕಿ.");
  process.exit(1);
}

async function redisCmd(command) {
  const res = await fetch(REDIS_URL, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${REDIS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(command),
  });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error || "Redis command failed");
  }
  return data.result;
}

async function run() {
  let migrated = 0;

  // 1. srinudi_posts collection
  const snap = await db.collection("srinudi_posts").get();
  let fallbackScore = Date.now() - snap.size * 1000;

  for (const doc of snap.docs) {
    const d = doc.data() || {};
    const createdAtMs =
      d.createdAt && typeof d.createdAt.toMillis === "function"
        ? d.createdAt.toMillis()
        : (fallbackScore += 1000);

    const post = {
      id: doc.id,
      source: "new",
      text: d.text || "",
      photo: d.photo || "",
      likes: Number(d.likes) || 0,
      cmts: Array.isArray(d.cmts) ? d.cmts : [],
      createdAtMs,
      date: d.date || new Date(createdAtMs).toLocaleString("kn-IN"),
    };

    await redisCmd(["SET", `srinudi:post:${post.id}`, JSON.stringify(post)]);
    await redisCmd(["ZADD", "srinudi:posts:index", createdAtMs, post.id]);
    migrated++;
  }

  // 2. Legacy posts/all document
  const legacyDoc = await db.collection("posts").doc("all").get();
  if (legacyDoc.exists) {
    const list = Array.isArray(legacyDoc.data()?.list)
      ? legacyDoc.data().list
      : [];

    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (!entry || typeof entry !== "object") continue;

      const id = `all_${i}`;
      const createdAtMs = 1_000_000 + i;
      const post = {
        id,
        source: "legacy",
        text: entry.text || "",
        photo: entry.photo || "",
        likes: Number(entry.likes) || 0,
        cmts: Array.isArray(entry.cmts) ? entry.cmts : [],
        createdAtMs,
        date: entry.date || "",
      };

      await redisCmd(["SET", `srinudi:post:${id}`, JSON.stringify(post)]);
      await redisCmd(["ZADD", "srinudi:posts:index", createdAtMs, id]);
      migrated++;
    }
  }

  console.log(`Migration ಮುಗಿಯಿತು! ಒಟ್ಟು posts: ${migrated}`);
}

run().catch((err) => {
  console.error("Migration error:", err);
  process.exit(1);
});
