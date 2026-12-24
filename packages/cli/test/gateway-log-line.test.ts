import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { gatewayLogLine } from "../src/gateway/log-line";

// gateway.out.log had no times. When two failover reviews ended "invalid mra
// protocol artifact", the log could say that it happened and not when.
describe("gatewayLogLine", () => {
  const at = new Date("2026-12-23T14:41:07.918Z");

  it("starts with the time, in the form the events log uses, then the tag", () => {
    assert.equal(gatewayLogLine("slack socket connected", at), "2026-12-23T14:41:07.918Z [pmk-gw] slack socket connected");
  });

  it("keeps an empty message as a tagged line, so banners still line up", () => {
    assert.equal(gatewayLogLine("", at), "2026-12-23T14:41:07.918Z [pmk-gw] ");
  });

  it("stamps every line of a message that has several", () => {
    assert.equal(
      gatewayLogLine("first\nsecond", at),
      "2026-12-23T14:41:07.918Z [pmk-gw] first\n2026-12-23T14:41:07.918Z [pmk-gw] second",
    );
  });
});
