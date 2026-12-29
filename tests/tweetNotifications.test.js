import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import express from "express";
import { createTweetNotifications } from "../utils/tweetNotifications.js";

function response() {
  const res = new EventEmitter();
  res.messages = [];
  res.status = () => res;
  res.set = () => res;
  res.flushHeaders = () => {};
  res.write = (message) => { res.messages.push(message); return true; };
  res.end = () => res.emit("close");
  return res;
}

function model(tweets = []) {
  return {
    find: () => ({
      select() { return this; },
      sort() { return this; },
      async lean() { return tweets; },
    }),
  };
}

test("streams matching full content once and ignores other tweets", () => {
  const notifications = createTweetNotifications(model());
  const res = response();
  notifications.stream({ get: () => undefined }, res);
  const tweet = { _id: "a", content: "SCIENCE and cricket today", createdAt: new Date() };
  notifications.publish({ ...tweet, _id: "b", content: "Unrelated news" });
  notifications.publish(tweet);
  notifications.publish(tweet);
  const events = res.messages.filter((message) => message.includes("event: tweet"));
  assert.equal(events.length, 1);
  assert.match(events[0], /SCIENCE and cricket today/);
  res.emit("close");
});

test("replays recent tweets after reconnect", async () => {
  const tweet = { _id: "a", content: "Cricket scores", createdAt: new Date(Date.now() - 500) };
  const notifications = createTweetNotifications(model([tweet]));
  const res = response();
  notifications.stream({ get: () => String(Date.now() - 1000) }, res);
  await new Promise((resolve) => setImmediate(resolve));
  assert.ok(res.messages.some((message) => message.includes("Cricket scores")));
  res.emit("close");
});

test("delivers an event over an HTTP stream", async () => {
  const notifications = createTweetNotifications(model());
  const app = express();
  app.get("/notifications/stream", notifications.stream);
  const server = createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const controller = new AbortController();
  try {
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/notifications/stream`,
      { signal: controller.signal },
    );
    assert.match(response.headers.get("content-type"), /text\/event-stream/);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const first = await reader.read();
    assert.match(decoder.decode(first.value), /event: ready/);
    notifications.publish({ _id: "live", content: "Science update", createdAt: new Date() });
    const next = await reader.read();
    assert.match(decoder.decode(next.value), /Science update/);
  } finally {
    controller.abort();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});
