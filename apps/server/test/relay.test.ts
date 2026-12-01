import assert from "node:assert/strict";
import test from "node:test";
import type { RelayEvent } from "@codex-remote/protocol";
import {
  chooseDeviceId,
  shouldBroadcastRelayEvent,
  shouldPersistRelayEvent,
} from "../src/relay.js";

function notification(method: string): RelayEvent {
  return {
    eventId: `evt_${method}`,
    threadId: "thr_1",
    kind: "codex.notification",
    at: Date.now(),
    payload: { method, params: {} },
  };
}

test("drops notifications the web client does not consume", () => {
  assert.equal(shouldPersistRelayEvent(notification("item/reasoning/textDelta")), false);
  assert.equal(
    shouldPersistRelayEvent(notification("item/reasoning/summaryTextDelta")),
    false,
  );
  assert.equal(shouldPersistRelayEvent(notification("turn/diff/updated")), false);
  assert.equal(shouldBroadcastRelayEvent(notification("item/reasoning/textDelta")), false);
  assert.equal(shouldBroadcastRelayEvent(notification("turn/diff/updated")), false);
});

test("keeps streaming output live without writing every delta to SQLite", () => {
  assert.equal(shouldBroadcastRelayEvent(notification("item/agentMessage/delta")), true);
  assert.equal(shouldPersistRelayEvent(notification("item/agentMessage/delta")), false);
  assert.equal(
    shouldBroadcastRelayEvent(notification("item/commandExecution/outputDelta")),
    true,
  );
  assert.equal(
    shouldPersistRelayEvent(notification("item/commandExecution/outputDelta")),
    false,
  );
  assert.equal(shouldPersistRelayEvent(notification("thread/tokenUsage/updated")), false);
  assert.equal(shouldPersistRelayEvent(notification("account/rateLimits/updated")), false);
});

test("persists notifications that drive the conversation timeline", () => {
  assert.equal(shouldPersistRelayEvent(notification("item/started")), true);
  assert.equal(shouldPersistRelayEvent(notification("item/completed")), true);
  assert.equal(shouldPersistRelayEvent(notification("turn/completed")), true);
});

test("does not reroute an explicitly selected offline device", () => {
  assert.equal(
    chooseDeviceId({ deviceId: "device_offline" }, ["device_online"]),
    null,
  );
  assert.equal(
    chooseDeviceId({ deviceId: "device_selected" }, ["device_other", "device_selected"]),
    "device_selected",
  );
});

test("selects any online device when the request does not specify one", () => {
  assert.equal(chooseDeviceId({}, []), null);
  assert.equal(chooseDeviceId({}, ["device_first", "device_second"]), "device_first");
});
