import crypto from "node:crypto";
import express from "express";
import { applicationDefault, cert } from "firebase-admin/app";
import Tweet from "../modals/tweet.js";
import { requireUser } from "./subscriptions.js";

export const translationLanguages = new Set(["en", "es", "hi", "pt", "zh", "fr"]);
const cache = new Map();
const limits = new Map();
let credential;

function getCredential() {
  if (!credential) {
    const json = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
    credential = json ? cert(JSON.parse(json)) : applicationDefault();
  }
  return credential;
}

export function translationKey(content, language) {
  return `${language}:${crypto.createHash("sha256").update(content).digest("hex")}`;
}

function remember(key, value) {
  if (cache.size >= 5000) cache.delete(cache.keys().next().value);
  cache.set(key, value);
}

async function translateContents(contents, language) {
  const project = process.env.GOOGLE_CLOUD_PROJECT || "twiller-efad3";
  if (!/^[a-zA-Z0-9-]+$/.test(project)) throw new Error("Invalid project configuration");
  const { access_token } = await getCredential().getAccessToken();
  const response = await fetch(`https://translation.googleapis.com/v3/projects/${project}/locations/global:translateText`, {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ contents, mimeType: "text/plain", targetLanguageCode: language }),
    signal: AbortSignal.timeout(15000),
  });
  if (!response.ok) throw new Error(`Translation service status ${response.status}`);
  const data = await response.json();
  if (!Array.isArray(data.translations) || data.translations.length !== contents.length ||
      data.translations.some(item => typeof item.translatedText !== "string")) {
    throw new Error("Invalid translation response");
  }
  return data.translations.map(item => item.translatedText);
}

export function createTweetTranslationRouter() {
  const router = express.Router();
  router.post("/tweets/translate", requireUser, async (req, res) => {
    const { ids, language } = req.body || {};
    if (!translationLanguages.has(language) || !Array.isArray(ids) || ids.length < 1 || ids.length > 30 ||
        ids.some(id => typeof id !== "string" || !/^[a-f0-9]{24}$/i.test(id))) {
      return res.status(400).json({ message: "Invalid translation request." });
    }
    const now = Date.now();
    const uid = String(req.account._id);
    for (const [key, entry] of limits) if (entry.until <= now) limits.delete(key);
    const limit = limits.get(uid) || { count: 0, until: now + 60000 };
    if (limit.count >= 60) return res.status(429).json({ message: "Please try again later." });
    limit.count++;
    limits.set(uid, limit);
    try {
      const tweets = await Tweet.find({ _id: { $in: [...new Set(ids)] } }).select("content").lean();
      const result = {};
      const pending = new Map();
      for (const tweet of tweets) {
        const content = tweet.content;
        if (typeof content !== "string" || !content.trim() || content.length > 5000) continue;
        const key = translationKey(content, language);
        if (cache.has(key)) result[String(tweet._id)] = cache.get(key);
        else {
          if (!pending.has(key)) pending.set(key, { content, ids: [] });
          pending.get(key).ids.push(String(tweet._id));
        }
      }
      let batch = [];
      let size = 0;
      async function flush() {
        if (!batch.length) return;
        const translated = await translateContents(batch.map(([, item]) => item.content), language);
        batch.forEach(([key, item], index) => {
          remember(key, translated[index]);
          item.ids.forEach(id => { result[id] = translated[index]; });
        });
        batch = [];
        size = 0;
      }
      for (const entry of pending) {
        if (size + entry[1].content.length > 25000) await flush();
        batch.push(entry);
        size += entry[1].content.length;
      }
      await flush();
      return res.json({ translations: result });
    } catch {
      // Provider errors can contain credentials or tweet content. Do not log them.
      console.warn("Tweet translation unavailable");
      return res.status(503).json({ message: "Translation is temporarily unavailable." });
    }
  });
  return router;
}
