import assert from "node:assert/strict";
import test from "node:test";
import {
  credentialWasRejected,
  describeTokenLoginFailure,
} from "../src/utils/tokenConnectionState.js";

test("only explicit credential rejections allow automatic refresh", () => {
  assert(credentialWasRejected({ hint: "check token error" }));
  assert(credentialWasRejected(new Error("Token 已过期")));
  assert(!credentialWasRejected({ code: 1006 }));
  assert(!credentialWasRejected({ code: 403 }));
  assert(!credentialWasRejected(new Error("WebSocket network error")));
  assert(!credentialWasRejected(new Error("Request at example.invalid/path?token=hidden failed")));
});

test("login errors expose fixed descriptions and numeric status codes only", () => {
  const error = {
    code: 502,
    message: "UPSTREAM wss://example.invalid/mocked?token=do-not-log",
  };
  const message = describeTokenLoginFailure(error, "connecting");
  assert.equal(message, "无法连接游戏服务，请检查网络后重试（错误码：502）");
  assert(!message.includes("do-not-log"));
  assert.equal(
    describeTokenLoginFailure({ kind: "timeout" }, "verifying"),
    "登录超时，请检查网络后重试",
  );
});
