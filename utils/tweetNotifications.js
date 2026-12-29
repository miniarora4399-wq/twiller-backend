const keywordPattern = /cricket|science/i;
const overlapMs = 2000;
const maxReplayMs = 5 * 60 * 1000;

export function createTweetNotifications(Tweet) {
  const clients = new Set();
  let timer;
  let lastScan = 0;
  let scanning = false;

  function send(client, event, data, time) {
    if (!clients.has(client)) return;
    const id = Math.max(client.lastTime, time);
    try {
      if (!client.res.write(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) {
        client.res.end();
        clients.delete(client);
      }
      client.lastTime = id;
    } catch {
      clients.delete(client);
    }
  }

  function publish(tweet) {
    if (typeof tweet.content !== "string" || !keywordPattern.test(tweet.content)) return;
    const time = new Date(tweet.createdAt).getTime();
    if (!Number.isFinite(time)) return;
    const id = String(tweet._id);
    for (const client of clients) {
      if (time < client.since || client.seen.has(id)) continue;
      client.seen.add(id);
      if (client.seen.size > 2000) client.seen.delete(client.seen.values().next().value);
      send(client, "tweet", { id, content: tweet.content }, time);
    }
  }

  async function scan() {
    if (scanning || !clients.size) return;
    scanning = true;
    const until = Date.now();
    try {
      const tweets = await Tweet.find({
        createdAt: { $gte: new Date(lastScan - overlapMs), $lte: new Date(until) },
        content: keywordPattern,
      }).select("_id content createdAt").sort({ createdAt: 1, _id: 1 }).lean();
      for (const tweet of tweets) publish(tweet);
      lastScan = until;
    } catch {
      console.error("Unable to scan for tweet notifications");
    } finally {
      scanning = false;
    }
  }

  function stopIfIdle() {
    if (!clients.size && timer) {
      clearInterval(timer);
      timer = undefined;
    }
  }

  function stream(req, res) {
    const now = Date.now();
    const raw = req.get("Last-Event-ID");
    const previous = raw && /^\d{13}$/.test(raw) ? Number(raw) : null;
    const since = previous && previous <= now
      ? Math.max(previous - overlapMs, now - maxReplayMs)
      : now;
    res.status(200).set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.flushHeaders();
    const client = { res, since, lastTime: previous || now, seen: new Set() };
    clients.add(client);
    if (!timer) {
      lastScan = now;
      timer = setInterval(() => {
        for (const current of clients) {
          try { current.res.write(": heartbeat\n\n"); } catch { clients.delete(current); }
        }
        stopIfIdle();
        void scan();
      }, 5000);
      timer.unref();
    }
    res.on("close", () => {
      clients.delete(client);
      stopIfIdle();
    });
    send(client, "ready", {}, client.lastTime);
    if (previous && previous <= now) {
      void Tweet.find({
        createdAt: { $gte: new Date(since), $lte: new Date(now) },
        content: keywordPattern,
      }).select("_id content createdAt").sort({ createdAt: 1, _id: 1 }).lean()
        .then(tweets => {
          // Replay only to this connection. Other clients receive the normal stream.
          for (const tweet of tweets) {
            const id = String(tweet._id);
            if (!clients.has(client) || client.seen.has(id)) continue;
            client.seen.add(id);
            send(client, "tweet", { id, content: tweet.content }, new Date(tweet.createdAt).getTime());
          }
        })
        .catch(() => console.error("Unable to replay tweet notifications"));
    }
  }

  return { stream, publish };
}
