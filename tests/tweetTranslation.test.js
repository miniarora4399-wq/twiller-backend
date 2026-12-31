import test from "node:test";
import assert from "node:assert/strict";
import { translationKey, translationLanguages } from "../services/tweetTranslation.js";

test("translation cache keys separate languages and original text", () => {
  assert.equal(translationKey("I love cricket", "hi"), translationKey("I love cricket", "hi"));
  assert.notEqual(translationKey("I love cricket", "hi"), translationKey("I love cricket", "fr"));
  assert.notEqual(translationKey("I love cricket", "hi"), translationKey("Science", "hi"));
});

test("only profile language choices are supported", () => {
  assert.deepEqual([...translationLanguages].sort(), ["en", "es", "fr", "hi", "pt", "zh"]);
  assert.equal(translationLanguages.has("unexpected"), false);
});
